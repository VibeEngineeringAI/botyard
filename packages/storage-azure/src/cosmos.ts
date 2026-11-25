import { randomUUID } from "node:crypto";
import { CosmosClient, type Container, type OperationInput, type SqlQuerySpec } from "@azure/cosmos";
import { DefaultAzureCredential, type TokenCredential } from "@azure/identity";
import {
  assertKey,
  assertTransact,
  clampLimit,
  ConditionFailedError,
  decodeCursor,
  encodeCursor,
  encodeData,
  type Condition,
  type DeleteOptions,
  type Doc,
  type DocumentStore,
  type PutOptions,
  type QueryOptions,
  StorageError,
  type TransactOp,
} from "@botyard/core";
import { azure, status } from "./common.ts";

export interface CosmosOptions {
  endpoint: string;
  key?: string;
  credential?: TokenCredential;
  databaseId: string;
  containerId: string;
  createIfMissing?: boolean;
  now?: () => number;
}

type Row = {
  pk: string;
  sk: string;
  id: string;
  json: string;
  version: number;
  updatedAt: number;
  expiresAt?: number;
  ttl?: number;
};
export const itemId = (sk: string) => Buffer.from(sk).toString("base64url");

function live(row: Row | undefined, now: number) {
  return row && (row.expiresAt === undefined || now < row.expiresAt) ? row : undefined;
}

function check(row: Row | undefined, condition?: Condition) {
  if (condition === undefined) return;
  if (condition === "absent") {
    if (row) throw new ConditionFailedError();
  } else if (!row || (condition !== "exists" && row.version !== condition.version)) {
    throw new ConditionFailedError();
  }
}

function doc<T>(row: Row): Doc<T> {
  const { pk, sk, version, updatedAt, expiresAt } = row;
  return { pk, sk, version, updatedAt, data: JSON.parse(row.json), ...(expiresAt === undefined ? {} : { expiresAt }) };
}

function replacement(
  pk: string,
  sk: string,
  json: string,
  previous: Row | undefined,
  now: number,
  expiresAt?: number,
): Row {
  // Cosmos TTL is a signed 32-bit duration from the server's last modification.
  // Round up and allow a second for its lower-resolution timestamp.
  const seconds = Math.max(1, Math.ceil(((expiresAt ?? now) - now) / 1000) + 1);
  return {
    pk,
    sk,
    id: itemId(sk),
    json,
    version: (previous?.version ?? 0) + 1,
    updatedAt: now,
    ...(expiresAt === undefined ? {} : { expiresAt, ttl: seconds <= 2147483647 ? seconds : -1 }),
  };
}

export function buildQuery(pk: string, options: QueryOptions, now: number): SqlQuerySpec {
  const clauses = ["c.pk = @pk", "(NOT IS_DEFINED(c.expiresAt) OR c.expiresAt > @now)"];
  const parameters: NonNullable<SqlQuerySpec["parameters"]> = [
    { name: "@pk", value: pk },
    { name: "@now", value: now },
    { name: "@count", value: clampLimit(options.limit) + 1 },
  ];
  function bound(op: string, name: string, value: string) {
    clauses.push(`c.sk ${op} ${name}`);
    parameters.push({ name, value });
  }
  if (options.prefix) {
    bound(">=", "@prefix", options.prefix);
    bound("<", "@end", options.prefix + "\x7f");
  }
  if (options.from !== undefined) bound(">=", "@fromKey", options.from);
  if (options.to !== undefined) bound("<", "@toKey", options.to);
  if (options.cursor) bound(options.reverse ? "<" : ">", "@after", decodeCursor(options.cursor));
  return {
    query: `SELECT TOP @count * FROM c WHERE ${clauses.join(" AND ")} ORDER BY c.sk ${options.reverse ? "DESC" : "ASC"}`,
    parameters,
  };
}

export class CosmosDocumentStore implements DocumentStore {
  private readonly client: CosmosClient;
  private readonly now: () => number;
  private readonly options: CosmosOptions;
  private initialized?: Promise<Container>;

  constructor(options: CosmosOptions) {
    this.options = options;
    this.now = options.now ?? Date.now;
    this.client = new CosmosClient({
      endpoint: options.endpoint,
      consistencyLevel: "Strong",
      ...(options.key ? { key: options.key } : { aadCredentials: options.credential ?? new DefaultAzureCredential() }),
    });
  }

  private async container() {
    const db = this.client.database(this.options.databaseId);
    if (!this.options.createIfMissing) return db.container(this.options.containerId);
    this.initialized ??= (async () => {
      await this.client.databases.createIfNotExists({ id: db.id });
      const { container } = await db.containers.createIfNotExists({
        id: this.options.containerId,
        partitionKey: { paths: ["/pk"], version: 2 },
        defaultTtl: -1,
        indexingPolicy: {
          indexingMode: "consistent",
          includedPaths: [{ path: "/*" }],
          excludedPaths: [{ path: "/json/?" }],
        },
      });
      return container;
    })().catch((error) => {
      this.initialized = undefined;
      throw error;
    });
    return this.initialized;
  }

  private async read(container: Container, pk: string, sk: string) {
    try {
      return (await container.item(itemId(sk), pk).read<Row>()).resource;
    } catch (error) {
      if (status(error) !== 404) throw error;
    }
  }

  async get<T>(pk: string, sk: string) {
    assertKey(pk);
    assertKey(sk);
    return azure("read the document", async () => {
      const row = live(await this.read(await this.container(), pk, sk), this.now());
      return row ? doc<T>(row) : null;
    });
  }

  async put<T>(pk: string, sk: string, data: T, options: PutOptions = {}) {
    assertKey(pk);
    assertKey(sk);
    const json = encodeData(data);
    return azure("write the document", async () => {
      const container = await this.container();
      for (;;) {
        const raw = await this.read(container, pk, sk);
        const now = this.now();
        const current = live(raw, now);
        check(current, options.condition);
        const row = replacement(pk, sk, json, current, now, options.expiresAt);
        try {
          if (raw)
            await container
              .item(row.id, pk)
              .replace(row, { accessCondition: { type: "IfMatch", condition: raw._etag } });
          else await container.items.create(row);
          return doc<T>(row);
        } catch (error) {
          const code = status(error);
          if (options.condition !== undefined && (code === 409 || code === 412)) throw new ConditionFailedError();
          // A physical TTL deletion may race a replace. Read again before choosing create or replace.
          if (!(raw && code === 404) && code !== 409 && code !== 412 && code !== 449) throw error;
        }
      }
    });
  }

  async delete(pk: string, sk: string, options: DeleteOptions = {}) {
    assertKey(pk);
    assertKey(sk);
    return azure("delete the document", async () => {
      const container = await this.container();
      for (;;) {
        const raw = await this.read(container, pk, sk);
        const row = live(raw, this.now());
        check(row, options.condition);
        if (!row || !raw) return false;
        try {
          await container.item(raw.id, pk).delete({ accessCondition: { type: "IfMatch", condition: raw._etag } });
          return true;
        } catch (error) {
          const code = status(error);
          if (options.condition !== undefined && (code === 404 || code === 412)) throw new ConditionFailedError();
          if (code !== 404 && code !== 412 && code !== 449) throw error;
        }
      }
    });
  }

  async query<T>(pk: string, options: QueryOptions = {}) {
    assertKey(pk);
    const limit = clampLimit(options.limit);
    const spec = buildQuery(pk, options, this.now());
    return azure("query the partition", async () => {
      const { resources } = await (await this.container()).items.query<Row>(spec, { partitionKey: pk }).fetchAll();
      const items = resources.slice(0, limit).map(doc<T>);
      return resources.length > limit ? { items, cursor: encodeCursor(items[limit - 1]!.sk) } : { items };
    });
  }

  async transact(pk: string, ops: TransactOp[]) {
    assertKey(pk);
    assertTransact(ops);
    const payload = ops.map((op) => (op.type === "put" ? encodeData(op.data) : ""));
    await azure("apply the document transaction", async () => {
      const container = await this.container();
      // Retry only when the op that lost a race had no condition of its own.
      for (let attempt = 0; attempt < 10; attempt++) {
        const rows = await Promise.all(ops.map((op) => this.read(container, pk, op.sk)));
        const now = this.now();
        const batch: OperationInput[] = [];
        const owners: number[] = [];
        const add = (owner: number, ...operations: OperationInput[]) => {
          batch.push(...operations);
          owners.push(...operations.map(() => owner));
        };
        for (const [i, op] of ops.entries()) {
          const raw = rows[i];
          const current = live(raw, now);
          check(current, op.condition);
          const id = itemId(op.sk);
          if (op.type === "put") {
            const resourceBody = replacement(pk, op.sk, payload[i]!, current, now, op.expiresAt);
            add(i, raw
              ? { operationType: "Replace", id, ifMatch: raw._etag, resourceBody }
              : { operationType: "Create", resourceBody });
          } else if (!raw) {
            // Create proves absence at commit. Deleting in the same batch leaves no visible marker.
            add(i, { operationType: "Create", resourceBody: { pk, id } }, { operationType: "Delete", id });
          } else if (op.type === "delete" || !current) {
            const guardedDelete = { operationType: "Delete" as const, id, ifMatch: raw._etag };
            add(i, guardedDelete);
          } else {
            add(i, { operationType: "Replace", id, ifMatch: raw._etag, resourceBody: { ...raw } });
          }
        }
        let code: number | undefined;
        let owner: number | undefined;
        try {
          const reply = await container.items.batch(batch, pk);
          const results = reply.result ?? [];
          let index = results.findIndex((result) => result.statusCode >= 400 && result.statusCode !== 424);
          if (index < 0) index = results.findIndex((result) => result.statusCode >= 400);
          code = index >= 0 ? results[index]!.statusCode : reply.code;
          owner = index >= 0 ? owners[index] : undefined;
          if (code && code < 400) return;
        } catch (error) {
          code = status(error);
        }
        if (![404, 409, 412, 424, 449].includes(code ?? 0)) throw { code };
        if (code !== 449 && (owner === undefined || ops[owner]!.condition !== undefined)) throw new ConditionFailedError();
      }
      throw new StorageError("conflict", "The documents changed repeatedly during the transaction.");
    });
  }

  async ping() {
    const pk = "ping#" + randomUUID();
    await this.put(pk, "probe", {}, { condition: "absent", expiresAt: this.now() + 60_000 });
    await this.delete(pk, "probe");
  }

  async close() {
    this.client.dispose();
  }
}
