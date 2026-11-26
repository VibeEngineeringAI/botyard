import type { BotGlyph } from "@botyard/core";
import type { ReactNode } from "react";
import { cn } from "../lib/cn.ts";
import { Icon } from "./icons.tsx";

/** The eight bot glyphs, drawn on a 24-unit grid in white strokes. */
export const glyphPaths: Record<BotGlyph, ReactNode> = {
  circle: <circle cx="12" cy="12" r="6" />,
  triangle: <path d="M12 6l6 11H6z" />,
  square: <rect x="6.5" y="6.5" width="11" height="11" rx="1" />,
  hex: <path d="M12 5l6 3.5v7L12 19l-6-3.5v-7z" />,
  bars: <path d="M7 17v-6M12 17V7M17 17v-4" />,
  diamond: <path d="M12 5l7 7-7 7-7-7z" />,
  ring: (
    <>
      <circle cx="12" cy="12" r="6.5" />
      <circle cx="12" cy="12" r="2.5" />
    </>
  ),
  cross: <path d="M12 6v12M6 12h12" />,
};

const sizes = {
  xs: { box: "size-[18px] rounded-[5px]", icon: 11, stroke: 2.5 },
  sm: { box: "size-7 rounded-[7px]", icon: 16, stroke: 2 },
  md: { box: "size-8 rounded-control", icon: 18, stroke: 2 },
  lg: { box: "size-10 rounded-panel", icon: 22, stroke: 2 },
  xl: { box: "size-[72px] rounded-[18px]", icon: 36, stroke: 2 },
} as const;

export type AvatarSize = keyof typeof sizes;

export interface BotAvatarProps {
  color: string;
  glyph: BotGlyph;
  size?: AvatarSize;
  /** Accessible name; omit when the bot's name is shown next to it. */
  label?: string;
  className?: string;
}

/** A rounded-square tile in the bot's color with its glyph. */
export function BotAvatar({ color, glyph, size = "md", label, className }: BotAvatarProps) {
  const s = sizes[size];
  return (
    <span
      role={label ? "img" : undefined}
      aria-label={label}
      aria-hidden={label ? undefined : true}
      className={cn("inline-flex shrink-0 items-center justify-center", s.box, className)}
      style={{ background: color }}
    >
      <svg width={s.icon} height={s.icon} viewBox="0 0 24 24" fill="none" stroke="#fff" strokeWidth={s.stroke} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        {glyphPaths[glyph] ?? glyphPaths.circle}
      </svg>
    </span>
  );
}

/** The neutral tile used for group chats. */
export function GroupAvatar({ size = "md", className }: { size?: AvatarSize; className?: string }) {
  const s = sizes[size];
  return (
    <span aria-hidden="true" className={cn("inline-flex shrink-0 items-center justify-center border border-line bg-sunken text-subtle", s.box, className)}>
      <Icon.Group size={s.icon} />
    </span>
  );
}

/** Up to two initials: the first letters of the first and last word of a name. */
export function initialsOf(name: string): string {
  const words = name.trim().split(/\s+/).filter(Boolean);
  const letters = words.length > 1 ? [words[0]!, words.at(-1)!] : words;
  return letters.map((word) => [...word][0] ?? "").join("").toUpperCase() || "?";
}

const initialsText: Record<AvatarSize, string> = { xs: "text-[9px]", sm: "text-[11px]", md: "text-[12px]", lg: "text-[14px]", xl: "text-[24px]" };

/** A person: their picture when `src` is given, otherwise an initials tile. Decorative; name the person next to it. */
export function UserAvatar({ initials = "You", size = "md", src, className }: { initials?: string; size?: AvatarSize; src?: string | undefined; className?: string }) {
  const s = sizes[size];
  if (src) return <img src={src} alt="" aria-hidden="true" className={cn("shrink-0 bg-sunken object-cover", s.box, className)} />;
  return (
    <span aria-hidden="true" className={cn("inline-flex shrink-0 items-center justify-center bg-ink font-semibold text-surface", initialsText[size], s.box, className)}>
      {initials.slice(0, 2).toUpperCase()}
    </span>
  );
}
