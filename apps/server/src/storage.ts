import { MemoryDocumentStore, MemoryObjectStore, type DocumentStore, type ObjectStore, type StoragePlugin } from "@botyard/core";
import type { Config } from "./context.ts";

/**
 * Which package provides each driver. Packages are imported only when their
 * driver is selected, so a deployment installs just the cloud SDK it uses.
 */
export const DRIVERS = {
  documents: {
    memory: { package: null, label: "In memory (lost on restart)", cloud: "local" },
    sqlite: { package: "@botyard/storage-local", label: "SQLite file", cloud: "local" },
    dynamodb: { package: "@botyard/storage-aws", label: "AWS DynamoDB", cloud: "aws" },
    firestore: { package: "@botyard/storage-gcp", label: "Google Cloud Firestore", cloud: "gcp" },
    cosmos: { package: "@botyard/storage-azure", label: "Azure Cosmos DB", cloud: "azure" },
  },
  objects: {
    memory: { package: null, label: "In memory (lost on restart)", cloud: "local" },
    fs: { package: "@botyard/storage-local", label: "Local disk", cloud: "local" },
    s3: { package: "@botyard/storage-aws", label: "AWS S3", cloud: "aws" },
    gcs: { package: "@botyard/storage-gcp", label: "Google Cloud Storage", cloud: "gcp" },
    "azure-blob": { package: "@botyard/storage-azure", label: "Azure Blob Storage", cloud: "azure" },
  },
} as const satisfies Record<"documents" | "objects", Record<string, { package: string | null; label: string; cloud: "local" | "aws" | "gcp" | "azure" }>>;

export type DriverInfo = { package: string | null; label: string; cloud: "local" | "aws" | "gcp" | "azure" };

const loaded = new Map<string, Promise<StoragePlugin>>();

/** Loads a storage package by name. Rejects with a readable message when it is not installed. */
export function loadPlugin(packageName: string): Promise<StoragePlugin> {
  let plugin = loaded.get(packageName);
  if (!plugin) {
    plugin = import(packageName).then(
      (module: { default?: StoragePlugin }) => {
        if (!module.default) throw new Error(`${packageName} has no default export`);
        return module.default;
      },
      (error: unknown) => {
        loaded.delete(packageName);
        throw new Error(`Storage package ${packageName} could not be loaded: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
      },
    );
    loaded.set(packageName, plugin);
  }
  return plugin;
}

type DriverEnv = StoragePlugin["env"];
const driverEnvs = new Map<string, Promise<DriverEnv | undefined>>();

/**
 * The environment variables a storage package's drivers read, for the settings
 * screen. Uses the package's `./drivers` export when it has one, which carries no
 * SDK imports, so listing a cloud driver does not load that cloud's SDK. Packages
 * without it are loaded whole. Undefined when the package is not installed; that
 * answer is kept for the life of the process, like a loaded package.
 */
export function loadDriverEnv(packageName: string): Promise<DriverEnv | undefined> {
  let env = driverEnvs.get(packageName);
  if (!env) {
    const whole = () => loadPlugin(packageName).then((plugin) => plugin.env);
    env = import(`${packageName}/drivers`)
      .then((module: { env?: DriverEnv }) => module.env ?? whole(), whole)
      .catch(() => undefined);
    driverEnvs.set(packageName, env);
  }
  return env;
}

export async function openStorage(config: Config): Promise<{ docs: DocumentStore; objects: ObjectStore; plugins: Record<string, StoragePlugin> }> {
  const plugins: Record<string, StoragePlugin> = {};
  const env = { ...config.env, BOTYARD_DATA_DIR: config.dataDir };

  const documents = (DRIVERS.documents as Record<string, DriverInfo>)[config.documents];
  if (!documents) throw new Error(`Unknown BOTYARD_DOCUMENTS driver "${config.documents}". Use one of: ${Object.keys(DRIVERS.documents).join(", ")}`);
  const objects = (DRIVERS.objects as Record<string, DriverInfo>)[config.objects];
  if (!objects) throw new Error(`Unknown BOTYARD_OBJECTS driver "${config.objects}". Use one of: ${Object.keys(DRIVERS.objects).join(", ")}`);

  let docs: DocumentStore;
  if (documents.package === null) {
    docs = new MemoryDocumentStore();
  } else {
    const plugin = (plugins[documents.package] = await loadPlugin(documents.package));
    const factory = plugin.documentStores?.[config.documents];
    if (!factory) throw new Error(`${documents.package} does not provide the "${config.documents}" document driver`);
    docs = await factory(env);
  }

  let objectStore: ObjectStore;
  if (objects.package === null) {
    objectStore = new MemoryObjectStore();
  } else {
    const plugin = (plugins[objects.package] ??= await loadPlugin(objects.package));
    const factory = plugin.objectStores?.[config.objects];
    if (!factory) throw new Error(`${objects.package} does not provide the "${config.objects}" object driver`);
    objectStore = await factory(env);
  }

  return { docs, objects: objectStore, plugins };
}
