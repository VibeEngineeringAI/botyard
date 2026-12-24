import type { SetupCheck } from "@botyard/core";
import { loadConfig } from "../app.ts";
import { openStorage } from "../storage.ts";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { runSetupChecks, type SetupCheckInput } from "./checks.ts";

/** Runs the checks against the stores the settings name. Safe beside a running server. */
export async function doctor(env: Record<string, string | undefined>): Promise<SetupCheck[]> {
  const config = loadConfig(env);
  // Opening SQLite would create an empty database; before first start there is nothing to look at.
  if (config.documents === "sqlite" && !existsSync(join(config.dataDir, "botyard.sqlite"))) {
    const checks = await runSetupChecks({ config, stores: { error: "" } });
    return checks.map((check) =>
      check.id === "documents" || check.id === "objects" ? { id: check.id, title: check.title, status: "todo", message: "Not started yet, so there is nothing to check." } : check,
    );
  }
  let stores: SetupCheckInput["stores"];
  try {
    stores = await openStorage(config);
  } catch (error) {
    stores = { error: error instanceof Error ? error.message : String(error) };
  }
  try {
    return await runSetupChecks({ config, stores });
  } finally {
    if (!("error" in stores)) await Promise.allSettled([stores.docs.close(), stores.objects.close()]);
  }
}

const MARK = { ok: "OK     ", todo: "TO DO  ", warning: "WARNING", error: "PROBLEM" } as const;

export function formatChecks(checks: readonly SetupCheck[]): string {
  const width = Math.max(...checks.map((check) => check.title.length));
  const indent = " ".repeat(MARK.ok.length + width + 4);
  const lines = checks.flatMap((check) => [
    `${MARK[check.status]}  ${check.title.padEnd(width)}  ${check.message}`,
    ...(check.fix ? [`${indent}${check.fix}`] : []),
  ]);
  const count = (status: SetupCheck["status"]) => checks.filter((check) => check.status === status).length;
  const problems = count("error");
  const summary = problems
    ? `${problems} ${problems === 1 ? "problem" : "problems"} to fix.`
    : count("warning") + count("todo")
      ? "Nothing is broken. See the notes above."
      : "Everything is ready.";
  return `${lines.join("\n")}\n\n${summary}\n`;
}
