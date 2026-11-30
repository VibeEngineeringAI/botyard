/**
 * A picture of a bot's page, for copying or saving.
 *
 * The frame has its own origin, so the app cannot read what it drew. It does
 * not need to: the frame runs no script of the page's (see document.ts), so
 * the sanitised document, laid out at the same width, draws the same thing.
 * It is drawn as an SVG image (`<foreignObject>`), and a document shown as an
 * image runs nothing and loads nothing, whatever it holds. Then it is copied
 * onto a canvas to make a PNG: a card with the chat's rounded corners, like a message.
 */

/** Browsers refuse canvases much larger than this (iOS: 16.7 million pixels). */
const MAX_PIXELS = 16_000_000;
/** Room around the page in the picture, and the card's corner radius (the composer's), in CSS pixels. */
export const CARD_PADDING = 8;
export const CARD_RADIUS = 22;

/** The page as an SVG document of the given size. `doc` must come from buildFrame. */
export function snapshotSvg(doc: string, width: number, height: number): string {
  const page = new DOMParser().parseFromString(doc, "text/html");
  // The frame's script and policy mean nothing inside an image; leave them out.
  for (const el of page.querySelectorAll("script, meta")) el.remove();
  const xhtml = new XMLSerializer().serializeToString(page.documentElement);
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">` +
    `<foreignObject x="0" y="0" width="${width}" height="${height}">${xhtml}</foreignObject></svg>`
  );
}

/**
 * The width a picture should be laid out at to match a frame `frameWidth` wide. The frame keeps
 * room for a scrollbar on both sides (document.ts), which an image has no use for.
 */
export function snapshotWidth(frameWidth: number): number {
  const probe = document.createElement("div");
  probe.style.cssText = "position:absolute;top:-9999px;width:100px;height:100px;overflow:scroll";
  document.body.append(probe);
  const scrollbar = probe.offsetWidth - probe.clientWidth;
  probe.remove();
  return Math.max(1, Math.round(frameWidth - 2 * scrollbar));
}

/** How many device pixels per CSS pixel: at least 2 for a sharp copy, fewer for a page too big for a canvas. */
export function snapshotScale(width: number, height: number, devicePixelRatio = 1): number {
  const wanted = Math.min(3, Math.max(2, devicePixelRatio));
  return Math.min(wanted, Math.sqrt(MAX_PIXELS / (width * height)));
}

export interface SnapshotSize {
  /** The page's size as laid out in the chat. The picture adds CARD_PADDING on every side. */
  width: number;
  height: number;
  /** Painted behind the page, which is transparent in the chat. */
  background: string;
  /** The card's 1px edge. */
  border: string;
}

/** The page as a PNG. */
export async function snapshotPng(doc: string, { width, height, background, border }: SnapshotSize): Promise<Blob> {
  const image = new Image();
  image.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(snapshotSvg(doc, width, height))}`;
  await image.decode();
  // WebKit can decode the SVG before the page's own data: images inside it are ready; give them a moment.
  await new Promise((resolve) => setTimeout(resolve, 100));
  const cardWidth = width + 2 * CARD_PADDING;
  const cardHeight = height + 2 * CARD_PADDING;
  const scale = snapshotScale(cardWidth, cardHeight, window.devicePixelRatio);
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(cardWidth * scale);
  canvas.height = Math.round(cardHeight * scale);
  const context = canvas.getContext("2d");
  if (!context) throw new Error("This browser can't draw the page as a picture.");
  // Everything in device pixels (no context.scale), so the SVG is rasterised at full resolution.
  const line = Math.max(1, Math.round(scale));
  const card = new Path2D();
  card.roundRect(line / 2, line / 2, canvas.width - line, canvas.height - line, CARD_RADIUS * scale);
  context.fillStyle = background;
  context.fill(card);
  context.save();
  context.clip(card);
  const inset = Math.round(CARD_PADDING * scale);
  context.drawImage(image, inset, inset, canvas.width - 2 * inset, canvas.height - 2 * inset);
  context.restore();
  context.lineWidth = line;
  context.strokeStyle = border;
  context.stroke(card);
  return new Promise<Blob>((resolve, reject) =>
    canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error("The picture of the page could not be made."))), "image/png"),
  );
}

/**
 * Puts the picture on the clipboard. The picture is handed over as a promise so
 * the clipboard write starts inside the click that asked for it (Safari refuses one that starts later).
 */
export async function copySnapshot(png: Promise<Blob>): Promise<void> {
  void png.catch(() => {});
  if (!navigator.clipboard?.write || typeof ClipboardItem === "undefined") throw new Error("This browser can't copy pictures.");
  await navigator.clipboard.write([new ClipboardItem({ "image/png": png })]);
}

export function saveBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}
