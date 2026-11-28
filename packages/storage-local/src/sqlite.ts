import { DatabaseSync, type StatementSync, type SQLOutputValue } from "node:sqlite";
import {
  assertKey, assertTransact, clampLimit, compareKeys, ConditionFailedError, decodeCursor, encodeCursor, encodeData,
  type Condition, type DeleteOptions, type Doc, type DocumentStore, type PutOptions,
  type QueryOptions, type QueryResult, type TransactOp,
} from "@botyard/core";

const live = "(expires_at IS NULL OR expires_at > ?)";

function enableWal(db: DatabaseSync): void {
  // Competing lock upgrades during first open can bypass SQLite's busy handler.
  const deadline = performance.now() + 5000;
  const delay = new Int32Array(new SharedArrayBuffer(4));
  for (;;) {
    try {
      db.exec("PRAGMA journal_mode = WAL");
      return;
    } catch (error) {
      if (!(error instanceof Error && "errcode" in error && error.errcode === 5) || performance.now() >= deadline) throw error;
      Atomics.wait(delay, 0, 0, 10);
    }
  }
}

function document<T>(row: Record<string, SQLOutputValue>): Doc<T> {
  return {
    pk: row.pk as string, sk: row.sk as string, data: JSON.parse(row.json as string),
    version: row.version as number, updatedAt: row.updated_at as number,
    ...(row.expires_at === null ? {} : { expiresAt: row.expires_at as number }),
  };
}

export class SqliteDocumentStore implements DocumentStore {
  private readonly db: DatabaseSync;
  private readonly now: () => number;
  private readonly statements = new Map<string, StatementSync>();
  private nextSweep = -Infinity;

  constructor(options: { path: string; now?: () => number }) {
    this.now = options.now ?? Date.now;
    this.db = new DatabaseSync(options.path);
    try {
      this.db.exec("PRAGMA busy_timeout = 5000");
      enableWal(this.db);
      this.db.exec(`
        PRAGMA synchronous = NORMAL;
        CREATE TABLE IF NOT EXISTS documents (
          pk TEXT COLLATE BINARY NOT NULL, sk TEXT COLLATE BINARY NOT NULL, json TEXT NOT NULL,
          version INTEGER NOT NULL, updated_at INTEGER NOT NULL, expires_at INTEGER,
          PRIMARY KEY (pk, sk)
        ) WITHOUT ROWID;
        CREATE INDEX IF NOT EXISTS documents_expiry ON documents(expires_at) WHERE expires_at IS NOT NULL;
      `);
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  private prepare(sql: string): StatementSync {
    const cached = this.statements.get(sql);
    if (cached) {
      this.statements.delete(sql);
      this.statements.set(sql, cached);
      return cached;
    }
    const statement = this.db.prepare(sql);
    // All query parameters are bound. The query builder has 3 shapes.
    if (this.statements.size >= 64) this.statements.delete(this.statements.keys().next().value!);
    this.statements.set(sql, statement);
    return statement;
  }

  private transaction<T>(action: (now: number) => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const now = this.now();
      const sweep = now >= this.nextSweep;
      if (sweep) this.prepare("DELETE FROM documents WHERE expires_at <= ?").run(now);
      const result = action(now);
      this.db.exec("COMMIT");
      if (sweep) this.nextSweep = now + 60_000;
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  private checkedVersion(pk: string, sk: string, condition: Condition | undefined, now: number): number {
    const row = this.prepare(`SELECT version FROM documents WHERE pk = ? AND sk = ? AND ${live}`).get(pk, sk, now);
    const version = row ? Number(row.version) : 0;
    if ((condition === "absent" && version !== 0) || (condition === "exists" && version === 0) ||
        (typeof condition === "object" && (!version || condition.version !== version))) {
      throw new ConditionFailedError();
    }
    return version;
  }

  private write(pk: string, sk: string, json: string, version: number, now: number, expiresAt?: number): void {
    this.prepare("INSERT OR REPLACE INTO documents (pk, sk, json, version, updated_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run(pk, sk, json, version, now, expiresAt ?? null);
  }

  private remove(pk: string, sk: string): void {
    this.prepare("DELETE FROM documents WHERE pk = ? AND sk = ?").run(pk, sk);
  }

  async get<T = unknown>(pk: string, sk: string): Promise<Doc<T> | null> {
    assertKey(pk, "pk");
    assertKey(sk, "sk");
    const row = this.prepare(`SELECT * FROM documents WHERE pk = ? AND sk = ? AND ${live}`).get(pk, sk, this.now());
    return row ? document<T>(row) : null;
  }

  async put<T>(pk: string, sk: string, data: T, options: PutOptions = {}): Promise<Doc<T>> {
    assertKey(pk, "pk");
    assertKey(sk, "sk");
    const json = encodeData(data);
    return this.transaction((now) => {
      const version = this.checkedVersion(pk, sk, options.condition, now) + 1;
      this.write(pk, sk, json, version, now, options.expiresAt);
      return { pk, sk, data: JSON.parse(json), version, updatedAt: now,
        ...(options.expiresAt === undefined ? {} : { expiresAt: options.expiresAt }) };
    });
  }

  async delete(pk: string, sk: string, options: DeleteOptions = {}): Promise<boolean> {
    assertKey(pk, "pk");
    assertKey(sk, "sk");
    return this.transaction((now) => {
      const version = this.checkedVersion(pk, sk, options.condition, now);
      this.remove(pk, sk);
      return version !== 0;
    });
  }

  async transact(pk: string, ops: TransactOp[]): Promise<void> {
    assertKey(pk, "pk");
    assertTransact(ops);
    const encoded = ops.map(op => op.type === "put" ? encodeData(op.data) : "");
    this.transaction((now) => {
      for (const [index, op] of ops.entries()) {
        const version = this.checkedVersion(pk, op.sk, op.condition, now);
        if (op.type === "put") this.write(pk, op.sk, encoded[index]!, version + 1, now, op.expiresAt);
        if (op.type === "delete") this.remove(pk, op.sk);
      }
    });
  }

  async query<T = unknown>(pk: string, options: QueryOptions = {}): Promise<QueryResult<T>> {
    assertKey(pk, "pk");
    const limit = clampLimit(options.limit);
    // SQLite seeks on one lower and one upper bound per column and checks any others row by row,
    // so fold prefix, from, to and cursor into the tightest pair here.
    let lower = "", lowerOp: ">=" | ">" = ">=", upper = "\x7f";
    const raise = (key: string, op: ">=" | ">") => {
      const order = compareKeys(key, lower);
      if (order > 0 || (order === 0 && op === ">")) [lower, lowerOp] = [key, op];
    };
    const cap = (key: string) => {
      if (compareKeys(key, upper) < 0) upper = key;
    };
    if (options.prefix) {
      // Every valid sort-key byte is below DEL, so these bounds cover exactly this prefix.
      raise(options.prefix, ">=");
      cap(options.prefix + "\x7f");
    }
    if (options.from !== undefined) raise(options.from, ">=");
    if (options.to !== undefined) cap(options.to);
    if (options.cursor) {
      const after = decodeCursor(options.cursor);
      if (options.reverse) cap(after);
      else raise(after, ">");
    }
    if (compareKeys(lower, upper) >= 0) return { items: [] };
    const rows = this.prepare(`SELECT * FROM documents WHERE pk = ? AND sk ${lowerOp} ? AND sk < ? AND ${live}
      ORDER BY sk ${options.reverse ? "DESC" : "ASC"} LIMIT ?`).all(pk, lower, upper, this.now(), limit + 1);
    const more = rows.length > limit;
    if (more) rows.pop();
    const items = rows.map(document<T>);
    return more ? { items, cursor: encodeCursor(items[items.length - 1]!.sk) } : { items };
  }

  async ping(): Promise<void> {
    this.transaction(() => {});
  }

  async close(): Promise<void> {
    this.statements.clear();
    if (this.db.isOpen) this.db.close();
  }
}
