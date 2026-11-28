# Protecting unkernel VM workers (Landlock & Shirudo)

Botyard ships two unprivileged C launchers in `deploy/shirudo/` that confine each unkernel VM worker process before `execv` starts Node, its thread pool, or any guest disk I/O:

| Launcher | Binary in server image | Host setup required | Mechanism |
|---|---|---|---|
| **Landlock** (`landlock-worker.c`) | `/usr/local/libexec/botyard-landlock-worker` | **None** (mainline Linux >= 6.2 with Landlock ABI >= 3 for `required` mode) | Unprivileged `landlock_restrict_self(2)` (ABI >= 3) + `PR_SET_NO_NEW_PRIVS` |
| **Shirudo** (`worker.c` + `disk-guard.bpf.c`) | `/usr/local/libexec/botyard-shirudo-worker` | Signed BPF upatch loaded on a prepared Shirudo node + separate data filesystem | Signed eBPF LSM task storage enrolled via private `prctl` |

## Default zero-host-setup confinement: Landlock (`landlock-worker.c`)

`landlock-worker.c` requires no privileges, no custom kernel modules, no host daemon, and no separate data mount. It runs as the ordinary non-root `node` user inside any standard container or Kubernetes pod on Linux >= 6.2 (Landlock ABI >= 3):

- Sets `PR_SET_NO_NEW_PRIVS=1` before `execv(2)` (persists into the Node worker and is required for unprivileged `landlock_restrict_self(2)`). Note: Linux resets a process's `dumpable` flag on ordinary `execv(2)` of a non-setuid binary like `node`, so `PR_SET_DUMPABLE=0` in the launcher would not survive into the worker child. Protecting the parent server's `/proc/<ppid>/environ` and ptrace boundary belongs on the parent server process itself or via a separate UID/pod boundary (such as running VM workers in the dedicated runner StatefulSet).
- Probes the running kernel's Landlock ABI and requires **ABI >= 3** (Linux >= 6.2) under `BOTYARD_LANDLOCK_MODE=required`, because `LANDLOCK_ACCESS_FS_TRUNCATE` enforcement starts at ABI 3 (ABI 1–2 cannot prevent `truncate(2)` against existing sibling files).
- Grants **read-only + execute** access only to runtime paths (`/usr`, `/lib`, `/lib64`, `/bin`, `/sbin`, `/app`, plus `BOTYARD_WORKER_NODE` and optional colon-separated `BOTYARD_LANDLOCK_EXTRA_RO`), **read-only** access to `/etc`, `/opt/unkernel` (or `UNKERNEL_CACHE_DIR`), and `/proc/self`, and minimal `/dev/{null,zero,urandom,random}` access.
- Grants **read-write** access strictly to `BOTYARD_WORKER_DIRECTORY` (without `EXECUTE`, `MAKE_SYM`, `MAKE_SOCK`, `MAKE_FIFO`, device creation, or cross-directory `REFER`), blocking filesystem access (including `open(O_WRONLY)` and `truncate(2)`) to sibling `/data/computers/*`, `/data/*.sqlite`, `/tmp`, and `/proc/<ppid>/environ`.
- Probes both sides after locking down: confirms `BOTYARD_WORKER_DIRECTORY` opens and its parent directory returns `EACCES`.

Set `BOTYARD_LANDLOCK_MODE=required` (default) to fail closed when the kernel lacks Landlock ABI >= 3, or `BOTYARD_LANDLOCK_MODE=best-effort` to allow ABI 1–2 with a `stderr` warning that `LANDLOCK_ACCESS_FS_TRUNCATE` is not kernel-enforced (or to continue with `PR_SET_NO_NEW_PRIVS=1` only when Landlock is unavailable).

To compile natively on Linux:

```sh
cc -std=c11 -Os -Wall -Wextra -Werror -o /usr/local/libexec/botyard-landlock-worker deploy/shirudo/landlock-worker.c
```

---

## Optional node-level guard: Shirudo (`worker.c` + `disk-guard.bpf.c`)

An operator can require every new Botyard VM worker to enroll with a signed Shirudo disk guard on its Linux node. The guard can contain direct disk access after a worker compromise, including one caused by a previously unknown flaw. Botyard ships with this option off.

The coordinator selects a computer directory before launching Node. A small unprivileged launcher enrolls its filesystem device and directory inode with the kernel. It verifies that it can open its own directory and receives a denial on its parent. Enrollment failure stops the boot before the worker receives its disk. Kernel task storage carries that assignment across exec, forks and new threads. Changing the working directory cannot change it.

On the assigned filesystem, workers can open their directory and its directly contained, singly linked regular files. This covers the disk image, resize copies and snapshot copies. The guard also checks received file descriptors and attribute changes, restricts directory writes, and refuses worker-created hard links, symlinks and special files. The coordinator retains access for restores and snapshot uploads.

### Prepare a node

Use a Shirudo target with its signing trust established. This guard was tested on x86-64 with a local ext4 data volume and the upstream CI kernel from release `test-kernel-45212180772`. Build against the target kernel's BTF headers. Keep the signing key on the operator machine. [Shirudo system requirements](https://docs.shirudo.dev/operate/plan/system-requirements.html)

Mount the Botyard computer directories on a filesystem separate from Node, its libraries, the source tree and the unkernel distro cache. The server image includes both launchers (set `--build-arg INCLUDE_SHIRUDO=0` to omit the Shirudo binary) and an Alpine cache. For a native install, compile `worker.c` and install the executable at `/usr/local/libexec/botyard-shirudo-worker`. It runs with the server user's permissions.

On the operator machine, from the Botyard checkout, build and sign the guard with the key trusted by the target. Set `SHIRUDO_KEYS_DIR` to the operator's signing directory. The following example uses a packaged Shirudo operator:

```sh
shirudo build deploy/shirudo/disk-guard.bpf.c \
  --vmlinux /usr/share/shirudo/vmlinux.h \
  --name botyard-disk-v1 -o botyard-disk-v1.upatch
```

Copy the signed upatch to the target. In the target's trusted Shirudo runtime, run:

```sh
shirudo upatch load botyard-disk-v1.upatch
shirudo status
```

### Enable and verify

Set `BOTYARD_SHIRUDO_DISK_GUARD=required` on the Botyard server using the unkernel provider. For Helm, use `server.extraEnv` for this variable and `server.nodeSelector` to schedule the server onto a prepared node. Start or recycle workers to enroll them. The app needs no access to BPF, the TPM, the signing key or writable host cgroups.

From the checkout or from `/app` in the server image, run the integration check as the Botyard server user. Supply a writable directory on the data volume:

```sh
node deploy/shirudo/verify.mjs /data
```

The check creates disposable images, tries peer-file operations from the worker identity, a subprocess and a thread, checks that a staged Chromium disk can replace its original in the assigned directory, snapshots both running guests and grows an existing disk on reboot. It removes its fixtures afterwards. To test a prepared node before loading the shield, append `--expect-unavailable`. The boot should fail before creating an image.

### Updates and scope

Drain the workers and stop the server before unloading or replacing the guard. Unloading drops its task assignments. Load the replacement and restart the server to enroll fresh workers. Keep the signed unload directive specific to the payload you installed. [Shirudo signed rollback](https://docs.shirudo.dev/start/quickstart.html)

Both guards cover host filesystem operations on the computer data volume. The coordinator, kernel, filesystem layout and operator remain trusted. Other filesystems, network access, guest-internal actions and indirect access through another service need their own controls. Continue patching the worker runtime and node kernel.
