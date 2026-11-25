import { Link, useNavigate } from "@tanstack/react-router";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import type { Bot, ConversationInput } from "@botyard/core";
import { api, errorMessage } from "../../lib/api.ts";
import { cn } from "../../lib/cn.ts";
import { qk } from "../../lib/queryKeys.ts";
import { useViewer } from "../../lib/viewer.tsx";
import { BotAvatar, Button, Checkbox, Dialog, EmptyState, Field, Icon, Input, QueryState, useToast } from "../../ui/index.ts";
import { useDirectory } from "./people.ts";
import { useBots } from "./hooks.ts";
import { BotSubtitleLine } from "./BotSubtitle.tsx";

type Mode = "direct" | "group";

/**
 * ConversationInput plus people by email. Admins pick people from the user
 * list and send `memberIds`. Members cannot list users, so they type email
 * addresses (`memberEmails`, not in the contract yet: see the report); a
 * server that ignores them returns a group without them, which the dialog says.
 */
export type NewConversation = ConversationInput & { memberEmails?: string[] };

export function parseEmails(text: string): string[] {
  return [...new Set(text.split(/[\s,;]+/).map((s) => s.trim().toLowerCase()).filter((s) => /^[^@\s]+@[^@\s]+$/.test(s)))];
}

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
        toast.error("The group was created, but this server didn't add the people you listed. Adding people to a group isn't available on it yet.");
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
            isEmpty={(d) => d.items.length === 0}
            empty={
              <EmptyState icon={<Icon.Bots />} title="No bots yet" action={<Link to="/bots" onClick={close}>Create a bot</Link>}>
                A chat needs at least one bot.
              </EmptyState>
            }
          >
            {(d) => (
              <ul className="m-0 flex max-h-[280px] list-none flex-col gap-0.5 overflow-y-auto p-0">
                {d.items.map((b) => (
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

        {create.error && (
          <p role="alert" className="m-0 text-[13px] text-danger">
            {errorMessage(create.error)}
          </p>
        )}
      </div>
    </Dialog>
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
