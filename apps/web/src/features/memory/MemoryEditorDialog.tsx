import { useEffect, useState } from "react";
import {
  MAX_MEMORY_CONTENT_CHARS,
  MAX_MEMORY_TAG_CHARS,
  MAX_MEMORY_TAGS,
  MAX_MEMORY_TITLE_CHARS,
} from "@botyard/core/rules";
import type { MemoryEntry } from "@botyard/core";
import { Button, Checkbox, Dialog, Field, Icon, Input, Textarea } from "../../ui/index.ts";
import { validateTagsInput } from "./logic.ts";

export interface MemoryFormValues {
  title: string;
  content: string;
  tags: string[];
  pinned: boolean;
}

export function MemoryEditorDialog({
  open,
  entry,
  scopeLabel,
  saving,
  sending = saving,
  paused = false,
  error,
  conflict = false,
  reloading = false,
  onReloadLatest,
  onClose,
  onSave,
}: {
  open: boolean;
  /** Undefined when creating a new memory entry. */
  entry?: MemoryEntry;
  scopeLabel: string;
  saving: boolean;
  sending?: boolean;
  paused?: boolean;
  error: string | null;
  conflict?: boolean;
  reloading?: boolean;
  onReloadLatest?: () => void;
  onClose: () => void;
  onSave: (values: MemoryFormValues) => void;
}) {
  const [title, setTitle] = useState(entry?.title ?? "");
  const [content, setContent] = useState(entry?.content ?? "");
  const [tagsText, setTagsText] = useState(entry?.tags.join(", ") ?? "");
  const [pinned, setPinned] = useState(entry?.pinned ?? false);
  const [validationError, setValidationError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setTitle(entry?.title ?? "");
    setContent(entry?.content ?? "");
    setTagsText(entry?.tags.join(", ") ?? "");
    setPinned(entry?.pinned ?? false);
    setValidationError(null);
  }, [open, entry]);

  const handleSubmit = () => {
    const t = title.trim();
    const c = content.trim();
    if (!t) {
      setValidationError("Give this memory a short title.");
      return;
    }
    if (!c) {
      setValidationError("Write the fact, preference, or convention to remember.");
      return;
    }
    const parsedTags = validateTagsInput(tagsText);
    if (parsedTags.error) {
      setValidationError(parsedTags.error);
      return;
    }
    setValidationError(null);
    onSave({
      title: t,
      content: c,
      tags: parsedTags.tags,
      pinned,
    });
  };

  const shownError = validationError ?? error;

  return (
    <Dialog
      open={open}
      onClose={onClose}
      title={entry ? "Edit memory" : "Add memory"}
      description={`Saved in ${scopeLabel}. Never store passwords, API keys, or tokens in memory.`}
      footer={
        <>
          <Button variant="ghost" disabled={sending} onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" loading={saving} disabled={reloading} onClick={handleSubmit}>
            {entry ? "Save changes" : "Save memory"}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-3.5">
        {shownError && (
          <div role="alert" className="flex flex-col gap-2 rounded-control border border-danger bg-surface px-3 py-2 text-[13px] text-danger">
            <div className="flex items-start gap-2">
              <Icon.Alert size={15} className="mt-0.5 shrink-0" />
              <span>{shownError}</span>
            </div>
            {conflict && onReloadLatest && (
              <div>
                <Button size="sm" variant="secondary" loading={reloading} onClick={onReloadLatest}>
                  Load latest
                </Button>
              </div>
            )}
          </div>
        )}
        {paused && (
          <p role="status" className="m-0 text-[13px] text-subtle">
            You're offline. Changes will save when you're back online. Cancel to discard.
          </p>
        )}
        <Field label="Title" hint={`Short heading (${title.trim().length}/${MAX_MEMORY_TITLE_CHARS}).`}>
          {({ id, describedBy }) => (
            <Input
              id={id}
              aria-describedby={describedBy}
              maxLength={MAX_MEMORY_TITLE_CHARS}
              placeholder="e.g. Response format preference"
              value={title}
              onChange={(e) => {
                setTitle(e.target.value);
                setValidationError(null);
              }}
            />
          )}
        </Field>
        <Field label="Content" hint={`Plain-text fact or convention (${content.trim().length}/${MAX_MEMORY_CONTENT_CHARS}).`}>
          {({ id, describedBy }) => (
            <Textarea
              id={id}
              aria-describedby={describedBy}
              rows={5}
              maxLength={MAX_MEMORY_CONTENT_CHARS}
              placeholder="e.g. Prefer concise bullet summaries with links to primary sources."
              value={content}
              onChange={(e) => {
                setContent(e.target.value);
                setValidationError(null);
              }}
            />
          )}
        </Field>
        <Field label="Tags" hint={`Optional comma-separated tags (up to ${MAX_MEMORY_TAGS}, max ${MAX_MEMORY_TAG_CHARS} chars each).`}>
          {({ id, describedBy }) => (
            <Input
              id={id}
              aria-describedby={describedBy}
              placeholder="style, workflow, release"
              value={tagsText}
              onChange={(e) => {
                setTagsText(e.target.value);
                setValidationError(null);
              }}
            />
          )}
        </Field>
        <Checkbox
          checked={pinned}
          onChange={(e) => setPinned(e.target.checked)}
          label="Pin this memory"
          description="Pinned memories are included in the snapshot when new conversations start or compact."
        />
      </div>
    </Dialog>
  );
}
