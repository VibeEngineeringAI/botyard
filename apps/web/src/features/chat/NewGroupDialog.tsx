import { Link, useNavigate } from "@tanstack/react-router";
import { useQueryClient } from "@tanstack/react-query";
import { useRef, useState } from "react";
import { flushSync } from "react-dom";
import type { Bot, Conversation, ConversationInput } from "@botyard/core";
import { api, errorMessage } from "../../lib/api.ts";
import { useDiscardableMutation } from "../../lib/discardable.ts";
import { qk } from "../../lib/queryKeys.ts";
import { useTakeBack } from "../../lib/takeBack.ts";
import { useViewer } from "../../lib/viewer.tsx";
import { BotAvatar, Button, Checkbox, Dialog, EmptyState, Field, Icon, Input, QueryState, useToast } from "../../ui/index.ts";
import { checkRecipients, parseEmails, recipientProblem, unknownAddresses, useDirectory } from "./people.ts";
import { useBots } from "./hooks.ts";
import { activeBots } from "../bots/archive.tsx";
import { BotSubtitleLine } from "./BotSubtitle.tsx";

/**
 * Admins pick people from the user list and send `memberIds`. Members cannot
 * list users, so they type email addresses (`memberEmails`); the server
 * rejects unknown addresses by name, and each one is shown under the field.
 * Every token typed there is checked before sending: anything that is not an
 * address blocks the request and is named under the field, so a group is never
 * created quietly without someone the member asked for.
 */
export type NewConversation = ConversationInput;
export { parseEmails };

/**
 * Start a group chat with several bots (and, optionally, other people). A chat
 * with one bot is that bot: it is started from the chat list, not from here.
 * Each opening gets its own instance, so a create already sent from an earlier
 * opening reports as a toast and never closes a later draft or navigates.
 */
export function NewGroupDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  return open ? <NewGroupDialogOpen onClose={onClose} /> : null;
}

function NewGroupDialogOpen({ onClose }: { onClose: () => void }) {
  const bots = useBots();
  const navigate = useNavigate();
  const client = useQueryClient();
  const [picked, setPicked] = useState<string[]>([]);
  const [name, setName] = useState("");
  const [turns, setTurns] = useState(3);
  const [peopleIds, setPeopleIds] = useState<string[]>([]);
  const [peopleEmails, setPeopleEmails] = useState("");
  // Problems show once the member leaves the field or tries to submit, then follow every edit.
  const [checkShown, setCheckShown] = useState(false);
  const emailField = useRef<HTMLInputElement>(null);
  const { user, isAdmin } = useViewer();
  // Only admins pick from the user list, and only once the dialog is open.
  const directory = useDirectory(true);
  const toast = useToast();

  // A group created offline is taken back by Cancel, closing or leaving the page (see lib/takeBack.ts).
  const create = useDiscardableMutation({
    mutationFn: (input: NewConversation) => api.conversations.create(input),
    onSuccess: (c: Conversation, input) => {
      const asked = (input.memberIds?.length ?? 0) + (input.memberEmails?.length ?? 0);
      if (asked > 0 && (c.memberIds?.length ?? 0) < asked) {
        toast.error("The group was created, but not everyone you listed was added. Add them from the group's side panel.");
      }
      void client.invalidateQueries({ queryKey: qk.conversations.list });
      if (!guard.shown.current) {
        toast.success(`${c.title || "The group"} was created.`);
        return;
      }
      done();
      void navigate({ to: "/chats/$conversationId", params: { conversationId: c.id } });
    },
    onError: (err) => {
      if (!guard.shown.current) toast.error(`The group was not created. ${errorMessage(err)}`);
    },
  });
  const done = () => onClose();
  const guard = useTakeBack(true, [create], done);
  const close = guard.close;

  const toggle = (id: string) => setPicked((p) => (p.includes(id) ? p.filter((x) => x !== id) : [...p, id]));
  // A bot archived while the dialog is open drops out of the list: it no longer counts, and isn't sent.
  const active = new Set(activeBots(bots.data?.items ?? []).map((b) => b.id));
  const chosen = picked.filter((id) => active.has(id));
  const valid = chosen.length >= 2;

  const recipients = checkRecipients(peopleEmails);
  const problem = isAdmin ? undefined : recipientProblem(recipients);
  const duplicateNote =
    recipients.duplicates.length > 0 ? `${recipients.duplicates.join(", ")} ${recipients.duplicates.length === 1 ? "is" : "are"} listed more than once and will be added once.` : undefined;

  const peopleInput = (): Pick<NewConversation, "memberIds" | "memberEmails"> => {
    if (isAdmin) return peopleIds.length ? { memberIds: peopleIds } : {};
    return recipients.emails.length ? { memberEmails: recipients.emails } : {};
  };

  const submit = () => {
    if (!valid) return;
    if (problem) {
      create.reset(); // An earlier server answer is about a list that is no longer there.
      setCheckShown(true);
      emailField.current?.focus();
      return;
    }
    guard.once(() => create.mutate({ kind: "group", botIds: chosen, title: name.trim() || undefined, maxBotTurns: turns, ...peopleInput() }));
  };

  return (
    <Dialog
      open
      onClose={close}
      title="New group"
      onSubmit={submit}
      footer={
        <>
          <Button disabled={guard.sending} onClick={close}>
            Cancel
          </Button>
          <Button type="submit" variant="primary" disabled={!valid} loading={create.isPending}>
            Create group
          </Button>
        </>
      }
    >
      {/* What was confirmed is what is sent: the draft is locked while it waits or is on its way. Cancel is in the footer. */}
      <fieldset disabled={create.isPending} className="m-0 flex min-w-0 flex-col gap-4 border-0 p-0">
        <fieldset className="m-0 flex flex-col gap-1 border-0 p-0">
          <legend className="mb-1.5 text-[13px] font-medium">Pick two or more bots</legend>
          <QueryState
            query={bots}
            isEmpty={(d) => activeBots(d.items).length === 0}
            empty={
              <EmptyState icon={<Icon.Bots />} title="No bots yet" action={<Link to="/chats/new" onClick={close}>Start a chat</Link>}>
                A group needs at least two bots. Each new chat makes one.
              </EmptyState>
            }
          >
            {(d) => (
              <ul className="m-0 flex max-h-[280px] list-none flex-col gap-0.5 overflow-y-auto p-0">
                {activeBots(d.items).map((b) => (
                  <BotOption key={b.id} bot={b} checked={picked.includes(b.id)} onToggle={() => toggle(b.id)} />
                ))}
              </ul>
            )}
          </QueryState>
        </fieldset>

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
              <Field
                label="Add people by email"
                hint={(checkShown && duplicateNote) || "Optional. Separate addresses with commas. They see this group in their chats."}
                error={checkShown ? problem : undefined}
              >
                {({ id, describedBy, invalid }) => (
                  <Input
                    ref={emailField}
                    id={id}
                    aria-describedby={describedBy}
                    aria-invalid={invalid || undefined}
                    type="text"
                    inputMode="email"
                    autoComplete="off"
                    value={peopleEmails}
                    onChange={(e) => {
                      setPeopleEmails(e.target.value);
                      if (create.error) create.reset();
                    }}
                    onPaste={(e) => {
                      // A one-line field drops line breaks from pasted text, which would glue
                      // "sam@example.com\nkit@example.com" into one token. Keep them as separators.
                      const pasted = e.clipboardData.getData("text/plain");
                      if (!/[\r\n\t]/.test(pasted)) return;
                      e.preventDefault();
                      const field = e.currentTarget;
                      const start = field.selectionStart ?? field.value.length;
                      const end = field.selectionEnd ?? start;
                      const insert = pasted
                        .split(/\r?\n|\r/)
                        .map((line) => line.replace(/\t/g, " ").trim())
                        .filter(Boolean)
                        .join(", ");
                      const next = field.value.slice(0, start) + insert + field.value.slice(end);
                      flushSync(() => setPeopleEmails(next));
                      if (create.error) create.reset();
                      field.setSelectionRange(start + insert.length, start + insert.length);
                    }}
                    onBlur={() => setCheckShown(true)}
                    placeholder="sam@example.com"
                  />
                )}
              </Field>
            )}
        </fieldset>

        {create.isPaused && (
          <p role="status" className="m-0 text-[13px] text-subtle">
            You're offline. The group will be created when you're back online. Cancel to not create it.
          </p>
        )}
        {create.error && <AddressErrors error={create.error} emails={create.variables?.memberEmails ?? []} />}
      </fieldset>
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

function BotOption({ bot, checked, onToggle }: { bot: Bot; checked: boolean; onToggle: () => void }) {
  return (
    <li>
      <label className={`flex cursor-pointer items-center gap-2.5 rounded-control px-2 py-1.5 hover:bg-sunken touch-target${checked ? " bg-sunken" : ""}`}>
        <input type="checkbox" name="new-group-bot" checked={checked} onChange={onToggle} className="size-4 accent-(--accent)" />
        <BotAvatar color={bot.color} glyph={bot.glyph} />
        <span className="flex min-w-0 flex-col">
          <span className="font-medium">{bot.name}</span>
          <BotSubtitleLine bot={bot} />
        </span>
      </label>
    </li>
  );
}
