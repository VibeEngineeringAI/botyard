import { cp, rm } from "node:fs/promises";
await rm("dist/web", { recursive: true, force: true });
await cp("../web/dist", "dist/web", { recursive: true });
