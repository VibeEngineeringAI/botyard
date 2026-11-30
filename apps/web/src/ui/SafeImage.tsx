import { createContext, useContext, useState } from "react";
import { ImageActions } from "./ImageActions.tsx";
import { MediaViewer } from "./MediaViewer.tsx";
import { clickableUrl, inlineImageSrc } from "../lib/remoteMedia.ts";
import { Icon } from "./icons.tsx";

export const ChatImageActions = createContext(false);

export const ImageInsideLink = createContext(false);

/**
 * An image from content someone else wrote (a message, a tool result, a readme).
 * Shown inline only when it is carried in the content or comes from this app's
 * own server (see lib/remoteMedia.ts); otherwise a link naming the host, which
 * the person must click to open. Nothing is fetched until then.
 */
export function SafeImage({ src, alt, className }: { src: unknown; alt?: string; className?: string }) {
  const actions = useContext(ChatImageActions);
  const insideLink = useContext(ImageInsideLink);
  const [open, setOpen] = useState(false);
  const label = alt?.trim() || "Image";
  const inline = inlineImageSrc(src);
  if (inline && insideLink) return <img src={inline} alt={alt ?? "Image"} referrerPolicy="no-referrer" className={className} />;
  if (inline) return (
    <span className="group/image inline-flex max-w-full flex-col items-start gap-1">
      <button type="button" aria-haspopup="dialog" aria-label={`Enlarge ${label}`}
        className="inline-block max-w-full cursor-zoom-in self-start rounded-panel align-middle"
        onClick={() => setOpen(true)}>
        <img src={inline} alt={alt ?? "Image"} referrerPolicy="no-referrer" className={className} />
      </button>
      {actions && <ImageActions src={inline} name={alt} />}
      {open && <MediaViewer title={label} onClose={() => setOpen(false)}>
        <img src={inline} alt={alt ?? "Image"} referrerPolicy="no-referrer" className="size-full object-contain" />
      </MediaViewer>}
    </span>
  );
  const link = clickableUrl(src);
  if (!link) {
    return (
      <span className="inline-flex items-center gap-1.5 text-[13px] text-subtle">
        <Icon.File size={14} />
        {label} (not shown)
      </span>
    );
  }
  if (insideLink) return <span>{label} — image on {link.host}</span>;
  return (
    <span className="group/image inline-flex flex-col items-start gap-1"><a
      href={link.href}
      target="_blank"
      rel="noopener noreferrer nofollow"
      className="inline-flex max-w-full items-center gap-1.5 self-start text-[13px]"
      title={`Opens ${link.href}`}
    >
      <Icon.File size={14} className="shrink-0" />
      <span className="truncate">
        {label} <span className="text-subtle">— image on {link.host}</span>
      </span>
    </a>{actions && <ImageActions src={link.href} name={alt} />}</span>
  );
}
