import { FileDestination, type PublicDestination, type Viewer } from "@botyard/core";

const MiB = 1024 * 1024;
const GiB = 1024 * MiB;
const DAY_MS = 24 * 60 * 60 * 1000;

export interface LibraryLimits {
  /** Bytes one person's Library may hold (BOTYARD_LIBRARY_QUOTA_GIB). */
  quotaBytes: number;
  /** Largest single file (BOTYARD_LIBRARY_MAX_FILE_MIB). */
  maxFileBytes: number;
  /** Days an unpinned file is kept (BOTYARD_LIBRARY_RETENTION_DAYS). */
  retentionDays: number;
}

function wholeNumber(env: Record<string, string | undefined>, name: string, fallback: number): number {
  const raw = env[name]?.trim();
  if (raw === undefined || raw === "") return fallback;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1) throw new Error(`${name} must be a whole number of at least 1, not "${raw}".`);
  return value;
}

export function libraryLimits(env: Record<string, string | undefined>): LibraryLimits {
  return {
    quotaBytes: wholeNumber(env, "BOTYARD_LIBRARY_QUOTA_GIB", 100) * GiB,
    maxFileBytes: wholeNumber(env, "BOTYARD_LIBRARY_MAX_FILE_MIB", 20_480) * MiB,
    retentionDays: wholeNumber(env, "BOTYARD_LIBRARY_RETENTION_DAYS", 14),
  };
}

/**
 * Free space the volume under the local object store keeps (BOTYARD_COMPUTER_MIN_FREE_MIB, shared with the
 * computers; 0 turns the check off).
 */
export function minFreeBytes(env: Record<string, string | undefined>): number {
  const raw = env.BOTYARD_COMPUTER_MIN_FREE_MIB?.trim();
  if (raw === undefined || raw === "") return 1024 * MiB;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 0) throw new Error(`BOTYARD_COMPUTER_MIN_FREE_MIB must be a whole number, 0 or more, not "${raw}".`);
  return value * MiB;
}

export const retentionMs = (limits: LibraryLimits) => limits.retentionDays * DAY_MS;

/**
 * The destinations in BOTYARD_DESTINATIONS (a JSON array). An entry that is not a valid destination,
 * lacks the settings of its kind or repeats an id is logged and left out; the others still load.
 */
export function parseDestinations(raw: string | undefined, log: (message: string, extra?: Record<string, unknown>) => void): FileDestination[] {
  if (raw === undefined || raw.trim() === "") return [];
  let entries: unknown;
  try {
    entries = JSON.parse(raw);
  } catch {
    log("BOTYARD_DESTINATIONS is not valid JSON; no destinations are configured.");
    return [];
  }
  if (!Array.isArray(entries)) {
    log("BOTYARD_DESTINATIONS must be a JSON array of destinations; no destinations are configured.");
    return [];
  }
  const destinations: FileDestination[] = [];
  entries.forEach((entry, index) => {
    const parsed = FileDestination.safeParse(entry);
    const id = (entry as { id?: unknown } | null)?.id;
    const where = { index, ...(typeof id === "string" ? { id } : {}) };
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      log("A destination in BOTYARD_DESTINATIONS is invalid and was skipped.", { ...where, problem: `${issue?.path.join(".") ?? ""}: ${issue?.message ?? "invalid"}` });
      return;
    }
    const destination = parsed.data;
    const problem = destination.kind === "folder"
      ? (!destination.folder ? "a folder destination needs folder.path" : !destination.folder.path.startsWith("/") ? "folder.path must be an absolute path" : null)
      : (!destination.http ? "an http destination needs http.url" : !/^https?:$/.test(new URL(destination.http.url).protocol) ? "http.url must be an http or https URL" : null);
    if (problem) {
      log("A destination in BOTYARD_DESTINATIONS is invalid and was skipped.", { ...where, problem });
      return;
    }
    if (destinations.some((d) => d.id === destination.id)) {
      log("A destination in BOTYARD_DESTINATIONS repeats an id and was skipped.", where);
      return;
    }
    destinations.push(destination);
  });
  return destinations;
}

export function mayUse(viewer: Pick<Viewer, "role">, destination: FileDestination): boolean {
  return destination.access === "everyone" || viewer.role === "admin";
}

export function publicDestination(destination: FileDestination): PublicDestination {
  const { folder: _folder, http: _http, ...rest } = destination;
  return rest;
}
