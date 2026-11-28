import type { MouseEvent } from "react";

/**
 * "Skip to content": moves keyboard focus to the element with `targetId`
 * without navigating. A plain `href="#main"` would replace the route under
 * hash history (`#/settings` → `#main`) and add a history entry under browser
 * history; the href stays for its meaning and for middle-click.
 */
export function SkipLink({ targetId, children = "Skip to content" }: { targetId: string; children?: string }) {
  const skip = (event: MouseEvent<HTMLAnchorElement>) => {
    const target = event.currentTarget.ownerDocument.getElementById(targetId);
    if (!target) return;
    event.preventDefault();
    // The target is a container, not a control: it takes focus only when asked to.
    if (!target.hasAttribute("tabindex")) target.setAttribute("tabindex", "-1");
    target.focus();
  };
  return (
    <a
      href={`#${targetId}`}
      onClick={skip}
      className="sr-only focus:not-sr-only focus:fixed focus:left-2 focus:top-2 focus:z-50 focus:rounded-control focus:bg-surface focus:px-3 focus:py-2"
    >
      {children}
    </a>
  );
}
