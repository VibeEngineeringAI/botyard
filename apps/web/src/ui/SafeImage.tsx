import { clickableUrl, inlineImageSrc } from "../lib/remoteMedia.ts";
import { Icon } from "./icons.tsx";

/**
 * An image from content someone else wrote (a message, a tool result, a readme).
 * Shown inline only when it is carried in the content or comes from this app's
 * own server (see lib/remoteMedia.ts); otherwise a link naming the host, which
 * the person must click to open. Nothing is fetched until then.
 */
export function SafeImage({ src, alt, className }: { src: unknown; alt?: string; className?: string }) {
  const inline = inlineImageSrc(src);
  if (inline) return <img src={inline} alt={alt ?? "Image"} referrerPolicy="no-referrer" className={className} />;
  const link = clickableUrl(src);
  const label = alt?.trim() || "Image";
  if (!link) {
    return (
      <span className="inline-flex items-center gap-1.5 text-[13px] text-subtle">
        <Icon.File size={14} />
        {label} (not shown)
      </span>
    );
  }
  return (
    <a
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
    </a>
  );
}
