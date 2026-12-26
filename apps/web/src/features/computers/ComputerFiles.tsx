import { useEffect, useRef, useState, type DragEvent, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { Computer } from "@botyard/core";
import { errorMessage, type List } from "../../lib/api.ts";
import { cn } from "../../lib/cn.ts";
import { bytes } from "../../lib/format.ts";
import { LocalTime } from "../../lib/LocalTime.tsx";
import { qk } from "../../lib/queryKeys.ts";
import { isSessionChanged } from "../../lib/session.ts";
import { CopyButton } from "../../ui/CopyButton.tsx";
import { Button, CodeBlock, Dialog, EmptyState, Field, Icon, IconButton, Input, Menu, QueryState, useToast, type MenuItem } from "../../ui/index.ts";
import { UploadIcon } from "../../ui/libraryIcons.tsx";
import {
  createFolder,
  deleteEntry,
  isSystemFolder,
  joinPath,
  listFolder,
  mebibytes,
  nameProblem,
  normalizePath,
  parentPath,
  previewFile,
  renameEntry,
  type FileEntry,
  type FolderListing,
} from "./guestFiles.ts";
import { MAX_UPLOAD_FILES } from "./guestUpload.ts";
import { InterruptedUpload, TRANSFER_LIMIT, downloadWorkspaceFile, uploadWorkspaceFile, type TransferPhase, type WorkspaceTransferOptions } from "./workspaceFiles.ts";
import { canOperate } from "./model.ts";
import { oneShot } from "./oneShot.ts";

/**
 * Not under `qk.computers`: listing a folder takes a lease, which announces a change to the computer,
 * and that must not list the folder again.
 */
const filesKey = (computerId: string) => ["computer-files", computerId] as const;

/** Each read is a command that keeps the computer awake, so only the person's own clicks cause one. */
const onDemand = { retry: false, refetchOnWindowFocus: false, refetchOnReconnect: false } as const;

const DOWNLOAD_LIMIT = mebibytes(TRANSFER_LIMIT);
const UPLOAD_LIMIT = mebibytes(TRANSFER_LIMIT);

/** The upload or download under way. `done` and `total` are bytes of the current file. */
interface Transfer {
  label: string;
  done: number;
  total: number;
  cancelled: boolean;
  phase?: TransferPhase;
  controller: AbortController;
}

type Asking = { type: "go" } | { type: "new-folder" } | { type: "rename"; entry: FileEntry } | { type: "delete"; entry: FileEntry };

/** Browse the files on a running computer. For admins: it works through the admin-only command route. */
export function ComputerFiles({ computer }: { computer: Computer }) {
  // A command sent in any other state would boot the computer.
  if (!canOperate(computer)) {
    return (
      <EmptyState title="Files aren't available" icon={<FolderIcon />}>
        They can be browsed while {computer.name} is running.
      </EmptyState>
    );
  }
  return <FileManager key={computer.id} computer={computer} />;
}

function FileManager({ computer }: { computer: Computer }) {
  const client = useQueryClient();
  const toast = useToast();
  const region = useRef<HTMLElement>(null);
  /** Null is the home folder, whose path only the computer knows. */
  const [path, setPath] = useState<string | null>(null);
  const [preview, setPreview] = useState<{ path: string; entry: FileEntry } | null>(null);
  /** The file just previewed, to put focus back on. */
  const [returnTo, setReturnTo] = useState<string | null>(null);
  const [showHidden, setShowHidden] = useState(false);
  // A search only filters the loaded entries. Typing must never send commands to the guest.
  const [filter, setFilter] = useState<string | null>(null);
  const find = useRef<HTMLButtonElement>(null);
  const [asking, setAsking] = useState<Asking | null>(null);

  const folder = useQuery({
    queryKey: [...filesKey(computer.id), "folder", path],
    queryFn: ({ signal }) => listFolder(computer.id, path, signal),
    ...onDemand,
  });
  const here = folder.data?.path ?? path;
  const locked = here === null || isSystemFolder(here);

  const open = (next: string | null) => {
    setPreview(null);
    setReturnTo(null);
    setFilter(null);
    setPath(next);
    // What was clicked is about to go away; keep the keyboard in the file manager.
    region.current?.focus();
  };

  const [transfer, setTransfer] = useState<Transfer | null>(null);
  const [paused, setPaused] = useState<{ folder: string; files: File[]; interruption: InterruptedUpload } | null>(null);
  const picker = useRef<HTMLInputElement>(null);
  const [dragging, setDragging] = useState(false);

  /** Runs one upload or download with its progress shown. It goes on when the person looks at something else. */
  const track = async (work: (step: (label: string, total: number) => WorkspaceTransferOptions, signal: AbortSignal) => Promise<void>) => {
    const controller = new AbortController();
    const step = (label: string, total: number): WorkspaceTransferOptions => {
      setTransfer({ label, done: 0, total, cancelled: controller.signal.aborted, controller });
      return {
        signal: controller.signal,
        // Read from the cache, since this component is gone by the time a stopped computer's files are.
        mayRun: () => {
          const now = client.getQueryData<List<Computer>>(qk.computers.list)?.items.find((c) => c.id === computer.id);
          return !now || canOperate(now);
        },
        onPhase: (phase) => setTransfer(t => t && t.phase !== phase ? { ...t, phase } : t),
        onProgress: (done, all) => setTransfer((t) => t && { ...t, done, total: all }),
      };
    };
    try {
      await work(step, controller.signal);
    } catch (error) {
      if (isSessionChanged(error)) return; // Not for whoever is signed in now.
      if (!controller.signal.aborted) throw error;
    } finally {
      setTransfer(null);
    }
  };

  const download = useMutation({
    ...oneShot,
    mutationFn: (file: { path: string; name: string; size: number }) =>
      track(async (step) => saveBlob(await downloadWorkspaceFile(computer.id, file.path, file.size, step(`Downloading ${file.name}`, file.size)), file.name)),
    onError: (error) => toast.error(errorMessage(error)),
  });

  const upload = useMutation({
    ...oneShot,
    mutationFn: ({ folder: into, files }: { folder: string; files: File[] }) =>
      track(async (step, signal) => {
        const sent: string[] = [];
        const failed: { name: string; reason: string }[] = [];
        for (const [i, file] of files.entries()) {
          const label = `Uploading ${file.name}${files.length > 1 ? ` (${i + 1} of ${files.length})` : ""}`;
          try {
            await uploadWorkspaceFile(computer.id, into, file, step(label, file.size));
            sent.push(file.name);
          } catch (error) {
            if (isSessionChanged(error)) throw error;
            if (error instanceof InterruptedUpload) {
              setPaused({ folder: into, files: files.slice(i), interruption: error });
              break;
            }
            if (signal.aborted) break;
            failed.push({ name: file.name, reason: errorMessage(error) });
          }
        }
        if (sent.length) toast.success(sent.length === 1 ? `Uploaded ${sent[0]}.` : `Uploaded ${sent.length} files.`);
        if (failed.length) {
          toast.error(
            <>
              {failed.map(({ name, reason }, i) => (
                <span key={i} className="block break-words">
                  Couldn't upload {name}. {reason}
                </span>
              ))}
            </>,
          );
        }
      }),
    onError: (error) => toast.error(errorMessage(error)),
    onSettled: () => void client.invalidateQueries({ queryKey: [...filesKey(computer.id), "folder"] }),
  });

  const transferring = upload.isPending || download.isPending;
  const canUpload = !paused && !locked && !!folder.data && !preview && !transferring;
  const startUpload = (files: File[]) => {
    if (!files.length || !canUpload) return;
    if (files.length > MAX_UPLOAD_FILES) return toast.error(`Choose at most ${MAX_UPLOAD_FILES} files at a time.`);
    upload.mutate({ folder: here, files });
  };

  // Always taken when it is a file, or dropping one where it can't go would make the browser leave the page to open it.
  const onDrag = (event: DragEvent) => {
    if (!event.dataTransfer.types.includes("Files")) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = canUpload ? "copy" : "none";
    setDragging(canUpload);
  };

  const itemActions = (at: string, entry: FileEntry): MenuItem[] => {
    const target = joinPath(at, entry.name);
    return [
      ...(entry.kind === "file"
        ? [
            {
              label: entry.size > TRANSFER_LIMIT ? `Download (over ${DOWNLOAD_LIMIT}, too large)` : "Download",
              disabled: entry.size > TRANSFER_LIMIT || transferring,
              onSelect: () => download.mutate({ path: target, name: entry.name, size: entry.size }),
            },
          ]
        : []),
      {
        label: "Copy path",
        onSelect: () =>
          void navigator.clipboard.writeText(target).then(
            () => toast.success("Path copied."),
            () => toast.error("Your browser didn't allow copying."),
          ),
      },
      { label: "Rename…", disabled: isSystemFolder(at), separatorBefore: true, onSelect: () => setAsking({ type: "rename", entry }) },
      { label: "Delete…", danger: true, disabled: isSystemFolder(at), onSelect: () => setAsking({ type: "delete", entry }) },
    ];
  };

  return (
    <section
      ref={region}
      tabIndex={-1}
      aria-label={`Files on ${computer.name}`}
      className={cn(
        "@container flex h-full min-h-0 min-w-0 flex-col overflow-auto rounded-panel border bg-surface outline-none",
        dragging ? "border-accent" : "border-line",
      )}
      onDragEnter={onDrag}
      onDragOver={onDrag}
      onDragLeave={(event) => {
        if (!(event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget))) setDragging(false);
      }}
      onDrop={(event) => {
        if (!event.dataTransfer.types.includes("Files")) return;
        event.preventDefault();
        setDragging(false);
        startUpload([...event.dataTransfer.files]);
      }}
    >
      <div className={cn(
        "flex shrink-0 items-center gap-1 border-b border-line px-2 py-1.5 @max-md:flex-wrap @max-md:gap-y-0 @max-md:pt-0",
        preview && "@max-md:hidden",
      )}>
        <div className="flex min-w-0 flex-1 items-center gap-1 @max-md:basis-full">
          <IconButton label="Home folder" size="sm" className="shrink-0 max-shell:size-11" onClick={() => open(null)}>
            <HomeIcon />
          </IconButton>
          <Breadcrumbs path={here} onOpen={open} />
          <IconButton
            label="Up one folder"
            size="lg"
            className="shrink-0 @md:hidden"
            disabled={!here || here === "/"}
            onClick={() => here && open(parentPath(here))}
          >
            <Icon.Send size={18} className="-rotate-90" />
          </IconButton>
        </div>
        <input
          ref={picker}
          type="file"
          multiple
          hidden
          aria-label="Files to upload"
          onChange={(event) => {
            const files = [...(event.target.files ?? [])];
            event.target.value = ""; // So that choosing the same file again counts as a change.
            startUpload(files);
          }}
        />
        {filter !== null && (
          <Input
            type="search"
            aria-label="Find in folder"
            placeholder="Find in folder"
            autoFocus
            autoCapitalize="off"
            autoComplete="off"
            autoCorrect="off"
            spellCheck={false}
            enterKeyHint="done"
            disabled={!!preview}
            className="min-w-0 flex-1 max-shell:min-h-11 max-shell:text-[16px] @md:max-w-48"
            value={filter}
            onChange={(event) => setFilter(event.target.value)}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing) return;
              if (event.key === "Enter") event.currentTarget.blur();
              if (event.key === "Escape") {
                event.preventDefault();
                event.stopPropagation();
                setFilter(null);
                find.current?.focus();
              }
            }}
          />
        )}
        <IconButton
          ref={find}
          label={filter === null ? "Find in folder" : "Close search"}
          size="sm"
          className="shrink-0 max-shell:size-11"
          disabled={!!preview || !folder.data}
          onClick={() => setFilter(filter === null ? "" : null)}
        >
          {filter === null ? <Icon.Search size={18} /> : <Icon.Close size={18} />}
        </IconButton>
        <Button
          aria-label={`Upload files (up to ${UPLOAD_LIMIT} each)`}
          title={`Upload files (up to ${UPLOAD_LIMIT} each)`}
          size="sm"
          variant="ghost"
          className={cn(
            "shrink-0 max-shell:min-h-11 @max-md:flex-1 @max-md:bg-sunken @max-md:text-accent @md:w-[30px] @md:px-0",
            filter !== null && "@max-md:hidden",
          )}
          disabled={!canUpload}
          onClick={() => picker.current?.click()}
        >
          <UploadIcon size={17} />
          <span className="@md:hidden">Upload</span>
        </Button>
        <IconButton
          label="Refresh"
          size="sm"
          className={cn("shrink-0 max-shell:size-11", filter !== null && "@max-md:hidden")}
          disabled={folder.isFetching}
          onClick={() => void client.invalidateQueries({ queryKey: filesKey(computer.id), refetchType: "active" })}
        >
          <Icon.Retry size={16} className={cn(folder.isFetching && "animate-spin motion-reduce:animate-none")} />
        </IconButton>
        <Menu
          trigger={
            <IconButton label="Folder actions" size="sm" className="max-shell:size-11">
              <Icon.More size={18} />
            </IconButton>
          }
          items={[
            { label: "New folder…", disabled: locked || !folder.data, onSelect: () => setAsking({ type: "new-folder" }) },
            { label: "Go to folder…", onSelect: () => setAsking({ type: "go" }) },
            { label: showHidden ? "Hide hidden files" : "Show hidden files", separatorBefore: true, onSelect: () => setShowHidden((on) => !on) },
          ]}
        />
      </div>

      {paused && !transfer && (
        <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-line bg-sunken px-3 py-2">
          <div className="min-w-0 flex-1 basis-40 @max-md:basis-full">
            <p role="status" className="m-0 text-sm font-medium text-ink [overflow-wrap:anywhere]">{paused.interruption.message}</p>
            <p className="m-0 flex gap-2 text-xs text-subtle">
              <bdi className="min-w-0 flex-1 truncate">{paused.files[0]?.name}</bdi>
              <span className="shrink-0">{bytes(paused.interruption.offset)} sent</span>
            </p>
            <p className="mt-1 mb-0 text-xs text-subtle">Resume within 10 minutes. After a reload, select the same file again.</p>
          </div>
          <Button size="sm" className="max-shell:min-h-11 @max-md:flex-1" variant="primary" disabled={transferring} onClick={() => {
            setPaused(null);
            upload.mutate({ folder: paused.folder, files: paused.files });
          }}>Resume</Button>
          <Button size="sm" className="max-shell:min-h-11 @max-md:flex-1" variant="ghost" onClick={() => {
            paused.interruption.discard();
            setPaused(null);
          }}>Discard</Button>
        </div>
      )}

      {transfer && (
        <TransferStatus
          transfer={transfer}
          onCancel={() => {
            transfer.controller.abort();
            setTransfer((t) => t && { ...t, cancelled: true });
          }}
        />
      )}

      {preview ? (
        <Preview
          computerId={computer.id}
          path={preview.path}
          entry={preview.entry}
          downloading={download.isPending}
          busy={transferring}
          onDownload={() => download.mutate({ path: preview.path, name: preview.entry.name, size: preview.entry.size })}
          onBack={() => {
            setReturnTo(preview.entry.name);
            setPreview(null);
          }}
        />
      ) : (
        <div key={path} className="min-h-14 flex-1 overflow-y-auto">
          <QueryState query={folder} errorTitle="Couldn't open this folder">
            {(listing) => (
              <Listing
                listing={listing}
                filter={filter ?? ""}
                showHidden={showHidden}
                emptyHint={locked ? undefined : `Upload files up to ${UPLOAD_LIMIT} each.`}
                focusName={returnTo}
                onShowHidden={() => setShowHidden(true)}
                onOpen={(entry) => {
                  const target = joinPath(listing.path, entry.name);
                  if (entry.opensAsFolder) open(target);
                  else setPreview({ path: target, entry });
                }}
                actions={(entry) => itemActions(listing.path, entry)}
              />
            )}
          </QueryState>
        </div>
      )}

      {asking && (
        <AskDialog
          asking={asking}
          folder={here ?? "/"}
          computerId={computer.id}
          onClose={() => setAsking(null)}
          onGo={(next) => {
            setAsking(null);
            open(next);
          }}
        />
      )}
    </section>
  );
}

function TransferStatus({ transfer, onCancel }: { transfer: Transfer; onCancel: () => void }) {
  const { label, done, total, cancelled, phase } = transfer;
  const percent = total > 0 ? Math.min(100, Math.floor((done / total) * 100)) : 0;
  const publishing = phase === "saving";
  const status = cancelled ? "Cancelling…" : phase === "retrying" ? "Retrying connection…"
    : phase === "checking" ? "Checking for an unfinished upload…" : publishing ? "Copying to the computer…" : null;
  return (
    <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-line px-3 py-2">
      <div className="min-w-0 flex-1 basis-36 @max-md:basis-full">
        <p className="m-0 flex gap-2 text-[12px] text-subtle">
          <span className="min-w-0 flex-1 truncate" title={label}>
            <bdi>{label}</bdi>
          </span>
          <span className="shrink-0 font-mono">{publishing ? "Saving…" : percent + "%"}</span>
        </p>
        {status ? <p role="status" className="m-0 text-xs text-subtle">{status}</p>
          : total >= 1024 * 1024 && <p className="m-0 text-xs text-subtle">{bytes(done)} of {bytes(total)}</p>}
        <div role="progressbar" aria-label={label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent} className="mt-1.5 h-1 overflow-hidden rounded-full bg-sunken">
          <div className="h-full bg-accent transition-[width] motion-reduce:transition-none" style={{ width: `${percent}%` }} />
        </div>
      </div>
      {(phase === "uploading" || (phase === "retrying" && label.startsWith("Uploading") && done < total)) && (
        <Button size="sm" className="max-shell:min-h-11 @max-md:flex-1" disabled={cancelled} onClick={() => transfer.controller.abort("pause")}>Pause</Button>
      )}
      <Button size="sm" className="max-shell:min-h-11 @max-md:flex-1" disabled={cancelled} onClick={onCancel}>
        Cancel
      </Button>
    </div>
  );
}

function Breadcrumbs({ path, onOpen }: { path: string | null; onOpen: (path: string) => void }) {
  const names = path === null ? [] : path.split("/").filter(Boolean);
  const crumbs = [{ name: "/", path: "/" }, ...names.map((name, i) => ({ name, path: `/${names.slice(0, i + 1).join("/")}` }))];
  const list = useRef<HTMLOListElement>(null);
  // In a deep folder the end of the path matters most.
  useEffect(() => {
    if (list.current) list.current.scrollLeft = list.current.scrollWidth;
  }, [path]);
  return (
    <nav aria-label="Folder path" className="min-w-0 flex-1">
      <ol ref={list} className="m-0 flex list-none items-center overflow-x-auto p-0 font-mono text-[12.5px] [scrollbar-width:none]">
        {crumbs.map((crumb, i) => (
          <li key={crumb.path} className="flex shrink-0 items-center">
            {i > 1 && (
              <span aria-hidden="true" className="text-subtle">
                /
              </span>
            )}
            <button
              type="button"
              aria-label={i === 0 ? "Top folder" : undefined}
              title={crumb.path}
              aria-current={path !== null && i === crumbs.length - 1 ? "location" : undefined}
              onClick={() => onOpen(crumb.path)}
              className="touch-target max-w-[min(24ch,55cqw)] cursor-pointer truncate rounded-control px-1.5 py-1 text-subtle hover:bg-sunken hover:text-ink focus-visible:-outline-offset-2 aria-[current]:text-ink max-shell:min-h-11 max-shell:min-w-11 max-shell:text-[13px]"
            >
              <bdi>{crumb.name}</bdi>
            </button>
          </li>
        ))}
      </ol>
    </nav>
  );
}

function Listing({
  listing,
  filter,
  showHidden,
  emptyHint,
  focusName,
  onShowHidden,
  onOpen,
  actions,
}: {
  listing: FolderListing;
  filter: string;
  showHidden: boolean;
  emptyHint?: string;
  focusName: string | null;
  onShowHidden: () => void;
  onOpen: (entry: FileEntry) => void;
  actions: (entry: FileEntry) => MenuItem[];
}) {
  const needle = filter.toLowerCase();
  const matches = needle ? listing.entries.filter((entry) => entry.name.toLowerCase().includes(needle)) : listing.entries;
  const shown = showHidden ? matches : matches.filter((entry) => !entry.name.startsWith("."));
  const hidden = matches.length - shown.length;
  const emptyTitle = needle
    ? hidden ? "Only hidden items match." : "No matching files or folders"
    : hidden ? "Only hidden files here" : "This folder is empty";
  const missing = listing.total - listing.entries.length;
  const back = useRef<HTMLButtonElement>(null);
  useEffect(() => back.current?.focus(), []);

  return (
    <>
      {shown.length === 0 ? (
        <EmptyState
          title={emptyTitle}
          icon={<FolderIcon />}
          action={hidden > 0 ? <Button size="sm" onClick={onShowHidden}>Show hidden files</Button> : undefined}
        >
          {needle ? !hidden && "Try a different name." : emptyHint}
        </EmptyState>
      ) : (
        <ul aria-label="Files and folders" className="m-0 list-none p-1">
          {shown.map((entry, i) => (
            <li key={`${i}:${entry.name}`} className="flex items-center gap-1 rounded-control pr-1 hover:bg-sunken">
              <button
                ref={entry.name === focusName ? back : undefined}
                type="button"
                disabled={!entry.usable || entry.kind === "other"}
                onClick={() => onOpen(entry)}
                className="flex min-h-10 min-w-0 flex-1 cursor-pointer items-center gap-2.5 rounded-control px-2 text-left text-[13px] text-ink focus-visible:-outline-offset-2 disabled:cursor-default disabled:text-subtle pointer-coarse:min-h-11 @max-md:min-h-14 @max-md:py-1.5 @max-md:text-[15px]"
              >
                <span className={cn("shrink-0", entry.opensAsFolder ? "text-accent" : "text-subtle")}>
                  {entry.opensAsFolder ? <FolderIcon size={17} /> : <Icon.File size={17} />}
                </span>
                <span className="flex min-w-0 flex-1 flex-col @md:contents">
                  <span className="min-w-0 [overflow-wrap:anywhere] @max-md:line-clamp-2 @md:flex-1 @md:truncate" title={entry.name}>
                    <bdi>{entry.name}</bdi>
                    {entry.opensAsFolder && <span className="sr-only"> (folder)</span>}
                    {entry.kind === "link" && <span className="text-subtle"> (link)</span>}
                    {entry.kind === "other" && <span className="text-subtle"> (not a regular file)</span>}
                  </span>
                  <span className="flex flex-wrap gap-x-2 text-[12px] text-subtle @md:contents">
                    {entry.kind === "file" && <span className="shrink-0 font-mono">{bytes(entry.size)}</span>}
                    <LocalTime at={entry.modifiedAt} show="shortWhen" className="shrink-0 @md:w-[72px] @md:text-right" />
                  </span>
                </span>
              </button>
              {entry.usable ? (
                <Menu
                  trigger={
                    <IconButton label={`Actions for ${entry.name}`} size="sm" className="max-shell:size-11">
                      <Icon.More size={18} />
                    </IconButton>
                  }
                  items={actions(entry)}
                />
              ) : (
                <span className="pr-1 text-[12px] text-subtle">Unreadable name</span>
              )}
            </li>
          ))}
        </ul>
      )}
      {missing > 0 && (
        <p role="note" className="m-0 border-t border-line px-4 py-3 text-[12px] text-subtle">
          This folder has {listing.total.toLocaleString()} items. {listing.entries.length.toLocaleString()} are loaded; use “Go to folder…” to open a folder that isn't listed.
        </p>
      )}
    </>
  );
}

function Preview({
  computerId,
  path,
  entry,
  downloading,
  busy,
  onDownload,
  onBack,
}: {
  computerId: string;
  path: string;
  entry: FileEntry;
  downloading: boolean;
  /** Another file is on its way. */
  busy: boolean;
  onDownload: () => void;
  onBack: () => void;
}) {
  const query = useQuery({
    queryKey: [...filesKey(computerId), "preview", path],
    queryFn: ({ signal }) => previewFile(computerId, path, signal),
    // The contents go when the preview closes, and are read anew when it opens.
    gcTime: 0,
    ...onDemand,
  });
  const back = useRef<HTMLButtonElement>(null);
  useEffect(() => back.current?.focus(), []);
  // Links have the size of the link itself; only reading one tells the file's.
  const size = query.data?.size ?? (entry.kind === "file" ? entry.size : undefined);
  const tooLarge = size !== undefined && size > TRANSFER_LIMIT;
  return (
    <div className="flex min-h-0 flex-1 flex-col @max-md:min-h-44">
      <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-line px-2 py-2">
        <IconButton ref={back} label="Back to folder" size="sm" className="max-shell:size-11" onClick={onBack}>
          <Icon.Back size={18} />
        </IconButton>
        <div className="min-w-[9ch] flex-1 @max-md:basis-[calc(100%-3.25rem)]">
          <h3 className="m-0 text-[13px] font-medium [overflow-wrap:anywhere] @max-md:max-h-16 @max-md:overflow-y-auto @max-md:text-[15px] @md:truncate" title={entry.name}>
            <bdi>{entry.name}</bdi>
          </h3>
          {size !== undefined && <p className="m-0 font-mono text-[12px] text-subtle">{bytes(size)}</p>}
        </div>
        {query.data?.text && (
          <CopyButton className="max-shell:min-h-11 @max-md:flex-1" value={query.data.text} label={query.data.truncated ? "the shown text" : "the file's text"} />
        )}
        <Button size="sm" className="max-shell:min-h-11 @max-md:flex-1" loading={downloading} disabled={tooLarge || busy} title={tooLarge ? `Files over ${DOWNLOAD_LIMIT} can't be downloaded here.` : undefined} onClick={onDownload}>
          Download
        </Button>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto">
        <QueryState query={query} errorTitle="Couldn't open this file">
          {(file) =>
            file.text === null ? (
              <EmptyState title="No preview" icon={<Icon.File />}>
                This file isn't text.{tooLarge ? ` It is over ${DOWNLOAD_LIMIT}, so ask the bot to share it in the chat.` : " Download it to open it."}
              </EmptyState>
            ) : file.text === "" ? (
              <EmptyState title="This file is empty" icon={<Icon.File />} />
            ) : (
              <>
                {file.truncated && (
                  <p role="note" className="m-0 border-b border-line px-4 py-2 text-[12px] text-subtle">
                    Showing the beginning of the file.
                  </p>
                )}
                <CodeBlock label={`Contents of ${entry.name}`} className="min-h-full">
                  {file.text}
                </CodeBlock>
              </>
            )
          }
        </QueryState>
      </div>
    </div>
  );
}

/** One dialog for each question; it stays open with the reason when the computer refuses. */
function AskDialog({
  asking,
  folder,
  computerId,
  onClose,
  onGo,
}: {
  asking: Asking;
  folder: string;
  computerId: string;
  onClose: () => void;
  onGo: (path: string) => void;
}) {
  const client = useQueryClient();
  const toast = useToast();
  const [value, setValue] = useState(asking.type === "rename" ? asking.entry.name : asking.type === "go" ? folder : "");
  const [problem, setProblem] = useState<string | null>(null);

  const change = useMutation({
    ...oneShot,
    mutationFn: async (): Promise<string> => {
      switch (asking.type) {
        case "new-folder":
          await createFolder(computerId, joinPath(folder, value));
          return `Created ${value}.`;
        case "rename":
          await renameEntry(computerId, joinPath(folder, asking.entry.name), joinPath(folder, value));
          return `Renamed to ${value}.`;
        case "delete":
          await deleteEntry(computerId, joinPath(folder, asking.entry.name), asking.entry.kind);
          return `Deleted ${asking.entry.name}.`;
        case "go":
          throw new Error("Going to a folder changes nothing on the computer.");
      }
    },
    onSuccess: (done) => {
      toast.success(done);
      onClose();
    },
    // After a failure too: a lost connection does not say whether the change was made.
    onSettled: () => void client.invalidateQueries({ queryKey: [...filesKey(computerId), "folder"] }),
  });

  const submit = () => {
    if (change.isPending) return;
    if (asking.type === "go") {
      const target = normalizePath(value.trim());
      if (target === null) setProblem("Enter a full path, starting with /.");
      else onGo(target);
      return;
    }
    if (asking.type !== "delete") {
      const wrong = nameProblem(value);
      if (wrong) return setProblem(wrong);
      if (asking.type === "rename" && value === asking.entry.name) return onClose();
    }
    change.mutate();
  };
  const close = () => {
    // The answer needs somewhere to show.
    if (!change.isPending) onClose();
  };
  const error = problem ?? (change.error ? errorMessage(change.error) : null);
  const field = (label: string, hint?: string): ReactNode => (
    <Field label={label} hint={hint} error={error} className="[overflow-wrap:anywhere]">
      {({ id, describedBy, invalid }) => (
        <Input
          id={id}
          aria-describedby={describedBy}
          aria-invalid={invalid || undefined}
          autoFocus
          autoCapitalize="off"
          autoCorrect="off"
          enterKeyHint={asking.type === "go" ? "go" : "done"}
          className="max-shell:min-h-11 max-shell:text-[16px]"
          autoComplete="off"
          spellCheck={false}
          value={value}
          onChange={(e) => {
            setValue(e.target.value);
            setProblem(null);
            if (change.error) change.reset();
          }}
        />
      )}
    </Field>
  );
  const footer = (label: string, danger = false) => (
    <>
      <Button onClick={close} disabled={change.isPending}>
        Cancel
      </Button>
      <Button type="submit" variant={danger ? "danger" : "primary"} loading={change.isPending}>
        {label}
      </Button>
    </>
  );

  switch (asking.type) {
    case "go":
      return (
        <Dialog open className="max-shell:phone-form" onClose={close} onSubmit={submit} title="Go to folder" footer={footer("Open")}>
          {field("Folder path")}
        </Dialog>
      );
    case "new-folder":
      return (
        <Dialog open className="max-shell:phone-form" onClose={close} onSubmit={submit} title="New folder" footer={footer("Create")}>
          {field("Name", `In ${folder}`)}
        </Dialog>
      );
    case "rename":
      return (
        <Dialog open className="max-shell:phone-form" onClose={close} onSubmit={submit} title={<span className="block truncate">Rename <bdi>{asking.entry.name}</bdi></span>} footer={footer("Rename")}>
          {field("New name", "An existing file is never replaced.")}
        </Dialog>
      );
    case "delete":
      return (
        <Dialog open className="max-shell:phone-form" onClose={close} onSubmit={submit} title={<span className="block truncate">Delete <bdi>{asking.entry.name}</bdi>?</span>} footer={footer("Delete", true)}>
          <p className="m-0 break-all font-mono text-[12.5px]">{joinPath(folder, asking.entry.name)}</p>
          <p className="m-0 mt-2 text-[13px] text-subtle">
            {asking.entry.kind === "link"
              ? "Only the link is deleted, not what it points to. This can't be undone here."
              : asking.entry.kind === "folder"
                ? "Only an empty folder can be deleted here. This can't be undone here."
                : "This can't be undone here."}
          </p>
          {error && (
            <p role="alert" className="m-0 mt-3 text-[13px] text-danger">
              {error}
            </p>
          )}
        </Dialog>
      );
  }
}

function saveBlob(blob: Blob, name: string): void {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = name;
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  // Some browsers start reading the address only after the click has returned.
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

function FolderIcon({ size = 20 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.75} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M3 6h6l2 2.5h10V19H3z" />
    </svg>
  );
}

function HomeIcon() {
  return (
    <svg width={16} height={16} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.75} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M4 11l8-7 8 7M6 9.5V20h12V9.5" />
    </svg>
  );
}
