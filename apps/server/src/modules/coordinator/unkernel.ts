import { fork, type ChildProcess } from "node:child_process";
import { CoordinatorError, type ComputerSpec, type ExecResult } from "@botyard/core";
import type { Request } from "./kernel-child.ts";
import { deadline, type ComputerProvider, type Guest } from "./provider.ts";

export class UnkernelProvider implements ComputerProvider {
  readonly name = "unkernel";
  private readonly children = new Set<ChildProcess>();
  renewHostLease(remainingMs: number) {
    for (const child of this.children) {
      if (child.connected) child.send({ op: "watchdog", remainingMs });
    }
  }
  async boot(spec: ComputerSpec, disk: string, signal: AbortSignal): Promise<Guest> {
    signal.throwIfAborted();
    const child = fork(new URL("./kernel-child.ts", import.meta.url), {
      execArgv: [], stdio: ["ignore", "ignore", "ignore", "ipc"], serialization: "advanced",
    });
    this.children.add(child);
    const pending = new Map<number, { resolve(value: unknown): void; reject(error: Error): void }>();
    let sequence = 0;
    const exited = new Promise<void>(resolve => {
      child.once("close", () => {
        this.children.delete(child);
        for (const waiter of pending.values()) waiter.reject(new CoordinatorError("not_running", "The computer has stopped."));
        pending.clear();
        resolve();
      });
    });
    child.on("error", () => {
      for (const waiter of pending.values()) waiter.reject(new CoordinatorError("not_running", "The computer process is unavailable."));
    });
    child.on("message", (reply: { id: number; value?: unknown; error?: string }) => {
      const waiter = pending.get(reply.id);
      if (reply.error) waiter?.reject(new Error(reply.error));
      else waiter?.resolve(reply.value);
    });
    async function kill() {
      child.kill("SIGKILL");
      await exited;
    }
    async function rpc<T = void>(request: Request, timeout = 30_000): Promise<T> {
      if (!child.connected) throw new CoordinatorError("not_running", "The computer has stopped.");
      const id = ++sequence;
      const reply = new Promise<unknown>((resolve, reject) => pending.set(id, { resolve, reject }));
      try {
        child.send({ ...request, id }, error => {
          if (error) pending.get(id)?.reject(new CoordinatorError("not_running", "The computer has disconnected."));
        });
        const alarm = "The computer process stopped responding.";
        try { return await deadline(reply, timeout, alarm) as T; }
        catch (error) {
          if (error instanceof Error && error.message === alarm) {
            await kill();
            throw new CoordinatorError("not_running", alarm);
          }
          throw error;
        }
      } finally { pending.delete(id); }
    }
    const cancelBoot = () => child.kill("SIGKILL");
    signal.addEventListener("abort", cancelBoot, { once: true });
    try { await rpc({ op: "boot", spec, disk }, 90_000); }
    catch (error) { await kill(); throw error; }
    finally { signal.removeEventListener("abort", cancelBoot); }
    return {
      exited, kill,
      exec: (command, options) => rpc<ExecResult>({ op: "exec", command, options }, (options.timeoutMs ?? 60_000) + 3000),
      readFile: path => rpc<Uint8Array>({ op: "read", path }),
      writeFile: (path, content) => rpc({ op: "write", path, content }),
      sync: path => rpc({ op: "sync", path }),
      async stop() {
        if (child.connected) await rpc({ op: "stop" });
        await exited;
        if (child.exitCode !== 0) throw new Error("Guest poweroff failed.");
      },
    };
  }
}
