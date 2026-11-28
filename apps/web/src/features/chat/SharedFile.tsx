import { useEffect, useState, type ReactNode, type SyntheticEvent } from "react";
import { authedFetch } from "../../lib/api.ts";
import { apiUrl, credentialMode } from "../../lib/connection.ts";
import { bytes } from "../../lib/format.ts";
import { Button, Icon } from "../../ui/index.ts";
import { isPermanent } from "./imageCache.ts";

const FILE_ID = /^file_[0-9a-hjkmnp-tv-z]{26}$/;
/** The video types browsers play from a plain `src`. Others (Matroska, …) are offered as a download. */
const VIDEO_TYPES = new Set(["video/mp4", "video/webm", "video/quicktime"]);

export interface SharedFileInfo {
  fileId: string;
  name: string;
  mediaType: string;
  /** Absent when the tool did not report a usable size. */
  bytes?: number;
}

/**
 * The result of a finished `computer_share_file` call, or null when it is not one. The id ends up in
 * a URL, so nothing is built from an output whose id is not exactly a file id.
 */
export function parseSharedFile(output: unknown): SharedFileInfo | null {
  if (!output || typeof output !== "object") return null;
  const { fileId, name, mediaType, bytes: size } = output as Record<string, unknown>;
  if (typeof fileId !== "string" || !FILE_ID.test(fileId)) return null;
  if (typeof name !== "string" || !name.trim() || typeof mediaType !== "string") return null;
  return {
    fileId,
    name,
    mediaType: mediaType.split(";")[0]!.trim().toLowerCase(),
    ...(typeof size === "number" && Number.isFinite(size) && size >= 0 ? { bytes: size } : {}),
  };
}

/** Why the player is not shown. `gone` is final; `failed` may work if asked again. */
type Trouble = "gone" | "unplayable" | "failed";

/**
 * Asks the server for the file's first byte, to tell a file that is gone from one this browser
 * cannot play: the media element's own error does not say which.
 */
async function probe(url: string, signal: AbortSignal): Promise<"there" | "gone" | "failed"> {
  let response: Response;
  try {
    response = await authedFetch(url, { headers: { Range: "bytes=0-0" }, signal, redirect: "error" });
  } catch {
    return "failed";
  }
  // Only the status matters. A server that ignored the range would otherwise send the whole file.
  void response.body?.cancel().catch(() => {});
  // 416: the file is there but empty.
  if (response.ok || response.status === 416) return "there";
  return isPermanent(response.status) ? "gone" : "failed";
}

/**
 * A file a bot shared from its computer: a player for video and audio, and a download for everything.
 * The player and the link load straight from the server, never through script, so a large file is
 * streamed and seekable; the server sends every file as an attachment, and its name is only ever text here.
 */
export function SharedFile({ conversationId, file }: { conversationId: string; file: SharedFileInfo }) {
  const kind = VIDEO_TYPES.has(file.mediaType) ? "video" : file.mediaType.startsWith("audio/") ? "audio" : "file";
  const url = apiUrl(`/api/conversations/${encodeURIComponent(conversationId)}/files/${file.fileId}`);
  /** Set when the media element reports an error; `network` when it was the connection rather than the file. */
  const [mediaError, setMediaError] = useState<{ network: boolean } | null>(null);
  const [trouble, setTrouble] = useState<Trouble | null>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (!mediaError) return;
    const abort = new AbortController();
    void probe(url, abort.signal).then((found) => {
      if (abort.signal.aborted) return;
      setTrouble(found === "there" ? (mediaError.network ? "failed" : "unplayable") : found);
    });
    return () => abort.abort();
  }, [mediaError, url]);

  // A video or link element cannot send the bearer token the apps sign in with (see lib/connection.ts).
  if (credentialMode() !== "cookie") {
    return (
      <Frame name={file.name}>
        <FileRow file={file} icon />
        <p className="m-0 border-t border-line px-3.5 py-2.5 text-[13px] text-subtle">Open this chat in a web browser to play or download this file.</p>
      </Frame>
    );
  }

  const onError = (e: SyntheticEvent<HTMLMediaElement>) => setMediaError({ network: e.currentTarget.error?.code === 2 /* MEDIA_ERR_NETWORK */ });
  const message = trouble && (
    <>
      <p className="m-0">
        {trouble === "gone" ? "This file is no longer available."
          : trouble === "failed" ? `This ${kind} could not be loaded right now.`
          : kind === "video" ? "This video can't be played in this browser. Download it to watch it."
          : "This audio can't be played in this browser. Download it to listen to it."}
      </p>
      {trouble === "failed" && (
        <Button size="sm" onClick={() => {
          setMediaError(null);
          setTrouble(null);
          setAttempt((n) => n + 1);
        }}>
          Try again
        </Button>
      )}
    </>
  );
  return (
    <Frame name={file.name}>
      {kind === "video" && (
        // A fixed 16:9 box: the size of the video is not known until its metadata arrives, and the chat must not jump then.
        <div className="aspect-video border-b border-line bg-sunken">
          {message ? (
            <div className="flex size-full flex-col items-center justify-center gap-2 p-3 text-center text-sm text-subtle">{message}</div>
          ) : (
            <video key={attempt} controls playsInline preload="metadata" src={url} aria-label={file.name} onError={onError}
              className="block size-full object-contain" />
          )}
        </div>
      )}
      {kind === "audio" && (
        <div className="border-b border-line px-3 py-2.5">
          {message ? (
            <div className="flex flex-col items-start gap-2 text-sm text-subtle">{message}</div>
          ) : (
            <audio key={attempt} controls preload="none" src={url} aria-label={file.name} onError={onError} className="block w-full" />
          )}
        </div>
      )}
      <FileRow file={file} icon={kind === "file"} href={trouble === "gone" ? undefined : url} />
    </Frame>
  );
}

function Frame({ name, children }: { name: string; children: ReactNode }) {
  return (
    <section aria-label={`Shared file: ${name}`} className="w-full max-w-[560px] self-start overflow-hidden rounded-panel border border-line bg-surface">
      {children}
    </section>
  );
}

/** Name, size and the download. The name is cut short rather than wrapped, so the row keeps its height at any width. */
function FileRow({ file, icon, href }: { file: SharedFileInfo; icon: boolean; href?: string | undefined }) {
  return (
    <div className="flex items-center gap-3 px-3.5 py-2.5">
      {icon && <Icon.File size={20} className="shrink-0 text-subtle" />}
      <div className="flex min-w-0 flex-1 flex-col">
        <strong className="truncate font-semibold" title={file.name}>{file.name}</strong>
        {file.bytes !== undefined && <span className="truncate font-mono text-[12px] text-subtle">{bytes(file.bytes)}</span>}
      </div>
      {href && (
        <a href={href} download={file.name} aria-label={`Download ${file.name}`}
          className="touch-target inline-flex h-9 shrink-0 items-center rounded-control border border-line px-3.5 text-[13px] font-medium text-ink hover:bg-sunken hover:no-underline">
          Download
        </a>
      )}
    </div>
  );
}
