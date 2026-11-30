import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import type { StoragePlugin } from "@botyard/core";
import { SqliteDocumentStore } from "./sqlite.ts";
import { FsObjectStore, readFsObjectTrailer, type FsObjectTrailer } from "./fs.ts";
import { env as driverEnv } from "./drivers.ts";

export { FsObjectStore, readFsObjectTrailer, SqliteDocumentStore, type FsObjectTrailer };

export default {
  documentStores: {
    sqlite: async (env) => {
      const dir = env.BOTYARD_DATA_DIR ?? ".data";
      await mkdir(dir, { recursive: true });
      return new SqliteDocumentStore({ path: join(dir, "botyard.sqlite") });
    },
  },
  objectStores: {
    fs: async (env) => new FsObjectStore({ root: join(env.BOTYARD_DATA_DIR ?? ".data", "objects") }),
  },
  env: driverEnv,
} satisfies StoragePlugin;
