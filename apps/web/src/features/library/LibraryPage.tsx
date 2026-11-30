import { useEffect, useMemo, useRef, useState, type DragEvent } from "react";
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { Bot, LibraryFile } from "@botyard/core";
import { errorMessage } from "../../lib/api.ts";
import { cn } from "../../lib/cn.ts";
import { credentialMode } from "../../lib/connection.ts";
import { bytes } from "../../lib/format.ts";
import { BREAKPOINTS, useMediaQuery } from "../../lib/media.ts";
import { libraryApi, libraryQk, useLibraryEvents } from "../../lib/library.ts";
import {
  BotAvatar,
  Button,
  Card,
  EmptyState,
  ErrorState,
  Icon,
  IconButton,
  Input,
  ListSkeleton,
  Menu,
  Mono,
  PageHeader,
  Pill,
  Table,
  useToast,
  type MenuItem,
} from "../../ui/index.ts";
import { DownloadIcon, LibraryIcon, SendToIcon, UploadIcon } from "../../ui/libraryIcons.tsx";
import { useBotMap } from "../computers/hooks.ts";
import { DeleteDialog } from "./DeleteDialog.tsx";
import { formatAge, formatExpiry } from "./format.ts";
import { RenameDialog } from "./RenameDialog.tsx";
import { SendDialog } from "./SendDialog.tsx";
import { UsageBar } from "./UsageBar.tsx";

interface UploadItem {
  id: string;
  name: string;
  loaded: number;
  total: number;
  status: "uploading" | "error";
  error?: string;
  abort: AbortController;
}

function useDebounced(value: string, ms: number): string {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    const t = setTimeout(() => setDebounced(value), ms);
    return () => clearTimeout(t);
  }, [value, ms]);
  return debounced;
}

function hasFiles(e: DragEvent): boolean {
  return Array.from(e.dataTransfer?.types ?? []).includes("Files");
}

/** /library: the signed-in person's Library of uploaded and bot-saved files. */
export function LibraryPage() {
  useLibraryEvents();
  const client = useQueryClient();
  const toast = useToast();
  const { byId: bots } = useBotMap();

  const [searchText, setSearchText] = useState("");
  const query = useDebounced(searchText.trim(), 150);

  const filesQuery = useInfiniteQuery({
    queryKey: libraryQk.list(query),
    queryFn: ({ pageParam, signal }) => libraryApi.list({ ...(query ? { q: query } : {}), ...(pageParam ? { cursor: pageParam } : {}) }, signal),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.cursor,
    placeholderData: (prev) => prev,
    refetchOnMount: "always",
  });

  const usageQuery = useQuery({
    queryKey: libraryQk.usage,
    queryFn: ({ signal }) => libraryApi.usage(signal),
    refetchOnMount: "always",
  });

  const items = useMemo(() => {
    const seen = new Set<string>();
    const out: LibraryFile[] = [];
    for (const page of filesQuery.data?.pages ?? []) {
      for (const file of page.items) {
        if (seen.has(file.id)) continue;
        seen.add(file.id);
        out.push(file);
      }
    }
    return out;
  }, [filesQuery.data]);

  const [renameTarget, setRenameTarget] = useState<LibraryFile | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<LibraryFile | null>(null);
  const [sendTarget, setSendTarget] = useState<LibraryFile | null>(null);
  const [downloadingId, setDownloadingId] = useState<string | null>(null);

  const [uploads, setUploads] = useState<UploadItem[]>([]);
  const uploadSeq = useRef(0);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const dragDepth = useRef(0);
  const [dragging, setDragging] = useState(false);

  const pinMutation = useMutation({
    mutationFn: ({ id, pinned }: { id: string; pinned: boolean }) => libraryApi.update(id, { pinned }),
    onSuccess: (updated) => {
      void client.invalidateQueries({ queryKey: libraryQk.lists });
      void client.invalidateQueries({ queryKey: libraryQk.detail(updated.id) });
      toast.success(updated.pinned ? `Pinned ${updated.name}.` : `Unpinned ${updated.name}.`);
    },
    onError: (err) => {
      toast.error(errorMessage(err));
    },
  });

  // Uploads belong to this page: leaving it cancels them rather than letting them run on unseen.
  const uploadsRef = useRef<UploadItem[]>([]);
  uploadsRef.current = uploads;
  const uploading = uploads.some((u) => u.status === "uploading");
  useEffect(() => () => {
    for (const u of uploadsRef.current) if (u.status === "uploading") u.abort.abort();
  }, []);
  useEffect(() => {
    if (!uploading) return;
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [uploading]);

  /** Why a file cannot be uploaded, judged before sending it: a server refusal mid-upload often reads as a network error. */
  const uploadProblem = (file: File, reserved: number): string | null => {
    const usage = usageQuery.data;
    if (!usage) return null;
    if (file.size > usage.maxFileBytes) return `${file.name} is larger than the ${bytes(usage.maxFileBytes)} a Library file may be.`;
    if (usage.bytes + reserved + file.size > usage.quotaBytes) return `${file.name} does not fit: your Library has ${bytes(Math.max(0, usage.quotaBytes - usage.bytes - reserved))} left.`;
    return null;
  };

  const startUploads = (fileList: FileList | File[]) => {
    const files = Array.from(fileList);
    if (files.length === 0) return;

    let reserved = uploadsRef.current.filter((u) => u.status === "uploading").reduce((sum, u) => sum + u.total, 0);
    for (const file of files) {
      const problem = uploadProblem(file, reserved);
      if (problem) {
        toast.error(problem);
        continue;
      }
      reserved += file.size;
      const id = `up_${++uploadSeq.current}`;
      const abort = new AbortController();
      const entry: UploadItem = {
        id,
        name: file.name,
        loaded: 0,
        total: file.size,
        status: "uploading",
        abort,
      };
      setUploads((prev) => [entry, ...prev]);

      void libraryApi
        .upload(file, {
          name: file.name,
          signal: abort.signal,
          onProgress: ({ loaded, total }) => {
            setUploads((prev) => prev.map((u) => (u.id === id ? { ...u, loaded, total } : u)));
          },
        })
        .then((created) => {
          setUploads((prev) => prev.filter((u) => u.id !== id));
          void client.invalidateQueries({ queryKey: libraryQk.lists });
          void client.invalidateQueries({ queryKey: libraryQk.usage });
          toast.success(`Uploaded ${created.name}.`);
        })
        .catch((err: unknown) => {
          if (err instanceof DOMException && err.name === "AbortError") {
            setUploads((prev) => prev.filter((u) => u.id !== id));
            return;
          }
          const msg = errorMessage(err);
          setUploads((prev) => prev.map((u) => (u.id === id ? { ...u, status: "error", error: msg } : u)));
          toast.error(msg);
        });
    }
  };

  const cancelUpload = (entry: UploadItem) => {
    entry.abort.abort();
    setUploads((prev) => prev.filter((u) => u.id !== entry.id));
  };

  const dismissUpload = (id: string) => {
    setUploads((prev) => prev.filter((u) => u.id !== id));
  };

  const openFilePicker = () => {
    fileInputRef.current?.click();
  };

  const handleDownload = async (file: LibraryFile) => {
    if (downloadingId === file.id) return;
    setDownloadingId(file.id);
    try {
      await libraryApi.download(file.id, file.name);
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setDownloadingId((cur) => (cur === file.id ? null : cur));
    }
  };

  const handleDragEnter = (e: DragEvent) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    dragDepth.current += 1;
    setDragging(true);
  };

  const handleDragOver = (e: DragEvent) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "copy";
  };

  const handleDragLeave = (e: DragEvent) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    dragDepth.current = Math.max(0, dragDepth.current - 1);
    if (dragDepth.current === 0) setDragging(false);
  };

  const handleDrop = (e: DragEvent) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    dragDepth.current = 0;
    setDragging(false);
    if (e.dataTransfer.files?.length) startUploads(e.dataTransfer.files);
  };

  const isCookieMode = credentialMode() === "cookie";
  const roomy = useMediaQuery(BREAKPOINTS.shell);
  const now = Date.now();

  const subtitle = usageQuery.data
    ? `${usageQuery.data.files} ${usageQuery.data.files === 1 ? "file" : "files"} · ${bytes(usageQuery.data.bytes)} used`
    : filesQuery.isPending
      ? "Loading…"
      : `${items.length} ${items.length === 1 ? "file" : "files"}`;

  return (
    <main
      className="relative flex min-w-0 flex-1 flex-col overflow-y-auto bg-ground"
      onDragEnter={handleDragEnter}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
    >
      <input
        ref={fileInputRef}
        type="file"
        multiple
        aria-label="Upload files to Library"
        className="sr-only"
        onChange={(e) => {
          if (e.target.files?.length) startUploads(e.target.files);
          e.target.value = "";
        }}
      />

      <PageHeader
        title="Library"
        subtitle={subtitle}
        actions={
          <Button variant="primary" icon={<UploadIcon size={15} />} onClick={openFilePicker}>
            Upload
          </Button>
        }
      />

      {dragging && (
        <div
          role="region"
          aria-label="Drop files to upload"
          className="pointer-events-none fixed inset-0 z-40 flex items-center justify-center bg-scrim p-6"
        >
          <div className="flex flex-col items-center gap-2 rounded-panel border-2 border-dashed border-accent bg-surface px-8 py-6 text-center">
            <UploadIcon size={28} className="text-accent" />
            <p className="m-0 font-display text-[16px] font-semibold text-ink">Drop files to upload to your Library</p>
            <p className="m-0 text-[13px] text-subtle">Files are stored in your private Library.</p>
          </div>
        </div>
      )}

      <div className="flex flex-col gap-4 p-4 shell:p-6">
        {usageQuery.data && <UsageBar usage={usageQuery.data} />}

        {uploads.length > 0 && (
          <section aria-label="Uploads" className="flex flex-col gap-2">
            {uploads.map((u) => {
              const pct = u.total > 0 ? Math.min(100, Math.round((u.loaded / u.total) * 100)) : 0;
              return (
                <Card key={u.id} className="flex flex-col gap-2 px-4 py-3">
                  <div className="flex items-center gap-2.5">
                    <UploadIcon size={16} className={cn("shrink-0", u.status === "error" ? "text-danger" : "text-accent")} />
                    <span className="min-w-0 flex-1 truncate text-[13px] font-medium text-ink" title={u.name}>
                      {u.name}
                    </span>
                    {u.status === "uploading" ? (
                      <>
                        <Mono className="shrink-0 text-[12px] text-subtle">
                          {bytes(u.loaded)} / {bytes(u.total)} ({pct}%)
                        </Mono>
                        <Button size="sm" variant="ghost" onClick={() => cancelUpload(u)}>
                          Cancel
                        </Button>
                      </>
                    ) : (
                      <IconButton label={`Dismiss failed upload ${u.name}`} size="sm" onClick={() => dismissUpload(u.id)}>
                        <Icon.Close size={14} />
                      </IconButton>
                    )}
                  </div>
                  {u.status === "uploading" ? (
                    <div
                      role="progressbar"
                      aria-label={`Uploading ${u.name}`}
                      aria-valuenow={pct}
                      aria-valuemin={0}
                      aria-valuemax={100}
                      className="h-1.5 w-full overflow-hidden rounded-full bg-sunken"
                    >
                      <div className="h-full rounded-full bg-accent transition-[width]" style={{ width: `${pct}%` }} />
                    </div>
                  ) : (
                    <p role="alert" className="m-0 text-[13px] text-danger">
                      {u.error}
                    </p>
                  )}
                </Card>
              );
            })}
          </section>
        )}

        <div className="flex flex-wrap items-center gap-3">
          <div className="relative min-w-0 flex-1 sm:max-w-sm">
            <Icon.Search size={15} className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-subtle" />
            <Input
              type="search"
              aria-label="Search Library files"
              placeholder="Search files…"
              value={searchText}
              onChange={(e) => setSearchText(e.target.value)}
              className="pl-9"
            />
          </div>
          {searchText && (
            <Button size="sm" variant="ghost" onClick={() => setSearchText("")}>
              Clear
            </Button>
          )}
          <span className="hidden text-[12px] text-subtle shell:ml-auto shell:inline">Drag and drop files anywhere on this page to upload.</span>
        </div>

        {filesQuery.isPending ? (
          <Card>
            <ListSkeleton rows={4} label="Loading Library files" />
          </Card>
        ) : filesQuery.isError ? (
          <Card>
            <ErrorState message={errorMessage(filesQuery.error)} onRetry={() => void filesQuery.refetch()} />
          </Card>
        ) : items.length === 0 ? (
          <Card>
            {query ? (
              <EmptyState
                icon={<Icon.Search size={20} />}
                title="No matching files"
                action={<Button onClick={() => setSearchText("")}>Clear search</Button>}
              >
                No files in your Library match “{query}”.
              </EmptyState>
            ) : (
              <EmptyState
                icon={<LibraryIcon size={20} />}
                title="Your Library is empty"
                action={
                  <Button variant="primary" icon={<UploadIcon size={15} />} onClick={openFilePicker}>
                    Upload a file
                  </Button>
                }
              >
                Files you upload or your bots save from their computers are kept here for your chats and routines. Pin important files to keep them, or send them to configured destinations.
              </EmptyState>
            )}
          </Card>
        ) : (
          <>
            {roomy ? (
              <Table aria-label="Library files">
                <thead>
                  <tr>
                    <th>Name</th>
                    <th>Size</th>
                    <th>Source</th>
                    <th>Added</th>
                    <th className="text-right">Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {items.map((file) => {
                    const expiry = formatExpiry(file, now);
                    const age = formatAge(file.createdAt, now);
                    const menuItems = buildRowMenu(file, {
                      onRename: () => setRenameTarget(file),
                      onTogglePin: () => pinMutation.mutate({ id: file.id, pinned: !file.pinned }),
                      onDelete: () => setDeleteTarget(file),
                      pinning: pinMutation.isPending && pinMutation.variables?.id === file.id,
                    });
                    return (
                      <tr key={file.id}>
                        <td className="max-w-[320px]">
                          <div className="flex items-center gap-2.5">
                            <Icon.File size={17} className="shrink-0 text-subtle" />
                            <span className="min-w-0 truncate font-medium text-ink" title={file.name}>
                              {file.name}
                            </span>
                            {file.pinned && (
                              <Pill tone="accent" className="shrink-0">
                                <Icon.Pin size={11} />
                                Pinned
                              </Pill>
                            )}
                          </div>
                        </td>
                        <td className="whitespace-nowrap">
                          <Mono className="text-subtle">{bytes(file.bytes)}</Mono>
                        </td>
                        <td className="whitespace-nowrap">
                          <SourceCell file={file} bots={bots} />
                        </td>
                        <td className="whitespace-nowrap text-subtle">
                          <span>{age}</span>
                          {expiry && !file.pinned && <span className="text-[12px]"> · {expiry}</span>}
                        </td>
                        <td className="whitespace-nowrap text-right">
                          <div className="inline-flex items-center justify-end gap-1.5">
                            <Button size="sm" icon={<SendToIcon size={14} />} onClick={() => setSendTarget(file)}>
                              Send to…
                            </Button>
                            <DownloadControl file={file} cookieMode={isCookieMode} downloading={downloadingId === file.id} onDownload={handleDownload} />
                            <Menu
                              trigger={
                                <IconButton label={`Actions for ${file.name}`} size="sm">
                                  <Icon.More size={16} />
                                </IconButton>
                              }
                              items={menuItems}
                            />
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </Table>
            ) : (
              <ul aria-label="Library files" className="m-0 flex list-none flex-col gap-3 p-0">
                {items.map((file) => {
                  const expiry = formatExpiry(file, now);
                  const age = formatAge(file.createdAt, now);
                  const menuItems = buildRowMenu(file, {
                    onRename: () => setRenameTarget(file),
                    onTogglePin: () => pinMutation.mutate({ id: file.id, pinned: !file.pinned }),
                    onDelete: () => setDeleteTarget(file),
                    pinning: pinMutation.isPending && pinMutation.variables?.id === file.id,
                  });
                  return (
                    <li key={file.id}>
                      <Card className="flex flex-col gap-3 p-3.5">
                        <div className="flex items-start gap-2.5">
                          <Icon.File size={18} className="mt-0.5 shrink-0 text-subtle" />
                          <div className="flex min-w-0 flex-1 flex-col gap-1">
                            <div className="flex flex-wrap items-center gap-2">
                              <strong className="min-w-0 break-all text-[14px] font-semibold text-ink">{file.name}</strong>
                              {file.pinned && (
                                <Pill tone="accent" className="shrink-0">
                                  <Icon.Pin size={11} />
                                  Pinned
                                </Pill>
                              )}
                            </div>
                            <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[12px] text-subtle">
                              <Mono>{bytes(file.bytes)}</Mono>
                              <span>·</span>
                              <SourceCell file={file} bots={bots} />
                              <span>·</span>
                              <span>
                                {age}
                                {expiry && !file.pinned ? ` · ${expiry}` : ""}
                              </span>
                            </div>
                          </div>
                          <Menu
                            trigger={
                              <IconButton label={`Actions for ${file.name}`} size="sm">
                                <Icon.More size={16} />
                              </IconButton>
                            }
                            items={menuItems}
                          />
                        </div>
                        <div className="flex flex-wrap gap-2">
                          <Button size="sm" icon={<SendToIcon size={14} />} className="flex-1" onClick={() => setSendTarget(file)}>
                            Send to…
                          </Button>
                          <DownloadControl file={file} cookieMode={isCookieMode} downloading={downloadingId === file.id} onDownload={handleDownload} fullWidth />
                        </div>
                      </Card>
                    </li>
                  );
                })}
              </ul>
            )}

            {filesQuery.hasNextPage && (
              <div className="flex justify-center pt-1">
                <Button loading={filesQuery.isFetchingNextPage} onClick={() => void filesQuery.fetchNextPage()}>
                  Load more
                </Button>
              </div>
            )}
          </>
        )}
      </div>

      <RenameDialog file={renameTarget} onClose={() => setRenameTarget(null)} />
      <DeleteDialog file={deleteTarget} onClose={() => setDeleteTarget(null)} />
      <SendDialog file={sendTarget} onClose={() => setSendTarget(null)} />
    </main>
  );
}

function SourceCell({ file, bots }: { file: LibraryFile; bots: ReadonlyMap<string, Bot> }) {
  if (file.source.type === "upload") {
    return <span className="text-subtle">Uploaded</span>;
  }
  const bot = bots.get(file.source.botId);
  return (
    <span className="inline-flex items-center gap-1.5 text-ink" title={file.source.path}>
      {bot ? <BotAvatar color={bot.color} glyph={bot.glyph} size="xs" /> : <Icon.Computers size={14} className="text-subtle" />}
      <span>{bot ? bot.name : "Bot computer"}</span>
    </span>
  );
}

function DownloadControl({
  file,
  cookieMode,
  downloading,
  onDownload,
  fullWidth,
}: {
  file: LibraryFile;
  cookieMode: boolean;
  downloading: boolean;
  onDownload: (file: LibraryFile) => Promise<void>;
  fullWidth?: boolean;
}) {
  if (cookieMode) {
    return (
      <a
        href={libraryApi.contentUrl(file.id)}
        download={file.name}
        aria-label={`Download ${file.name}`}
        className={cn(
          "inline-flex h-[30px] items-center justify-center gap-1.5 rounded-control border border-line bg-surface px-2.5 text-[13px] font-medium text-ink hover:bg-sunken hover:no-underline touch-target",
          fullWidth && "flex-1",
        )}
      >
        <DownloadIcon size={14} />
        Download
      </a>
    );
  }
  return (
    <Button
      size="sm"
      icon={<DownloadIcon size={14} />}
      loading={downloading}
      aria-label={`Download ${file.name}`}
      className={fullWidth ? "flex-1" : undefined}
      onClick={() => void onDownload(file)}
    >
      Download
    </Button>
  );
}

function buildRowMenu(
  file: LibraryFile,
  actions: { onRename: () => void; onTogglePin: () => void; onDelete: () => void; pinning: boolean },
): MenuItem[] {
  return [
    { label: file.pinned ? "Unpin" : "Pin", onSelect: actions.onTogglePin, disabled: actions.pinning },
    { label: "Rename", onSelect: actions.onRename },
    { label: "Delete", onSelect: actions.onDelete, danger: true, separatorBefore: true },
  ];
}
