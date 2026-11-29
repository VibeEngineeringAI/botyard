import type { LibraryUsage } from "@botyard/core";
import { cn } from "../../lib/cn.ts";
import { bytes } from "../../lib/format.ts";
import { Card, Mono } from "../../ui/index.ts";

/** Storage bar showing bytes used vs quota, file count, max file size and retention days. */
export function UsageBar({ usage }: { usage: LibraryUsage }) {
  const ratio = usage.quotaBytes > 0 ? Math.min(1, usage.bytes / usage.quotaBytes) : 0;
  const pct = Math.round(ratio * 100);
  const fillClass = pct >= 95 ? "bg-danger" : pct >= 80 ? "bg-busy" : "bg-accent";
  const fileLabel = usage.files === 1 ? "1 file" : `${usage.files} files`;
  const retentionLabel = usage.retentionDays === 1 ? "1 day" : `${usage.retentionDays} days`;

  return (
    <Card className="flex flex-col gap-2 px-4 py-3">
      <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 text-[13px]">
        <span className="font-medium text-ink">
          <Mono>{bytes(usage.bytes)}</Mono> of <Mono>{bytes(usage.quotaBytes)}</Mono> used
          <span className="ml-2 font-normal text-subtle">· {fileLabel}</span>
        </span>
        <span className="text-[12px] text-subtle">
          Max file <Mono>{bytes(usage.maxFileBytes)}</Mono> · Unpinned files deleted after {retentionLabel}
        </span>
      </div>
      <div
        role="progressbar"
        aria-label="Library storage used"
        aria-valuenow={usage.bytes}
        aria-valuemin={0}
        aria-valuemax={usage.quotaBytes}
        aria-valuetext={`${bytes(usage.bytes)} of ${bytes(usage.quotaBytes)} used (${pct}%)`}
        className="h-2 w-full overflow-hidden rounded-full bg-sunken"
      >
        <div className={cn("h-full rounded-full transition-[width]", fillClass)} style={{ width: `${pct}%` }} />
      </div>
    </Card>
  );
}
