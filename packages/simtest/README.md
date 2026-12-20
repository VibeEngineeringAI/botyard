# @botyard/simtest

Model-based property tests with fault injection, for code whose bugs show up only after a particular sequence of steps and failures: crashes, store outages, lost replies, servers taking over from each other.

A property runs random sequences of commands against a fresh world and checks an invariant after every step. When a run fails, the runner shrinks it to the shortest sequence that still fails the same way and prints the seed so you can repeat it exactly.

```ts
import { check, Faults, faultyObjectStore, type Spec } from "@botyard/simtest";

const spec: Spec<World, Command> = {
  setup: async (rng) => buildWorld(),          // fresh system + model, every run and shrink replay
  generate: (world, rng) => rng.weighted([...]), // next command from the current state
  valid: (world, c) => true,                   // replays skip commands no longer valid
  run: async (world, c) => { /* do it to the system AND the model; throw on a wrong answer */ },
  invariant: async (world) => { /* throw if a state must never happen */ },
  teardown: async (world) => { /* close and delete */ },
};
await check(spec, { runs: 25, steps: 18 });
```

## Faults

`faultyDocumentStore(inner, faults)` and `faultyObjectStore(inner, faults)` pass every call through a shared `Faults` switchboard (with no faults set they pass the storage conformance suite):

- `faults.inject("objects.put", "fail")`: the call throws and changes nothing.
- `"hang"`: never settles until `faults.release()`.
- `"ambiguous"`: the write lands, then the call throws (a lost reply).
- `{ mode, times, match }`: limit to a number of calls or to matching keys.
- `faults.pause(op)`: holds the next call until you `open()` it, to force one interleaving.
- `faults.calls` / `faults.count(op, outcome)`: what happened, in call order.

## Running

Default runs are small enough for every `pnpm test`. Go deeper before a release or in a nightly job:

| Variable | Effect |
| --- | --- |
| `SIMTEST_RUNS=2000` | number of random runs |
| `SIMTEST_STEPS=40` | commands per run |
| `SIMTEST_BASE_SEED=random` | explore new seeds instead of the fixed default |
| `SIMTEST_SEED=<n>` | repeat exactly the run a failure printed |

Pin a shrunk failure as a regression test with `replay(spec, commands)`. Do this for any bug that only the deeper runs find, so every quick run replays it (see the `pinned` sequences in the coordinator suite).

## Writing a good property

The model is the oracle, so a model that is wrong makes failures that are not real. When a property fails, first check whether the system's behaviour is actually allowed by the contract. Keep the model coarser than the system where the contract is coarse. For example, any lease may change a disk, so the model must not assume a lease that only read left the saved copy current. Then prove the property can fail: plant the regression it is meant to catch and check that it fails (see `apps/server/src/modules/coordinator/disk.property.test.ts`).

Not covered yet: deterministic scheduling of concurrent work (only `pause` gates), a simulated file system for power loss, and controlled time.
