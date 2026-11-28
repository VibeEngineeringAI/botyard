import { StorageError, type StoragePlugin } from "@botyard/core";
import { AzureBlobObjectStore } from "./blob.ts";
import { CosmosDocumentStore } from "./cosmos.ts";
import { env as driverEnv } from "./drivers.ts";
export { AzureBlobObjectStore, CosmosDocumentStore };

function required(value: string | undefined, name: string) {
  if (!value) throw new StorageError("invalid_config", `Set ${name} to configure Azure storage.`);
  return value;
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
  env: driverEnv,
} satisfies StoragePlugin;
