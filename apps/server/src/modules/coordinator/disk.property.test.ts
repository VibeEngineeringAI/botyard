// Model-based property test for computer disks: random sequences of writes, reads, stops, server
// restarts, moves between two servers, wiped data folders (Kubernetes emptyDir), object store
// outages and admin give-ups, against real SQLite and files. After every step it checks that no
// change was lost without being declared, and that a reachable latest disk is never refused.
//
// Depth: SIMTEST_RUNS / SIMTEST_STEPS; a failure prints SIMTEST_SEED=<n> to repeat it exactly.
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { ComputerSpec, CoordinatorError, keys, type DocumentStore } from "@botyard/core";
import { FsObjectStore, SqliteDocumentStore } from "@botyard/storage-local";
import { check, Faults, faultyObjectStore, replay, type Rng, type Spec } from "@botyard/simtest";
import { createApp, type BotyardApp } from "../../app.ts";
import { SERVICE_VIEWER } from "../../lib/auth.ts";
import { coordinatorModule } from "./index.ts";
import { MockProvider } from "./mock.ts";

type Host = "A" | "B";
type Command =
  | { op: "write" }
  | { op: "read" }
  | { op: "stop"; snapshot: boolean }
  | { op: "restart" }
  | { op: "switch" }
  | { op: "wipe" }
  | { op: "outage"; on: boolean }
  | { op: "ambiguous" }
  | { op: "snapshot" }
  | { op: "abandon"; stale: boolean };

/** Where the newest acknowledged write can be read back from. */
type Holder = Host | "store";

interface Model {
  /** Newest value a write acknowledged; undefined means the file was never written. */
  latest?: string;
  /** Places that hold `latest`. Empty means it was lost, and only an admin give-up may start an older copy. */
  holders: Set<Holder>;
  /** The value in the snapshot the record points at, as far as the model knows. */
  saved?: string;
  /** Whether the computer is running on the current server. */
  running: boolean;
  /** Generation named in the last refusal, for an admin give-up. */
  refused?: string;
  /** Every generation a refusal named, so a give-up can name an outdated one. */
  refusedBefore: string[];
  /** The value on each server's local disk as last seen there; null once its folder is wiped. */
  disk: Record<Host, string | undefined | null>;
  /** Values a save is known to have published. */
  savedValues: Set<string | undefined>;
  /**
   * The server started with an admin give-up of the latest disk. Its next start may use the saved
   * copy (or an empty disk when there is none) instead of the lost latest one.
   */
  givenUpOn?: Host;
  outage: boolean;
}

interface World {
  root: string;
  sqlite: string;
  objects: string;
  dataDirs: Record<Host, string>;
  wipes: number;
  current: Host;
  app?: BotyardApp;
  docs?: DocumentStore;
  faults: Faults;
  computerId?: string;
  counter: number;
  model: Model;
  log: string[];
  /** Planted regression for the self-check: stop(snapshot: true) skips the save. */
  mutate?: boolean;
}

function patch(world: World) {
  if (!world.mutate || !world.app) return;
  const coordinator = world.app.ctx.services.coordinator!;
  const stop = coordinator.stop.bind(coordinator);
  coordinator.stop = (id, options) => stop(id, { ...options, snapshot: false });
}

const holder = { holder: "property" };
const other = (h: Host): Host => (h === "A" ? "B" : "A");

async function up(world: World, env: Record<string, string> = {}) {
  const docs = new SqliteDocumentStore({ path: world.sqlite });
  const objects = faultyObjectStore(new FsObjectStore({ root: world.objects }), world.faults);
  world.app = await createApp({
    modules: [coordinatorModule(new MockProvider())], docs, objects, silent: true, testViewers: true, testDefaultViewer: SERVICE_VIEWER,
    config: { dataDir: world.dataDirs[world.current], hostId: world.current, documents: "sqlite", objects: "fs",
      secretKey: "test-secret-key-test-secret-key-0000", env: { BOTYARD_COMPUTERS: "mock", ...env } },
  });
  world.docs = docs;
  world.model.givenUpOn = undefined;
  patch(world);
}

/** Graceful shutdown of the current server. It saves a running computer unless the store is failing. */
async function down(world: World) {
  const app = world.app!;
  world.app = undefined;
  const saving = world.model.running;
  const ambiguous = world.faults.count("objects.put", "ambiguous");
  await app.close();
  const m = world.model;
  if (saving && !m.outage && world.faults.count("objects.put", "ambiguous") === ambiguous) {
    markSaved(m);
  }
  m.running = false;
}

function markSaved(m: Model) {
  m.holders.add("store");
  m.saved = m.latest;
  m.savedValues.add(m.latest);
}

/**
 * Checks what a fresh lease found on /data against the model, and that a local disk the start
 * replaced was kept aside when it held changes no save published.
 */
async function observe(world: World, value: string | undefined) {
  const m = world.model;
  const h = world.current;
  const before = m.disk[h];
  if (m.givenUpOn === h) {
    // The latest disk, if this server still has it, or else the saved copy (an empty disk when there is none).
    if (![m.latest, m.saved].includes(value)) throw new Error(`After a give-up, read ${value} on ${h}; the latest is ${m.latest} and the saved copy ${m.saved}`);
    m.latest = value;
    m.givenUpOn = undefined;
  } else if (value !== m.latest) {
    throw new Error(`Read ${value} on ${h}, but the newest acknowledged write is ${m.latest} (held by ${[...m.holders].join(", ") || "nobody"}) and no admin gave it up`);
  }
  if (before !== null && before !== undefined && before !== value && !m.savedValues.has(before)) {
    const folder = join(world.dataDirs[h], "computers", world.computerId!);
    const needle = JSON.stringify(Buffer.from(before).toString("base64"));
    let found = false;
    for (const name of await readdir(folder).catch(() => [] as string[])) {
      if ((await readFile(join(folder, name), "utf8").catch(() => "")).includes(needle)) found = true;
    }
    if (!found) throw new Error(`Starting on ${h} replaced a local disk holding unsaved ${before} without keeping it aside`);
  }
  m.disk[h] = value;
  // Any lease may change the disk, so the coordinator rightly treats the saved copy as stale from here on.
  m.holders = new Set([h]);
}

const service = (world: World) => world.app!.ctx.services.coordinator!;

async function record(world: World) {
  if (!world.computerId) return undefined;
  return (await world.docs!.get<{ state: string; diskWriter?: { generation: string }; lastSnapshot?: { key: string }; snapshotCurrent?: boolean; unsavedSince?: number }>(keys.workspace, keys.computer(world.computerId)))?.data;
}

/**
 * Leases the computer on the current server. A refusal is allowed only when the latest disk is
 * neither on this server nor in the store; anything else is a bug.
 */
async function lease(world: World) {
  const m = world.model;
  try {
    const handle = await service(world).acquire("a", holder);
    world.computerId = handle.computerId;
    m.running = true;
    m.refused = undefined;
    return handle;
  } catch (error) {
    if (!(error instanceof CoordinatorError) || error.code !== "not_running") throw error;
    const reachable = m.holders.has(world.current) || m.holders.has("store");
    if (m.givenUpOn === world.current) throw new Error(`Refused a start on ${world.current} after an admin gave its disk up: ${error.message}`);
    if (reachable) {
      throw new Error(`Refused a start on ${world.current} although the latest disk is on ${[...m.holders].join(", ")}: ${error.message}`);
    }
    m.refused = (await record(world))?.diskWriter?.generation;
    if (m.refused && !m.refusedBefore.includes(m.refused)) m.refusedBefore.push(m.refused);
    world.log.push(`refused on ${world.current}`);
    return undefined;
  }
}

async function readData(handle: { readFile(path: string): Promise<Uint8Array> }) {
  try {
    return Buffer.from(await handle.readFile("/data")).toString();
  } catch (error) {
    if (error instanceof Error && error.message === "The file does not exist.") return undefined;
    throw error;
  }
}

const spec: Spec<World, Command> = {
  async setup() {
    const root = await mkdtemp(join(tmpdir(), "botyard-disk-property-"));
    const world: World = {
      root, sqlite: join(root, "db.sqlite"), objects: join(root, "objects"),
      dataDirs: { A: join(root, "A-0"), B: join(root, "B-0") }, wipes: 0, current: "A",
      faults: new Faults(), counter: 0, log: [],
      model: { holders: new Set(), running: false, outage: false, refusedBefore: [], disk: { A: null, B: null }, savedValues: new Set() },
    };
    await up(world);
    await world.docs!.put(keys.workspace, keys.bot("a"), { id: "a", name: "a", computer: ComputerSpec.parse({}) });
    return world;
  },

  generate(world, rng: Rng) {
    const m = world.model;
    return rng.weighted<Command>([
      [5, { op: "write" }],
      [4, { op: "read" }],
      [world.computerId ? 3 : 0, { op: "stop", snapshot: rng.bool(0.6) }],
      [2, { op: "restart" }],
      [3, { op: "switch" }],
      [2, { op: "wipe" }],
      [2, { op: "outage", on: !m.outage }],
      [1, { op: "ambiguous" }],
      [m.running ? 2 : 0, { op: "snapshot" }],
      [m.refused ? 3 : 0, { op: "abandon", stale: false }],
      [m.refusedBefore.length > 1 ? 1 : 0, { op: "abandon", stale: true }],
    ]);
  },

  valid(world, command) {
    if (command.op === "stop") return world.computerId !== undefined;
    if (command.op === "snapshot") return world.model.running && world.computerId !== undefined;
    if (command.op === "abandon") return command.stale ? world.model.refusedBefore.length > 1 : world.model.refused !== undefined;
    return true;
  },

  async run(world, command) {
    const m = world.model;
    world.log.push(`${world.current}: ${JSON.stringify(command)}`);
    switch (command.op) {
      case "write": {
        const handle = await lease(world);
        if (!handle) return;
        await observe(world, await readData(handle));
        const value = `v${++world.counter}`;
        await handle.writeFile("/data", value);
        await handle.release();
        m.latest = value;
        m.disk[world.current] = value;
        return;
      }
      case "read": {
        const handle = await lease(world);
        if (!handle) return;
        const value = await readData(handle);
        await handle.release();
        await observe(world, value);
        return;
      }
      case "snapshot": {
        // A live save of the running guest.
        const ambiguousBefore = world.faults.count("objects.put", "ambiguous");
        try {
          await service(world).snapshot(world.computerId!);
        } catch (error) {
          if (m.outage || world.faults.count("objects.put", "ambiguous") > ambiguousBefore) return;
          throw error;
        }
        if (m.outage) throw new Error("A live snapshot succeeded during a store outage");
        // The guest keeps running and may write after it, so the coordinator rightly still counts the
        // disk as unsaved: the copy is saved, but the store does not become a holder of the latest disk.
        if (world.faults.count("objects.put", "ambiguous") === ambiguousBefore) {
          m.saved = m.latest;
          m.savedValues.add(m.latest);
        }
        return;
      }
      case "stop": {
        const ambiguousBefore = world.faults.count("objects.put", "ambiguous");
        try {
          await service(world).stop(world.computerId!, { force: true, snapshot: command.snapshot });
        } catch (error) {
          m.running = false;
          // A failed save must be reported as a coordinator error the API can turn into a 409.
          if (!(error instanceof CoordinatorError)) throw error;
          if (!command.snapshot) throw new Error(`A stop without a save failed: ${error.message}`);
          const reachable = m.holders.has(world.current) || m.holders.has("store");
          if (!m.outage && world.faults.count("objects.put", "ambiguous") === ambiguousBefore && reachable) {
            throw new Error(`A save on ${world.current} failed with the store healthy and the latest disk on ${[...m.holders].join(", ")}: ${error.message}`);
          }
          return;
        }
        m.running = false;
        if (command.snapshot) {
          // A save that reports success must have published the newest write.
          // During an outage that is only right when the saved copy was already current.
          if (m.outage) {
            if (!m.holders.has("store")) throw new Error("A stop with a save succeeded during a store outage, with the latest disk not saved");
            return;
          }
          if (world.faults.count("objects.put", "ambiguous") > ambiguousBefore) return;
          const r = await record(world);
          if (r?.state === "stopped" && !m.holders.has("store")) {
            if (!m.holders.has(world.current)) {
              throw new Error(`stop(snapshot) on ${world.current} reported success but its disk is not the latest (held by ${[...m.holders].join(", ") || "nobody"})`);
            }
            markSaved(m);
          }
        }
        return;
      }
      case "restart":
        await down(world);
        await up(world);
        return;
      case "switch":
        await down(world);
        world.current = other(world.current);
        await up(world);
        return;
      case "wipe": {
        // The server that is not running loses its data folder, as a pod on emptyDir does.
        const h = other(world.current);
        await rm(world.dataDirs[h], { recursive: true, force: true });
        world.dataDirs[h] = join(world.root, `${h}-${++world.wipes}`);
        m.holders.delete(h);
        m.disk[h] = null;
        return;
      }
      case "outage":
        m.outage = command.on;
        if (command.on) world.faults.inject("objects.put", "fail");
        else world.faults.clear("objects.put");
        return;
      case "ambiguous":
        if (!m.outage) world.faults.inject("objects.put", { mode: "ambiguous", times: 1 });
        return;
      case "abandon": {
        // A give-up names one generation; it only counts if that disk is still the latest. A stale one names an older disk.
        const named = command.stale ? m.refusedBefore[0] : m.refused;
        await down(world);
        await up(world, { BOTYARD_COMPUTER_ABANDON_DISK: `${world.computerId}:${named}` });
        if ((await record(world))?.diskWriter?.generation === named) m.givenUpOn = world.current;
        m.refused = undefined;
        return;
      }
    }
  },

  async invariant(world) {
    // The snapshot the record points at always exists: a failed or refused save never removes the last good copy.
    const r = await record(world);
    if (r?.lastSnapshot) {
      const listed = (await new FsObjectStore({ root: world.objects }).head(r.lastSnapshot.key));
      if (!listed) throw new Error(`The record points at snapshot ${r.lastSnapshot.key}, which is gone`);
    }
    const m = world.model;
    if (r && !m.holders.has("store") && m.latest !== undefined) {
      // The record must not call a disk saved that no save published, nor hide that a failure left it unsaved.
      if ((r.state === "stopped" || r.state === "failed") && r.snapshotCurrent && r.lastSnapshot) {
        throw new Error(`The record claims its saved copy is current, but ${m.latest} is only on ${[...m.holders].join(", ") || "nobody"}`);
      }
      if (r.state === "failed" && r.unsavedSince === undefined) {
        throw new Error(`The computer failed with ${m.latest} unsaved, but the record does not say so`);
      }
    }
  },

  async teardown(world) {
    world.faults.clear();
    world.faults.release();
    if (world.app) await world.app.close();
    await rm(world.root, { recursive: true, force: true });
  },

  show: (c) => JSON.stringify(c),
};

/** Same failure: same kind of message, ignoring ids, generations, values and host names. */
function sameFailure(a: unknown, b: unknown) {
  const kind = (e: unknown) => String(e instanceof Error ? e.message : e).split(/[:(]/)[0]!.replace(/\S*\d\S*/g, "#").replace(/\b[AB]\b/g, "H");
  return kind(a) === kind(b);
}

it("never loses an acknowledged disk write without an admin giving it up, and never refuses a reachable disk", async () => {
  await check(spec, { runs: 25, steps: 18, stepTimeoutMs: 15_000, sameFailure });
}, 300_000);

// Shrunk failures of planted regressions that need more steps than the default runs reach, pinned
// so every test run replays them. Each name says what it guards.
const pinned: Record<string, Command[]> = {
  "a live snapshot does not mark the disk saved, so later changes are kept aside": [{ op: "read" }, { op: "snapshot" }, { op: "write" },
    { op: "outage", on: true }, { op: "switch" }, { op: "write" }, { op: "abandon", stale: false }, { op: "read" }, { op: "switch" },
    { op: "read" }, { op: "abandon", stale: false }, { op: "read" }],
  "a start that replaces an unsaved local disk keeps it aside": [{ op: "read" }, { op: "switch" }, { op: "outage", on: true },
    { op: "write" }, { op: "switch" }, { op: "write" }, { op: "abandon", stale: false }, { op: "read" }, { op: "switch" },
    { op: "write" }, { op: "abandon", stale: false }, { op: "write" }],
  "a give-up naming an outdated generation gives nothing up": [{ op: "read" }, { op: "outage", on: true }, { op: "switch" },
    { op: "write" }, { op: "abandon", stale: false }, { op: "write" }, { op: "switch" }, { op: "read" }, { op: "abandon", stale: true },
    { op: "read" }],
};
for (const [name, commands] of Object.entries(pinned)) {
  it(`replays: ${name}`, async () => {
    // Every command must still apply, or the pin no longer tests what its name says.
    expect(await replay(spec, commands, { stepTimeoutMs: 15_000 })).toHaveLength(commands.length);
  }, 60_000);
}

it("fails when a planted regression makes a stop report a save it skipped", async () => {
  // Proves the property can fail: the coordinator's stop is patched to drop the save but still succeed.
  const broken: Spec<World, Command> = {
    ...spec,
    async setup(rng) {
      const world = await spec.setup(rng);
      world.mutate = true;
      patch(world);
      return world;
    },
  };
  await expect(check(broken, { runs: 40, steps: 18, stepTimeoutMs: 15_000, shrinkAttempts: 60, sameFailure })).rejects.toThrow(/Property failed/);
}, 300_000);
