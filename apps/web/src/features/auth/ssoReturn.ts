import { safeRedirect } from "../../lib/session.ts";
import { hasPendingSsoFlow } from "../../lib/sso.ts";
import type { SignInSearch } from "./SignInPage.tsx";

/** Where lib/sso.ts keeps the pending flow. */
const FLOW_KEY = "botyard.ssoFlow";

/** The page the pending flow was started for, without forgetting the flow. */
function pendingRedirect(): string | undefined {
  // hasPendingSsoFlow checks the record's shape and age; only then is its page read (and checked again).
  if (!hasPendingSsoFlow()) return undefined;
  try {
    const flow = JSON.parse(globalThis.sessionStorage.getItem(FLOW_KEY) ?? "null") as { redirect?: unknown } | null;
    return typeof flow?.redirect === "string" ? safeRedirect(flow.redirect) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The sign-in screen's search after a failed app sign-on (`botyard://auth?authError=…`
 * or `/auth?authError=…`). The failure arrives without the page the person was
 * signing in for, so it comes from the pending flow, or else from the sign-in
 * screen the person was on. A retry then starts for the same page and returns there.
 *
 * Only reads: the caller (or the sign-in screen, which drops a pending flow when it
 * shows a failure) forgets the flow, so running this twice gives the same answer.
 */
export function ssoFailureSearch(authError: string, current?: { pathname: string; search: Record<string, unknown> }): SignInSearch {
  const shown = current?.pathname === "/sign-in" ? current.search.redirect : undefined;
  const saved = pendingRedirect() ?? (typeof shown === "string" ? safeRedirect(shown) : undefined);
  return saved ? { authError, redirect: saved } : { authError };
}
