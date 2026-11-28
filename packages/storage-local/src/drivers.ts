import type { StoragePlugin } from "@botyard/core";

// The environment variables each driver reads. Kept apart from index.ts, with no
// SDK imports, so the settings screen can list them without loading the SDK.
const directory = [{ name: "BOTYARD_DATA_DIR", required: false, description: "Local storage directory. Defaults to .data." }];

export const env = { sqlite: directory, fs: directory } satisfies StoragePlugin["env"];
