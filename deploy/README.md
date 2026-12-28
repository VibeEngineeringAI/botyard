# Deploying Botyard to Kubernetes

A Helm chart in `deploy/helm/botyard` and two container images built from `deploy/docker`.

## What gets deployed

| Piece | What it is |
|---|---|
| `botyard-web` Deployment | nginx serving the web client. It also proxies `/api` and `/hooks` to the server, so the browser sees one origin and there is one Service to expose. |
| `botyard-server` Deployment | The slim production server on Node 26 (native TypeScript execution, no `tsx`/`vitest`/dev dependencies), one pod by default. Bot computers run inside this pod. |
| Data volume | A claim mounted at `/data`: the SQLite file, local files (computer snapshots among them), and the computers' disks. |
| Secret | The key that encrypts stored secrets, the first admin's password, and any storage or sign-in credentials. Kept on uninstall. |
| Ingress or HTTPRoute | Optional. Points at the web Service. |

Both pods run as a non-root user with a read-only root filesystem and every capability dropped. Neither uses the Kubernetes API.

## Images, decoupled guest rootfs, and roles

### Slim server image and decoupled guest image

`deploy/docker/server.Dockerfile` runs `node src/index.ts` directly via Node 26's native type-stripping with `--prod` dependencies only (omitting `tsx`, `esbuild`, `vitest`, `typescript`, `@types/*`, test files, and unused cloud SDKs unless opted in via `--build-arg INCLUDE_STORAGE_GCP=1` or `INCLUDE_STORAGE_AZURE=1`; AWS/S3 is included by default). It also ships `/app/scripts/migrate-objects-to-s3.ts` and `/app/scripts/backup-restore-drill.sh` so operators can run object-store migrations and backup drills directly inside a one-off pod using the production image (no `tsx` required). Use `--target test` when running CI VM tests (`vitest`).

The baked Alpine + Chromium guest rootfs (`/opt/unkernel`, ~2.15 GiB) is layered **before** app dependencies and source code so code-only server deploys reuse it from cache. To avoid rebuilding or re-uploading the guest image on every commit, publish it once as a versioned data image and pass it into server builds:

```sh
# 1. Publish the immutable guest rootfs whenever Alpine packages or unkernel change
deploy/build-images.sh --target guest <registry> alpine-v1

# 2. Reuse it on every server + web build (skips the Alpine/Chromium build stage completely)
deploy/build-images.sh --guest-image <registry>/botyard-guest:alpine-v1 <registry>
```

`deploy/build-images.sh` defaults `--platform` to `linux/amd64` (override with `--platform` or `BOTYARD_PLATFORM`), accepts `--alpine-apks <dir>` (or `ALPINE_APKS_DIR`) for offline APK archives, and warns (appending `-dirty` to auto-derived git tags) if the working tree has uncommitted changes.

### Separating the API and VM runners (`ROLE=api` and `ROLE=runner`)

By default, a single server pod handles both HTTP/SSE traffic and unkernel VM hosting. When you want to isolate untrusted VMs from API secrets or deploy API/web updates without stopping running computers, enable the dedicated runner StatefulSet (`runner.enabled: true`) with a shared object store (S3/SeaweedFS, GCS, or Azure Blob):

- **Single `ROLE=api` pod (`server.replicas: 1`):** Serves the HTTP API, auth, chat orchestration, SSE streams, and snapshot streaming proxy. A single API replica (with the `Recreate` strategy for a fixed `BOTYARD_HOST_ID`, required for SQLite and deterministic coordinator ownership) is the supported layout; `server.allowMultipleReplicas` exists only as an unsupported opt-in escape hatch for shared external databases (there is no cross-pod VM request routing).
- **Independent `ROLE=runner` StatefulSet (`runner.enabled: true`):** Hosts unkernel VM workers on per-pod local scratch/PVC storage (`/data/computers`). Runners do **not** hold S3/GCS/Azure credentials (nor API secrets such as `secret-key`, admin passwords, or OIDC client secrets); computer snapshots stream over authenticated HTTP (`BOTYARD_RUNNER_TOKEN`) through the API pod.
  - The runner StatefulSet uses the **`OnDelete`** update strategy, an independent **`image.runner.tag`** (falling back to `image.server.tag` / `Chart.AppVersion` when unset), a **runner-only ConfigMap checksum**, and **`runner.detachGraceSeconds: 300`** so running VMs remain alive while the API pod restarts and reattaches cleanly.

#### API-only deploy without interrupting running VMs

Pin `image.runner.tag` to the tag currently running on the runner pods when upgrading the API and web deployments. Because the runner StatefulSet uses `OnDelete`, a runner-only ConfigMap checksum, and `detachGraceSeconds: 300`, running VMs stay up during the brief API restart and reattach automatically:

```sh
helm upgrade botyard deploy/helm/botyard -n botyard --reset-then-reuse-values \
  --set image.server.tag=<new-api-tag> \
  --set image.web.tag=<new-web-tag> \
  --set image.runner.tag=<current-runner-tag>
```

When you later want to roll runner pods onto a new image, update `image.runner.tag` and replace runner pods one by one during a maintenance window.

> [!WARNING]
> **Runner pod shutdown does NOT snapshot VMs.** When a runner pod terminates (via `kubectl delete pod`, eviction, or `runner.updateStrategy.type: RollingUpdate`), its shutdown handler powers off running guests — and kills any that do not exit within the ~20 s poweroff timeout — **without** taking or uploading snapshots (runners hold no object-store credentials). Any unsaved disk writes since a computer's last snapshot stay only on the runner's local disk:
>
> - **Ephemeral runner storage (`runner.persistence.enabled: false` / `emptyDir`):** Unsaved local disk writes are **permanently lost** when the pod is deleted, and affected dirty computers will not auto-boot until an admin explicitly restores their last snapshot (`discardDirty`) or cold-boots them.
> - **Persistent runner storage (`runner.persistence.enabled: true` / PVC):** Local disks survive on the PVC, but computers are left marked dirty (`dirtyLocal`) until they boot on that runner again.
>
> **Required procedure before deleting or replacing a runner pod:** Whenever unsaved disk writes must survive, stop the runner's computers through the Botyard API first and verify their snapshots succeeded (`lastSnapshot` updated and `dirtyLocal` cleared) before deleting the pod (`kubectl -n botyard delete pod botyard-runner-0`). Keep `runner.updateStrategy.type: OnDelete` (the default) so `helm upgrade` never terminates runner pods before you have stopped and snapshotted their computers.

## Worker isolation: Landlock vs Shirudo

A bot's computer is an [unkernel](https://github.com/pithings/unkernel) VM: a Linux kernel compiled to WebAssembly that runs as an ordinary child process of the server. It needs no KVM, no privileged pod and no device access, so there is nothing for Kubernetes to schedule or for an operator to reconcile. The server's own coordinator handles boot, leases, idle shutdown, LRU eviction, and disk snapshots.

Two unprivileged C launchers are built into `/usr/local/libexec/` (see [deploy/shirudo/README.md](shirudo/README.md)):

- **Landlock LSM (`botyard-landlock-worker`, zero-host-setup confinement):** Requires no host installation or separate mount. Configure in Helm with `computers.landlock: off|required|best-effort` (sets `BOTYARD_LANDLOCK_WORKER` and `BOTYARD_LANDLOCK_MODE`; standalone Docker images default to `BOTYARD_LANDLOCK_WORKER=best-effort`, override with `BOTYARD_LANDLOCK_WORKER=required` or disable with `BOTYARD_LANDLOCK_WORKER=off`).
  - **Kernel requirement:** **Linux >= 6.2 (Landlock ABI >= 3)** is required for `required` mode because `LANDLOCK_ACCESS_FS_TRUNCATE` enforcement starts at ABI 3 (preventing truncation of existing sibling files in addition to `open()`/`write()`). In `best-effort` mode, kernels with ABI 1–2 enforce Landlock with a stderr warning that `LANDLOCK_ACCESS_FS_TRUNCATE` is unavailable, and kernels without Landlock continue with `PR_SET_NO_NEW_PRIVS=1` only.
  - **Filesystem confinement:** Applies `PR_SET_NO_NEW_PRIVS=1` and a Landlock ruleset granting read-only/exec access to runtime/app/guest-cache paths and read-write access strictly to the worker's own `BOTYARD_WORKER_DIRECTORY` (blocking sibling disks under `/data/computers/*`, `/data/*.sqlite`, and `/tmp`).
  - **Scope of `PR_SET_DUMPABLE=0` and namespaces:** `PR_SET_DUMPABLE=0` mitigates same-UID `ptrace(2)` and `/proc/<pid>/mem` inspection on a process (and note that Linux resets a process's dumpable flag across ordinary `execv(2)` of a readable non-setuid binary like `node`, so it protects the parent server process when set there rather than persisting through a launcher `execv`). Neither Landlock nor `PR_SET_DUMPABLE=0` provides a separate user or mount namespace — for full process, credential, and network isolation between the API and VM workers, enable the dedicated `runner` StatefulSet (`runner.enabled: true`).
- **Shirudo (`botyard-shirudo-worker`, optional hardened node guard):** Enrolls workers with a signed eBPF LSM disk guard on prepared Linux nodes with a separate data filesystem (`BOTYARD_SHIRUDO_DISK_GUARD=required`). Omit at build time with `--build-arg INCLUDE_SHIRUDO=0`.

What the single-pod design costs:

- **One server pod by default.** A request for a computer that lives in another pod is refused, not forwarded, so the chart refuses `server.replicas` above 1 unless `allowMultipleReplicas` is set with a shared store.
- **Computers share the pod's memory.** Budget about 300 MiB for the server, plus for each running computer about 190 MiB and as much of its own memory as it has used: a 512 MiB computer running Chromium takes 716 MiB of the pod, a 1024 MiB one 1.2 GiB. Four run at once by default, and the default limit of 6 GiB covers four of the largest (`computers.maxMemoryMiB`, 1024). A pod over its limit is killed, which stops the server and every computer in it.
- **A pod restart stops every running computer.** In single-pod mode, running computers are powered off and snapshotted on shutdown (best effort within `BOTYARD_SHUTDOWN_TIMEOUT_MS`; see [Computer disks across restarts](#computer-disks-across-restarts)). A computer whose save did not finish keeps its latest changes only on the data volume. (In split API/runner mode, runner pod shutdown powers off or kills guests **without** snapshotting them; see [API-only deploy without interrupting running VMs](#api-only-deploy-without-interrupting-running-vms) above.)
- **Computer disks share the data volume.** Each computer has a disk of its bot's size (2 GiB unless changed, at most `computers.maxDiskMiB`, 5120). It is a sparse file, so it takes what the bot has written, and with `storage.objects.driver: fs` its compressed snapshot is on the volume too (about half the data again for installed software, the same again for data that does not compress). Nothing caps the total: on the default 30 GiB volume, four bots that fill a 5 GiB disk fill the volume with their snapshots, and the SQLite file is on it. Size `persistence.size` for the disks you expect to fill, lower `computers.maxDiskMiB`, or put files on object storage. `persistence.size` counts when the claim is first made: raising it later needs a storage class that can expand volumes, and k3s's local-path neither can nor enforces the size (the volume is a folder on the node's disk, so there the node's free space is the real limit and a full volume is a full node). The server starts no computer while less than `computers.minFreeMiB` (1024) is free; where the volume is the node's own disk, set it to what the node must keep.

## Install

`pnpm botyard setup --target kubernetes` asks a few questions and writes `botyard-values.yaml` (no secrets, safe to commit) and `botyard-secret.yaml` (the encryption key, sign-in secret and model key), then prints the commands below filled in. It uses `auth.existingSecret`, so the result also works with Argo CD and Flux. You still build the images first (step 1). After installing, check it from inside the pod with `kubectl -n botyard exec deploy/botyard-server -- node src/cli.ts doctor`.

By hand:

1. **Build and push the images** to a registry your cluster can pull from:

   ```sh
   deploy/build-images.sh <registry>        # prints the image flags for Helm
   ```

2. **Install the chart.** `publicUrl` must be the exact address people will open; sign-in and cookies depend on it.

   ```sh
   helm upgrade --install botyard deploy/helm/botyard -n botyard --create-namespace \
     --set publicUrl=https://botyard.example.com \
     --set image.server.repository=<registry>/botyard-server --set image.server.tag=<tag> \
     --set image.web.repository=<registry>/botyard-web --set image.web.tag=<tag> \
     --set auth.adminEmail=you@example.com --set auth.adminPassword='<choose one>' \
     --set ingress.enabled=true --set ingress.className=<class> --set ingress.host=botyard.example.com
   ```

   `deploy/helm/values-k3s-tailscale.example.yaml` is a ready example for k3s with the Tailscale ingress controller.

3. **Check it:** `helm -n botyard test botyard`. The test pod fetches the web client, `/api/health` and the sign-in settings through the Service and fails on the first one that does not answer as expected; `kubectl -n botyard logs botyard-test` says which. It uses the web image and the chart's `imagePullSecrets`.

Without `auth.adminEmail` and `auth.adminPassword` the server prints a one-time setup code in its log, and the first visitor finishes setup in the browser.

To try it with no ingress: install with `publicUrl=http://localhost:8080` and run `kubectl -n botyard port-forward svc/botyard 8080:80`.

## Storage

The defaults (`sqlite` documents, `fs` files) keep everything on the data volume. That is the simplest setup, and it ties the server to the node that holds the volume when the storage class is node-local.

| Setting | Values | Notes |
|---|---|---|
| `storage.documents.driver` | `sqlite`, `dynamodb`, `firestore`, `cosmos`, `memory` | `sqlite` allows one server pod. |
| `storage.objects.driver` | `fs`, `s3`, `gcs`, `azure-blob`, `memory` | `s3` works with SeaweedFS and MinIO: set `endpoint` and `forcePathStyle: true`. |
| `serviceAccount.annotations` | | For cloud storage without static keys (IRSA, GKE or Azure workload identity). |
| `persistence.enabled` | `true` | Keep it `true`. With cloud documents and files the volume only holds computer disks, but those disks are the only copy of everything written since each computer's last successful save. `false` (an emptyDir) loses those changes whenever a save fails or is cut short; see below. |

Putting files on object storage is worth doing even with SQLite: computer snapshots then survive the loss of the node.

### SeaweedFS / S3 migration procedure (`scripts/migrate-objects-to-s3.ts`)

**Do not copy or `aws s3 sync` `/data/objects/` directly.** `FsObjectStore` appends a private metadata trailer (`payload + JSON info + 4-byte length`) to every file on disk: uploading raw files embeds that trailer into S3 object bodies and loses `contentType` and `metadata` (including `metadata.encoding` required to restore compressed snapshots). In addition, local disk stamps that predate SHA-256 checksums record only the `FsObjectStore` ETag (a UUID), which differs from S3 ETags and would otherwise cause the coordinator to overwrite newer local disks on first boot.

Instead, run `/app/scripts/migrate-objects-to-s3.ts` (shipped inside the production server image and runnable directly with `node` on Node 26 — no `tsx` needed) during a maintenance window:

1. **Scale to `0` (maintenance window):** Stop all writes before copying so running computers flush final snapshots cleanly and neither `/data/objects` nor `/data/botyard.sqlite` changes mid-run:

   ```sh
   kubectl -n botyard scale deployment/botyard-server --replicas=0
   ```

2. **Dry run with explicit `--host-id`:** Launch a one-off pod using the shipped server image with the data PVC mounted at `/data` and the target S3 environment variables (`BOTYARD_S3_BUCKET`, `AWS_REGION`, credentials, and for SeaweedFS/MinIO `BOTYARD_S3_ENDPOINT` + `BOTYARD_S3_FORCE_PATH_STYLE=1`). Pass `--host-id` matching the exact `BOTYARD_HOST_ID` the server runs with (the release fullname in single-pod Helm deploys, e.g. `botyard`) so any dirty local disks are verified and pinned to the right host:

   ```sh
   node /app/scripts/migrate-objects-to-s3.ts \
     --data-dir /data \
     --host-id botyard \
     --dry-run
   ```

3. **Run the live migration:** Remove `--dry-run` (pass `--skip-existing` when resuming an interrupted run). The script reads every payload through `FsObjectStore.get()` (stripping the metadata trailer), writes it via `ObjectStore.put()` with its original `contentType` and `metadata`, downloads and compares every object by SHA-256, and re-points clean local disk `.stamp` files to the target store while preserving any dirty local disks with `dirtyLocal` + `dirtyHostId`:

   ```sh
   node /app/scripts/migrate-objects-to-s3.ts \
     --data-dir /data \
     --host-id botyard
   ```

4. **Mandatory `--verify-only` cutover gate:** Before switching the chart to `s3`, run `--verify-only` and require exit status `0` (`Result: OK`) proving every source object exists in the target bucket with matching SHA-256, `contentType`, and `metadata` and every computer record/stamp is safe for cutover:

   ```sh
   node /app/scripts/migrate-objects-to-s3.ts \
     --data-dir /data \
     --host-id botyard \
     --verify-only
   ```

5. **Cut over Helm to S3 and keep the local PVC intact until verified:** Configure `storage.objects.driver=s3`, `storage.objects.s3.bucket`, and for SeaweedFS/MinIO `storage.objects.s3.endpoint` + `storage.objects.s3.forcePathStyle=true` + credentials (prefer `auth.existingSecret` or IRSA), upgrade/scale `botyard-server` back up, verify attachments/skills load and any preserved dirty local disks boot and snapshot to S3 cleanly, and only then remove old local `/data/objects/` files.

### Computer disks across restarts

A computer's disk lives on the data volume while it runs. Its snapshot in object storage is a copy from the last time it was saved: when it stopped after going idle, when it was evicted, when someone saved it (`POST /api/computers/:id/snapshot`), or at the last shutdown, whichever is newest. Nothing saves it on a schedule while it runs.

On shutdown in single-pod mode, the server powers each running computer off and uploads its disk within `BOTYARD_SHUTDOWN_TIMEOUT_MS` (default `100s` under `server.terminationGracePeriodSeconds: 120`). That save can fail (the object store refuses or stalls) or be cut short if a large disk, slow store, or several computers exceed the shutdown budget, or if Kubernetes kills the pod at `server.terminationGracePeriodSeconds`, evicts it, OOM-kills it, or loses its node.

When a save does not finish:

- The earlier snapshot is kept, unchanged; a new snapshot replaces it only once it is fully stored and recorded.
- The computer is marked `failed` with an error saying its latest changes are only in the local disk, a `failed` event is recorded, and the server logs it. A pod killed before it can write that leaves the computer `stopping`, and the next server marks it stopped as abandoned.
- **With a kept volume** (`persistence.enabled: true`), the next boot uses the newer local disk and nothing is lost. The next successful save (an idle stop, or `POST /api/computers/:id/stop` with `{"force": true, "snapshot": true}`, which also retries the save of a `failed` computer) brings the snapshot up to date.
- **With an emptyDir** (`persistence.enabled: false`), or a new volume, those changes are gone with the old volume. The server does not quietly start the computer from the older snapshot: starting it fails with a message that says so and names the admin's way out, below. A computer that was used but never saved is held back the same way rather than started with an empty disk.

Each boot records in the database which server's disk the computer is writing to (a generation, also written beside the disk on the volume), before it changes the disk. A boot that restores the snapshot downloads and checks it first, so a download that fails changes neither the record nor any disk, and the next start downloads it again. Until a save made after power-off covers everything written since a bot last used the computer, only that server starts it or saves its disk. Another server, or one that lost that disk, refuses both and leaves the snapshot and every disk as they are.

**Giving up an unsaved disk.** When the disk named in that refusal cannot come back, an admin can explicitly recover via `discardDirty: true` (through `RestartDialog` or `POST /api/bots/:id/computer/start` / `POST /api/computers/:id/restart`) or set `BOTYARD_COMPUTER_ABANDON_DISK` on the server to the `<computer id>:<generation>` pair the message gives, comma-separated for several, and restart it. Computers last started by a server older than this record no generation; for those the pair is `<computer id>:legacy`. A pair only matches the disk it names, so one left set does not give up later disks. Changes after that snapshot are then lost for good, and the computer's events say so.

**A disk with unsaved changes is never replaced in place.** When a newer snapshot must replace a local disk whose last writes were never saved, the server renames the old disk to `unsaved-<generation>` in the computer's folder on the volume, and its `restored` event names the file. Nothing merges it into the restored disk: an admin can mount or copy it to recover files, and deletes it when done (deleting the bot removes the folder). It takes the volume space it had. At most three are kept per computer: keeping a fourth removes the oldest, and the server logs which. A disk that a save or a stop with nobody using the computer left matching its snapshot is replaced without being kept.

Computers last started before this server version have no generation. On the server that has their disk they keep starting from it as before; elsewhere they are held back as above. This rule assumes, as the chart enforces, that only one server ran them.

Archiving a bot saves its computer's disk, including one stopped earlier without a snapshot or whose save failed. If that save cannot be made, the archive request fails with that reason and the earlier snapshot is kept; archiving again retries it. Only the server whose disk the computer last wrote saves it: another server, or one that lost that disk, refuses with a message naming the server that has it, and changes neither the saved copy nor any disk.

So use an emptyDir only for computers whose disks you can afford to roll back to their last save. To narrow that window: keep the volume; size `server.terminationGracePeriodSeconds` for your running disks (a 1.5 GiB disk takes 5–9 seconds on an idle node); stop or save important computers before planned restarts; turn on versioning in the bucket if you also want older snapshots kept, since the server keeps only the latest. Check the computer events after a restart to see whether any save failed.

The small markers that record a disk's generation are written with fsync before the server relies on them. The disk images themselves, and restores, are not flushed that way, and behaviour after a sudden power loss of the node has not been tested.

## Operating it

- **Back up the secret key.** `kubectl -n botyard get secret botyard -o jsonpath='{.data.secret-key}' | base64 -d`. Without it, saved provider keys, webhook secrets and install secrets cannot be read. The chart generates it once and keeps it across upgrades.
- **Upgrades** in single-pod mode stop the old server pod before starting the new one (`Recreate`, since the volume and SQLite allow one writer), so expect a short gap. Running computers are snapshotted first; `server.terminationGracePeriodSeconds` (default `120`) governs the grace period and the chart sets `BOTYARD_SHUTDOWN_TIMEOUT_MS` to `grace - preStopSleepSeconds - 15s` (`100s` by default). A snapshot of a disk holding 1.5 GiB takes 5–9 seconds on an idle node; changes in a save that does not finish survive only on a kept volume, because the computer then boots from its disk there (with an `emptyDir` they are lost; see [Computer disks across restarts](#computer-disks-across-restarts)). When `runner.enabled: true`, runner pod shutdown powers off or kills guests **without** taking snapshots — stop and verify computer snapshots through the API before deleting or replacing any runner pod (see [API-only deploy without interrupting running VMs](#api-only-deploy-without-interrupting-running-vms) above).
- **Uninstall** keeps the Secret and the data claim. Delete them yourself to remove the data.
- **Changing secrets.** The server reads its secrets from environment variables, which Kubernetes fills in only when a container starts. When the chart writes the Secret (no `auth.existingSecret`), changing any of its values in an upgrade restarts the server pod so it picks them up: the pod carries a `checksum/secret` annotation, a hash of the secret key followed by the Secret's contents, so it changes with them without giving away the values to someone who can only read pods. `auth.adminPassword` is used only on the first start, while no user exists, so changing it later restarts the pod but does not change anyone's password.
- **A Secret you manage** (`auth.existingSecret`, or a Secret in `server.extraEnvFrom`) is not watched: after changing it, the running server keeps the old values until it restarts. Restart it yourself with `kubectl -n botyard rollout restart deployment/botyard-server`, or have the upgrade do it by changing a pod annotation along with the Secret, for example `--set-string server.podAnnotations.botyard/secret-version=2`. Do not change `secret-key` in it: stored secrets encrypted with the old key become unreadable.
- **Webhooks from the internet** need the address reachable from the sender. Only `/hooks/` has to be public.
- **Bot computers and the cluster network.** Computers can reach the public internet only. Private ranges, which include the pod and service networks, are refused. Allow specific hosts with `computers.netAllow`, for example a model server inside the cluster.
- **Real client addresses.** `web.trustedProxies` lists the networks whose `X-Forwarded-For` nginx believes. The default covers the usual pod networks; narrow it to your ingress controller if other pods can reach the web Service.
- **Computer file transfers.** The Docker and Helm web proxies stream requests and responses under `/api/computers/:id/workspace`. Keep request and response buffering disabled on any proxy in front of the web Service too. The API body limit applies to each upload chunk, so a 256 MiB file can use the default `web.maxBodySize.api`. If uploads stall, compare the same chunk through the web Service and through the public address to isolate delays at the ingress. Helm installs mount the chart's nginx ConfigMap over the image default. Upgrade the chart to apply proxy changes.

## What has been verified

### Defined in CI (`.github/workflows/alpine-chromium.yml`)

- **Alpine guest & chart workflow:** `helm lint`, Alpine vCPU ConfigMap template assertions (`1` and `2`), and three Chromium VM tests (`chromium.vm.test.ts`, `chromium-upgrade.vm.test.ts`, `smp-snapshot.vm.test.ts`) built with `--target test` and run without network access. (The updated `--target test` workflow has been verified locally against the `test` stage and runs in hosted GitHub Actions on matching pull requests or manual `workflow_dispatch`.)

### Verified locally and in earlier k3s runs

- **Unit and integration suites (`vitest` / `tsc`):** Typechecks across all 10 workspace packages plus unit and integration suites for coordinator, storage, S3 migration (`apps/server/src/modules/coordinator/migrate-objects-to-s3.test.ts`), split API/runner server, webhooks, marketplace, chat, and Landlock/Shirudo worker launchers.
- **Manual / scripted operational checks:** End-to-end fault-injection runs of `scripts/backup-restore-drill.sh`, `helm lint` + `kubeconform -strict` across default/split-runner/backup/storage matrix renders, byte-identical runner StatefulSet template diffs for API-only upgrades, standalone Linux Docker `botyard-landlock-worker` confinement (ABI >= 3, `LANDLOCK_ACCESS_FS_TRUNCATE` and sibling-disk blocking), `nginx:1.27-alpine` syntax and stub-proxy checks (`nginx -t`), and containerized `rclone` backup/upload/retention/orphan-prune tests.
- **Reproducible local split-runner API rollout rehearsal (`scripts/rehearse-split-runner.mjs`):** Multi-process loopback TCP `BOTYARD_ROLE=api` restart with a separate `BOTYARD_ROLE=runner` process verifying a running guest stays alive across API downtime and reattaches cleanly within `detachGraceSeconds` with the same runner PID and guest incarnation, rotated `ownerSession`, and intact marker files, followed by a verified `snapshot: true` stop. With `--provider unkernel` (on Linux hosts with `mkfs.ext4`), it also exercises the real `kernel-child` 25 s local watchdog and verifies unchanged guest kernel `boot_id` and advancing `/proc/uptime`; the default `--provider mock` verifies the API/runner HTTP detach/reattach contract without `kernel-child`.
- **Single-pod container and three-node k3s runs (prior chart baseline):**
  - The server and web images were run together with the chart's nginx config, locked down as the pods are (non-root, read-only root filesystem, no capabilities), through the full end-to-end script, including a bot running commands on a real VM inside the container.
  - Installed on a three-node k3s cluster with the Tailscale ingress controller and local-path storage: `helm test` passed, sign-in worked at the public address, a bot ran a command on its computer inside the server pod, the server saw real client addresses, and accounts, bots and the computer's snapshot survived a restart of the server pod.
  - With real OpenAI and Anthropic keys on that install: five models (Claude Haiku, Sonnet and Opus 5.5, GPT-5.4 mini, GPT-6.2 Astra) each answered and ran a command on a bot's computer; a policy sent a simple turn to Sonnet, a hard one to Opus and titles and complexity scoring to Haiku; and one conversation moved between the two vendors' models without error.
  - Disk sizes on that k3s install after an upgrade from a server with fixed 64 MiB disks: a computer's local 64 MiB disk grew to 2 GiB on its first boot with its files intact, and so did one restored from the earlier server's uncompressed snapshot; a 2 GiB disk was snapshotted (stored as 4.9 MiB), deleted from the volume and restored intact; a disk raised to 5 GiB grew, 6 GiB was refused at boot and a smaller size on save. The volume claim's size cannot be changed there (local-path) and was left as installed.

### Still requires a live cluster apply (not yet verified in-cluster)

- **In-cluster SeaweedFS / S3 cutover:** Running `scripts/migrate-objects-to-s3.ts` and switching `storage.objects.driver=s3` against a live in-cluster SeaweedFS/MinIO or cloud object store.
- **Live Kubernetes `NetworkPolicy` enforcement:** Verifying pod-to-pod and egress rules under a CNI that enforces `NetworkPolicy` (e.g., Cilium or Calico).
- **Live chart-to-chart cluster upgrade:** In-place `helm upgrade` between published chart versions on a running cluster (including split-runner API-only rollouts on Kubernetes).
- **Additional unverified integrations:** Cloud storage drivers against live AWS/GCP/Azure accounts, single sign-on (OIDC), Gateway API `HTTPRoute`, and cloud workload identity (IRSA / GKE / Azure).
