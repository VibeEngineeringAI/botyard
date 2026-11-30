import { useEffect, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { LibraryFile } from "@botyard/core";
import { errorMessage } from "../../lib/api.ts";
import { libraryApi, libraryQk } from "../../lib/library.ts";
import { Button, Dialog, Field, Input, useToast } from "../../ui/index.ts";
import { validateFileName } from "./format.ts";

export function RenameDialog({ file, onClose }: { file: LibraryFile | null; onClose: () => void }) {
  const client = useQueryClient();
  const toast = useToast();
  const [name, setName] = useState("");
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (file) {
      setName(file.name);
      setError(null);
    }
  }, [file]);

  const mutation = useMutation({
    mutationFn: ({ id, nextName }: { id: string; nextName: string }) => libraryApi.update(id, { name: nextName }),
    onSuccess: (updated) => {
      void client.invalidateQueries({ queryKey: libraryQk.lists });
      void client.invalidateQueries({ queryKey: libraryQk.detail(updated.id) });
      toast.success(`Renamed to ${updated.name}.`);
      onClose();
    },
    onError: (err) => {
      setError(errorMessage(err));
    },
  });

  const handleSubmit = () => {
    if (!file || mutation.isPending) return;
    const problem = validateFileName(name);
    if (problem) {
      setError(problem);
      return;
    }
    const trimmed = name.trim();
    if (trimmed === file.name) {
      onClose();
      return;
    }
    setError(null);
    mutation.mutate({ id: file.id, nextName: trimmed });
  };

  return (
    <Dialog
      open={!!file}
      onClose={onClose}
      title="Rename file"
      onSubmit={handleSubmit}
      footer={
        <>
          <Button onClick={onClose} disabled={mutation.isPending}>
            Cancel
          </Button>
          <Button type="submit" variant="primary" loading={mutation.isPending}>
            Save name
          </Button>
        </>
      }
    >
      <Field label="File name" error={error}>
        {({ id, describedBy, invalid }) => (
          <Input
            id={id}
            autoFocus
            value={name}
            aria-describedby={describedBy}
            aria-invalid={invalid || undefined}
            onChange={(e) => {
              setName(e.target.value);
              if (error) setError(null);
            }}
          />
        )}
      </Field>
    </Dialog>
  );
}
