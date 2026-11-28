import type { StoragePlugin } from "@botyard/core";

// The environment variables each driver reads. Kept apart from index.ts, with no
// SDK imports, so the settings screen can list them without loading the SDK.
const variable = (name: string, description: string, required = false, secret = false) => ({ name, description, required, secret });
const shared = [
  variable("AWS_REGION", "AWS region. The SDK can also resolve the region from a profile."),
  variable("AWS_PROFILE", "Named AWS profile for the default credential chain."),
  variable("AWS_ACCESS_KEY_ID", "Access key ID for environment credentials.", false, true),
  variable("AWS_SECRET_ACCESS_KEY", "Secret key for environment credentials.", false, true),
  variable("AWS_SESSION_TOKEN", "Session token for temporary environment credentials.", false, true),
];

export const env = {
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
} satisfies StoragePlugin["env"];
