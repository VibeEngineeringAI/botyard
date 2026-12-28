import { useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate, useRouterState } from "@tanstack/react-router";
import { useId, useRef, useState } from "react";
import type { Bot, BotInput } from "@botyard/core";
import { useConfiguredProvider } from "../chat/FirstChat.tsx";
import { useViewer } from "../../lib/viewer.tsx";
import { api } from "../../lib/api.ts";
import { cn } from "../../lib/cn.ts";
import { BREAKPOINTS, useMediaQuery } from "../../lib/media.ts";
import { useDiscardableMutation } from "../../lib/discardable.ts";
import { useTakeBack } from "../../lib/takeBack.ts";
import { qk } from "../../lib/queryKeys.ts";
import { Button, Dialog, Field, Icon, Input, useToast } from "../../ui/index.ts";
import { BOT_COLORS, BOT_GLYPHS, newDraft, serverError, toInput, validate, type BotDraft } from "./botForm.ts";
import { newBotState, STARTERS, toggleStarter } from "./quickStart.ts";
import { GlyphOption, PicturePreview, Swatch } from "./Sections.tsx";

/** Model fields are left to the workspace's default policy; an admin can change them in the bot's details. */
const QUICK = { models: false } as const;

/**
 * A new chat is a new bot. Ask only for a name, create it, and open its chat,
 * where it speaks first and asks what it is for. A starting point fills the name
 * and role in one click; colour and shape are already distinct, so they stay
 * folded away. Everything else has a default and lives in its details.
 */
export function NewBotDialog({ open, onClose, bots }: { open: boolean; onClose: () => void; bots: readonly Bot[] }) {
  if (!open) return null;
  return <NewBotDialogOpen onClose={onClose} bots={bots} />;
}

function NewBotDialogOpen({ onClose, bots }: { onClose: () => void; bots: readonly Bot[] }) {
  const pictureId = useId();
  const roomy = useMediaQuery(BREAKPOINTS.shell);
  const { isAdmin } = useViewer();
  const provider = useConfiguredProvider(isAdmin);
  const navigate = useNavigate();
  const client = useQueryClient();
  const toast = useToast();
  // From the full form itself, start it over in place rather than stacking a second /chats/new for Back to step through.
  const onNewPage = useRouterState({ select: (s) => s.location.pathname === "/chats/new" });
  const [draft, setDraft] = useState<BotDraft>(() => newDraft([], [...bots]));
  const [submitted, setSubmitted] = useState(false);
  const [typedName, setTypedName] = useState(false);
  const nameRef = useRef<HTMLInputElement>(null);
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
    if (Object.keys(validate(draft, [], QUICK)).length) {
      // The name is the only thing here that can be wrong.
      nameRef.current?.focus();
      return;
    }
    guard.once(() => create.mutate(toInput(draft, [], QUICK)));
  };

  return (
    <Dialog
      open
      className="max-shell:phone-form"
      onClose={close}
      title="New bot"
      description={roomy ? "Name it or pick a starting point. It asks what you need in its chat." : "Name your bot or pick a role."}
      onSubmit={submit}
      footer={
        <>
          {/* Carries what's been chosen so far in history state, not the address. */}
          <Link to="/chats/new" state={newBotState(draft)} replace={onNewPage} onClick={close} className="mr-auto inline-flex items-center self-center text-[13px] max-shell:min-h-11">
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
        <fieldset disabled={create.isPending} className="m-0 flex min-w-0 flex-col gap-4 border-0 p-0">
          <div className="flex items-center gap-3">
            <PicturePreview draft={draft} />
            <Field label="Name" error={nameError} className="min-w-0 flex-1">
              {({ id, describedBy, invalid }) => (
                <Input
                  ref={nameRef}
                  id={id}
                  autoFocus={roomy}
                  enterKeyHint="done"
                  aria-describedby={describedBy}
                  aria-invalid={invalid || undefined}
                  maxLength={40}
                  autoComplete="off"
                  placeholder="e.g. Scout"
                  value={draft.name}
                  onChange={(e) => {
                    const name = e.target.value;
                    setTypedName(name.trim() !== "");
                    setDraft((d) => ({ ...d, name }));
                    if (failure) create.reset();
                  }}
                />
              )}
            </Field>
          </div>
          <span className="sr-only" aria-live="polite">{!typedName && draft.name && `Name set to ${draft.name}`}</span>
          <fieldset className="m-0 min-w-0 border-0 p-0">
            <legend className="mb-2 p-0 text-[13px] font-medium">
              Starting point <span className="font-normal text-subtle">(optional)</span>
            </legend>
            <div className="flex flex-wrap gap-1.5">
              {STARTERS.map((s) => (
                <button
                  key={s.role}
                  type="button"
                  aria-pressed={draft.role === s.role}
                  onClick={() => {
                    setDraft(toggleStarter(draft, s, bots, typedName));
                    if (failure) create.reset();
                  }}
                  className={cn(
                    "h-8 cursor-pointer rounded-control border px-3 text-[13px] touch-target disabled:cursor-not-allowed disabled:opacity-50",
                    draft.role === s.role ? "border-accent bg-sunken text-accent" : "border-line bg-surface text-ink hover:bg-sunken",
                  )}
                >
                  {s.role}
                </button>
              ))}
            </div>
          </fieldset>
          {(!isAdmin || provider === false) && (
            <p className="m-0 rounded-control bg-sunken p-3 text-sm">
              {isAdmin ? "Your bot will answer with canned demo replies until you add a model provider."
                : "If your workspace uses the demo model, your bot will answer with canned demo replies until an admin adds a model provider."}
            </p>
          )}
          <details className="group">
            <summary className="inline-flex cursor-pointer list-none items-center gap-1.5 rounded-control py-1 text-[13px] text-subtle touch-target hover:text-ink [&::-webkit-details-marker]:hidden">
              <Icon.ChevronRight size={14} className="group-open:rotate-90" />
              Change colour and shape
            </summary>
            <div className="flex flex-col gap-4 pt-3">
              <fieldset className="@container min-w-0 m-0 flex flex-col gap-1.5 border-0 p-0">
                <legend className="mb-1.5 p-0 text-[13px] font-medium">Colour</legend>
                <div role="radiogroup" aria-label="Colour" className="grid w-fit grid-cols-4 gap-1.5 @min-[400px]:grid-cols-8">
                  {BOT_COLORS.map((c) => (
                    <Swatch key={c} group={pictureId} color={c} checked={draft.color.toUpperCase() === c} onSelect={() => setDraft((d) => ({ ...d, color: c }))} />
                  ))}
                </div>
              </fieldset>
              <fieldset className="@container min-w-0 m-0 flex flex-col gap-1.5 border-0 p-0">
                <legend className="mb-1.5 p-0 text-[13px] font-medium">Shape</legend>
                <div role="radiogroup" aria-label="Shape" className="grid w-fit grid-cols-4 gap-1.5 @min-[400px]:grid-cols-8">
                  {BOT_GLYPHS.map((g) => (
                    <GlyphOption key={g} group={pictureId} name={draft.name} color={draft.color} glyph={g} checked={draft.glyph === g} onSelect={() => setDraft((d) => ({ ...d, glyph: g }))} />
                  ))}
                </div>
              </fieldset>
            </div>
          </details>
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
