import type { AuthConfig } from "@botyard/core";
import { nativeShell } from "../../lib/native.ts";
import { isForbiddenOrigin, originFixes, originRejected } from "../../lib/publicAddress.ts";
import { CopyButton } from "../../ui/CopyButton.tsx";

/**
 * Shown on the setup and sign-in screens when this page's address is not one
 * the server accepts (it would answer 403 `forbidden_origin`): before anyone
 * types, when the server's sign-in options list its addresses, and after a
 * refused request otherwise. The apps are left out: their address is fixed by
 * the build, so the server's own message says what to change.
 */
export function OriginNotice({ config, error, pageOrigin = window.location.origin }: { config?: AuthConfig; error?: unknown; pageOrigin?: string }) {
  if (nativeShell()) return null;
  if (!originRejected(config?.origins) && !isForbiddenOrigin(error)) return null;
  const [primary, alternative] = originFixes(pageOrigin, config?.origins);
  const publicUrl = config?.origins?.publicUrl;
  return (
    <div role="alert" className="flex flex-col gap-2 rounded-control border border-line bg-sunken px-3 py-2.5 text-[13px] text-ink">
      <p className="m-0">
        <strong className="font-semibold">This server doesn't accept sign-in from this address.</strong> You opened Botyard at{" "}
        <span className="font-mono [overflow-wrap:anywhere]">{pageOrigin}</span>
        {publicUrl ? (
          <>
            , but the server expects <span className="font-mono [overflow-wrap:anywhere]">{publicUrl}</span>.
          </>
        ) : (
          ", which the server doesn't expect."
        )}
      </p>
      <p className="m-0">
        Add this line to the server's environment, then restart Botyard
        {primary.name === "BOTYARD_TRUSTED_ORIGINS" && " (if BOTYARD_TRUSTED_ORIGINS is already set, add this address to it after a comma)"}:
      </p>
      <div className="flex items-center gap-2">
        <code className="min-w-0 flex-1 select-all rounded-control border border-line bg-surface px-2 py-1.5 font-mono text-[12px] [overflow-wrap:anywhere]">{primary.line}</code>
        <CopyButton value={primary.line} label={`the ${primary.name} line`} />
      </div>
      <p className="m-0 text-subtle">
        {alternative.name === "BOTYARD_TRUSTED_ORIGINS"
          ? "To keep the current address as the main one, add this address to BOTYARD_TRUSTED_ORIGINS instead (comma-separated, keeping any already there): "
          : "Or, if this is the address everyone uses, set the public address instead: "}
        <span className="select-all font-mono [overflow-wrap:anywhere]">{alternative.line}</span>
      </p>
    </div>
  );
}
