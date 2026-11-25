/** Small presentational pieces shared by the browse grid and the item page. */
import type { BotGlyph, MarketplaceItemType } from "@botyard/core";
import { cn } from "../../lib/cn.ts";
import { Icon, glyphPaths } from "../../ui/index.ts";
import { installedLabel, isRemote, typeLabel } from "./logic.ts";

const tileSizes = {
  md: { box: "size-10 rounded-panel", icon: 22 },
  lg: { box: "size-14 rounded-panel", icon: 28 },
} as const;

/** Registry items are third-party: only a plain hex colour is used, anything else falls back to neutral. */
function safeColor(color: string): string {
  return /^#[0-9a-fA-F]{3,8}$/.test(color) ? color : "var(--idle)";
}

/** The item's glyph on its colour, the same treatment as bot avatars. */
export function ItemIcon({ icon, size = "md", className }: { icon: { glyph: BotGlyph; color: string }; size?: keyof typeof tileSizes; className?: string }) {
  const s = tileSizes[size];
  return (
    <span aria-hidden="true" className={cn("inline-flex shrink-0 items-center justify-center", s.box, className)} style={{ background: safeColor(icon.color) }}>
      <svg width={s.icon} height={s.icon} viewBox="0 0 24 24" fill="none" stroke="#fff" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round">
        {glyphPaths[icon.glyph] ?? glyphPaths.circle}
      </svg>
    </span>
  );
}

export function TypeBadge({ type, count, size = "sm", className }: { type: MarketplaceItemType; count?: number; size?: "sm" | "md"; className?: string }) {
  return (
    <span
      className={cn(
        "inline-flex shrink-0 items-center whitespace-nowrap rounded-full border border-line font-medium text-subtle",
        size === "sm" ? "h-5 px-[7px] text-[11.5px]" : "h-[22px] px-2 text-[12px]",
        className,
      )}
    >
      {typeLabel[type]}
      {count !== undefined && ` · ${count}`}
    </span>
  );
}

/** "from registry.example.com" on anything that did not ship with Botyard. */
export function SourceMarker({ source, size = "sm", className }: { source: string; size?: "sm" | "md"; className?: string }) {
  if (!isRemote(source)) return null;
  return (
    <span
      title="From a third-party registry. Botyard has not reviewed it."
      className={cn("inline-flex min-w-0 max-w-full items-center gap-1 rounded-full border border-line bg-sunken font-medium text-ink",
        size === "sm" ? "h-5 px-[7px] text-[11.5px]" : "h-[22px] px-2 text-[12px]",
        className,
      )}
    >
      <Icon.Alert size={12} className="shrink-0 text-subtle" />
      <span className="truncate">
        from <span className="font-mono">{source}</span>
      </span>
    </span>
  );
}

export function InstalledLine({ installedOn, className }: { installedOn: "all" | string[] | null | undefined; className?: string }) {
  const label = installedLabel(installedOn);
  if (!label) return null;
  return (
    <span className={cn("inline-flex items-center gap-1.5 text-[13px] font-medium text-ready", className)}>
      <Icon.Check size={14} />
      {label}
    </span>
  );
}
