import { useEffect, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { LibraryFile } from "@botyard/core";
import { errorMessage } from "../../lib/api.ts";
import { libraryApi, libraryQk } from "../../lib/library.ts";
import { Button, Dialog, useToast } from "../../ui/index.ts";

export function DeleteDialog({ file, onClose }: { file: LibraryFile | null; onClose: () => void }) {
  const client = useQueryClient();
  const toast = useToast();
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (file) setError(null);
  }, [file]);

  const mutation = useMutation({
    mutationFn: (id: string) => libraryApi.remove(id),
    onSuccess: (_res, id) => {
      void client.invalidateQueries({ queryKey: libraryQk.lists });
      void client.invalidateQueries({ queryKey: libraryQk.usage });
      client.removeQueries({ queryKey: libraryQk.detail(id) });
      if (file) toast.success(`Deleted ${file.name}.`);
      onClose();
    },
    onError: (err) => {
      setError(errorMessage(err));
    },
  });

  const handleConfirm = () => {
    if (!file || mutation.isPending) return;
    setError(null);
    mutation.mutate(file.id);
  };

  return (
    <Dialog
      open={!!file}
      onClose={onClose}
      title="Delete file"
      onSubmit={handleConfirm}
      footer={
        <>
          <Button onClick={onClose} disabled={mutation.isPending}>
            Cancel
          </Button>
          <Button type="submit" variant="danger" loading={mutation.isPending}>
            Delete
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-3">
        <p className="m-0 text-[14px]">
          Delete <strong className="font-semibold [overflow-wrap:anywhere]">{file?.name}</strong>? This removes the file from your Library and cannot be undone.
        </p>
        {error && (
          <p role="alert" className="m-0 text-[13px] text-danger">
            {error}
          </p>
        )}
      </div>
    </Dialog>
  );
}
