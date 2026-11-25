import { useEffect, useRef, useState } from "react";
import { Button, type ButtonProps } from "./controls.tsx";
import { Icon } from "./icons.tsx";

/** Copies `value` to the clipboard and says "Copied" for a moment. `label` names what is copied, for screen readers. */
export function CopyButton({ value, label, children = "Copy", ...rest }: Omit<ButtonProps, "onClick" | "value"> & { value: string; label: string }) {
  const [state, setState] = useState<"idle" | "copied" | "failed">("idle");
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(value);
      setState("copied");
    } catch {
      // Clipboard access is refused on insecure origins and in some webviews.
      setState("failed");
    }
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setState("idle"), 1500);
  };
  return (
    <Button size="sm" aria-label={`Copy ${label}`} icon={state === "copied" ? <Icon.Check size={14} /> : undefined} onClick={() => void copy()} {...rest}>
      <span aria-live="polite">{state === "copied" ? "Copied" : state === "failed" ? "Select and copy" : children}</span>
    </Button>
  );
}
