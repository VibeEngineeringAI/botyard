// Runs against a real S3-compatible store. With Docker:
//   echo '{"identities":[{"name":"t","credentials":[{"accessKey":"botyard-test","secretKey":"botyard-test-secret"}],"actions":["Admin","Read","Write","List"]}]}' > s3.json
//   docker run -d --name botyard-backups-seaweedfs -p 127.0.0.1:18347:8333 -v $PWD/s3.json:/etc/s3.json:ro \
//     chrislusf/seaweedfs:4.48 server -s3 -s3.config=/etc/s3.json
//   BOTYARD_TEST_BACKUP_S3=http://127.0.0.1:18347 pnpm --filter @botyard/server exec vitest run backups.emulator.test.ts
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ComputerSpec, keys, newId } from "@botyard/core";
import { expect, it } from "vitest";
import { createTestApp } from "../../app.ts";
import { listAll, updateBackupsFromEnv } from "./backups.ts";
import { coordinatorModule } from "./index.ts";
import { MockProvider } from "./mock.ts";

const endpoint = process.env.BOTYARD_TEST_BACKUP_S3;
const env = (bucket: string, secret = "botyard-test-secret") => ({
  BOTYARD_COMPUTER_BACKUP_S3_BUCKET: bucket, BOTYARD_COMPUTER_BACKUP_S3_ENDPOINT: endpoint,
  BOTYARD_COMPUTER_BACKUP_S3_FORCE_PATH_STYLE: "1", BOTYARD_COMPUTER_BACKUP_S3_CREATE_BUCKET: "1",
  BOTYARD_COMPUTER_BACKUP_S3_PREFIX: "botyard", BOTYARD_COMPUTER_BACKUP_DAYS: "7",
  BOTYARD_COMPUTER_BACKUP_S3_ACCESS_KEY_ID: "botyard-test", BOTYARD_COMPUTER_BACKUP_S3_SECRET_ACCESS_KEY: secret,
});

it.skipIf(!endpoint)("backs up, lists, restores and deletes computer disks in a real S3 bucket", async () => {
  const bucket = "botyard-backups-" + newId("t").slice(2).toLowerCase();
  const backups = (await updateBackupsFromEnv(env(bucket)))!;
  const mock = new MockProvider();
  const dataDir = await mkdtemp(join(tmpdir(), "botyard-backups-s3-"));
  const app = await createTestApp({ modules: [coordinatorModule(mock, backups)], config: { dataDir, env: { BOTYARD_COMPUTERS: "mock" } } });
  try {
    const service = app.ctx.services.coordinator!;
    await app.ctx.docs.put(keys.workspace, keys.bot("a"), { id: "a", name: "a", computer: ComputerSpec.parse({}) });
    let lease = await service.acquire("a", { holder: "test" });
    await lease.writeFile("/home/user/notes", "in the bucket");
    await lease.release();
    mock.imageVersion = 2;
    const { backup } = await service.update!(lease.computerId);
    expect((await listAll(backups.store, "update-backups/")).map(o => o.key)).toEqual([
      `update-backups/${lease.computerId}/${backup!.id}.img`, `update-backups/${lease.computerId}/${backup!.id}.json`,
    ]);
    expect(await service.backups!(lease.computerId)).toEqual({ configured: true, retentionDays: 7, items: [backup] });

    lease = await service.acquire("a", { holder: "test" });
    await lease.writeFile("/home/user/notes", "changed later");
    await lease.release();
    await service.stop(lease.computerId);
    await service.restoreBackup!(lease.computerId, backup!.id);
    const back = await service.acquire("a", { holder: "test" });
    expect(Buffer.from(await back.readFile("/home/user/notes")).toString()).toBe("in the bucket");
    await back.release();
    await service.stop(lease.computerId);
    await service.remove!(lease.computerId);
    expect(await listAll(backups.store, "update-backups/")).toEqual([]);

    // Wrong credentials: the update is refused before the computer is touched.
    const refused = (await updateBackupsFromEnv(env(bucket, "wrong-secret")))!;
    const other = new MockProvider();
    const second = await createTestApp({ modules: [coordinatorModule(other, refused)], config: { dataDir: join(dataDir, "second"), env: { BOTYARD_COMPUTERS: "mock" } } });
    try {
      const coordinator = second.ctx.services.coordinator!;
      await second.ctx.docs.put(keys.workspace, keys.bot("b"), { id: "b", name: "b", computer: ComputerSpec.parse({}) });
      const started = await coordinator.start("b");
      other.imageVersion = 2;
      await expect(coordinator.update!(started.id)).rejects.toMatchObject({ code: "backup_failed" });
      expect(await coordinator.get(started.id)).toMatchObject({ state: "idle", image: "mock-alpine:1" });
    } finally {
      await second.close();
      await refused.store.close();
    }
  } finally {
    await app.close();
    await backups.store.close();
    await rm(dataDir, { recursive: true, force: true });
  }
}, 60_000);
