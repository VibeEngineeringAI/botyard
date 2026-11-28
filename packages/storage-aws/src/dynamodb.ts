import { setTimeout as sleep } from "node:timers/promises";
import {
  CreateTableCommand, DeleteItemCommand, DescribeTableCommand, DescribeTimeToLiveCommand,
  DynamoDBClient, GetItemCommand, QueryCommand, TransactWriteItemsCommand,
  UpdateItemCommand, UpdateTimeToLiveCommand, waitUntilTableExists,
  type AttributeValue, type DynamoDBClientConfig, type TransactWriteItem, type Update,
} from "@aws-sdk/client-dynamodb";
import {
  assertKey, assertTransact, clampLimit, ConditionFailedError, decodeCursor, encodeCursor, encodeData,
  StorageError, type Condition, type DeleteOptions, type Doc, type DocumentStore, type PutOptions,
  type QueryOptions, type QueryResult, type TransactOp,
} from "@botyard/core";
import { aws, failure, initializeOnce } from "./aws.ts";

type Item = Record<string, AttributeValue>;
type Options = Pick<DynamoDBClientConfig, "region" | "endpoint" | "credentials"> & {
  tableName: string;
  client?: DynamoDBClient;
  now?: () => number;
  createTable?: boolean;
};
const num = (value: number) => ({ N: String(value) });
const key = (pk: string, sk: string) => ({ pk: { S: pk }, sk: { S: sk } });
const unexpired = "(attribute_not_exists(expiresAt) OR expiresAt > :now)";

function live(item: Item | undefined, now: number): item is Item {
  return !!item && (!item.expiresAt || Number(item.expiresAt.N) > now);
}

function document<T>(item: Item): Doc<T> {
  return {
    pk: item.pk!.S!, sk: item.sk!.S!, version: Number(item.version!.N),
    updatedAt: Number(item.updatedAt!.N), data: JSON.parse(item.data!.S!),
    ...(item.expiresAt && { expiresAt: Number(item.expiresAt.N) }),
  };
}

export function guard(condition: Condition | undefined, now: number): Pick<Update,
  "ConditionExpression" | "ExpressionAttributeValues" | "ExpressionAttributeNames"> {
  if (!condition) return {};
  const values: Item = { ":now": num(now) };
  let expression = `attribute_exists(pk) AND ${unexpired}`;
  if (condition === "absent") expression = "attribute_not_exists(pk) OR expiresAt <= :now";
  if (typeof condition === "object") {
    expression += " AND #v = :version";
    values[":version"] = num(condition.version);
  }
  return {
    ConditionExpression: expression, ExpressionAttributeValues: values,
    ...(typeof condition === "object" && { ExpressionAttributeNames: { "#v": "version" } }),
  };
}

// DynamoDB cannot branch inside an update. The condition selects an atomic
// reset or increment and protects that choice against concurrent writes and TTL.
function update(table: string, pk: string, sk: string, json: string, expiresAt: number | undefined,
  condition: Condition | undefined, now: number): Update {
  const check = guard(condition, now);
  const values: Item = { ...check.ExpressionAttributeValues, ":data": { S: json }, ":one": num(1) };
  let version = condition === "absent" ? ":one" : "#v + :one";
  if (!condition) {
    // The common path handles new keys and all live versions in one request.
    // An expired physical row needs the guarded reset path instead.
    values[":zero"] = num(0);
    values[":now"] = num(now);
    version = "if_not_exists(#v, :zero) + :one";
  }
  let expression = `SET #data = :data, updatedAt = :now, #v = ${version}`;
  if (expiresAt === undefined) expression += " REMOVE expiresAt, #ttl";
  else {
    expression += ", expiresAt = :expires, #ttl = :ttl";
    values[":expires"] = num(expiresAt);
    values[":ttl"] = num(Math.ceil(expiresAt / 1000));
  }
  return {
    TableName: table, Key: key(pk, sk), ConditionExpression: check.ConditionExpression ?? unexpired,
    UpdateExpression: expression, ExpressionAttributeValues: values,
    ExpressionAttributeNames: { "#data": "data", "#v": "version", "#ttl": "ttl" },
  };
}

const retryable = new Set(["TransactionConflict", "TransactionConflictException", "ProvisionedThroughputExceeded",
  "ProvisionedThroughputExceededException", "ThrottlingError", "ThrottlingException"]);

export class DynamoDocumentStore implements DocumentStore {
  private readonly client: DynamoDBClient;
  private readonly table: string;
  private readonly now: () => number;
  private readonly owned: boolean;
  private readonly ready: () => Promise<void>;

  constructor(options: Options) {
    this.client = options.client ?? new DynamoDBClient(options);
    this.owned = !options.client;
    this.table = options.tableName;
    this.now = options.now ?? Date.now;
    this.ready = initializeOnce(async () => {
      if (options.createTable) await aws("prepare the DynamoDB table", () => this.prepare());
    });
  }

  private async prepare() {
    const TableName = this.table;
    try {
      await this.client.send(new DescribeTableCommand({ TableName }));
    } catch (error) {
      if (failure(error).name !== "ResourceNotFoundException") throw error;
      try {
        await this.client.send(new CreateTableCommand({
          TableName, BillingMode: "PAY_PER_REQUEST",
          AttributeDefinitions: ["pk", "sk"].map(AttributeName => ({ AttributeName, AttributeType: "S" })),
          KeySchema: [{ AttributeName: "pk", KeyType: "HASH" }, { AttributeName: "sk", KeyType: "RANGE" }],
        }));
      } catch (race) {
        if (failure(race).name !== "ResourceInUseException") throw race;
      }
    }
    await waitUntilTableExists({ client: this.client, maxWaitTime: 180, minDelay: 1, maxDelay: 5 }, { TableName });
    const describeTtl = async () => (await this.client.send(new DescribeTimeToLiveCommand({ TableName }))).TimeToLiveDescription;
    const enabled = (ttl: Awaited<ReturnType<typeof describeTtl>>) =>
      ttl?.AttributeName === "ttl" && ["ENABLING", "ENABLED"].includes(ttl.TimeToLiveStatus ?? "");
    if (enabled(await describeTtl())) return;
    try {
      await this.client.send(new UpdateTimeToLiveCommand({ TableName, TimeToLiveSpecification: { Enabled: true, AttributeName: "ttl" } }));
    } catch (error) {
      if (!enabled(await describeTtl())) throw error;
    }
  }

  async get<T>(pk: string, sk: string): Promise<Doc<T> | null> {
    assertKey(pk, "pk");
    assertKey(sk, "sk");
    await this.ready();
    const { Item } = await aws("read the DynamoDB document", () => this.client.send(new GetItemCommand({
      TableName: this.table, Key: key(pk, sk), ConsistentRead: true,
    })));
    return live(Item, this.now()) ? document<T>(Item) : null;
  }

  async put<T>(pk: string, sk: string, data: T, options: PutOptions = {}): Promise<Doc<T>> {
    assertKey(pk, "pk");
    assertKey(sk, "sk");
    const json = encodeData(data);
    await this.ready();
    let condition = options.condition;
    return aws("write the DynamoDB document", async () => {
      for (let attempt = 0; attempt < 10; attempt++) {
        const input = update(this.table, pk, sk, json, options.expiresAt, condition, this.now());
        try {
          const result = await this.client.send(new UpdateItemCommand({ ...input, ReturnValues: "ALL_NEW" }));
          return document<T>(result.Attributes!);
        } catch (error) {
          if (options.condition || failure(error).name !== "ConditionalCheckFailedException") throw error;
          condition = condition === undefined ? "absent" : undefined;
        }
      }
      throw new StorageError("conflict", "The document changed repeatedly during the write.");
    });
  }

  async delete(pk: string, sk: string, options: DeleteOptions = {}) {
    assertKey(pk, "pk");
    assertKey(sk, "sk");
    await this.ready();
    const now = this.now();
    const { Attributes } = await aws("delete the DynamoDB document", () => this.client.send(new DeleteItemCommand({
      TableName: this.table, Key: key(pk, sk), ...guard(options.condition, now), ReturnValues: "ALL_OLD",
    })));
    return live(Attributes, now);
  }

  async query<T>(pk: string, options: QueryOptions = {}): Promise<QueryResult<T>> {
    assertKey(pk, "pk");
    const limit = clampLimit(options.limit);
    const after = options.cursor === undefined ? undefined : decodeCursor(options.cursor);
    if (after) assertKey(after, "cursor key");
    await this.ready();
    const values: Item = { ":pk": { S: pk }, ":now": num(this.now()) };
    let expression = "pk = :pk";
    // All stored sort keys are ASCII. DEL sorts beyond every allowed suffix.
    const lower = [options.prefix ?? "", options.from ?? ""].sort().at(-1)!;
    const prefixEnd = options.prefix ? options.prefix + "\x7f" : undefined;
    const upper = [options.to, prefixEnd].filter((s): s is string => s !== undefined).sort()[0];
    if (upper !== undefined && lower >= upper) return { items: [] };
    if (lower) values[":lo"] = { S: lower };
    if (upper) values[":hi"] = { S: upper };
    if (lower && upper) expression += " AND sk BETWEEN :lo AND :hi";
    else if (lower) expression += " AND sk >= :lo";
    else if (upper) expression += " AND sk < :hi";

    const items: Doc<T>[] = [];
    let start: Item | undefined = after ? key(pk, after) : undefined;
    let fetchLimit = limit + 1;
    do {
      const page = await aws("query the DynamoDB partition", () => this.client.send(new QueryCommand({
        TableName: this.table, KeyConditionExpression: expression, FilterExpression: unexpired,
        ExpressionAttributeValues: values, ConsistentRead: true, ScanIndexForward: !options.reverse,
        ExclusiveStartKey: start, Limit: fetchLimit,
      })));
      const rows = page.Items ?? [];
      for (const row of rows) {
        if (row.sk!.S === upper) continue; // BETWEEN includes its upper bound.
        if (items.length === limit) return { items, cursor: encodeCursor(items[limit - 1]!.sk) };
        items.push(document<T>(row));
      }
      // Limit counts rows before the expiry filter. When this page skipped expired rows,
      // more probably follow: ask for twice that many, up to 1000, so a run of n expired
      // rows costs about log2(1000) + n / 1000 requests instead of n / 16.
      const expired = (page.ScannedCount ?? rows.length) - rows.length;
      fetchLimit = Math.max(limit + 1 - items.length, Math.min(1000, 2 * expired));
      start = page.LastEvaluatedKey;
    } while (start && Object.keys(start).length);
    return { items };
  }

  async transact(pk: string, ops: TransactOp[]) {
    assertKey(pk, "pk");
    assertTransact(ops);
    const json = ops.map(op => op.type === "put" ? encodeData(op.data) : "");
    const branches = ops.map(op => op.condition);
    await this.ready();
    await aws("apply the DynamoDB transaction", async () => {
      for (let attempt = 0; attempt < 8; attempt++) {
        const now = this.now();
        const TransactItems = ops.map((op, i): TransactWriteItem => {
          if (op.type === "put") return { Update: update(this.table, pk, op.sk, json[i]!, op.expiresAt, branches[i], now) };
          const input = { TableName: this.table, Key: key(pk, op.sk), ...guard(op.condition, now) };
          return op.type === "check" ? { ConditionCheck: { ...input, ConditionExpression: input.ConditionExpression! } } : { Delete: input };
        });
        try {
          await this.client.send(new TransactWriteItemsCommand({ TransactItems }));
          return;
        } catch (error) {
          const { name, CancellationReasons } = failure(error);
          let retry = retryable.has(name ?? "");
          for (const [i, reason] of (CancellationReasons ?? []).entries()) {
            if (reason.Code === "ConditionalCheckFailed") {
              if (ops[i]?.type !== "put" || ops[i]?.condition) throw new ConditionFailedError();
              branches[i] = branches[i] === undefined ? "absent" : undefined;
              retry = true;
            } else if (retryable.has(reason.Code ?? "")) retry = true;
            else if (reason.Code && reason.Code !== "None") throw error;
          }
          if (!retry || attempt === 7) throw error;
          await sleep((1 + Math.random()) * 2 ** attempt * 5);
        }
      }
    });
  }

  async ping() {
    const sk = crypto.randomUUID();
    await this.put("health", sk, {}, { condition: "absent", expiresAt: this.now() + 60_000 });
    await this.delete("health", sk);
  }

  async close() { if (this.owned) this.client.destroy(); }
}
