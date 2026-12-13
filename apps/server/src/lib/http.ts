import type { Context } from "hono";
import type { z } from "zod";
import { ConditionFailedError, StorageError, type Doc, type DocumentStore, type QueryOptions } from "@botyard/core";
import { HttpError } from "../context.ts";

/** Parses and validates a JSON request body, answering 400 with the first problem found. */
export async function readJson<S extends z.ZodType>(c: Context, schema: S): Promise<z.output<S>> {
  let raw: unknown;
  try {
    raw = await c.req.json();
  } catch {
    throw new HttpError(400, "invalid_json", "Request body is not valid JSON");
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const where = issue?.path.length ? `${issue.path.join(".")}: ` : "";
    throw new HttpError(400, "invalid_request", `${where}${issue?.message ?? "Invalid request"}`);
  }
  return parsed.data;
}

/** Turns thrown errors into the API's error shape. */
export function errorResponse(error: unknown): { status: number; body: { error: { code: string; message: string; details?: Record<string, unknown> } } } {
  if (error instanceof HttpError) {
    return { status: error.status, body: { error: { code: error.code, message: error.message, ...(error.details ? { details: error.details } : {}) } } };
  }
  if (error instanceof ConditionFailedError) {
    return { status: 409, body: { error: { code: "conflict", message: "The record changed or already exists. Reload and try again." } } };
  }
  if (error instanceof StorageError && error.code.startsWith("invalid")) {
    return { status: 400, body: { error: { code: error.code, message: error.message } } };
  }
  const coded = error as { name?: string; code?: unknown; message?: string };
  if (coded?.name === "CoordinatorError" && typeof coded.code === "string") {
    const status = coded.code === "not_found" ? 404 : coded.code === "capacity" ? 503 : coded.code === "backup_failed" ? 502 : 409;
    return { status, body: { error: { code: coded.code, message: coded.message ?? "Computer error" } } };
  }
  return { status: 500, body: { error: { code: "internal", message: "Something went wrong on the server." } } };
}

/** Reads every page of a partition query. Use only where the result is known to be small. */
export async function queryAll<T>(docs: DocumentStore, pk: string, options: Omit<QueryOptions, "cursor"> = {}): Promise<Doc<T>[]> {
  const all: Doc<T>[] = [];
  let cursor: string | undefined;
  do {
    const page = await docs.query<T>(pk, { ...options, limit: options.limit ?? 500, ...(cursor ? { cursor } : {}) });
    all.push(...page.items);
    cursor = page.cursor;
  } while (cursor);
  return all;
}

/**
 * Read-modify-write with optimistic concurrency. `change` gets the current
 * data (or null) and returns the new data, or null to leave it as it is.
 * Retries when another writer got in first.
 */
export async function update<T extends object>(
  docs: DocumentStore,
  pk: string,
  sk: string,
  change: (current: T | null) => T | null | Promise<T | null>,
  attempts = 8,
): Promise<T | null> {
  for (let attempt = 0; ; attempt++) {
    const current = await docs.get<T>(pk, sk);
    const next = await change(current ? current.data : null);
    if (next === null) return current ? current.data : null;
    try {
      await docs.put(pk, sk, next, { condition: current ? { version: current.version } : "absent" });
      return next;
    } catch (error) {
      if (!(error instanceof ConditionFailedError) || attempt + 1 >= attempts) throw error;
      await new Promise((resolve) => setTimeout(resolve, 5 * 2 ** attempt * Math.random()));
    }
  }
}
