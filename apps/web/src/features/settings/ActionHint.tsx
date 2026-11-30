import { cloneElement, useId, type ReactElement } from "react";

/** Keep a disabled action's explanation visible and connected to its button. */
export function ActionHint({ reason, children }: { reason?: string | false; children: ReactElement<{ "aria-describedby"?: string }> }) {
  const id = useId();
  return (
    <span className="inline-flex min-w-0 flex-col items-center gap-0.5">
      {reason ? cloneElement(children, { "aria-describedby": id }) : children}
      {reason && <span id={id} className="text-center text-[11px] leading-tight text-subtle">{reason}</span>}
    </span>
  );
}
