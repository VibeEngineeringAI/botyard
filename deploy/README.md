# Deploying Botyard to Kubernetes

A Helm chart in `deploy/helm/botyard` and two container images built from `deploy/docker`.

## What gets deployed

| Piece | What it is |
|---|---|
| `botyard-web` Deployment | nginx serving the web client. It also proxies `/api` and `/hooks` to the server, so the browser sees one origin and there is one Service to expose. |
| `botyard-server` Deployment | The API server, one pod. Bot computers run inside this pod. |
| Data volume | A claim mounted at `/data`: the SQLite file, local files (computer snapshots among them), and the computers' disks. |
| Secret | The key that encrypts stored secrets, the first admin's password, and any storage or sign-in credentials. Kept on uninstall. |
| Ingress or HTTPRoute | Optional. Points at the web Service. |

Both pods run as a non-root user with a read-only root filesystem and every capability dropped. Neither uses the Kubernetes API.

## Why there is no operator

A bot's computer is an [unkernel](https://github.com/pithings/unkernel) VM: a Linux kernel compiled to WebAssembly that runs as an ordinary child process of the server. It needs no KVM, no privileged pod and no device access, so there is nothing for Kubernetes to schedule or for an operator to reconcile. The server's own coordinator already does the lifecycle work an operator would: it boots a computer when a bot needs one, hands out leases, shuts it down when idle, evicts the least recently used one when full, and snapshots its disk to object storage so it comes back after a restart.

To restrict each VM worker to its assigned disk on a prepared Linux node, see the [optional Shirudo disk guard](shirudo/README.md).

What that design costs:

- **One server pod.** A request for a computer that lives in another pod is refused, not forwarded, so the chart refuses `server.replicas` above 1.
- **Computers share the pod's memory.** Budget about 300 MiB for the server, plus for each running computer about 190 MiB and as much of its own memory as it has used: a 512 MiB computer running Chromium takes 716 MiB of the pod, a 1024 MiB one 1.2 GiB. Four run at once by default, and the default limit of 6 GiB covers four of the largest (`computers.maxMemoryMiB`, 1024). A pod over its limit is killed, which stops the server and every computer in it.
- **A pod restart stops every running computer.** Each one is powered off and its disk saved to object storage as the server shuts down, best effort and within the server's 30 seconds (see [Computer disks across restarts](#computer-disks-across-restarts)). A computer whose save did not finish keeps its latest changes only on the data volume.
- **Computer disks share the data volume.** Each computer has a disk of its bot's size (2 GiB unless changed, at most `computers.maxDiskMiB`, 5120). It is a sparse file, so it takes what the bot has written, and with `storage.objects.driver: fs` its compressed snapshot is on the volume too (about half the data again for installed software, the same again for data that does not compress). Nothing caps the total: on the default 30 GiB volume, four bots that fill a 5 GiB disk fill the volume with their snapshots, and the SQLite file is on it. Size `persistence.size` for the disks you expect to fill, lower `computers.maxDiskMiB`, or put files on object storage. `persistence.size` counts when the claim is first made: raising it later needs a storage class that can expand volumes, and k3s's local-path neither can nor enforces the size (the volume is a folder on the node's disk, so there the node's free space is the real limit and a full volume is a full node). The server starts no computer while less than `computers.minFreeMiB` (1024) is free; where the volume is the node's own disk, set it to what the node must keep.

The step after this, if you outgrow one pod, is a computer provider that starts one pod per computer. The coordinator would create those pods itself through the Kubernetes API; that needs a ServiceAccount with rights to manage pods, and still no custom resources. An operator with its own `Computer` resource only becomes worth it if you want to manage computers with `kubectl` or GitOps.

## Install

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
| `storage.objects.driver` | `fs`, `s3`, `gcs`, `azure-blob`, `memory` | `s3` works with SeaweedFS and MinIO: set `endpoint` and `forcePathStyle`. |
| `serviceAccount.annotations` | | For cloud storage without static keys (IRSA, GKE or Azure workload identity). |
| `persistence.enabled` | `true` | Keep it `true`. With cloud documents and files the volume only holds computer disks, but those disks are the only copy of everything written since each computer's last successful save. `false` (an emptyDir) loses those changes whenever a save fails or is cut short; see below. |

Putting files on object storage is worth doing even with SQLite: computer snapshots then survive the loss of the node.

### Computer disks across restarts

A computer's disk lives on the data volume while it runs. Its snapshot in object storage is a copy from the last time it was saved: when it stopped after going idle, when it was evicted, when someone saved it (`POST /api/computers/:id/snapshot`), or at the last shutdown, whichever is newest. Nothing saves it on a schedule while it runs.

On shutdown the server powers each running computer off and uploads its disk. That save can fail (the object store refuses or stalls) or be cut short: the server process exits 30 seconds after SIGTERM, and gives each computer about 20 seconds to power off and upload, so a large disk, a slow store or several computers at once may not finish. Kubernetes also kills the pod at `server.terminationGracePeriodSeconds` (60), or at once if it is evicted, runs out of memory or loses its node. A raised grace period does not give the server more than its own 30 seconds.

When a save does not finish:

- The earlier snapshot is kept, unchanged; a new snapshot replaces it only once it is fully stored and recorded.
- The computer is marked `failed` with an error saying its latest changes are only in the local disk, a `failed` event is recorded, and the server logs it. A pod killed before it can write that leaves the computer `stopping`, and the next server marks it stopped as abandoned.
- **With a kept volume** (`persistence.enabled: true`), the next boot uses the newer local disk and nothing is lost. The next successful save (an idle stop, or `POST /api/computers/:id/stop` with `{"force": true, "snapshot": true}`, which also retries the save of a `failed` computer) brings the snapshot up to date.
- **With an emptyDir** (`persistence.enabled: false`), or a new volume, those changes are gone with the old volume. The server does not quietly start the computer from the older snapshot: starting it fails with a message that says so and names the admin's way out, below. A computer that was used but never saved is held back the same way rather than started with an empty disk.

Each boot records in the database which server's disk the computer is writing to (a generation, also written beside the disk on the volume), before it changes the disk. A boot that restores the snapshot downloads and checks it first, so a download that fails changes neither the record nor any disk, and the next start downloads it again. Until a save made after power-off covers everything written since a bot last used the computer, only that server starts it or saves its disk. Another server, or one that lost that disk, refuses both and leaves the snapshot and every disk as they are.

**Giving up an unsaved disk.** When the disk named in that refusal cannot come back, an admin can start from the last snapshot instead (or from an empty disk, when there is none): set `BOTYARD_COMPUTER_ABANDON_DISK` on the server to the `<computer id>:<generation>` pair the message gives, comma-separated for several, and restart it. Computers last started by a server older than this record no generation; for those the pair is `<computer id>:legacy`. A pair only matches the disk it names, so one left set does not give up later disks. Changes after that snapshot are then lost for good, and the computer's events say so.

**A disk with unsaved changes is never replaced in place.** When a newer snapshot must replace a local disk whose last writes were never saved, the server renames the old disk to `unsaved-<generation>` in the computer's folder on the volume, and its `restored` event names the file. Nothing merges it into the restored disk: an admin can mount or copy it to recover files, and deletes it when done (deleting the bot removes the folder). It takes the volume space it had. At most three are kept per computer: keeping a fourth removes the oldest, and the server logs which. A disk that a save or a stop with nobody using the computer left matching its snapshot is replaced without being kept.

Computers last started before this server version have no generation. On the server that has their disk they keep starting from it as before; elsewhere they are held back as above. This rule assumes, as the chart enforces, that only one server ran them.

Archiving a bot saves its computer's disk, including one stopped earlier without a snapshot or whose save failed. If that save cannot be made, the archive request fails with that reason and the earlier snapshot is kept; archiving again retries it. Only the server whose disk the computer last wrote saves it: another server, or one that lost that disk, refuses with a message naming the server that has it, and changes neither the saved copy nor any disk.

So use an emptyDir only for computers whose disks you can afford to roll back to their last save. To narrow that window: keep the volume; run few enough computers, with small enough disks, that their saves fit in 20 seconds (a 1.5 GiB disk takes 5–9 seconds on an idle node); stop or save important computers before planned restarts; turn on versioning in the bucket if you also want older snapshots kept, since the server keeps only the latest. Check the computer events after a restart to see whether any save failed.

The small markers that record a disk's generation are written with fsync before the server relies on them. The disk images themselves, and restores, are not flushed that way, and behaviour after a sudden power loss of the node has not been tested.

## Operating it

- **Back up the secret key.** `kubectl -n botyard get secret botyard -o jsonpath='{.data.secret-key}' | base64 -d`. Without it, saved provider keys, webhook secrets and install secrets cannot be read. The chart generates it once and keeps it across upgrades.
- **Upgrades** stop the old server pod before starting the new one (the volume and SQLite allow one writer), so expect a short gap. Running computers are saved first, best effort: the server exits 30 seconds after the signal whatever `server.terminationGracePeriodSeconds` says, and gives each computer about 20 seconds of that. A snapshot of a disk holding 1.5 GiB takes 5–9 seconds on an idle node. Changes in a save that does not finish survive only on a kept volume, because the computer then boots from its disk there; with an emptyDir they are lost (see [Computer disks across restarts](#computer-disks-across-restarts)).
- **Uninstall** keeps the Secret and the data claim. Delete them yourself to remove the data.
- **Changing secrets.** The server reads its secrets from environment variables, which Kubernetes fills in only when a container starts. When the chart writes the Secret (no `auth.existingSecret`), changing any of its values in an upgrade restarts the server pod so it picks them up: the pod carries a `checksum/secret` annotation, a hash of the secret key followed by the Secret's contents, so it changes with them without giving away the values to someone who can only read pods. `auth.adminPassword` is used only on the first start, while no user exists, so changing it later restarts the pod but does not change anyone's password.
- **A Secret you manage** (`auth.existingSecret`, or a Secret in `server.extraEnvFrom`) is not watched: after changing it, the running server keeps the old values until it restarts. Restart it yourself with `kubectl -n botyard rollout restart deployment/botyard-server`, or have the upgrade do it by changing a pod annotation along with the Secret, for example `--set-string server.podAnnotations.botyard/secret-version=2`. Do not change `secret-key` in it: stored secrets encrypted with the old key become unreadable.
- **Webhooks from the internet** need the address reachable from the sender. Only `/hooks/` has to be public.
- **Bot computers and the cluster network.** Computers can reach the public internet only. Private ranges, which include the pod and service networks, are refused. Allow specific hosts with `computers.netAllow`, for example a model server inside the cluster.
- **Real client addresses.** `web.trustedProxies` lists the networks whose `X-Forwarded-For` nginx believes. The default covers the usual pod networks; narrow it to your ingress controller if other pods can reach the web Service.

## What has been verified

- The two images were run together with the chart's nginx config, locked down as the pods are (non-root, read-only root filesystem, no capabilities), through the full end-to-end script, including a bot running commands on a real VM inside the container.
- The chart was installed on a three-node k3s cluster with the Tailscale ingress controller and local-path storage: `helm test` passed, sign-in worked at the public address, a bot ran a command on its computer inside the server pod, the server saw real client addresses, and accounts, bots and the computer's snapshot survived a restart of the server pod.
- With real OpenAI and Anthropic keys on that install: five models (Claude Haiku, Sonnet and Opus 5.5, GPT-5.4 mini, GPT-6.2 Astra) each answered and ran a command on a bot's computer; a policy sent a simple turn to Sonnet, a hard one to Opus and titles and complexity scoring to Haiku; and one conversation moved between the two vendors' models without error.

- Disk sizes, on that k3s install after an upgrade from a server with fixed 64 MiB disks: a computer's local 64 MiB disk grew to 2 GiB on its first boot with its files intact, and so did one restored from the earlier server's uncompressed snapshot; a 2 GiB disk was snapshotted (stored as 4.9 MiB), deleted from the volume and restored intact; a disk raised to 5 GiB grew, 6 GiB was refused at boot and a smaller size on save. The volume claim's size cannot be changed there (local-path) and was left as installed.

Not verified: the cloud storage settings against real cloud accounts, an S3-compatible store in the cluster, single sign-on, the Gateway API route, workload identity, the network policy, and an upgrade between two chart versions.
