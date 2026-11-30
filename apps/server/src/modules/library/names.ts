import type { FileDestination } from "@botyard/core";
import { HttpError } from "../../context.ts";

/** Control characters, and the bidirectional overrides that can disguise an extension. */
const UNSAFE = /[\u0000-\u001f\u007f-\u009f‪-‮⁦-⁩]/;
/** What most file systems allow in one name, in bytes. */
const NAME_BYTES = 255;

/** Why `name` cannot name a Library file, or null when it can. */
export function nameProblem(name: string): string | null {
  if (!name.trim()) return "A file name cannot be empty.";
  if (name.length > 255) return "A file name can be at most 255 characters long.";
  if (/[/\\]/.test(name)) return "A file name cannot contain / or \\.";
  if (UNSAFE.test(name)) return "A file name cannot contain control characters.";
  if (name === "." || name === "..") return 'A file name cannot be "." or "..".';
  return null;
}

export function checkName(name: string): string {
  const problem = nameProblem(name);
  if (problem) throw new HttpError(400, "invalid_name", problem);
  return name;
}

/** A Library name made from a path on a computer: its last part, cleaned. */
export function nameFromPath(path: string): string {
  const base = path.split(/[\\/]/).filter(Boolean).pop() ?? "";
  const clean = [...base.replace(new RegExp(UNSAFE.source, "g"), "").trim()].slice(0, 255).join("");
  return nameProblem(clean) ? "file" : clean;
}

/** The parts of a folder path sent with a file, checked: relative, no "." or "..", no control characters. */
export function folderSegments(folder: string | undefined): string[] {
  const invalid = (message: string) => new HttpError(400, "invalid_folder", message);
  if (folder === undefined || folder === "" || folder === "/") return [];
  if (folder.startsWith("/") || folder.startsWith("\\")) throw invalid("The folder must be a path inside the destination, not an absolute path.");
  const segments = folder.replace(/\/$/, "").split("/");
  for (const segment of segments) {
    if (!segment) throw invalid("The folder path has an empty part (two slashes in a row).");
    if (segment === "." || segment === "..") throw invalid('The folder path cannot contain "." or "..".');
    if (segment.includes("\\")) throw invalid("The folder path cannot contain \\.");
    if (UNSAFE.test(segment)) throw invalid("The folder path cannot contain control characters.");
    if (Buffer.byteLength(segment) > NAME_BYTES) throw invalid("A folder name in the path is too long.");
  }
  return segments;
}

/** Checks the folder against what the destination accepts; throws `invalid_folder` with the choices. */
export function checkFolder(destination: FileDestination, segments: string[]): void {
  const path = segments.join("/");
  const allowed = segments.length === 0
    ? destination.folders.length === 0
    : destination.folders.some((f) => f === path || (destination.subfolders && path.startsWith(`${f}/`)));
  if (allowed) return;
  const choices = destination.folders.join(", ");
  throw new HttpError(400, "invalid_folder", destination.folders.length === 0
    ? `${destination.name} takes files only in its main folder, so leave the folder out.`
    : `${destination.name} takes files in ${destination.subfolders ? "these folders or folders below them" : "these folders"}: ${choices}.`);
}

/** Whether `name` fits in one file system entry, with room for the temporary name it is written under. */
export function fitsFileSystem(name: string): boolean {
  return Buffer.byteLength(name) <= NAME_BYTES;
}
