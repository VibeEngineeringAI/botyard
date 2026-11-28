import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import type { StoragePlugin } from "@botyard/core";
import { SqliteDocumentStore } from "./sqlite.ts";
import { FsObjectStore, readFsObjectTrailer, type FsObjectTrailer } from "./fs.ts";

export { FsObjectStore, readFsObjectTrailer, SqliteDocumentStore, type FsObjectTrailer };

const directory = [{ name: "BOTYARD_DATA_DIR", required: false, description: "Local storage directory. Defaults to .data." }];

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
  env: { sqlite: directory, fs: directory },
} satisfies StoragePlugin;
