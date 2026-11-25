import { describe, expect, it, vi } from "vitest";
import { ConditionFailedError, decodeCursor, encodeCursor } from "@botyard/core";
import { DynamoDBClient, type TransactWriteItemsCommand } from "@aws-sdk/client-dynamodb";
import { S3Client } from "@aws-sdk/client-s3";
import plugin, { DynamoDocumentStore, S3ObjectStore } from "./index.ts";
import { aws } from "./aws.ts";
import { guard } from "./dynamodb.ts";

describe("DynamoDB conditions", () => {
  it("checks expiry at the supplied millisecond in absent and version guards", () => {
    expect(guard("absent", 123)).toEqual({
      ConditionExpression: "attribute_not_exists(pk) OR expiresAt <= :now",
      ExpressionAttributeValues: { ":now": { N: "123" } },
    });
    expect(guard({ version: 7 }, 42)).toMatchObject({
      ConditionExpression: expect.stringContaining("expiresAt > :now"),
      ExpressionAttributeNames: { "#v": "version" },
      ExpressionAttributeValues: { ":version": { N: "7" }, ":now": { N: "42" } },
    });
  });

  it.each(["TransactionConflict", "ThrottlingError"])("retries a canceled transaction after %s", async Code => {
    const client = new DynamoDBClient({});
    const send = vi.fn().mockRejectedValueOnce({
      name: "TransactionCanceledException", CancellationReasons: [{ Code }],
    }).mockResolvedValueOnce({});
    vi.spyOn(client, "send").mockImplementation(send);
    const store = new DynamoDocumentStore({ tableName: "docs", client, now: () => 100 });
    await store.transact("p", [{ type: "put", sk: "a", data: {}, expiresAt: 1234 }]);
    expect(send).toHaveBeenCalledTimes(2);
    const command = send.mock.calls[1]![0] as TransactWriteItemsCommand;
    expect(command.input.TransactItems![0]!.Update!.ExpressionAttributeValues).toMatchObject({
      ":expires": { N: "1234" }, ":ttl": { N: "2" },
    });
    client.destroy();
  });

  it("maps failed transaction checks without retrying", async () => {
    const client = new DynamoDBClient({});
    const send = vi.spyOn(client, "send").mockRejectedValue({
      name: "TransactionCanceledException", CancellationReasons: [{ Code: "ConditionalCheckFailed" }],
    });
    const store = new DynamoDocumentStore({ tableName: "docs", client });
    await expect(store.transact("p", [{ type: "check", sk: "x", condition: "exists" }])).rejects.toBeInstanceOf(ConditionFailedError);
    expect(send).toHaveBeenCalledTimes(1);
    client.destroy();
  });
});

it("round-trips opaque S3 continuation tokens and rejects malformed cursors locally", async () => {
  const client = new S3Client({});
  const send = vi.fn().mockResolvedValue({ NextContinuationToken: "next+/=" });
  vi.spyOn(client, "send").mockImplementation(send);
  const store = new S3ObjectStore({ bucket: "objects", prefix: "root/", client });
  const page = await store.list("x", { cursor: encodeCursor("prior+/="), limit: 8 });
  expect(send.mock.calls[0]?.[0].input).toMatchObject({ Prefix: "root/x", ContinuationToken: "prior+/=", MaxKeys: 8 });
  expect(decodeCursor(page.cursor!)).toBe("next+/=");
  await expect(store.list("", { cursor: "!!!" })).rejects.toMatchObject({ code: "invalid_cursor" });
  expect(send).toHaveBeenCalledTimes(1);
  client.destroy();
});

it("maps HTTP preconditions and discards sensitive SDK messages", async () => {
  await expect(aws("write", () => Promise.reject({ $metadata: { httpStatusCode: 412 } }))).rejects.toBeInstanceOf(ConditionFailedError);
  await expect(aws("connect", () => Promise.reject(new Error("credential value")))).rejects.toMatchObject({
    code: "aws_error", message: "Could not connect.",
  });
});

it("requires the configured table or bucket", async () => {
  await expect(plugin.documentStores.dynamodb({})).rejects.toThrow("BOTYARD_DYNAMODB_TABLE");
  await expect(plugin.objectStores.s3({})).rejects.toThrow("BOTYARD_S3_BUCKET");
});
