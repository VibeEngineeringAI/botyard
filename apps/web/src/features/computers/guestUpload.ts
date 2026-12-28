/**
 * Sending a file to a computer through `POST /api/computers/:id/exec`, in pieces that each fit in one command.
 *
 * The pieces collect in a private hidden folder next to where the file will be, and only a complete file
 * gets its name, by a hard link: that is one step, and it fails when the name is taken. So nobody sees half
 * a file and nothing is ever replaced. A folder rather than a hidden file, because a piece that arrives after
 * the clean-up then has nowhere to go instead of creating the file anew.
 *
 * Every command can be sent again after a lost connection without doing its work twice.
 */
import { ApiError } from "../../lib/api.ts";
import { withinSession } from "../../lib/session.ts";
import { ComputerFilesError, EXIT, joinPath, mebibytes, nameProblem, quotePath, run, type TransferOptions } from "./guestFiles.ts";

/** Every piece is a command and a lease of its own: this is 63 of them. */
export const MAX_UPLOAD_BYTES = 2 * 1024 * 1024;
export const MAX_UPLOAD_FILES = 10;
/**
 * unkernel takes a command of at most 64 KiB, environment included (Linux itself: 128 KiB in one argument).
 * As base64 this leaves 20 KiB for the script and its path, enough for the longest path made of quotes.
 */
export const UPLOAD_CHUNK_BYTES = 33 * 1024;
const STAGE_PREFIX = ".botyard-upload-";
const RETRY_DELAYS_MS = [500, 1000, 2000];

/** Only what this upload made, by exact name: never a recursive delete, and a folder holding anything else stays. */
const REMOVE_STAGE = 'rm -f -- "$d/part" && rmdir -- "$d"';

export function beginUploadCommand(folder: string, name: string, stage: string): string {
  return `f=${quotePath(folder)}
t=${quotePath(joinPath(folder, name))}
d=${quotePath(stage)}
[ -e "$f" ] || exit ${EXIT.missing}
[ -d "$f" ] || exit ${EXIT.notFolder}
[ -w "$f" ] && [ -x "$f" ] || exit ${EXIT.readOnly}
if [ -e "$t" ] || [ -L "$t" ]; then exit ${EXIT.exists}; fi
mkdir -m 700 -- "$d" 2>/dev/null || [ -d "$d" ] || exit ${EXIT.notSaved}
: > "$d/part" || { ${REMOVE_STAGE}; exit ${EXIT.notSaved}; }`;
}

export function appendCommand(stage: string, offset: number, piece: Uint8Array): string {
  const end = offset + piece.length;
  return `p=${quotePath(joinPath(stage, "part"))}
s=$(stat -c %s -- "$p" 2>/dev/null)
[ "$s" != ${end} ] || exit 0
[ "$s" = ${offset} ] || exit ${EXIT.interrupted}
printf %s '${toBase64(piece)}' | base64 -d >> "$p" || exit ${EXIT.notSaved}
[ "$(stat -c %s -- "$p")" = ${end} ] || exit ${EXIT.notSaved}`;
}

/** `again`: an earlier try may have finished, and then its folder is gone and the file is there. */
export function publishCommand(folder: string, name: string, stage: string, size: number, again = false): string {
  return `t=${quotePath(joinPath(folder, name))}
d=${quotePath(stage)}
${again ? `if [ ! -e "$d" ] && [ -f "$t" ]; then exit 0; fi\n` : ""}[ "$(stat -c %s -- "$d/part" 2>/dev/null)" = ${size} ] || exit ${EXIT.interrupted}
if [ ! "$t" -ef "$d/part" ]; then
  if [ -e "$t" ] || [ -L "$t" ]; then exit ${EXIT.exists}; fi
  if ! ln -T -- "$d/part" "$t" 2>/dev/null; then
    if [ -e "$t" ] || [ -L "$t" ]; then exit ${EXIT.exists}; fi
    exit ${EXIT.notSaved}
  fi
fi
${REMOVE_STAGE}
exit 0`;
}

export function discardCommand(stage: string): string {
  return `d=${quotePath(stage)}
[ -d "$d" ] || exit 0
${REMOVE_STAGE}`;
}

function toBase64(piece: Uint8Array): string {
  let binary = "";
  // In parts: a call takes only so many arguments.
  for (let i = 0; i < piece.length; i += 8192) binary += String.fromCharCode(...piece.subarray(i, i + 8192));
  return btoa(binary);
}

/** `crypto.randomUUID` is missing on plain http addresses, where many people run Botyard. */
function randomName(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** The command may or may not have run. */
function isUnsure(error: unknown): boolean {
  if (error instanceof ComputerFilesError) return error.unsure;
  return error instanceof ApiError && [0, 502, 503, 504].includes(error.status);
}

/**
 * Puts `file` in `folder` under its own name, or rejects and leaves nothing there. When the tab, the
 * session or the computer ends midway, the clean-up can't run: a hidden folder with the unfinished part then
 * stays until someone deletes it. Nothing here guesses from a name that a folder is such a leftover.
 */
export function uploadFile(computerId: string, folder: string, file: File, { signal, mayRun, onProgress }: TransferOptions = {}): Promise<void> {
  return withinSession(async (session) => {
    const problem = nameProblem(file.name);
    if (problem) throw new ComputerFilesError(problem);
    if (file.size > MAX_UPLOAD_BYTES) throw new ComputerFilesError(`It is over ${mebibytes(MAX_UPLOAD_BYTES)}, the most that can be uploaded here.`);
    let data: Uint8Array;
    try {
      data = new Uint8Array(await file.arrayBuffer());
    } catch {
      throw new ComputerFilesError("Your browser couldn't read it. Folders can't be uploaded, only files.");
    }

    const stage = joinPath(folder, STAGE_PREFIX + randomName());
    /**
     * Cancelling waits for the command under way instead of dropping it, so that the clean-up comes after it.
     * A person may run two commands at once, so "too many" here is a short wait for their other ones.
     */
    const send = async (command: (again: boolean) => string, cancel?: AbortSignal) => {
      for (let attempt = 0; ; attempt++) {
        cancel?.throwIfAborted();
        try {
          await run(computerId, command(attempt > 0), { session, mayRun });
          return;
        } catch (error) {
          const delay = RETRY_DELAYS_MS[attempt];
          const busy = error instanceof ApiError && error.code === "too_many_commands";
          if (delay === undefined || !(busy || isUnsure(error))) throw error;
          await new Promise((resolve) => setTimeout(resolve, delay));
        }
      }
    };

    let staged = false;
    try {
      await send(() => beginUploadCommand(folder, file.name, stage), signal);
      staged = true;
      for (let sent = 0; sent < data.length; ) {
        const piece = data.subarray(sent, sent + UPLOAD_CHUNK_BYTES);
        await send(() => appendCommand(stage, sent, piece), signal);
        sent += piece.length;
        onProgress?.(sent, data.length);
      }
      signal?.throwIfAborted();
      try {
        // Not cancellable: from here on the file may already be there.
        await send((again) => publishCommand(folder, file.name, stage, data.length, again));
      } catch (error) {
        if (!isUnsure(error)) throw error;
        throw new ComputerFilesError("The connection was lost at the very end. Check the folder to see whether the file arrived.");
      }
    } catch (error) {
      // The reason for the failure is what the person needs, not that the clean-up failed as well.
      if (staged || isUnsure(error)) await send(() => discardCommand(stage)).catch(() => {});
      throw error;
    }
  });
}
