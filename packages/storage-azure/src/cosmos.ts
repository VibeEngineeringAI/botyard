import { setTimeout as delay } from "node:timers/promises";
import { randomUUID } from "node:crypto";
import { CosmosClient, type Container, type OperationInput, type PatchOperation, type SqlQuerySpec } from "@azure/cosmos";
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

function live<T extends { expiresAt?: number }>(row: T | undefined, now: number) {
  return row && (row.expiresAt === undefined || now < row.expiresAt) ? row : undefined;
}

function check(row: { version: number } | undefined, condition?: Condition) {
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
  previous: { version: number } | undefined,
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

function livePredicate(now: number, condition?: Condition) {
  const live = `(NOT IS_DEFINED(c.expiresAt) OR c.expiresAt > ${now})`;
  if (typeof condition !== "object") return `FROM c WHERE ${live}`;
  if (!Number.isSafeInteger(condition.version) || condition.version < 1) throw new ConditionFailedError();
  return `FROM c WHERE ${live} AND c.version = ${condition.version}`;
}

function guardLive(sk: string, condition: Condition, now: number): OperationInput {
  return { operationType: "Patch", id: itemId(sk), resourceBody: {
    condition: livePredicate(now, condition), operations: [{ op: "set", path: "/sk", value: sk }],
  } };
}

function writePatch(row: Row, predicate: string, reset: boolean) {
  const operations: PatchOperation[] = [
    { op: reset ? "set" : "incr", path: "/version", value: 1 },
    { op: "set", path: "/updatedAt", value: row.updatedAt },
    { op: "set", path: "/json", value: row.json },
    { op: "set", path: "/ttl", value: row.ttl ?? -1 },
    { op: "set", path: "/expiresAt", value: row.expiresAt ?? null },
  ];
  // Removing a missing path fails, so set it first when clearing a previous TTL.
  if (row.expiresAt === undefined) operations.push({ op: "remove", path: "/expiresAt" });
  return { condition: predicate, operations };
}

function backoff(attempt: number) {
  return delay(1 + Math.floor(Math.random() * Math.min(100, 5 * 2 ** attempt)));
}

async function queryPartition<T extends Record<string, unknown>>(container: Container, pk: string, spec: SqlQuerySpec, maxItemCount: number) {
  const options = { partitionKey: pk, maxItemCount };
  const iterator = container.items.query<T>(spec, options);
  // 4.10.2 prefetches a plan even for a partition-scoped gateway query. The
  // iterator only consumes its result if the gateway explicitly requires a plan.
  // Keep the workaround on this iterator and let the SDK plan that rare retry.
  const planRequired = new Error("The gateway requires a query plan.");
  Object.assign(iterator, { fetchQueryPlan: async () => planRequired });
  try {
    return (await iterator.fetchAll()).resources;
  } catch (error) {
    if (error !== planRequired) throw error;
    return (await container.items.query<T>(spec, options).fetchAll()).resources;
  }
}

async function submitBatch(container: Container, pk: string, operations: OperationInput[], includeReadBody = false) {
  try {
    const reply = await container.items.batch(operations, pk, includeReadBody ? {} : { contentResponseOnWriteEnabled: false });
    const results = reply.result ?? [];
    let failed = results.findIndex(op => op.statusCode >= 400 && op.statusCode !== 424);
    if (failed < 0) failed = results.findIndex(op => op.statusCode >= 400);
    return { code: results[failed]?.statusCode ?? reply.code ?? 500, failed, results };
  } catch (error) {
    const code = status(error);
    if (code === undefined) throw error;
    return { code, failed: -1, results: [] };
  }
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
      const item = container.item(itemId(sk), pk);
      const condition = options.condition;
      let action: "create" | "update" | "reclaim" = condition === "absent" ? "create" : "update";
      for (let attempt = 0; attempt < 8; attempt++) {
        const now = this.now();
        const row = replacement(pk, sk, json, undefined, now, options.expiresAt);
        try {
          if (action === "create") {
            await container.items.create(row);
          } else if (action === "update") {
            const result = await item.patch<Row>(writePatch(row, livePredicate(now, condition), false));
            return doc<T>(result.resource!);
          } else {
            // A physical row can outlive its application TTL. Reclaim it atomically.
            await item.patch(writePatch(row, `FROM c WHERE c.expiresAt <= ${now}`, true));
          }
          return doc<T>(row);
        } catch (error) {
          const code = status(error);
          if (code === 409 && action === "create") {
            action = condition === "absent" ? "reclaim" : "update";
          } else if ((code === 404 || code === 412) && action !== "create") {
            if (condition !== undefined && !(action === "reclaim" && code === 404)) throw new ConditionFailedError();
            if (code === 404) action = "create";
            else action = action === "update" ? "reclaim" : "update";
          } else if (code !== 449) {
            throw error;
          }
          if (attempt < 7 && (attempt > 0 || code === 449)) await backoff(attempt);
        }
      }
      throw new StorageError("conflict", "The document changed repeatedly during the write.");
    });
  }

  async delete(pk: string, sk: string, options: DeleteOptions = {}) {
    assertKey(pk);
    assertKey(sk);
    return azure("delete the document", async () => {
      const container = await this.container();
      const id = itemId(sk);
      for (let attempt = 0; attempt < 8; attempt++) {
        const now = this.now();
        const guard: OperationInput = options.condition
          ? guardLive(sk, options.condition, now)
          : { operationType: "Read", id };
        const { code, results } = await submitBatch(container, pk, [guard, { operationType: "Delete", id }], !options.condition);
        if (code < 300) {
          if (options.condition) return true;
          const previous = results[0]?.resourceBody;
          if (!previous) throw new StorageError("azure_error", "Azure omitted the deleted document.");
          return previous.expiresAt === undefined || Number(previous.expiresAt) > now;
        }
        if (code === 404 || code === 412) {
          if (options.condition) throw new ConditionFailedError();
          return false;
        }
        if (code !== 449) throw { code };
        if (attempt < 7) await backoff(attempt);
      }
      throw new StorageError("conflict", "The document changed repeatedly during deletion.");
    });
  }

  async query<T>(pk: string, options: QueryOptions = {}) {
    assertKey(pk);
    const limit = clampLimit(options.limit);
    const spec = buildQuery(pk, options, this.now());
    return azure("query the partition", async () => {
      const resources = await queryPartition<Row>(await this.container(), pk, spec, limit + 1);
      const items = resources.slice(0, limit).map(doc<T>);
      return resources.length > limit ? { items, cursor: encodeCursor(items[limit - 1]!.sk) } : { items };
    });
  }

  async transact(pk: string, ops: TransactOp[]) {
    assertKey(pk);
    assertTransact(ops);
    const only = ops[0]!;
    if (ops.length === 1 && only.type === "check") {
      return azure("check the document", async () => {
        const raw = await this.read(await this.container(), pk, only.sk);
        check(live(raw, this.now()), only.condition);
      });
    }
    const payload = ops.map((op) => (op.type === "put" ? encodeData(op.data) : ""));
    const parameters = ops.filter(op => !op.condition || op.condition === "absent")
      .map((op, i) => ({ name: `@sk${i}`, value: op.sk }));
    const snapshotQuery = {
      query: `SELECT c.sk, c.version, c.expiresAt, c._etag FROM c WHERE c.sk IN (${parameters.map(p => p.name).join(", ")})`,
      parameters,
    };
    await azure("apply the document transaction", async () => {
      const container = await this.container();
      for (let attempt = 0; attempt < 10; attempt++) {
        // Project just the fields needed to decide a write, even when a checked
        // document itself approaches the item-size limit.
        type Snapshot = Pick<Row, "sk" | "version" | "expiresAt"> & { _etag: string };
        const rows = parameters.length ? await queryPartition<Snapshot>(container, pk, snapshotQuery, parameters.length) : [];
        const byKey = new Map(rows.map(row => [row.sk, row]));
        const now = this.now();
        const batch: OperationInput[] = [];
        const owners: number[] = [];
        const add = (owner: number, ...operations: OperationInput[]) => {
          batch.push(...operations);
          owners.push(...operations.map(() => owner));
        };
        for (const [i, op] of ops.entries()) {
          const id = itemId(op.sk);
          if (op.condition && op.condition !== "absent") {
            if (op.type === "put") {
              const row = replacement(pk, op.sk, payload[i]!, undefined, now, op.expiresAt);
              add(i, { operationType: "Patch", id, resourceBody: writePatch(row, livePredicate(now, op.condition), false) });
            } else {
              add(i, guardLive(op.sk, op.condition, now));
              if (op.type === "delete") add(i, { operationType: "Delete", id });
            }
            continue;
          }
          const raw = byKey.get(op.sk);
          const current = live(raw, now);
          check(current, op.condition);
          if (op.type === "put") {
            const resourceBody = replacement(pk, op.sk, payload[i]!, current, now, op.expiresAt);
            add(i, raw
              ? { operationType: "Replace", id, ifMatch: raw._etag, resourceBody }
              : { operationType: "Create", resourceBody });
          } else if (!raw) {
            // Create proves absence at commit. Deleting in the same batch leaves no visible marker.
            add(i, { operationType: "Create", resourceBody: { pk, id } }, { operationType: "Delete", id });
          } else {
            const guardedDelete = { operationType: "Delete" as const, id, ifMatch: raw._etag };
            add(i, guardedDelete);
          }
        }
        // The SDK also escapes the two JavaScript line separators on the wire.
        const wire = JSON.stringify(batch).replaceAll("\u2028", "\\u2028").replaceAll("\u2029", "\\u2029");
        if (Buffer.byteLength(wire) > 2 * 1024 * 1024) throw new StorageError("too_large", "The Azure batch exceeds 2 MiB.");
        const { code, failed } = await submitBatch(container, pk, batch);
        if (code < 300) return;
        if (![404, 409, 412, 424, 449].includes(code)) throw { code };
        const owner = owners[failed];
        const condition = owner === undefined ? undefined : ops[owner]!.condition;
        if ((code === 404 || code === 412) && condition && condition !== "absent") throw new ConditionFailedError();
        if (attempt < 9) await backoff(attempt);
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
