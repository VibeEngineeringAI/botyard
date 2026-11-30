import { StorageError, type StoragePlugin } from "@botyard/core";
import { DynamoDocumentStore } from "./dynamodb.ts";
import { S3ObjectStore } from "./s3.ts";
import { env as driverEnv } from "./drivers.ts";

export { DynamoDocumentStore, S3ObjectStore };

function required(env: Record<string, string | undefined>, name: string) {
  if (!env[name]) throw new StorageError("configuration", `Set ${name} before starting this driver.`);
  return env[name];
}

export default {
  documentStores: {
    dynamodb: async env => new DynamoDocumentStore({
      tableName: required(env, "BOTYARD_DYNAMODB_TABLE"), region: env.AWS_REGION,
      endpoint: env.BOTYARD_DYNAMODB_ENDPOINT, createTable: env.BOTYARD_DYNAMODB_CREATE_TABLE === "1",
    }),
  },
  objectStores: {
    s3: async env => new S3ObjectStore({
      bucket: required(env, "BOTYARD_S3_BUCKET"), region: env.AWS_REGION, prefix: env.BOTYARD_S3_PREFIX,
      endpoint: env.BOTYARD_S3_ENDPOINT, forcePathStyle: env.BOTYARD_S3_FORCE_PATH_STYLE === "1",
      createBucket: env.BOTYARD_S3_CREATE_BUCKET === "1",
    }),
  },
  env: driverEnv,
} satisfies StoragePlugin;
