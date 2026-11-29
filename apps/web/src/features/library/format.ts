/** Formatting and validation helpers for the Library UI. */
import type { LibraryFile } from "@botyard/core";
import { shortWhen } from "../../lib/format.ts";

const MINUTE_MS = 60_000;
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

/** Relative age of a file: "Just now", "12m ago", "3h ago", "2 days ago", or a short date. */
export function formatAge(createdAt: number, now = Date.now()): string {
  const diff = Math.max(0, now - createdAt);
  if (diff < MINUTE_MS) return "Just now";
  if (diff < HOUR_MS) return `${Math.floor(diff / MINUTE_MS)}m ago`;
  if (diff < DAY_MS) return `${Math.floor(diff / HOUR_MS)}h ago`;
  const days = Math.floor(diff / DAY_MS);
  if (days === 1) return "1 day ago";
  if (days < 7) return `${days} days ago`;
  return shortWhen(createdAt, now);
}

/** Retention status for a Library file ("Pinned" or "deleted in 12 days"). */
export function formatExpiry(file: Pick<LibraryFile, "pinned" | "expiresAt">, now = Date.now()): string | null {
  if (file.pinned) return "Pinned";
  if (file.expiresAt === undefined) return null;
  const remaining = file.expiresAt - now;
  if (remaining <= 0) return "deleting soon";
  if (remaining < HOUR_MS) return "deleted in under an hour";
  if (remaining < DAY_MS) {
    const hours = Math.max(1, Math.ceil(remaining / HOUR_MS));
    return hours === 1 ? "deleted in 1 hour" : `deleted in ${hours} hours`;
  }
  const days = Math.max(1, Math.ceil(remaining / DAY_MS));
  return days === 1 ? "deleted in 1 day" : `deleted in ${days} days`;
}

/** Validates a Library file name against packages/core's rules (1-255 chars, no slashes, not . or ..). */
export function validateFileName(raw: string): string | null {
  const name = raw.trim();
  if (!name) return "Enter a file name.";
  if (name.length > 255) return "File names can be at most 255 characters.";
  if (name.includes("/") || name.includes("\\")) return "File names cannot contain slashes.";
  if (name === "." || name === "..") return "Choose a different file name.";
  return null;
}

/** Joins a base folder from a destination with an optional subfolder text input. */
export function combineFolder(baseFolder: string, subfolder: string): string | undefined {
  const base = baseFolder.trim().replace(/^\/+|\/+$/g, "");
  const sub = subfolder.trim().replace(/^\/+|\/+$/g, "");
  if (base && sub) return `${base}/${sub}`;
  if (base) return base;
  if (sub) return sub;
  return undefined;
}

/** Preview of the destination-relative path a sent file will land at. */
export function formatTargetPath(folder: string | undefined, fileName: string): string {
  const cleanName = fileName.trim();
  if (!folder) return cleanName;
  return `${folder}/${cleanName}`;
}
