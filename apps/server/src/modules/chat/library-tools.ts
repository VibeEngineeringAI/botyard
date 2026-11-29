/**
 * The Library tools: a bot moves files between its computer and the Library of the person its turn
 * answers, and sends Library files on to the destinations the operator set up. Given only to turns
 * with exactly one person behind them: the owner of a direct chat while they read it, or the owner of
 * a routine or webhook run. A group chat has several readers (its transcript and the bots' computers
 * are shared), and a turn between two bots has nobody, so neither has a Library.
 */
import { tool, type ToolApprovalStatus, type ToolSet } from "ai";
import { z } from "zod";
import { keys, type Conversation, type Library, type LibraryFile, type User, type Viewer } from "@botyard/core";
import type { AppContext } from "../../context.ts";
import type { LeaseManager } from "./tools.ts";

const MiB = 1024 * 1024;
const size = (bytes: number) => bytes >= 1024 * MiB ? `${(bytes / 1024 / MiB).toFixed(1)} GiB` : bytes >= MiB ? `${(bytes / MiB).toFixed(1)} MiB` : `${bytes} bytes`;

const fileRef = z.string().trim().min(1).max(300).describe("The file's id, or its exact name in the Library.");
const sendInput = z.object({
  file: fileRef,
  destination: z.string().trim().min(1).max(80).describe("The destination's id."),
  folder: z.string().max(500).optional().describe("A folder the destination accepts, or a path below one when it allows subfolders."),
  name: z.string().min(1).max(255).optional().describe("File name at the destination. Default: the Library file's name."),
});

/**
 * Whose Library a turn may use: the owner of a direct chat who is reading it, or the owner of an
 * unattended run while their account exists and is enabled. Undefined for every other turn, group
 * chats included.
 */
export async function libraryOwner(ctx: AppContext, options: { attended: boolean; viewer?: Viewer; unattended: boolean; conversation: Conversation }): Promise<Viewer | undefined> {
  const { conversation, viewer } = options;
  if (options.attended) return conversation.kind === "direct" && viewer && conversation.ownerId === viewer.userId ? viewer : undefined;
  if (!options.unattended || conversation.kind !== "run" || !conversation.ownerId) return undefined;
  const user = (await ctx.docs.get<User>(keys.workspace, keys.user(conversation.ownerId)))?.data;
  if (!user || user.disabled) return undefined;
  return { userId: user.id, role: user.role, name: user.name, email: user.email, via: "session" };
}

async function resolve(library: Library, owner: Viewer, ref: string): Promise<LibraryFile> {
  const file = await library.find(owner.userId, ref);
  if (file) return file;
  const similar = await library.list(owner.userId, { q: ref, limit: 5 });
  if (similar.some((f) => f.name === ref)) throw new Error(`Several files in the Library are called "${ref}". Use the id from library_list.`);
  throw new Error(`There is no file "${ref}" in the Library. library_list shows what is there.`);
}

/** The file a library_send approval was asked for, kept on the tool part so the answer is bound to it. */
export interface LibrarySendBinding {
  ownerId: string;
  fileId: string;
  sha256: string;
}

/** The part field the binding is stored in, like `botyardMcpBinding` for MCP tools. */
export const LIBRARY_BINDING = "botyardLibraryBinding";

/**
 * Approvals of library_send within one turn. `requested`: the file each call that waits for the person
 * was resolved to when it asked. `approved`: in a turn that continues after the person answered, the
 * file each approved call may send, and no other.
 */
export interface LibrarySendApprovals {
  requested: Map<string, LibrarySendBinding>;
  approved: Map<string, LibrarySendBinding>;
}

export const librarySendApprovals = (): LibrarySendApprovals => ({ requested: new Map(), approved: new Map() });

const summary = (file: LibraryFile) => ({ id: file.id, name: file.name, bytes: file.bytes, contentType: file.contentType, pinned: file.pinned, createdAt: file.createdAt });

export function libraryTools(library: Library, owner: Viewer, botId: string, lease: LeaseManager | null, approvals: LibrarySendApprovals = librarySendApprovals()): ToolSet {
  const tools: ToolSet = {
    library_list: tool({
      description: "List the files in the Library (newest first) and the destinations they can be sent to.",
      inputSchema: z.object({ query: z.string().max(200).optional().describe("Only files whose name contains this.") }),
      execute: async ({ query }) => ({
        items: (await library.list(owner.userId, { ...(query ? { q: query } : {}), limit: 100 })).map(summary),
        destinations: library.destinations(owner),
      }),
    }),
    library_send: tool({
      description: "Send a Library file to a destination, such as a media server's folder. Follow the `next` hint in the result.",
      inputSchema: sendInput,
      execute: async (input, { abortSignal, toolCallId }) => {
        // An approved call sends the file the person approved, found by id: never whatever the name means now.
        const bound = approvals.approved.get(toolCallId);
        let file: LibraryFile;
        if (bound) {
          const current = bound.ownerId === owner.userId ? await library.find(owner.userId, bound.fileId) : null;
          if (!current || current.sha256 !== bound.sha256) throw new Error("The file that was approved is no longer in the Library, so nothing was sent.");
          file = current;
        } else {
          file = await resolve(library, owner, input.file);
        }
        const result = await library.send(owner, file.id, {
          destination: input.destination,
          ...(input.folder !== undefined ? { folder: input.folder } : {}),
          ...(input.name !== undefined ? { name: input.name } : {}),
          ...(abortSignal ? { signal: abortSignal } : {}),
        });
        return { ...result, message: `Sent "${file.name}" to ${result.destinationName} as ${result.path}.${result.next ? ` Next: ${result.next}` : ""}` };
      },
    }),
  };
  if (!lease) return tools;
  tools.library_save = tool({
    description: "Copy a file from your computer into the Library, any size. Files you make or download for the user belong there before they can be sent on.",
    inputSchema: z.object({
      path: z.string().min(1).max(4096),
      name: z.string().min(1).max(255).optional().describe("Name in the Library, with extension. Default: the file's own name."),
    }),
    execute: async ({ path, name }, { abortSignal }) => {
      const file = await lease.run((computer) => library.saveFromComputer(computer, owner.userId, {
        botId, path, ...(name !== undefined ? { name } : {}), ...(abortSignal ? { signal: abortSignal } : {}),
      }));
      return { id: file.id, name: file.name, bytes: file.bytes, contentType: file.contentType, ...(file.expiresAt !== undefined ? { expiresAt: file.expiresAt } : {}) };
    },
  });
  tools.library_load = tool({
    description: "Copy a Library file onto your computer, to a path where no file exists yet.",
    inputSchema: z.object({ file: fileRef, path: z.string().min(1).max(4096) }),
    execute: async ({ file: ref, path }, { abortSignal }) => {
      const file = await resolve(library, owner, ref);
      return lease.run((computer) => library.loadToComputer(computer, owner.userId, file.id, path, abortSignal));
    },
  });
  return tools;
}

/**
 * Whether a library_send waits for the person: when its destination asks for approval, or the bot's
 * settings do (`always`). `deny` (an unattended run, where nobody can approve) denies it with that reason
 * instead. The reason the person reads names the file, the destination and where the file will land.
 *
 * A send that needs approval is bound to the file it resolves to now (recorded in `approvals.requested`
 * under the call's id), and denied when there is no such file yet: a library_save running in the same
 * step must not let the send through unasked once the file appears.
 */
export async function librarySendApproval(
  library: Library, owner: Viewer, input: unknown,
  options: { always: boolean; deny?: string; toolCallId: string; approvals: LibrarySendApprovals },
): Promise<ToolApprovalStatus> {
  const parsed = sendInput.safeParse(input);
  if (!parsed.success) return { type: "denied", reason: "The send settings are invalid." };
  const { destination: id, folder, name, file: ref } = parsed.data;
  const destination = library.destinations(owner).find((d) => d.id === id);
  // A destination the person cannot use fails when the tool runs, with the reason.
  if (!destination || (!destination.requireApproval && !options.always)) return options.always && options.deny ? { type: "denied", reason: options.deny } : "not-applicable";
  if (options.deny) return { type: "denied", reason: options.deny };
  const file = await library.find(owner.userId, ref);
  if (!file) {
    return { type: "denied", reason: `There is no single file "${ref}" in the Library to approve. Send it once it is there (after library_save has finished), using its id.` };
  }
  options.approvals.requested.set(options.toolCallId, { ownerId: owner.userId, fileId: file.id, sha256: file.sha256 });
  const path = [folder?.replace(/^\/+|\/+$/g, ""), name ?? file.name].filter(Boolean).join("/");
  return { type: "user-approval", reason: `If approved, "${file.name}" (${size(file.bytes)}) is sent to ${destination.name} as ${path}.` };
}

type Part = Record<string, unknown>;

/** Stores the file each waiting library_send was bound to on its part, for when the person answers. */
export function bindLibrarySends(parts: Part[], approvals: LibrarySendApprovals): Part[] {
  return parts.map((part) => {
    const binding = part.type === "tool-library_send" && part.state === "approval-requested" && typeof part.toolCallId === "string"
      ? approvals.requested.get(part.toolCallId) : undefined;
    return binding ? { ...part, [LIBRARY_BINDING]: binding } : part;
  });
}

const isBinding = (value: unknown): value is LibrarySendBinding =>
  typeof value === "object" && value !== null && ["ownerId", "fileId", "sha256"].every((key) => typeof (value as Record<string, unknown>)[key] === "string");

/**
 * In a turn that continues after the person answered: each approved library_send may send only the
 * file it was bound to, from the Library of the person it was asked in. An approval without a binding,
 * or bound to someone else's Library, is turned into a denial.
 */
export function checkApprovedSends(parts: Part[], owner: Viewer | undefined, approvals: LibrarySendApprovals): Part[] {
  return parts.map((part) => {
    const approval = part.approval as { approved?: boolean } | undefined;
    if (part.type !== "tool-library_send" || part.state !== "approval-responded" || !approval?.approved) return part;
    const binding = part[LIBRARY_BINDING];
    if (owner && isBinding(binding) && binding.ownerId === owner.userId && typeof part.toolCallId === "string") {
      approvals.approved.set(part.toolCallId, binding);
      return part;
    }
    return { ...part, approval: { ...approval, approved: false, reason: "This send was approved for another person's Library or file, so it was not made." } };
  });
}
