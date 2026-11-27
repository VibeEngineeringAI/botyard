import { Link, useNavigate } from "@tanstack/react-router";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import type { Bot, ConversationInput } from "@botyard/core";
import { api, errorMessage } from "../../lib/api.ts";
import { cn } from "../../lib/cn.ts";
import { qk } from "../../lib/queryKeys.ts";
import { useViewer } from "../../lib/viewer.tsx";
import { BotAvatar, Button, Checkbox, Dialog, EmptyState, Field, Icon, Input, QueryState, useToast } from "../../ui/index.ts";
import { parseEmails, unknownAddresses, useDirectory } from "./people.ts";
import { useBots } from "./hooks.ts";
import { activeBots } from "../bots/archive.tsx";
import { BotSubtitleLine } from "./BotSubtitle.tsx";

type Mode = "direct" | "group";

/**
 * Admins pick people from the user list and send `memberIds`. Members cannot
 * list users, so they type email addresses (`memberEmails`); the server
 * rejects unknown addresses by name, and each one is shown under the field.
 */
export type NewConversation = ConversationInput;
export { parseEmails };

/** Start a direct chat with one bot, or a group with several. */
export function NewChatDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const bots = useBots();
  const navigate = useNavigate();
  const client = useQueryClient();
  const [mode, setMode] = useState<Mode>("direct");
  const [picked, setPicked] = useState<string[]>([]);
  const [name, setName] = useState("");
  const [turns, setTurns] = useState(3);
  const [peopleIds, setPeopleIds] = useState<string[]>([]);
  const [peopleEmails, setPeopleEmails] = useState("");
  const { user, isAdmin } = useViewer();
  const directory = useDirectory();
  const toast = useToast();

  const reset = () => {
    setPeopleIds([]);
    setPeopleEmails("");
    setPicked([]);
    setName("");
    setTurns(3);
    setMode("direct");
  };
  const close = () => {
    create.reset();
    reset();
    onClose();
  };

  const create = useMutation({
    // For a direct chat the server returns the existing conversation with that bot, if any.
    mutationFn: (input: NewConversation) => api.conversations.create(input),
    onSuccess: (c, input) => {
      const asked = (input.memberIds?.length ?? 0) + (input.memberEmails?.length ?? 0);
      if (asked > 0 && (c.memberIds?.length ?? 0) < asked) {
        toast.error("The group was created, but not everyone you listed was added. Add them from the group's side panel.");
      }
      void client.invalidateQueries({ queryKey: qk.conversations.list });
      close();
      void navigate({ to: "/chats/$conversationId", params: { conversationId: c.id } });
    },
  });

  const toggle = (id: string) => setPicked((p) => (mode === "direct" ? [id] : p.includes(id) ? p.filter((x) => x !== id) : [...p, id]));
  const valid = mode === "direct" ? picked.length === 1 : picked.length >= 2;

  const peopleInput = (): Pick<NewConversation, "memberIds" | "memberEmails"> => {
    if (isAdmin) return peopleIds.length ? { memberIds: peopleIds } : {};
    const emails = parseEmails(peopleEmails);
    return emails.length ? { memberEmails: emails } : {};
  };

  const submit = () => {
    if (!valid) return;
    create.mutate(
      mode === "direct"
        ? { kind: "direct", botIds: picked }
        : { kind: "group", botIds: picked, title: name.trim() || undefined, maxBotTurns: turns, ...peopleInput() },
    );
  };

  return (
    <Dialog
      open={open}
      onClose={close}
      title="New chat"
      onSubmit={submit}
      footer={
        <>
          <Button onClick={close}>Cancel</Button>
          <Button type="submit" variant="primary" disabled={!valid} loading={create.isPending}>
            {mode === "direct" ? "Start chat" : "Create group"}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-4">
        <div role="radiogroup" aria-label="Chat type" className="grid grid-cols-2 gap-1 rounded-control bg-sunken p-1">
          {(["direct", "group"] as const).map((m) => (
            <button
              key={m}
              type="button"
              role="radio"
              aria-checked={mode === m}
              onClick={() => {
                setMode(m);
                setPicked((p) => (m === "direct" ? p.slice(0, 1) : p));
              }}
              className={cn("h-8 rounded-[6px] text-[13px] font-medium touch-target", mode === m ? "bg-surface text-ink" : "text-subtle hover:text-ink")}
            >
              {m === "direct" ? "One bot" : "Group"}
            </button>
          ))}
        </div>

        <fieldset className="m-0 flex flex-col gap-1 border-0 p-0">
          <legend className="mb-1.5 text-[13px] font-medium">{mode === "direct" ? "Pick a bot" : "Pick two or more bots"}</legend>
          <QueryState
            query={bots}
            isEmpty={(d) => activeBots(d.items).length === 0}
            empty={
              <EmptyState icon={<Icon.Bots />} title="No bots yet" action={<Link to="/bots" onClick={close}>Create a bot</Link>}>
                A chat needs at least one bot.
              </EmptyState>
            }
          >
            {(d) => (
              <ul className="m-0 flex max-h-[280px] list-none flex-col gap-0.5 overflow-y-auto p-0">
                {activeBots(d.items).map((b) => (
                  <BotOption key={b.id} bot={b} multi={mode === "group"} checked={picked.includes(b.id)} onToggle={() => toggle(b.id)} />
                ))}
              </ul>
            )}
          </QueryState>
        </fieldset>

        {mode === "group" && (
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-[1fr_140px]">
            <Field label="Group name" hint="Optional.">
              {({ id, describedBy }) => <Input id={id} aria-describedby={describedBy} maxLength={120} value={name} onChange={(e) => setName(e.target.value)} placeholder="Launch room" />}
            </Field>
            <Field label="Bot turns" hint="Per message, 1–12.">
              {({ id, describedBy }) => (
                <Input
                  id={id}
                  aria-describedby={describedBy}
                  type="number"
                  min={1}
                  max={12}
                  value={turns}
                  onChange={(e) => setTurns(Math.min(12, Math.max(1, Number(e.target.value) || 1)))}
                  className="font-mono"
                />
              )}
            </Field>
          </div>
        )}

        {mode === "group" && (
          <fieldset className="m-0 flex flex-col gap-1.5 border-0 p-0">
            <legend className="mb-1 text-[13px] font-medium">People</legend>
            {isAdmin ? (
              !directory ? (
                <p className="m-0 text-[13px] text-subtle">Loading people…</p>
              ) : directory.size > 1 ? (
                <ul className="m-0 flex max-h-[180px] list-none flex-col gap-1 overflow-y-auto p-0" aria-label="People to add">
                  {[...directory.values()]
                    .filter((u) => u.id !== user.id && !u.disabled)
                    .sort((a, b) => a.name.localeCompare(b.name))
                    .map((u) => (
                      <li key={u.id}>
                        <Checkbox
                          label={u.name}
                          description={u.email}
                          checked={peopleIds.includes(u.id)}
                          onChange={() => setPeopleIds((ids) => (ids.includes(u.id) ? ids.filter((x) => x !== u.id) : [...ids, u.id]))}
                        />
                      </li>
                    ))}
                </ul>
              ) : (
                <p className="m-0 text-[13px] text-subtle">Nobody else has an account yet. Add people under Settings → Users.</p>
              )
            ) : (
              <Field label="Add people by email" hint="Optional. Separate addresses with commas. They see this group in their chats.">
                {({ id, describedBy }) => (
                  <Input id={id} aria-describedby={describedBy} type="text" inputMode="email" autoComplete="off" value={peopleEmails} onChange={(e) => setPeopleEmails(e.target.value)} placeholder="sam@example.com" />
                )}
              </Field>
            )}
          </fieldset>
        )}

        {create.error && <AddressErrors error={create.error} emails={create.variables?.memberEmails ?? []} />}
      </div>
    </Dialog>
  );
}

/** The server's answer, with each address it could not find listed on its own line. */
export function AddressErrors({ error, emails }: { error: unknown; emails: string[] }) {
  const unknown = unknownAddresses(error, emails);
  return (
    <div role="alert" className="flex flex-col gap-1 text-[13px] text-danger">
      <p className="m-0">{errorMessage(error)}</p>
      {unknown.length > 0 && (
        <ul aria-label="Addresses not found" className="m-0 flex list-none flex-col gap-0.5 p-0">
          {unknown.map((e) => (
            <li key={e} className="flex items-center gap-1.5">
              <Icon.Alert size={14} className="shrink-0" />
              <span className="font-mono">{e}</span>
              <span className="text-subtle">· no account uses this address</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function BotOption({ bot, multi, checked, onToggle }: { bot: Bot; multi: boolean; checked: boolean; onToggle: () => void }) {
  return (
    <li>
      <label className={cn("flex cursor-pointer items-center gap-2.5 rounded-control px-2 py-1.5 hover:bg-sunken touch-target", checked && "bg-sunken")}>
        <input type={multi ? "checkbox" : "radio"} name="new-chat-bot" checked={checked} onChange={onToggle} className="size-4 accent-(--accent)" />
        <BotAvatar color={bot.color} glyph={bot.glyph} />
        <span className="flex min-w-0 flex-col">
          <span className="font-medium">{bot.name}</span>
          <BotSubtitleLine bot={bot} />
        </span>
      </label>
    </li>
  );
}
