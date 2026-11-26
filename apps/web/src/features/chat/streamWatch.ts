/**
 * What the client knows about the connection that carries the answer it is
 * reading. A bot's turn runs on the server whether or not anyone reads it, so
 * a connection that fails says nothing about the turn; this is how the chat
 * tells "the stream was lost" from "the server refused" and "the answer ended".
 */
export interface StreamWatch {
  /**
   * `waiting`: sent, no response yet. `open`: the response started and bytes may arrive.
   * `ended`: the server closed the stream. `refused`: the server answered with an error.
   * `broken`: the connection failed, or went silent and was given up on.
   */
  state: "idle" | "waiting" | "open" | "ended" | "refused" | "broken";
  /** The server started answering this request, so it has the message and a turn exists for it. */
  opened: boolean;
  /** When the request went out. */
  startedAt: number;
  /** When the last bytes arrived, keep-alive comments included (the request's start before any). */
  lastActivity: number;
}

export const idleWatch = (): StreamWatch => ({ state: "idle", opened: false, startedAt: 0, lastActivity: 0 });

/**
 * The server sends something at least every 15 seconds (PROTOCOL.md §2,
 * "Keep-alive"). A stream this quiet is one the browser or the network gave up
 * on without saying so, as phones do with a tab in the background.
 */
export const STREAM_SILENCE_MS = 45_000;

/**
 * Wraps a fetch so each request it makes is described by a fresh `StreamWatch`,
 * handed to `onRequest` before the request goes out.
 */
export function watchFetch(inner: typeof fetch, onRequest: (watch: StreamWatch) => void): typeof fetch {
  return async (input, init) => {
    const watch: StreamWatch = { state: "waiting", opened: false, startedAt: Date.now(), lastActivity: Date.now() };
    onRequest(watch);
    const failed = () => {
      // Whoever aborts on purpose has already said why (see `giveUp` in useConversationChat).
      if (watch.state === "waiting" || watch.state === "open") watch.state = init?.signal?.aborted ? "ended" : "broken";
    };
    let res: Response;
    try {
      res = await inner(input, init);
    } catch (error) {
      failed();
      throw error;
    }
    if (!res.ok || !res.body) {
      watch.state = "refused";
      return res;
    }
    watch.state = "open";
    watch.opened = true;
    watch.lastActivity = Date.now();
    const reader = res.body.getReader();
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          const { value, done } = await reader.read();
          watch.lastActivity = Date.now();
          if (done) {
            if (watch.state === "open") watch.state = "ended";
            controller.close();
          } else {
            controller.enqueue(value);
          }
        } catch (error) {
          failed();
          controller.error(error);
        }
      },
      cancel: (reason) => reader.cancel(reason),
    });
    return new Response(body, { status: res.status, statusText: res.statusText, headers: res.headers });
  };
}
