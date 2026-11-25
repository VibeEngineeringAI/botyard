import { expect, it } from "vitest";
import { readEventStream } from "../../lib/events.ts";

it("keeps multiline SSE data together across a split CRLF", async () => {
  const events: string[] = [];
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const text of ["data: one\r", "\ndata: two\r\n\r\n"]) controller.enqueue(new TextEncoder().encode(text));
      controller.close();
    },
  });
  await readEventStream(body, data => events.push(data));
  expect(events).toEqual(["one\ntwo"]);
});

it("omits the session token from public webhook submissions", async () => {
  const { api, setFetch, getFetch } = await import("../../lib/api.ts");
  const { setSessionToken } = await import("../../lib/connection.ts");
  const original = getFetch();
  let auth: string | null = null;
  setFetch(async (_input, init) => {
    auth = new Headers(init?.headers).get("authorization");
    return Response.json({});
  });
  setSessionToken("fixture");
  try {
    await api.hooks.send("test", "{}");
    expect(auth).toBeNull();
  } finally {
    setFetch(original);
    setSessionToken(null);
  }
});
