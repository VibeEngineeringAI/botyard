import type { ReactNode } from "react";
import type { Routine } from "@botyard/core";

/** One line saying what starts a routine. */
export function describeTrigger(r: Routine): ReactNode {
  if (r.trigger.type === "schedule")
    return (
      <>
        Schedule · <span className="font-mono">{r.trigger.cron}</span>
        {r.trigger.timezone && r.trigger.timezone !== "UTC" ? ` ${r.trigger.timezone}` : ""}
      </>
    );
  if (r.trigger.type === "webhook") return <>Webhook · <span className="font-mono">/hooks/{r.trigger.endpointId}</span></>;
  return "Run by hand";
}
