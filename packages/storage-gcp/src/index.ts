import { type StoragePlugin } from "@botyard/core";
import { FirestoreDocumentStore } from "./firestore.ts";
import { GcsObjectStore } from "./gcs.ts";
export { FirestoreDocumentStore, GcsObjectStore };

const common = [
  { name: "GOOGLE_CLOUD_PROJECT", required: false, description: "Project ID, otherwise discovered through ADC." },
  {
    name: "GOOGLE_APPLICATION_CREDENTIALS",
    required: false,
    secret: true,
    description: "Optional ADC credential file path. Workload identity is supported.",
  },
];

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
  env: {
    firestore: [...common, {
      name: "BOTYARD_FIRESTORE_COLLECTION",
      required: false,
      description: "Root collection. Defaults to botyard.",
    }, {
      name: "BOTYARD_FIRESTORE_DATABASE",
      required: false,
      description: "Firestore database ID. Defaults to (default).",
    }, { name: "FIRESTORE_EMULATOR_HOST", required: false, description: "Firestore emulator host and port." }],
    gcs: [...common, { name: "BOTYARD_GCS_BUCKET", required: true, description: "Cloud Storage bucket name." }, {
      name: "BOTYARD_GCS_PREFIX",
      required: false,
      description: "Object namespace within the bucket.",
    }, {
      name: "STORAGE_EMULATOR_HOST",
      required: false,
      description: "Cloud Storage emulator origin including the scheme.",
    }],
  },
} satisfies StoragePlugin;
