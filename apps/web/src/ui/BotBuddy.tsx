import { memo } from "react";
import type { BotGlyph } from "@botyard/core";
import { glyphPaths } from "./Avatar.tsx";
import "./BotBuddy.css";

interface BuddyProps {
  name: string;
  size: number;
  color?: string;
  glyph?: BotGlyph;
  mood?: "idle" | "hello" | "working" | "speaking" | "listening" | "browsing" | "typing" | "waiting";
  className?: string;
  label?: string;
}

/** Give each shape a silhouette recognizable even when its badge is tiny. */
function Headpiece({ glyph, tilt }: { glyph: BotGlyph; tilt: number }) {
  switch (glyph) {
    case "diamond":
      return <path fill="currentColor" d="M18 25 13 6 29 13 40 1 51 13 67 6 62 25Z" />;
    case "triangle":
      return <path fill="currentColor" d="M9 36 11 7Q12 2 17 6L35 20H45L63 6Q68 2 69 7L71 36Z" />;
    case "cross":
      return <path fill="currentColor" d="M40 20Q16 21 21 4Q35 1 40 17Q45 1 59 4Q64 21 40 20" />;
    case "bars":
      return <path d="M28 21V11M40 17V6M52 21V11" fill="none" stroke="currentColor" strokeWidth="7" strokeLinecap="round" />;
    case "square":
      return <path d="M16 18V8h12v10m24 0V8h12v10" fill="currentColor" stroke="currentColor" strokeWidth="5" strokeLinejoin="round" />;
    case "hex":
      return <path d="M25 20 19 8M55 20 61 8" stroke="currentColor" strokeWidth="8" strokeLinecap="round" />;
    case "ring":
      return <ellipse cx="40" cy="7" rx="19" ry="4" stroke="currentColor" strokeWidth="4" fill="none" />;
    default:
      return (
        <g transform={`translate(40 20) scale(${tilt} 1)`}>
          <path d="M0 1Q1-10 11-11" stroke="currentColor" strokeWidth="4" fill="none" />
          <circle cx="12" cy="-11" r="6" fill="currentColor" />
          <circle cx="13" cy="-13" r="2" fill="var(--buddy-light)" />
        </g>
      );
  }
}

/** Decorative companion. The adjacent name and activity text carry the accessible state. */
export const BotBuddy = memo(function BotBuddy({ name, size, color = "var(--accent)", glyph = "ring", mood = "idle", label, className = "" }: BuddyProps) {
  const large = size >= 64;
  const tilt = (name.codePointAt(0) ?? 0) % 2 ? 1 : -1;
  return (
    <svg role={label ? "img" : undefined} aria-label={label} aria-hidden={label ? undefined : true} width={size} height={size} viewBox="0 0 80 80"
      className={`bot-buddy shrink-0 ${className}`} data-mood={mood} style={{ color }}>
      <g className="buddy-shell">
        <Headpiece glyph={glyph} tilt={tilt} />
        <rect x="2" y="33" width="76" height="21" rx="8" fill="currentColor" />
        <rect x="8" y="15" width="64" height="55" rx={glyph === "square" || glyph === "bars" ? 14 : 21} fill="currentColor" />
        <path d="M17 28Q21 20 32 20H50" stroke="var(--buddy-light)" strokeWidth="3" opacity=".45" fill="none" strokeLinecap="round" />
        <rect x="13" y="26" width="54" height="36" rx="16" fill="var(--buddy-glass)" />
        <g className="buddy-look">
          <g className="buddy-eyes" fill="var(--buddy-light)">
            <rect x="24" y="35" width="8" height="14" rx="4" />
            <rect x="48" y="35" width="8" height="14" rx="4" />
          </g>
          {mood === "speaking" ? (
            <ellipse className="buddy-mouth" cx="40" cy="51" rx="4" ry="3" fill="var(--buddy-light)" />
          ) : (
            <path d="M36 49q4 5 8 0" stroke="var(--buddy-light)" strokeWidth="3" strokeLinecap="round" fill="none" />
          )}
          {large && <path d="M21 51h5m28 0h5" stroke="var(--buddy-blush)" strokeWidth="3" strokeLinecap="round" />}
        </g>
        <g transform="translate(51 52)">
          <circle cx="12" cy="12" r="12" fill="currentColor" stroke="var(--surface)" strokeWidth="2" />
          <g fill="none" stroke="var(--buddy-light)" strokeWidth="2.6" strokeLinejoin="round" strokeLinecap="round">
            {glyphPaths[glyph]}
          </g>
        </g>
      </g>
    </svg>
  );
});
