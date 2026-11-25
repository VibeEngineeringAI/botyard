import { ConditionFailedError, StorageError } from "@botyard/core";

export function status(error: unknown): number {
  return Number(error && typeof error === "object" && "code" in error ? error.code : NaN);
}

export function storageFailure(service: string, error: unknown): never {
  if (error instanceof StorageError || error instanceof ConditionFailedError) throw error;
  throw new StorageError("storage_error", `The ${service} operation failed.`, { cause: error });
}
