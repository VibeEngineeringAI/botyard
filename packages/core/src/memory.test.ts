import { MemoryDocumentStore, MemoryObjectStore } from "./memory.ts";
import { describeDocumentStore, describeObjectStore } from "./testing/index.ts";

describeDocumentStore("memory", async ({ now }) => new MemoryDocumentStore({ now }));
describeObjectStore("memory", async ({ now }) => new MemoryObjectStore({ now }));
