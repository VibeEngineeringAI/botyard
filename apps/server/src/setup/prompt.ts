import { createInterface } from "node:readline/promises";
import { Writable } from "node:stream";

export interface Prompt {
  say(text: string): void;
  /** Asks until `check` accepts; it returns the value to use or throws with what to change. */
  text(question: string, options?: { fallback?: string; optional?: boolean; check?: (answer: string) => string }): Promise<string>;
  /** Like `text`, without showing what is typed. */
  secret(question: string, options?: { optional?: boolean }): Promise<string>;
  choose<T extends string>(question: string, options: readonly { id: T; label: string }[], fallback: T): Promise<T>;
  close(): void;
}

export function terminalPrompt(input: NodeJS.ReadStream = process.stdin, out: NodeJS.WriteStream = process.stdout): Prompt {
  let hidden = false;
  const echo = new Writable({
    write(chunk, _encoding, done) {
      if (!hidden) out.write(chunk);
      done();
    },
  });
  const lines = createInterface({ input, output: echo, terminal: true });
  // Ctrl-C and Ctrl-D leave nothing half-written: files are only written at the end.
  const stopped = new AbortController();
  lines.on("SIGINT", () => stopped.abort());
  lines.on("close", () => stopped.abort());
  const ask = (question: string) => lines.question(question, { signal: stopped.signal });

  const text: Prompt["text"] = async (question, { fallback, optional, check } = {}) => {
    for (;;) {
      const answer = (await ask(`${question}${fallback ? ` [${fallback}]` : ""}: `)).trim() || fallback || "";
      if (!answer) {
        if (optional) return "";
        out.write("  This one is needed.\n");
        continue;
      }
      try {
        return check ? check(answer) : answer;
      } catch (error) {
        out.write(`  ${error instanceof Error ? error.message : String(error)}\n`);
      }
    }
  };
  return {
    say: (line) => void out.write(`${line}\n`),
    text,
    async secret(question, { optional } = {}) {
      for (;;) {
        out.write(`${question} (not shown): `);
        hidden = true;
        let answer: string;
        try {
          answer = (await ask("")).trim();
        } finally {
          hidden = false;
          out.write("\n");
        }
        if (answer || optional) return answer;
        out.write("  This one is needed.\n");
      }
    },
    async choose(question, options, fallback) {
      out.write(`${question}\n${options.map((option, i) => `  ${i + 1}. ${option.label}`).join("\n")}\n`);
      const picked = await text("Number", {
        fallback: String(options.findIndex((option) => option.id === fallback) + 1),
        check: (answer) => {
          if (!options[Number(answer) - 1]) throw new Error(`Type a number from 1 to ${options.length}.`);
          return answer;
        },
      });
      return options[Number(picked) - 1]!.id;
    },
    close: () => lines.close(),
  };
}
