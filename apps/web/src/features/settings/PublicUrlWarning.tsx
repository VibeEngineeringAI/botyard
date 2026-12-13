import { cn } from "../../lib/cn.ts";
import { serverAddress, unreachableFromOutside } from "../../lib/publicAddress.ts";
import { CopyButton } from "../../ui/CopyButton.tsx";

/**
 * Warns that links the server built from BOTYARD_PUBLIC_URL (webhook URLs,
 * download links) point at localhost while this app reaches the server at
 * another address, so senders elsewhere cannot use them. Admins get the env
 * line that fixes it; members are told who can.
 */
export function PublicUrlWarning({
  url,
  isAdmin,
  subject = "Webhook URLs",
  server = serverAddress(),
  className,
}: {
  /** A link the server built, or the public URL itself. */
  url: string;
  isAdmin: boolean;
  /** What uses the public URL, as the start of a sentence. */
  subject?: string;
  server?: string;
  className?: string;
}) {
  if (!unreachableFromOutside(url, server)) return null;
  const publicOrigin = URL.parse(url)?.origin ?? url;
  const reachedAt = URL.parse(server)?.origin ?? server;
  const line = `BOTYARD_PUBLIC_URL=${reachedAt}`;
  return (
    <div role="note" className={cn("flex flex-col gap-2 rounded-control border border-line bg-sunken px-3 py-2.5 text-[13px] text-ink", className)}>
      <p className="m-0">
        <strong className="font-semibold">{subject} point at {publicOrigin}, so only the server's own machine can reach them.</strong>{" "}
        {isAdmin ? (
          <>
            You reach the server at <span className="font-mono [overflow-wrap:anywhere]">{reachedAt}</span>. Set its public URL to an address senders can
            reach, then restart Botyard:
          </>
        ) : (
          "Ask an admin to set the server's public URL (BOTYARD_PUBLIC_URL) to an address senders can reach."
        )}
      </p>
      {isAdmin && (
        <div className="flex items-center gap-2">
          <code className="min-w-0 flex-1 select-all rounded-control border border-line bg-surface px-2 py-1.5 font-mono text-[12px] [overflow-wrap:anywhere]">{line}</code>
          <CopyButton value={line} label="the BOTYARD_PUBLIC_URL line" />
        </div>
      )}
    </div>
  );
}
