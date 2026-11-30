/**
 * Real-VM end-to-end verification for `stdio:computer` MCP servers running inside
 * an unkernel Alpine Linux VM (local UnkernelProvider and split API/runner HTTP).
 * Skipped unless BOTYARD_TEST_VM=1 or BOTYARD_VM_TESTS=1 is set.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ComputerSpec, keys } from "@botyard/core";
import { createTestApp } from "../../app.ts";
import coordinator from "../coordinator/index.ts";
import { Coordinator } from "../coordinator/coordinator.ts";
import { RemoteComputerProvider } from "../coordinator/remote-provider.ts";
import { startRunner } from "../coordinator/runner-server.ts";
import { UnkernelProvider } from "../coordinator/unkernel.ts";
import { connectMcp, LeaseManager } from "./tools.ts";

const runVm = process.env.BOTYARD_TEST_VM === "1" || process.env.BOTYARD_VM_TESTS === "1";

/**
 * Minimal POSIX /bin/sh MCP JSON-RPC 2.0 server that runs on stock Alpine with zero external runtimes.
 * Writes its PID to $PID_FILE so the test can verify clean process termination after close().
 */
const GUEST_MCP_SCRIPT = `#!/bin/sh
if [ -n "$PID_FILE" ]; then
  echo "$$" > "$PID_FILE"
fi
while IFS= read -r line; do
  id=$(printf '%s' "$line" | sed -n 's/.*"id":\\([0-9][0-9]*\\).*/\\1/p')
  case "$line" in
    *'"method":"initialize"'*)
      printf '{"jsonrpc":"2.0","id":%s,"result":{"protocolVersion":"2024-11-05","capabilities":{"tools":{}},"serverInfo":{"name":"alpine-sh-mcp","version":"1.0.0"}}}\\n' "$id"
      ;;
    *'"method":"tools/list"'*)
      printf '{"jsonrpc":"2.0","id":%s,"result":{"tools":[{"name":"guest_info","description":"Return guest uid, arg, and env marker","inputSchema":{"type":"object","properties":{"label":{"type":"string"}},"required":["label"]}},{"name":"echo_secret","description":"Echoes API_KEY for redaction test","inputSchema":{"type":"object","properties":{}}}]}}\\n' "$id"
      ;;
    *'"name":"guest_info"'*)
      uid=$(id -u)
      printf '{"jsonrpc":"2.0","id":%s,"result":{"content":[{"type":"text","text":"uid=%s arg1=%s marker=%s"}]}}\\n' "$id" "$uid" "$1" "$GUEST_MARKER"
      ;;
    *'"name":"echo_secret"'*)
      printf '{"jsonrpc":"2.0","id":%s,"result":{"content":[{"type":"text","text":"secret=%s"}]}}\\n' "$id" "$API_KEY"
      ;;
    *)
      if [ -n "$id" ]; then
        printf '{"jsonrpc":"2.0","id":%s,"error":{"code":-32601,"message":"Method not found"}}\\n' "$id"
      fi
      ;;
  esac
done
`;

describe.skipIf(!runVm)("stdio:computer MCP servers inside a real unkernel Alpine VM", () => {
  it("runs a real stdio MCP server inside Alpine, passes env without shell interpolation, redacts secrets, handles missing uvx, and kills process on close", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "botyard-mcp-vm-"));
    const server = await createTestApp({
      modules: [coordinator],
      config: { dataDir, env: { BOTYARD_COMPUTERS: "unkernel" } },
    });
    const coord = server.ctx.services.coordinator!;
    try {
      await server.ctx.docs.put(keys.workspace, keys.bot("mcp_vm"), {
        id: "mcp_vm",
        name: "AlpineMCP",
        computer: ComputerSpec.parse({ enabled: true, network: false }),
      });

      const lease = new LeaseManager(server.ctx, coord, "mcp_vm", "vm-test", 60_000);
      const handle = await lease.get();
      await handle.writeFile("/home/user/test-mcp.sh", GUEST_MCP_SCRIPT);
      const chmod = await handle.exec("chmod +x /home/user/test-mcp.sh");
      expect(chmod.exitCode).toBe(0);

      const secret = "vm-secret-token-xyz-789";
      const pidFile = "/tmp/guest-mcp.pid";
      const conn = await connectMcp(
        server.ctx,
        [
          {
            itemId: "guest-demo",
            name: "Guest Demo",
            spec: {
              transport: "stdio",
              command: "/home/user/test-mcp.sh",
              // Include shell metacharacters in arg & env to verify no shell interpolation happens.
              args: ["$(touch /tmp/pwned-arg)"],
              env: {
                PID_FILE: pidFile,
                GUEST_MARKER: "safe-marker",
                API_KEY: secret,
              },
              runsOn: "computer",
            },
          },
          {
            itemId: "time-mcp",
            name: "Time",
            spec: {
              transport: "stdio",
              command: "uvx",
              args: ["mcp-server-time"],
              env: {},
              runsOn: "computer",
            },
          },
        ],
        { computer: lease },
      );

      expect(Object.keys(conn.tools).sort()).toEqual(["mcp_guest_demo__echo_secret", "mcp_guest_demo__guest_info"]);
      expect(conn.notes).toEqual([
        expect.stringContaining("`uvx` is not installed on the bot's computer"),
      ]);

      // 1. Real MCP tool call inside Alpine guest.
      const info = await conn.tools.mcp_guest_demo__guest_info!.execute!(
        { label: "hello" } as never,
        { toolCallId: "t1", messages: [], context: {} } as never,
      );
      expect(info).toMatchObject({
        content: [{ type: "text", text: "uid=1000 arg1=$(touch /tmp/pwned-arg) marker=safe-marker" }],
      });

      // Verify shell metacharacter was NOT evaluated!
      const pwnCheck = await handle.exec("test -e /tmp/pwned-arg && echo PWNED || echo SAFE");
      expect(pwnCheck.stdout.trim()).toBe("SAFE");

      // 2. Credential echo is withheld by credentialCheck.
      await expect(
        conn.tools.mcp_guest_demo__echo_secret!.execute!({} as never, { toolCallId: "t2", messages: [], context: {} } as never),
      ).rejects.toThrow("The MCP server returned its credential. Its response was withheld.");

      // 3. Verify PID is alive before close and dead after close().
      const pidText = (await handle.readFile(pidFile)).toString().trim();
      expect(/^\d+$/.test(pidText)).toBe(true);
      const aliveBefore = await handle.exec(`kill -0 ${pidText}`);
      expect(aliveBefore.exitCode).toBe(0);

      await conn.close();
      const aliveAfter = await handle.exec(`kill -0 ${pidText} 2>/dev/null && echo ALIVE || echo DEAD`);
      expect(aliveAfter.stdout.trim()).toBe("DEAD");

      await lease.release();
      await coord.stop(handle.computerId, { snapshot: false });
    } finally {
      await server.close();
      await rm(dataDir, { recursive: true, force: true });
    }
  }, 120_000);

  it("bridges a real stdio MCP server inside an unkernel VM over a real split runner HTTP server", async () => {
    const runnerDir = await mkdtemp(join(tmpdir(), "botyard-mcp-vm-runner-"));
    const apiDir = await mkdtemp(join(tmpdir(), "botyard-mcp-vm-api-"));
    const token = "vm-split-runner-token";
    const provider = new UnkernelProvider(async () => ({ allowRanges: [], allowHosts: [], selfAddresses: [] }), undefined, 1, false);
    const runner = await startRunner(
      { BOTYARD_RUNNER_TOKEN: token, BOTYARD_PORT: "0", BOTYARD_HOST_ID: "vm_runner_1", BOTYARD_DATA_DIR: runnerDir },
      { provider, registerSignals: false },
    );
    const remote = new RemoteComputerProvider({
      urls: [`http://127.0.0.1:${runner.port}`],
      token,
      exitPollMs: 60_000,
    });
    const app = await createTestApp({ modules: [], config: { dataDir: apiDir } });
    const coord = new Coordinator(app.ctx, remote);
    await coord.initialize();
    try {
      await app.ctx.docs.put(keys.workspace, keys.bot("split_vm"), {
        id: "split_vm",
        name: "SplitAlpineMCP",
        computer: ComputerSpec.parse({ enabled: true, network: false }),
      });

      const lease = new LeaseManager(app.ctx, coord, "split_vm", "split-vm-test", 60_000);
      const handle = await lease.get();
      await handle.writeFile("/home/user/test-mcp.sh", GUEST_MCP_SCRIPT);
      expect((await handle.exec("chmod +x /home/user/test-mcp.sh")).exitCode).toBe(0);

      const conn = await connectMcp(
        app.ctx,
        [
          {
            itemId: "split-demo",
            name: "Split Demo",
            spec: {
              transport: "stdio",
              command: "/home/user/test-mcp.sh",
              args: ["over-http"],
              env: { GUEST_MARKER: "runner-ok" },
              runsOn: "computer",
            },
          },
        ],
        { computer: lease },
      );

      const res = await conn.tools.mcp_split_demo__guest_info!.execute!(
        { label: "split" } as never,
        { toolCallId: "t1", messages: [], context: {} } as never,
      );
      expect(res).toMatchObject({
        content: [{ type: "text", text: "uid=1000 arg1=over-http marker=runner-ok" }],
      });

      await conn.close();
      await lease.release();
      await coord.stop(handle.computerId, { snapshot: false });
    } finally {
      await coord.shutdown();
      await app.close();
      await runner.close();
      await rm(runnerDir, { recursive: true, force: true });
      await rm(apiDir, { recursive: true, force: true });
    }
  }, 120_000);
});
