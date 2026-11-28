import type { StoragePlugin } from "@botyard/core";

// The environment variables each driver reads. Kept apart from index.ts, with no
// SDK imports, so the settings screen can list them without loading the SDK.
const common = [
  { name: "GOOGLE_CLOUD_PROJECT", required: false, description: "Project ID, otherwise discovered through ADC." },
  {
    name: "GOOGLE_APPLICATION_CREDENTIALS",
    required: false,
    secret: true,
    description: "Optional ADC credential file path. Workload identity is supported.",
  },
];

export const env = {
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
} satisfies StoragePlugin["env"];
