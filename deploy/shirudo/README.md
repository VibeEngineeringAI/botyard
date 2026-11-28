# Protect unkernel disks with Shirudo

An operator can require every new Botyard VM worker to enroll with a signed Shirudo disk guard on its Linux node. The guard can contain direct disk access after a worker compromise, including one caused by a previously unknown flaw. Botyard ships with this option off.

The coordinator selects a computer directory before launching Node. A small unprivileged launcher enrolls its filesystem device and directory inode with the kernel. It verifies that it can open its own directory and receives a denial on its parent. Enrollment failure stops the boot before the worker receives its disk. Kernel task storage carries that assignment across exec, forks and new threads. Changing the working directory cannot change it.

On the assigned filesystem, workers can open their directory and its directly contained, singly linked regular files. This covers the disk image, resize copies and snapshot copies. The guard also checks received file descriptors and attribute changes, restricts directory writes, and refuses worker-created hard links, symlinks and special files. The coordinator retains access for restores and snapshot uploads.

## Prepare a node

Use a Shirudo target with its signing trust established. This guard was tested on x86-64 with a local ext4 data volume and the upstream CI kernel from release `test-kernel-45212180772`. Build against the target kernel's BTF headers. Keep the signing key on the operator machine. [Shirudo system requirements](https://docs.shirudo.dev/operate/plan/system-requirements.html)

Mount the Botyard computer directories on a filesystem separate from Node, its libraries, the source tree and the unkernel distro cache. The server image includes the launcher and an Alpine cache. For a native install, compile `worker.c` and install the executable at `/usr/local/libexec/botyard-shirudo-worker`. It runs with the server user's permissions.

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

## Enable and verify

Set `BOTYARD_SHIRUDO_DISK_GUARD=required` on the Botyard server using the unkernel provider. For Helm, use `server.extraEnv` for this variable and `server.nodeSelector` to schedule the server onto a prepared node. Start or recycle workers to enroll them. The app needs no access to BPF, the TPM, the signing key or writable host cgroups.

From the checkout or from `/app` in the server image, run the integration check as the Botyard server user. Supply a writable directory on the data volume:

```sh
node deploy/shirudo/verify.mjs /data
```

The check creates disposable images, tries peer-file operations from the worker identity, a subprocess and a thread, checks that a staged Chromium disk can replace its original in the assigned directory, snapshots both running guests and grows an existing disk on reboot. It removes its fixtures afterwards. To test a prepared node before loading the shield, append `--expect-unavailable`. The boot should fail before creating an image.

## Updates and scope

Drain the workers and stop the server before unloading or replacing the guard. Unloading drops its task assignments. Load the replacement and restart the server to enroll fresh workers. Keep the signed unload directive specific to the payload you installed. [Shirudo signed rollback](https://docs.shirudo.dev/start/quickstart.html)

The guard covers host filesystem operations on the computer data volume. The coordinator, kernel, filesystem layout and operator remain trusted. Other filesystems, network access, guest-internal actions and indirect access through another service need their own controls. Continue patching the worker runtime and node kernel.
