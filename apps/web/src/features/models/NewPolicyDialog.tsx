import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { reviewSettings, type ModelPolicy } from "@botyard/core";
import { api, errorMessage } from "../../lib/api.ts";
import { qk } from "../../lib/queryKeys.ts";
import { Button, Dialog, Field, Input, Select, Textarea } from "../../ui/index.ts";
import { usePolicies } from "./hooks.ts";

/** Creates a policy, empty or as a copy of an existing one. */
export function NewPolicyDialog({ open, onClose, onCreated }: { open: boolean; onClose: () => void; onCreated: (p: ModelPolicy) => void }) {
  const client = useQueryClient();
  const policies = usePolicies();
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [copyFrom, setCopyFrom] = useState("");
  const [submitted, setSubmitted] = useState(false);
  const nameError = submitted && !name.trim() ? "Give the policy a name." : undefined;

  const create = useMutation({
    mutationFn: () => {
      const source = policies.data?.items.find((p) => p.id === copyFrom);
      return api.models.createPolicy({
        name: name.trim(),
        description: description.trim(),
        tasks: source ? structuredClone(source.tasks) : {},
        // A copy takes every setting, including reviews (switched off, or on their own interval).
        ...(source && { complexity: structuredClone(source.complexity), compaction: structuredClone(source.compaction), review: structuredClone(reviewSettings(source)) }),
      });
    },
    onSuccess: (p) => {
      client.setQueryData(qk.models.policy(p.id), p);
      void client.invalidateQueries({ queryKey: qk.models.policies });
      setName("");
      setDescription("");
      setCopyFrom("");
      setSubmitted(false);
      onCreated(p);
    },
  });

  const close = () => {
    create.reset();
    setSubmitted(false);
    onClose();
  };

  return (
    <Dialog
      open={open}
      onClose={close}
      title="New policy"
      description="Bots that use it get their models from it. Nothing changes until a bot is set to use it or you make it the default."
      onSubmit={() => {
        setSubmitted(true);
        if (name.trim()) create.mutate();
      }}
      footer={
        <>
          <Button onClick={close}>Cancel</Button>
          <Button type="submit" variant="primary" loading={create.isPending}>
            Create policy
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-4">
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
        {create.error && (
          <p role="alert" className="m-0 text-[13px] text-danger">
            {errorMessage(create.error)}
          </p>
        )}
      </div>
    </Dialog>
  );
}
