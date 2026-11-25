import { StorageError, type StoragePlugin } from "@botyard/core";
import { AzureBlobObjectStore } from "./blob.ts";
import { CosmosDocumentStore } from "./cosmos.ts";
export { AzureBlobObjectStore, CosmosDocumentStore };

function required(value: string | undefined, name: string) {
  if (!value) throw new StorageError("invalid_config", `Set ${name} to configure Azure storage.`);
  return value;
}
function field(name: string, description: string, required = false, secret = false) {
  return { name, description, required, secret };
}
export default {
  documentStores: {
    cosmos: async (env) =>
      new CosmosDocumentStore({
        endpoint: required(env.BOTYARD_COSMOS_ENDPOINT, "BOTYARD_COSMOS_ENDPOINT"),
        key: env.BOTYARD_COSMOS_KEY,
        databaseId: env.BOTYARD_COSMOS_DATABASE || "botyard",
        containerId: env.BOTYARD_COSMOS_CONTAINER || "botyard",
        createIfMissing: env.BOTYARD_COSMOS_CREATE === "1",
      }),
  },
  objectStores: {
    "azure-blob": async (env) =>
      new AzureBlobObjectStore({
        container: required(env.BOTYARD_AZURE_BLOB_CONTAINER, "BOTYARD_AZURE_BLOB_CONTAINER"),
        prefix: env.BOTYARD_AZURE_BLOB_PREFIX,
        createIfMissing: env.BOTYARD_AZURE_BLOB_CREATE === "1",
        ...(env.BOTYARD_AZURE_STORAGE_CONNECTION_STRING
          ? { connectionString: env.BOTYARD_AZURE_STORAGE_CONNECTION_STRING }
          : {
              accountUrl: required(
                env.BOTYARD_AZURE_STORAGE_ACCOUNT_URL,
                "BOTYARD_AZURE_STORAGE_ACCOUNT_URL or BOTYARD_AZURE_STORAGE_CONNECTION_STRING",
              ),
            }),
      }),
  },
  env: {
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
  },
} satisfies StoragePlugin;
