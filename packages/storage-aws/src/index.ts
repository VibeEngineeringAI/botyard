import { StorageError, type StoragePlugin } from "@botyard/core";
import { DynamoDocumentStore } from "./dynamodb.ts";
import { S3ObjectStore } from "./s3.ts";

export { DynamoDocumentStore, S3ObjectStore };

function required(env: Record<string, string | undefined>, name: string) {
  if (!env[name]) throw new StorageError("configuration", `Set ${name} before starting this driver.`);
  return env[name];
}

const variable = (name: string, description: string, required = false, secret = false) => ({ name, description, required, secret });
const shared = [
  variable("AWS_REGION", "AWS region. The SDK can also resolve the region from a profile."),
  variable("AWS_PROFILE", "Named AWS profile for the default credential chain."),
  variable("AWS_ACCESS_KEY_ID", "Access key ID for environment credentials.", false, true),
  variable("AWS_SECRET_ACCESS_KEY", "Secret key for environment credentials.", false, true),
  variable("AWS_SESSION_TOKEN", "Session token for temporary environment credentials.", false, true),
];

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
  env: {
    dynamodb: [
      variable("BOTYARD_DYNAMODB_TABLE", "Document table name.", true),
      variable("BOTYARD_DYNAMODB_CREATE_TABLE", "Set to 1 to provision the table and configure TTL."),
      variable("BOTYARD_DYNAMODB_ENDPOINT", "DynamoDB endpoint override."), ...shared,
    ],
    s3: [
      variable("BOTYARD_S3_BUCKET", "Object bucket name.", true),
      variable("BOTYARD_S3_PREFIX", "Directory prefix within the bucket."),
      variable("BOTYARD_S3_ENDPOINT", "S3 endpoint override."),
      variable("BOTYARD_S3_FORCE_PATH_STYLE", "Set to 1 for path-style bucket addressing."),
      variable("BOTYARD_S3_CREATE_BUCKET", "Set to 1 to create the bucket if it does not exist."), ...shared,
    ],
  },
} satisfies StoragePlugin;
