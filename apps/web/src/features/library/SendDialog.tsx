import { useEffect, useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import type { LibraryFile, LibrarySendResult, PublicDestination } from "@botyard/core";
import { errorMessage } from "../../lib/api.ts";
import { bytes } from "../../lib/format.ts";
import { libraryApi, libraryQk } from "../../lib/library.ts";
import { Button, Dialog, ErrorState, Field, Icon, Input, ListSkeleton, Mono, Pill, Select } from "../../ui/index.ts";
import { combineFolder, formatTargetPath, validateFileName } from "./format.ts";

export function SendDialog({ file, onClose }: { file: LibraryFile | null; onClose: () => void }) {
  const destinationsQuery = useQuery({
    queryKey: libraryQk.destinations,
    queryFn: ({ signal }) => libraryApi.destinations(signal),
    enabled: !!file,
  });
  const destinations = destinationsQuery.data?.items ?? [];

  const [destinationId, setDestinationId] = useState("");
  const [folder, setFolder] = useState("");
  const [subfolder, setSubfolder] = useState("");
  const [name, setName] = useState("");
  const [nameError, setNameError] = useState<string | null>(null);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [result, setResult] = useState<LibrarySendResult | null>(null);

  // Reset form state whenever a different file opens the dialog.
  useEffect(() => {
    if (!file) return;
    setName(file.name);
    setSubfolder("");
    setNameError(null);
    setSubmitError(null);
    setResult(null);
  }, [file]);

  // Select the first destination once destinations load (or if the selected one disappeared).
  useEffect(() => {
    if (!file || destinations.length === 0) return;
    const existing = destinations.find((d) => d.id === destinationId);
    if (!existing) {
      const first = destinations[0]!;
      setDestinationId(first.id);
      setFolder(first.folders[0] ?? "");
      setSubfolder("");
    }
  }, [file, destinations, destinationId]);

  const selected: PublicDestination | undefined = destinations.find((d) => d.id === destinationId) ?? destinations[0];

  const handleDestinationChange = (nextId: string) => {
    setDestinationId(nextId);
    const next = destinations.find((d) => d.id === nextId);
    setFolder(next?.folders[0] ?? "");
    setSubfolder("");
    setSubmitError(null);
  };

  const mutation = useMutation({
    mutationFn: (vars: { id: string; destination: string; folder?: string; name?: string }) =>
      libraryApi.send(vars.id, {
        destination: vars.destination,
        ...(vars.folder ? { folder: vars.folder } : {}),
        ...(vars.name ? { name: vars.name } : {}),
      }),
    onSuccess: (res) => {
      setSubmitError(null);
      setResult(res);
    },
    onError: (err) => {
      setSubmitError(errorMessage(err));
    },
  });

  const combinedFolder = selected ? combineFolder(selected.folders.length ? folder : "", selected.subfolders ? subfolder : "") : undefined;
  const previewPath = formatTargetPath(combinedFolder, name || file?.name || "");

  const handleSubmit = () => {
    if (!file || !selected || result || mutation.isPending) return;
    const problem = validateFileName(name);
    if (problem) {
      setNameError(problem);
      return;
    }
    setNameError(null);
    setSubmitError(null);
    mutation.mutate({
      id: file.id,
      destination: selected.id,
      folder: combinedFolder,
      name: name.trim(),
    });
  };

  const sentDestinationName =
    (result && (destinations.find((d) => d.id === result.destination)?.name ?? result.destination)) ?? selected?.name ?? "";

  const canSubmit = !!file && !!selected && !result && !destinationsQuery.isPending && !destinationsQuery.isError;

  return (
    <Dialog
      open={!!file}
      // A send of a large file takes a while; closing meanwhile would show its result against another file.
      onClose={mutation.isPending ? () => {} : onClose}
      title={result ? "File sent" : "Send to destination"}
      description={file && !result ? `${file.name} (${bytes(file.bytes)})` : undefined}
      onSubmit={canSubmit ? handleSubmit : undefined}
      footer={
        result ? (
          <>
            <Button
              onClick={() => {
                setResult(null);
                setSubmitError(null);
              }}
            >
              Send again
            </Button>
            <Button variant="primary" onClick={onClose}>
              Done
            </Button>
          </>
        ) : (
          <>
            <Button onClick={onClose} disabled={mutation.isPending}>
              Cancel
            </Button>
            {destinations.length > 0 && (
              <Button type="submit" variant="primary" loading={mutation.isPending} disabled={!canSubmit}>
                Send
              </Button>
            )}
          </>
        )
      }
    >
      {result ? (
        <div className="flex flex-col gap-3">
          <div className="flex items-center gap-2">
            <Pill tone="ready" dot>
              Sent
            </Pill>
            <span className="text-[14px] font-medium text-ink">{sentDestinationName}</span>
            <Mono className="ml-auto text-[12px] text-subtle">{bytes(result.bytes)}</Mono>
          </div>
          <div className="flex flex-col gap-1">
            <span className="text-[12px] font-medium text-subtle">Saved to</span>
            <code aria-label="Destination path" className="block break-all rounded-control bg-sunken px-3 py-2 font-mono text-[12.5px] text-ink">
              {result.path}
            </code>
          </div>
          {result.next && (
            <div role="note" className="flex items-start gap-2 rounded-control border border-line bg-sunken/50 px-3 py-2.5 text-[13px] text-ink">
              <Icon.Info size={16} className="mt-0.5 shrink-0 text-accent" />
              <p className="m-0 [overflow-wrap:anywhere]">{result.next}</p>
            </div>
          )}
        </div>
      ) : destinationsQuery.isPending ? (
        <ListSkeleton rows={2} label="Loading destinations" />
      ) : destinationsQuery.isError ? (
        <ErrorState message={errorMessage(destinationsQuery.error)} onRetry={() => void destinationsQuery.refetch()} className="py-4" />
      ) : destinations.length === 0 ? (
        <p className="m-0 text-[14px] text-subtle">
          No destinations are available for your account. A server administrator can configure destinations to receive files from your Library.
        </p>
      ) : (
        <div className="flex flex-col gap-4">
          <Field label="Destination" hint={selected?.description || undefined}>
            {({ id, describedBy }) => (
              <Select
                id={id}
                aria-describedby={describedBy}
                value={selected?.id ?? ""}
                disabled={mutation.isPending}
                onChange={(e) => handleDestinationChange(e.target.value)}
              >
                {destinations.map((dest) => (
                  <option key={dest.id} value={dest.id}>
                    {dest.name}
                  </option>
                ))}
              </Select>
            )}
          </Field>

          {selected && selected.folders.length > 0 && (
            <Field label="Folder">
              {({ id }) => (
                <Select
                  id={id}
                  value={folder}
                  disabled={mutation.isPending}
                  onChange={(e) => {
                    setFolder(e.target.value);
                    setSubmitError(null);
                  }}
                >
                  {selected.folders.map((f) => (
                    <option key={f} value={f}>
                      {f}
                    </option>
                  ))}
                </Select>
              )}
            </Field>
          )}

          {selected && selected.subfolders && (
            <Field
              label="Subfolder (optional)"
              hint={selected.folders.length > 0 ? `Created under ${folder || selected.folders[0]} if it does not exist.` : "Optional path inside the destination."}
            >
              {({ id, describedBy }) => (
                <Input
                  id={id}
                  aria-describedby={describedBy}
                  placeholder="e.g. Show Name/Season 01"
                  value={subfolder}
                  disabled={mutation.isPending}
                  onChange={(e) => {
                    setSubfolder(e.target.value);
                    setSubmitError(null);
                  }}
                />
              )}
            </Field>
          )}

          <Field label="File name" error={nameError}>
            {({ id, describedBy, invalid }) => (
              <Input
                id={id}
                value={name}
                aria-describedby={describedBy}
                aria-invalid={invalid || undefined}
                disabled={mutation.isPending}
                onChange={(e) => {
                  setName(e.target.value);
                  if (nameError) setNameError(null);
                  if (submitError) setSubmitError(null);
                }}
              />
            )}
          </Field>

          {previewPath && (
            <div className="flex flex-col gap-1">
              <span className="text-[12px] font-medium text-subtle">Target path</span>
              <code className="block break-all rounded-control bg-sunken px-3 py-1.5 font-mono text-[12px] text-subtle">
                {previewPath}
              </code>
            </div>
          )}

          {submitError && (
            <p role="alert" className="m-0 rounded-control border border-danger/30 bg-danger/5 px-3 py-2 text-[13px] text-danger">
              {submitError}
            </p>
          )}
        </div>
      )}
    </Dialog>
  );
}
