import type { FileUIPart } from "ai";

/**
 * Files attached to a chat message travel inside it as `data:` URLs (the server
 * takes no uploads yet and refuses a message over 200,000 characters), so all
 * attachments in one message share this budget and leave room for the text.
 */
export const ATTACHMENT_BUDGET = 150_000;
/** The server refuses a message whose parts, as JSON, are over this many bytes (MAX_USER_MESSAGE_CHARS). */
export const MESSAGE_LIMIT_BYTES = 200_000;
/** The most files the server takes in one message (MAX_ATTACHMENTS). */
export const MAX_ATTACHMENTS = 10;

/**
 * Bytes the server counts for a message: its text and attachment parts as JSON,
 * plus room for the message id. Text in other scripts takes several bytes a character.
 */
export function messageBytes(text: string, files: readonly FileUIPart[]): number {
  return new TextEncoder().encode(JSON.stringify([...(text ? [{ type: "text", text }] : []), ...files])).length + 64;
}

/** Longest side of an image after it is made smaller to fit. Enough for a model to read a screenshot. */
const IMAGE_MAX_SIDE = 1600;

/** What the composer's + button picks: images only. */
export const IMAGE_ACCEPT = "image/png,image/jpeg,image/webp,image/gif";

/** Every file the composer takes, by paste or drop: images, PDFs and plain-text files (code, notes, CSV, JSON). */
export const ATTACHMENT_ACCEPT =
  "image/png,image/jpeg,image/webp,image/gif,application/pdf,text/*,.txt,.md,.markdown,.csv,.tsv,.json,.yaml,.yml,.toml,.xml,.log,.ts,.tsx,.js,.jsx,.mjs,.py,.rb,.go,.rs,.java,.kt,.swift,.c,.h,.cpp,.cs,.php,.sh,.sql,.ini";

const IMAGE_TYPES = new Set(IMAGE_ACCEPT.split(","));
const TEXT_EXTENSIONS = new Set(ATTACHMENT_ACCEPT.split(",").filter((t) => t.startsWith(".")).map((t) => t.slice(1)));

export type AttachmentKind = "image" | "pdf" | "text";

/** A file as the composer holds it until the message is sent. */
export interface Attachment {
  id: string;
  kind: AttachmentKind;
  part: FileUIPart;
}

export class AttachmentError extends Error {}

/**
 * Which kind of attachment a file is, or null when it is not one Botyard can send to a model.
 * Text files often have no type or a wrong one (`.ts` is "video/mp2t"), so the extension decides for them.
 */
export function attachmentKind(file: Pick<File, "name" | "type">): AttachmentKind | null {
  if (IMAGE_TYPES.has(file.type)) return "image";
  if (file.type === "application/pdf") return "pdf";
  const ext = file.name.toLowerCase().split(".").pop() ?? "";
  if (file.name.includes(".") && TEXT_EXTENSIONS.has(ext)) return "text";
  if (file.type.startsWith("text/") && file.type !== "text/html") return "text";
  return null;
}

/** Characters the attachments already take out of the budget. */
export function budgetUsed(attachments: readonly Attachment[]): number {
  return attachments.reduce((sum, a) => sum + a.part.url.length + (a.part.filename?.length ?? 0) + 64, 0);
}

export function sizeLabel(chars: number): string {
  // A data URL is base64: three bytes for every four characters.
  const bytes = (chars * 3) / 4;
  return bytes < 1024 ? `${Math.round(bytes)} B` : `${Math.round(bytes / 1024)} KB`;
}

function readAsDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as string);
    reader.onerror = () => reject(reader.error ?? new Error("read failed"));
    reader.readAsDataURL(blob);
  });
}

/**
 * Draws the image again as a JPEG, smaller each time, until it fits in `room`
 * characters. Returns null when even the smallest try does not fit.
 */
async function shrinkImage(file: File, room: number): Promise<string | null> {
  const bitmap = await createImageBitmap(file);
  try {
    for (const side of [IMAGE_MAX_SIDE, 1280, 1024, 768, 512]) {
      const scale = Math.min(1, side / Math.max(bitmap.width, bitmap.height));
      const canvas = document.createElement("canvas");
      canvas.width = Math.max(1, Math.round(bitmap.width * scale));
      canvas.height = Math.max(1, Math.round(bitmap.height * scale));
      const g = canvas.getContext("2d");
      if (!g) return null;
      // JPEG has no transparency: put transparent pixels on white rather than black.
      g.fillStyle = "#fff";
      g.fillRect(0, 0, canvas.width, canvas.height);
      g.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
      for (const quality of [0.85, 0.7, 0.55]) {
        const url = canvas.toDataURL("image/jpeg", quality);
        if (url.length <= room) return url;
      }
    }
    return null;
  } finally {
    bitmap.close();
  }
}

/** A text file's contents as UTF-8, refusing files that are not text whatever their name says. */
async function readText(file: File): Promise<string> {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(await file.arrayBuffer());
  } catch {
    throw new AttachmentError(`${file.name} is not a text file Botyard can read.`);
  }
}

function toBase64(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

/**
 * Turns a picked, pasted or dropped file into a message part that fits in `room`
 * characters. Photos are made smaller to fit; PDFs and text files cannot be, so a
 * file too big for the room left is refused with a sentence that says why.
 */
export async function readAttachment(file: File, room: number, id: string): Promise<Attachment> {
  const kind = attachmentKind(file);
  if (!kind) throw new AttachmentError(`${file.name} can't be attached. Images, PDFs and text files can.`);
  const filename = file.name || (kind === "image" ? "Pasted image" : "File");
  if (room < 4_000) throw new AttachmentError("This message has no room for another attachment. Send it first, then attach more.");
  const tooBig = () => new AttachmentError(`${filename} is too big to attach (${sizeLabel((file.size * 4) / 3)}). Messages can carry about ${sizeLabel(room)} more.`);

  // Base64 takes four characters for every three bytes: a file that cannot fit is refused before it is read.
  const encoded = Math.ceil(file.size / 3) * 4 + 40;
  if (kind === "image") {
    let url: string | null = null;
    let mediaType = file.type;
    if (encoded <= room) url = await readAsDataUrl(file);
    // GIFs would lose their animation when redrawn; everything else is shrunk to fit.
    if ((url === null || url.length > room) && file.type !== "image/gif") {
      const smaller = await shrinkImage(file, room).catch(() => null);
      if (smaller) {
        url = smaller;
        mediaType = "image/jpeg";
      }
    }
    if (url === null || url.length > room) throw tooBig();
    // Named for what it now is, so a download opens as a JPEG.
    const name = mediaType === file.type ? filename : filename.replace(/\.[^.]*$/, "") + ".jpg";
    return { id, kind, part: { type: "file", mediaType, filename: name, url } };
  }
  if (encoded > room) throw tooBig();
  if (kind === "pdf") {
    const url = await readAsDataUrl(file);
    if (url.length > room) throw tooBig();
    return { id, kind, part: { type: "file", mediaType: "application/pdf", filename, url } };
  }
  // Sent as text/plain whatever the browser called it: the server hands it to the model as text.
  const url = `data:text/plain;base64,${toBase64(await readText(file))}`;
  if (url.length > room) throw tooBig();
  return { id, kind, part: { type: "file", mediaType: "text/plain", filename, url } };
}
