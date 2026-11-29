/**
 * Chat tool rendering for the four Library tools:
 * - `library_save`: compact file row with link to Library
 * - `library_load`: compact file row with link to Library
 * - `library_list`: collapsed list of files and destinations
 * - `library_send`: approval card body + result card with destination path and `next` hint
 */
import { Link } from "@tanstack/react-router";
import type { ReactNode } from "react";
import { bytes } from "../../lib/format.ts";
import { Icon, Mono, Pill, Spinner } from "../../ui/index.ts";
import { LibraryIcon, SendToIcon } from "../../ui/libraryIcons.tsx";
import { StatusBadge, ToolBlock, verb } from "./toolBlock.tsx";
import { num, str, toolStatus, type ToolView } from "./tools.ts";

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

function baseName(path: string | undefined): string | undefined {
  if (!path) return undefined;
  const parts = path.split(/[\\/]/).filter(Boolean);
  return parts.at(-1);
}

const count = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

// ---------------------------------------------------------------------------------------------------------------
// Approval card body for library_send

/** Input keys the library_send approval shows in its own body rather than in the generic parameter list. */
export function libraryShownInBody(view: ToolView): string[] {
  if (view.name === "library_send") return ["file", "destination", "folder", "name"];
  return [];
}

/** Destination, folder and file name for a pending `library_send` approval card. */
export function LibrarySendRequest({ view }: { view: ToolView }) {
  const destination = str(view.input.destination);
  const folder = str(view.input.folder);
  const fileRef = str(view.input.file);
  const fileName = str(view.input.name) ?? fileRef;

  return (
    <dl
      aria-label="Send details"
      className="m-0 grid grid-cols-[minmax(84px,auto)_minmax(0,1fr)] gap-x-3 gap-y-1.5 text-[13px] max-shell:flex max-shell:flex-col max-shell:gap-1.5"
    >
      <div className="contents max-shell:block">
        <dt className="text-subtle">Destination</dt>
        <dd className="m-0 min-w-0 font-medium [overflow-wrap:anywhere]">{destination ?? "Not specified"}</dd>
      </div>
      <div className="contents max-shell:block">
        <dt className="text-subtle">Folder</dt>
        <dd className="m-0 min-w-0 font-mono text-[12.5px] [overflow-wrap:anywhere]">{folder ?? "Root"}</dd>
      </div>
      <div className="contents max-shell:block">
        <dt className="text-subtle">File name</dt>
        <dd className="m-0 min-w-0 font-mono text-[12.5px] [overflow-wrap:anywhere]">{fileName ?? "Not specified"}</dd>
      </div>
      {fileRef && fileName && fileRef !== fileName && (
        <div className="contents max-shell:block">
          <dt className="text-subtle">Library file</dt>
          <dd className="m-0 min-w-0 font-mono text-[12.5px] text-subtle [overflow-wrap:anywhere]">{fileRef}</dd>
        </div>
      )}
    </dl>
  );
}

// ---------------------------------------------------------------------------------------------------------------
// Tool call blocks

export function LibraryToolBlock({ view, fallback }: { view: ToolView; fallback: ReactNode }) {
  switch (view.name.toLowerCase()) {
    case "library_save":
      return <LibrarySaveRow view={view} />;
    case "library_load":
      return <LibraryLoadRow view={view} />;
    case "library_list":
      return <LibraryListBlock view={view} />;
    case "library_send":
      return <LibrarySendResultBlock view={view} fallback={fallback} />;
    default:
      return <>{fallback}</>;
  }
}

function LibrarySaveRow({ view }: { view: ToolView }) {
  const status = toolStatus(view);
  const out = isObject(view.output) ? view.output : {};
  const path = str(view.input.path);
  const name = str(out.name) ?? str(view.input.name) ?? baseName(path) ?? "file";
  const size = num(out.bytes);
  const action = verb(status, {
    running: "Saving",
    done: "Saved",
    denied: "Didn't save",
    waiting: "Wants to save",
    error: "Couldn't save",
  });

  return (
    <div
      role="note"
      aria-label={`Library save: ${name}`}
      className="flex flex-wrap items-center gap-2.5 rounded-panel border border-line bg-surface px-3 py-2 text-[13px]"
    >
      <LibraryIcon size={16} className="shrink-0 text-subtle" />
      <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">
        <span className="text-subtle">{action} </span>
        <strong className="font-semibold text-ink">{name}</strong>
        <span className="text-subtle"> to Library</span>
        {size !== undefined && <Mono className="ml-2 text-[12px] text-subtle">{bytes(size)}</Mono>}
        {status === "error" && view.errorText && <span className="text-danger"> · {view.errorText}</span>}
      </span>
      {status === "running" && <Spinner size={12} className="shrink-0 text-busy" />}
      {status === "done" && (
        <Link to="/library" className="shrink-0 text-[13px] font-medium text-accent hover:underline">
          Open Library
        </Link>
      )}
    </div>
  );
}

function LibraryLoadRow({ view }: { view: ToolView }) {
  const status = toolStatus(view);
  const out = isObject(view.output) ? view.output : {};
  const fileRef = str(view.input.file) ?? "file";
  const path = str(out.path) ?? str(view.input.path);
  const size = num(out.bytes);
  const action = verb(status, {
    running: "Loading",
    done: "Loaded",
    denied: "Didn't load",
    waiting: "Wants to load",
    error: "Couldn't load",
  });

  return (
    <div
      role="note"
      aria-label={`Library load: ${fileRef}`}
      className="flex flex-wrap items-center gap-2.5 rounded-panel border border-line bg-surface px-3 py-2 text-[13px]"
    >
      <LibraryIcon size={16} className="shrink-0 text-subtle" />
      <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">
        <span className="text-subtle">{action} </span>
        <strong className="font-semibold text-ink">{fileRef}</strong>
        {path && (
          <>
            <span className="text-subtle"> to </span>
            <Mono className="text-[12.5px] text-ink">{path}</Mono>
          </>
        )}
        {size !== undefined && <Mono className="ml-2 text-[12px] text-subtle">{bytes(size)}</Mono>}
        {status === "error" && view.errorText && <span className="text-danger"> · {view.errorText}</span>}
      </span>
      {status === "running" && <Spinner size={12} className="shrink-0 text-busy" />}
      {status === "done" && (
        <Link to="/library" className="shrink-0 text-[13px] font-medium text-accent hover:underline">
          Open Library
        </Link>
      )}
    </div>
  );
}

interface ListedLibraryFile {
  id: string;
  name: string;
  bytes?: number;
  pinned: boolean;
}

interface ListedDestination {
  id: string;
  name: string;
  description?: string;
  folders: string[];
}

function parseLibraryList(output: unknown): { items: ListedLibraryFile[]; destinations: ListedDestination[] } | null {
  if (!isObject(output) || !Array.isArray(output.items)) return null;
  const items: ListedLibraryFile[] = output.items.filter(isObject).flatMap((item) => {
    const id = str(item.id);
    const name = str(item.name);
    if (!id || !name) return [];
    return [{ id, name, bytes: num(item.bytes), pinned: item.pinned === true }];
  });
  const destinations: ListedDestination[] = Array.isArray(output.destinations)
    ? output.destinations.filter(isObject).flatMap((d) => {
        const id = str(d.id);
        const name = str(d.name);
        if (!id || !name) return [];
        const folders = Array.isArray(d.folders) ? d.folders.filter((f): f is string => typeof f === "string" && f.length > 0) : [];
        return [{ id, name, description: str(d.description), folders }];
      })
    : [];
  return { items, destinations };
}

function LibraryListBlock({ view }: { view: ToolView }) {
  const status = toolStatus(view);
  const query = str(view.input.query);
  const label = "Tool call: list Library";
  const icon = <LibraryIcon size={16} />;
  const title = (
    <>
      {verb(status, {
        running: "Checking Library",
        done: "Checked Library",
        denied: "Didn't check Library",
        waiting: "Wants to check Library",
        error: "Couldn't check Library",
      })}
      {query && <> for “{query}”</>}
    </>
  );

  if (status === "error") {
    return (
      <ToolBlock label={label} icon={icon} title={title} status={<StatusBadge status={status} />} defaultOpen>
        {view.errorText ? <p className="m-0 px-3.5 py-2.5 text-[13px] text-danger">{view.errorText}</p> : undefined}
      </ToolBlock>
    );
  }
  if (status !== "done") {
    return <ToolBlock label={label} icon={icon} title={title} status={<StatusBadge status={status} />} defaultOpen={false} />;
  }

  const parsed = parseLibraryList(view.output);
  if (!parsed) {
    return <ToolBlock label={label} icon={icon} title={title} status={<StatusBadge status="done" />} defaultOpen={false} />;
  }

  const metaParts = [count(parsed.items.length, "file", "files")];
  if (parsed.destinations.length > 0) metaParts.push(count(parsed.destinations.length, "destination", "destinations"));

  return (
    <ToolBlock label={label} icon={icon} title={title} status={null} meta={<span className="font-sans">{metaParts.join(" · ")}</span>} defaultOpen={false}>
      <div className="flex flex-col pb-1">
        <div>
          <div className="flex items-center justify-between px-3.5 pt-2.5">
            <p className="m-0 label-caps">Files</p>
            <Link to="/library" className="text-[12px] font-medium text-accent hover:underline">
              Open Library
            </Link>
          </div>
          {parsed.items.length > 0 ? (
            <ul aria-label="Library files" className="m-0 flex list-none flex-col divide-y divide-line p-0">
              {parsed.items.map((item) => (
                <li key={item.id} className="flex min-w-0 flex-wrap items-center gap-2 px-3.5 py-2 text-[13px]">
                  <Icon.File size={14} className="shrink-0 text-subtle" />
                  <span className="min-w-0 flex-1 font-medium [overflow-wrap:anywhere]">{item.name}</span>
                  {item.pinned && <Pill tone="accent">Pinned</Pill>}
                  {item.bytes !== undefined && <Mono className="text-[12px] text-subtle">{bytes(item.bytes)}</Mono>}
                </li>
              ))}
            </ul>
          ) : (
            <p className="m-0 px-3.5 py-2 text-[13px] text-subtle">
              {query ? `No Library files matched “${query}”.` : "No files in your Library."}
            </p>
          )}
        </div>

        {parsed.destinations.length > 0 && (
          <div>
            <p className="m-0 px-3.5 pt-2.5 label-caps">Destinations</p>
            <ul aria-label="Destinations" className="m-0 flex list-none flex-col divide-y divide-line p-0">
              {parsed.destinations.map((dest) => (
                <li key={dest.id} className="flex min-w-0 flex-col gap-0.5 px-3.5 py-2 text-[13px]">
                  <span className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                    <strong className="font-medium text-ink">{dest.name}</strong>
                    {dest.folders.length > 0 && <Mono className="text-[12px] text-subtle">{dest.folders.join(", ")}</Mono>}
                  </span>
                  {dest.description && <span className="text-subtle [overflow-wrap:anywhere]">{dest.description}</span>}
                </li>
              ))}
            </ul>
          </div>
        )}
      </div>
    </ToolBlock>
  );
}

interface ParsedSendResult {
  destination: string;
  /** The destination's display name (older results only have its id). */
  destinationName: string;
  path: string;
  bytes?: number;
  next?: string;
  message?: string;
}

export function parseLibrarySendResult(output: unknown): ParsedSendResult | null {
  if (!isObject(output)) return null;
  const destination = str(output.destination);
  const path = str(output.path);
  if (!destination || !path) return null;
  return {
    destination,
    destinationName: str(output.destinationName) ?? destination,
    path,
    bytes: num(output.bytes),
    next: str(output.next),
    message: str(output.message),
  };
}

function LibrarySendResultBlock({ view, fallback }: { view: ToolView; fallback: ReactNode }) {
  const status = toolStatus(view);
  const fileLabel = str(view.input.name) ?? str(view.input.file) ?? "a file";
  const destLabel = str(view.input.destination) ?? "destination";

  if (status !== "done") {
    const action = verb(status, {
      running: "Sending",
      done: "Sent",
      denied: "Didn't send",
      waiting: "Wants to send",
      error: "Couldn't send",
    });
    return (
      <div role="note" className="flex items-start gap-2 text-[13px] text-subtle">
        <SendToIcon size={15} className="mt-px shrink-0" />
        <span className="min-w-0 [overflow-wrap:anywhere]">
          {action} <strong className="font-semibold text-ink">{fileLabel}</strong> to <strong className="font-semibold text-ink">{destLabel}</strong>
          {status === "error" && view.errorText && <span className="text-danger">: {view.errorText}</span>}
        </span>
        {status === "running" && <Spinner size={12} className="mt-0.5 shrink-0 text-busy" />}
      </div>
    );
  }

  const result = parseLibrarySendResult(view.output);
  if (!result) return <>{fallback}</>;

  return (
    <section
      aria-label={`Sent to ${result.destinationName}`}
      className="flex flex-col gap-2 rounded-panel border border-line bg-surface p-3 text-[13px]"
    >
      <div className="flex flex-wrap items-center gap-2">
        <SendToIcon size={15} className="shrink-0 text-subtle" />
        <strong className="min-w-0 font-semibold [overflow-wrap:anywhere]">
          Sent to {result.destinationName}
        </strong>
        {result.bytes !== undefined && <Mono className="text-[12px] text-subtle">{bytes(result.bytes)}</Mono>}
        <span className="ml-auto">
          <Pill tone="ready" dot>
            Sent
          </Pill>
        </span>
      </div>
      <code aria-label="Destination path" className="block break-all rounded-control bg-sunken px-3 py-1.5 font-mono text-[12.5px] text-ink">
        {result.path}
      </code>
      {result.message && <p className="m-0 [overflow-wrap:anywhere]">{result.message}</p>}
      {result.next && (
        <div role="note" className="flex items-start gap-2 rounded-control border border-line px-3 py-2 text-subtle">
          <Icon.Info size={15} className="mt-px shrink-0 text-accent" />
          <span className="min-w-0 [overflow-wrap:anywhere]">{result.next}</span>
        </div>
      )}
      <Link to="/library" className="self-start text-[13px] font-medium text-accent hover:underline">
        Open Library
      </Link>
    </section>
  );
}
