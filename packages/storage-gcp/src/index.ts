import { type StoragePlugin } from "@botyard/core";
import { FirestoreDocumentStore } from "./firestore.ts";
import { GcsObjectStore } from "./gcs.ts";
import { env as driverEnv } from "./drivers.ts";
export { FirestoreDocumentStore, GcsObjectStore };

export default {
  documentStores: {
    firestore: async (env) =>
      new FirestoreDocumentStore({
        collection: env.BOTYARD_FIRESTORE_COLLECTION,
        settings: {
          ...(env.GOOGLE_CLOUD_PROJECT && { projectId: env.GOOGLE_CLOUD_PROJECT }),
          ...(env.BOTYARD_FIRESTORE_DATABASE && { databaseId: env.BOTYARD_FIRESTORE_DATABASE }),
          ...(env.GOOGLE_APPLICATION_CREDENTIALS && { keyFilename: env.GOOGLE_APPLICATION_CREDENTIALS }),
          ...(env.FIRESTORE_EMULATOR_HOST && { host: env.FIRESTORE_EMULATOR_HOST, ssl: false }),
        },
      }),
  },
  objectStores: {
    gcs: async (env) =>
      new GcsObjectStore({
        bucket: env.BOTYARD_GCS_BUCKET ?? "",
        prefix: env.BOTYARD_GCS_PREFIX,
        projectId: env.GOOGLE_CLOUD_PROJECT,
        apiEndpoint: env.STORAGE_EMULATOR_HOST,
        keyFilename: env.GOOGLE_APPLICATION_CREDENTIALS,
      }),
  },
  env: driverEnv,
} satisfies StoragePlugin;
