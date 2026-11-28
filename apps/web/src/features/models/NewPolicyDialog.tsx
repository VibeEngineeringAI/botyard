import { useQueryClient } from "@tanstack/react-query";
import { useRef, useState, type Dispatch, type SetStateAction } from "react";
import { reviewSettings, type ModelPolicy, type ModelPolicyInput } from "@botyard/core";
import { api, errorMessage } from "../../lib/api.ts";
import { qk } from "../../lib/queryKeys.ts";
import { useDiscardableMutation } from "../../lib/discardable.ts";
import { useTakeBack } from "../../lib/takeBack.ts";
import { Button, Dialog, Field, Input, Select, Textarea, useToast } from "../../ui/index.ts";
import { usePolicies } from "./hooks.ts";

interface Props {
  open: boolean;
  onClose: () => void;
  onCreated: (p: ModelPolicy) => void;
}

interface Draft {
  name: string;
  description: string;
  copyFrom: string;
}
const emptyDraft: Draft = { name: "", description: "", copyFrom: "" };

/**
 * Creates a policy, empty or as a copy of an existing one. One created offline is taken back by Cancel, closing or
 * leaving (see lib/takeBack.ts). Each opening gets its own instance, so a create already sent from an earlier opening
 * reports as a toast and never closes a later draft or calls `onCreated`.
 */
export function NewPolicyDialog({ open, ...props }: Props) {
  // The draft outlives each opening, so closing and opening again keeps what was typed.
  const [draft, setDraft] = useState(emptyDraft);
  return open ? <NewPolicyDialogOpen {...props} draft={draft} setDraft={setDraft} /> : null;
}

function NewPolicyDialogOpen({ onClose, onCreated, draft, setDraft }: Omit<Props, "open"> & { draft: Draft; setDraft: Dispatch<SetStateAction<Draft>> }) {
  const client = useQueryClient();
  const toast = useToast();
  const policies = usePolicies();
  const { name, description, copyFrom } = draft;
  const setName = (name: string) => setDraft((d) => ({ ...d, name }));
  const setDescription = (description: string) => setDraft((d) => ({ ...d, description }));
  const setCopyFrom = (copyFrom: string) => setDraft((d) => ({ ...d, copyFrom }));
  const [submitted, setSubmitted] = useState(false);
  // The draft object that was last submitted; edits replace the object, so identity says whether it changed since.
  const sent = useRef<Draft | null>(null);
  const nameError = submitted && !name.trim() ? "Give the policy a name." : undefined;

  // The policy is built when it is confirmed; the fields are disabled until it answers.
  const create = useDiscardableMutation({
    mutationFn: (input: ModelPolicyInput) => api.models.createPolicy(input),
    onSuccess: (p: ModelPolicy, input) => {
      client.setQueryData(qk.models.policy(p.id), p);
      void client.invalidateQueries({ queryKey: qk.models.policies });
      // The draft that was created is done with; one edited since (in a later opening) is a new object and is kept.
      setDraft((d) => (d === sent.current ? emptyDraft : d));
      if (guard.shown.current) onCreated(p);
      else toast.success(`${p.name} created.`);
    },
    onError: (err, input) => {
      if (!guard.shown.current) toast.error(`${input.name} was not created. ${errorMessage(err)}`);
    },
  });
  const guard = useTakeBack(true, [create], onClose);
  const close = guard.close;
  const submit = () => {
    setSubmitted(true);
    if (!name.trim()) return;
    const source = policies.data?.items.find((p) => p.id === copyFrom);
    const input: ModelPolicyInput = {
      name: name.trim(),
      description: description.trim(),
      tasks: source ? structuredClone(source.tasks) : {},
      // A copy takes every setting, including reviews (switched off, or on their own interval).
      ...(source && { complexity: structuredClone(source.complexity), compaction: structuredClone(source.compaction), review: structuredClone(reviewSettings(source)) }),
    };
    guard.once(() => {
      sent.current = draft;
      create.mutate(input);
    });
  };

  return (
    <Dialog
      open
      onClose={close}
      title="New policy"
      description="Bots that use it get their models from it. Nothing changes until a bot is set to use it or you make it the default."
      onSubmit={submit}
      footer={
        <>
          <Button disabled={guard.sending} onClick={close}>
            Cancel
          </Button>
          <Button type="submit" variant="primary" loading={create.isPending}>
            Create policy
          </Button>
        </>
      }
    >
      <fieldset disabled={create.isPending} className="m-0 flex min-w-0 flex-col gap-4 border-0 p-0">
        <Field label="Name" error={nameError}>
          {({ id, describedBy, invalid }) => (
            <Input id={id} aria-describedby={describedBy} aria-invalid={invalid || undefined} value={name} maxLength={80} onChange={(e) => setName(e.target.value)} autoFocus />
          )}
        </Field>
        <Field label="Description" hint="Optional. Who or what it is for.">
          {({ id, describedBy }) => <Textarea id={id} aria-describedby={describedBy} value={description} maxLength={500} onChange={(e) => setDescription(e.target.value)} />}
        </Field>
        <Field label="Start from" hint="A copy takes the other policy's models and settings.">
          {({ id, describedBy }) => (
            <Select id={id} aria-describedby={describedBy} value={copyFrom} onChange={(e) => setCopyFrom(e.target.value)}>
              <option value="">An empty policy</option>
              {(policies.data?.items ?? []).map((p) => (
                <option key={p.id} value={p.id}>
                  A copy of {p.name}
                </option>
              ))}
            </Select>
          )}
        </Field>
        {create.isPaused && (
          <p role="status" className="m-0 text-[13px] text-subtle">
            You're offline. {create.variables?.name} will be created when you're back online. Cancel to not create it.
          </p>
        )}
        {create.error && (
          <p role="alert" className="m-0 text-[13px] text-danger">
            {errorMessage(create.error)}
          </p>
        )}
      </fieldset>
    </Dialog>
  );
}
