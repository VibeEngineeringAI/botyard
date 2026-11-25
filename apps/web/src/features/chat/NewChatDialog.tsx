import { Link, useNavigate } from "@tanstack/react-router";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import type { Bot, ConversationInput } from "@botyard/core";
import { api, errorMessage } from "../../lib/api.ts";
import { cn } from "../../lib/cn.ts";
import { qk } from "../../lib/queryKeys.ts";
import { BotAvatar, Button, Dialog, EmptyState, Field, Icon, Input, QueryState } from "../../ui/index.ts";
import { useBots } from "./hooks.ts";

type Mode = "direct" | "group";

/** Start a direct chat with one bot, or a group with several. */
export function NewChatDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const bots = useBots();
  const navigate = useNavigate();
  const client = useQueryClient();
  const [mode, setMode] = useState<Mode>("direct");
  const [picked, setPicked] = useState<string[]>([]);
  const [name, setName] = useState("");
  const [turns, setTurns] = useState(3);

  const reset = () => {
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
    mutationFn: (input: ConversationInput) => api.conversations.create(input),
    onSuccess: (c) => {
      void client.invalidateQueries({ queryKey: qk.conversations.list });
      close();
      void navigate({ to: "/chats/$conversationId", params: { conversationId: c.id } });
    },
  });

  const toggle = (id: string) => setPicked((p) => (mode === "direct" ? [id] : p.includes(id) ? p.filter((x) => x !== id) : [...p, id]));
  const valid = mode === "direct" ? picked.length === 1 : picked.length >= 2;

  const submit = () => {
    if (!valid) return;
    create.mutate(
      mode === "direct"
        ? { kind: "direct", botIds: picked }
        : { kind: "group", botIds: picked, title: name.trim() || undefined, maxBotTurns: turns },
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
          <span className="truncate text-[12px] text-subtle">
            {bot.role ? `${bot.role} · ` : ""}
            <span className="font-mono">{bot.routing.primary.model}</span>
          </span>
        </span>
      </label>
    </li>
  );
}
