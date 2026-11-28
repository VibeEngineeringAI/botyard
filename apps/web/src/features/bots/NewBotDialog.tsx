import { useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate, useRouterState } from "@tanstack/react-router";
import { useState } from "react";
import type { Bot, BotInput } from "@botyard/core";
import { useConfiguredProvider } from "../chat/FirstChat.tsx";
import { useViewer } from "../../lib/viewer.tsx";
import { api } from "../../lib/api.ts";
import { useDiscardableMutation } from "../../lib/discardable.ts";
import { useTakeBack } from "../../lib/takeBack.ts";
import { qk } from "../../lib/queryKeys.ts";
import { BotAvatar, Button, Dialog, Field, Input, useToast } from "../../ui/index.ts";
import { BOT_COLORS, BOT_GLYPHS, newDraft, quickDraftState, serverError, toInput, validate, type BotDraft } from "./botForm.ts";
import { GlyphOption, Swatch } from "./Sections.tsx";

/** Model fields are left to the workspace's default policy; an admin can change them in the bot's details. */
const QUICK = { models: false } as const;

/**
 * A new chat is a new bot. Ask only for what tells it apart in the list (name,
 * colour, shape), create it, and open its chat, where it speaks first and asks
 * what it is for. Everything else has a default and lives in its details.
 */
export function NewBotDialog({ open, onClose, bots }: { open: boolean; onClose: () => void; bots: readonly Bot[] }) {
  if (!open) return null;
  return <NewBotDialogOpen onClose={onClose} bots={bots} />;
}

function NewBotDialogOpen({ onClose, bots }: { onClose: () => void; bots: readonly Bot[] }) {
  const { isAdmin } = useViewer();
  const provider = useConfiguredProvider(isAdmin);
  const navigate = useNavigate();
  const client = useQueryClient();
  const toast = useToast();
  // From the full form itself, start it over in place rather than stacking a second /chats/new for Back to step through.
  const onNewPage = useRouterState({ select: (s) => s.location.pathname === "/chats/new" });
  const [draft, setDraft] = useState<BotDraft>(() => newDraft([], [...bots]));
  const [submitted, setSubmitted] = useState(false);
  const errors = submitted ? validate(draft, [], QUICK) : {};

  // A bot created offline is taken back by Cancel, closing or leaving the page (see lib/takeBack.ts).
  const create = useDiscardableMutation({
    mutationFn: async (input: BotInput) => {
      const bot = await api.bots.create(input);
      // The server keeps one direct chat per person and bot and returns it if it exists.
      const chat = await api.conversations.create({ kind: "direct", botIds: [bot.id] }).catch(() => undefined);
      return { bot, chat };
    },
    onSuccess: ({ bot, chat }) => {
      client.setQueryData(qk.bots.detail(bot.id), bot);
      void client.invalidateQueries({ queryKey: qk.bots.list });
      void client.invalidateQueries({ queryKey: qk.conversations.list });
      if (!guard.shown.current) {
        if (chat) toast.success(`${bot.name} was created.`);
        else toast.error(`${bot.name} was created, but its chat couldn't be opened. Choose it in the list to try again.`);
        return;
      }
      done();
      if (chat) void navigate({ to: "/chats/$conversationId", params: { conversationId: chat.id } });
      else {
        toast.error(`${bot.name} was created, but its chat couldn't be opened. Choose it in the list to try again.`);
        void navigate({ to: "/chats" });
      }
    },
    onError: (err, input) => {
      if (!guard.shown.current) toast.error(`${input.name} was not created. ${serverError(err).message}`);
    },
  });
  const done = () => {
    setSubmitted(false);
    onClose();
  };
  const guard = useTakeBack(true, [create], done);
  const close = guard.close;
  const failure = create.error ? serverError(create.error) : null;
  const nameError = errors.name ?? (failure?.field === "name" ? failure.message : undefined);

  const submit = () => {
    setSubmitted(true);
    if (Object.keys(validate(draft, [], QUICK)).length) return;
    guard.once(() => create.mutate(toInput(draft, [], QUICK)));
  };

  return (
    <Dialog
      open
      onClose={close}
      title="New chat"
      description="Each chat is its own bot. Name it, and it asks what you need."
      onSubmit={submit}
      footer={
        <>
          {/* Carries what's been chosen so far in history state, not the address. */}
          <Link to="/chats/new" state={quickDraftState(draft)} replace={onNewPage} onClick={close} className="mr-auto self-center text-[13px]">
            More options
          </Link>
          <Button disabled={guard.sending} onClick={close}>
            Cancel
          </Button>
          <Button type="submit" variant="primary" loading={create.isPending}>
            Create
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-4">
        <fieldset disabled={create.isPending} className="m-0 flex flex-col gap-4 border-0 p-0">
          <div className="flex items-center gap-3">
            <BotAvatar color={draft.color} glyph={draft.glyph} size="lg" label={`Picture: ${draft.glyph} on ${draft.color}`} />
            <Field label="Name" error={nameError} className="min-w-0 flex-1">
              {({ id, describedBy, invalid }) => (
                <Input
                  id={id}
                  autoFocus
                  aria-describedby={describedBy}
                  aria-invalid={invalid || undefined}
                  maxLength={40}
                  autoComplete="off"
                  placeholder="e.g. Scout"
                  value={draft.name}
                  onChange={(e) => {
                    setDraft((d) => ({ ...d, name: e.target.value }));
                    if (failure) create.reset();
                  }}
                />
              )}
            </Field>
          </div>
          {(!isAdmin || provider === false) && (
            <p className="m-0 rounded-control bg-sunken p-3 text-sm">
              {isAdmin ? "Your bot will answer with canned demo replies until you add a model provider."
                : "If your workspace uses the demo model, your bot will answer with canned demo replies until an admin adds a model provider."}
            </p>
          )}
          <fieldset className="m-0 flex flex-col gap-1.5 border-0 p-0">
            <legend className="mb-1.5 p-0 text-[13px] font-medium">Colour</legend>
            <div role="radiogroup" aria-label="Colour" className="flex flex-wrap gap-1.5">
              {BOT_COLORS.map((c) => (
                <Swatch key={c} color={c} checked={draft.color.toUpperCase() === c} onSelect={() => setDraft((d) => ({ ...d, color: c }))} />
              ))}
            </div>
          </fieldset>
          <fieldset className="m-0 flex flex-col gap-1.5 border-0 p-0">
            <legend className="mb-1.5 p-0 text-[13px] font-medium">Shape</legend>
            <div role="radiogroup" aria-label="Shape" className="flex flex-wrap gap-1.5">
              {BOT_GLYPHS.map((g) => (
                <GlyphOption key={g} glyph={g} checked={draft.glyph === g} onSelect={() => setDraft((d) => ({ ...d, glyph: g }))} />
              ))}
            </div>
          </fieldset>
        </fieldset>
        {create.isPaused && (
          <p role="status" className="m-0 text-[13px] text-subtle">
            You're offline. {create.variables?.name ?? (draft.name.trim() || "This bot")} will be created when you're back online. Cancel to not create it.
          </p>
        )}
        {failure && failure.field !== "name" && (
          <p role="alert" className="m-0 text-[13px] text-danger">
            {failure.message}
          </p>
        )}
      </div>
    </Dialog>
  );
}
