import { ConditionFailedError, StorageError } from "@botyard/core";

export function status(error: unknown): number | undefined {
  if (typeof error !== "object" || !error) return;
  if ("statusCode" in error && typeof error.statusCode === "number") return error.statusCode;
  if ("code" in error && typeof error.code === "number") return error.code;
  if ("cause" in error) return status(error.cause);
}

export async function azure<T>(operation: string, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof StorageError || error instanceof ConditionFailedError) throw error;
    const code = status(error);
    if (code === 413) throw new StorageError("too_large", "The request exceeds the Azure service size limit.");
    throw new StorageError(
      code === 429 ? "throttled" : "azure_error",
      `Azure could not ${operation}${code ? ` (HTTP ${code})` : ""}.`,
    );
  }
}
