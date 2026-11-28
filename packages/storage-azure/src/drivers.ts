import type { StoragePlugin } from "@botyard/core";

// The environment variables each driver reads. Kept apart from index.ts, with no
// SDK imports, so the settings screen can list them without loading the SDK.
function field(name: string, description: string, required = false, secret = false) {
  return { name, description, required, secret };
}

export const env = {
  cosmos: [
    field("BOTYARD_COSMOS_ENDPOINT", "Cosmos DB for NoSQL account endpoint.", true),
    field("BOTYARD_COSMOS_KEY", "Account key. Omit for managed identity.", false, true),
    field("BOTYARD_COSMOS_DATABASE", "Database ID. Defaults to botyard."),
    field("BOTYARD_COSMOS_CONTAINER", "Container ID. Defaults to botyard."),
    field("BOTYARD_COSMOS_CREATE", "Set to 1 to provision a missing database and container."),
  ],
  "azure-blob": [
    field(
      "BOTYARD_AZURE_STORAGE_CONNECTION_STRING",
      "Storage connection string. Required unless an account URL is supplied.",
      false,
      true,
    ),
    field(
      "BOTYARD_AZURE_STORAGE_ACCOUNT_URL",
      "Blob service endpoint for managed identity. Required unless a connection string is supplied.",
    ),
    field("BOTYARD_AZURE_BLOB_CONTAINER", "Blob container name.", true),
    field("BOTYARD_AZURE_BLOB_PREFIX", "Literal prefix prepended to each object key."),
    field("BOTYARD_AZURE_BLOB_CREATE", "Set to 1 to create a missing blob container."),
  ],
} satisfies StoragePlugin["env"];
