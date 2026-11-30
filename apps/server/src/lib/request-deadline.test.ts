import { createServer, request, type Server } from "node:http";
import { connect, type AddressInfo } from "node:net";
import { afterEach, expect, it } from "vitest";
import { requestDeadline } from "./request-deadline.ts";

let server: Server | undefined;
afterEach(() => new Promise<void>((resolve) => {
  if (!server) return resolve();
  server.closeAllConnections();
  server.close(() => resolve());
  server = undefined;
}));

/** POSTs a body that arrives in two parts `gapMs` apart; resolves with the status, or "closed". */
function slowPost(port: number, path: string, gapMs: number): Promise<number | "closed"> {
  return new Promise((resolve) => {
    const req = request({ host: "127.0.0.1", port, path, method: "POST", headers: { "content-length": "10" } }, (res) => {
      res.resume();
      res.on("end", () => resolve(res.statusCode ?? 0));
    });
    req.on("error", () => resolve("closed"));
    req.write("12345");
    setTimeout(() => req.end("67890"), gapMs);
  });
}

it("closes a request whose body is late, except on exempt routes", async () => {
  server = createServer({ requestTimeout: 0 }, (req, res) => {
    req.resume();
    req.on("end", () => res.end("ok"));
  });
  requestDeadline(server, { ms: 150, exempt: (method, path) => method === "POST" && path === "/api/library" });
  await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;

  expect(await slowPost(port, "/api/library?name=a.bin", 500)).toBe(200);
  expect(await slowPost(port, "/api/bots", 500)).toBe("closed");
  expect(await slowPost(port, "/api/bots", 20)).toBe(200);
});

/** Sends raw bytes and resolves with what came back once the server closed the connection (or after `waitMs`). */
function raw(port: number, text: string, waitMs = 1000): Promise<{ data: string; closed: boolean }> {
  return new Promise((resolve) => {
    const socket = connect(port, "127.0.0.1", () => socket.write(text));
    let data = "";
    socket.on("data", (chunk) => { data += chunk.toString(); });
    const timer = setTimeout(() => { socket.destroy(); resolve({ data, closed: false }); }, waitMs);
    socket.on("close", () => { clearTimeout(timer); resolve({ data, closed: true }); });
    socket.on("error", () => {});
  });
}

it("survives a request line that is not a valid URL", async () => {
  server = createServer({ requestTimeout: 0 }, (req, res) => {
    req.resume();
    req.on("end", () => res.end("ok"));
  });
  requestDeadline(server, { ms: 150, exempt: () => false });
  await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  await raw(port, "GET //[invalid HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n", 300);
  // Still serving.
  expect(await slowPost(port, "/api/bots", 20)).toBe(200);
});

it("closes the connection when an exempt upload is answered before its body arrived", async () => {
  server = createServer({ requestTimeout: 0 }, (_req, res) => {
    // A refusal (e.g. 401) sent without reading the body.
    res.statusCode = 401;
    res.end("no");
  });
  requestDeadline(server, { ms: 150, exempt: (method, path) => method === "POST" && path === "/api/library" });
  await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  const result = await raw(port, "POST /api/library?name=a HTTP/1.1\r\nHost: x\r\nContent-Length: 1000\r\n\r\n12345", 2000);
  expect(result.data).toContain("401");
  expect(result.closed).toBe(true);
});
