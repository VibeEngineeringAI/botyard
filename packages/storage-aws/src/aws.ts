import { ConditionFailedError, StorageError } from "@botyard/core";

export interface AwsFailure {
  name?: string;
  $metadata?: { httpStatusCode?: number };
  CancellationReasons?: { Code?: string }[];
}

export function failure(error: unknown): AwsFailure {
  return error && typeof error === "object" ? error as AwsFailure : {};
}

export async function aws<T>(operation: string, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof StorageError || error instanceof ConditionFailedError) throw error;
    const { name, $metadata } = failure(error);
    if (name === "ConditionalCheckFailedException" || $metadata?.httpStatusCode === 412) {
      throw new ConditionFailedError();
    }
    const status = $metadata?.httpStatusCode;
    throw new StorageError("aws_error", `Could not ${operation}${status ? ` (HTTP ${status})` : ""}.`);
  }
}

// All concurrent callers share initialization. A later call may retry a failed setup.
export function initializeOnce(initialize: () => Promise<void>) {
  let pending: Promise<void> | undefined;
  return () => pending ??= initialize().catch((error: unknown) => {
    pending = undefined;
    throw error;
  });
}
