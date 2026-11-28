import { useEffect, useMemo, useState } from "react";
import type { WebhookIdempotency, WebhookSignature } from "@botyard/core";
import { Button, CodeBlock } from "../../ui/index.ts";
import { CopyButton } from "../../ui/CopyButton.tsx";
import { buildCurl, sampleBody } from "./signing.ts";

type Built = { inputs: object; cmd: string; expired: boolean } | { inputs: object; error: string };

/**
 * A `curl` that posts a sample body signed for the endpoint's scheme. With the
 * secret on screen the signature is computed here (Web Crypto); otherwise the
 * command signs in the shell with openssl and a `<secret>` placeholder.
 * Running it twice sends the same idempotency key, so the second is a duplicate.
 *
 * A command is shown and copyable only for the inputs it was built from: while
 * it is being signed again, or when signing fails, the previous command (and
 * its signature) is not offered. A Stripe signature signed here stops being
 * offered once its timestamp is older than the endpoint accepts.
 */
export function CurlExample({
  url,
  signature,
  idempotency,
  secret,
}: {
  url: string;
  signature: Pick<WebhookSignature, "scheme" | "header" | "toleranceSeconds">;
  idempotency: Pick<WebhookIdempotency, "source" | "header" | "jsonPath">;
  secret?: string;
}) {
  const { scheme, header, toleranceSeconds } = signature;
  const { source, header: keyHeader, jsonPath } = idempotency;
  const [round, setRound] = useState(0);
  // A fresh token per set of inputs; a result counts only if it was built for the current token.
  // eslint-disable-next-line react-hooks/exhaustive-deps -- the token is the identity of these inputs
  const inputs = useMemo(() => ({}), [url, scheme, header, source, keyHeader, jsonPath, secret, toleranceSeconds, round]);
  const [built, setBuilt] = useState<Built | null>(null);
  const expires = scheme === "stripe" && !!secret;
  useEffect(() => {
    let live = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    buildCurl({ url, signature: { scheme, header }, idempotency: { source, header: keyHeader, jsonPath }, body: sampleBody(scheme), secret })
      .then((cmd) => {
        if (!live) return;
        setBuilt({ inputs, cmd, expired: false });
        // Past setTimeout's 32-bit limit (~24 days) the page won't stay open that long; don't set a timer that would fire at once.
        if (expires && toleranceSeconds * 1000 <= 2 ** 31 - 1) timer = setTimeout(() => live && setBuilt({ inputs, cmd, expired: true }), Math.max(0, toleranceSeconds) * 1000);
      })
      .catch(() => live && setBuilt({ inputs, error: "This browser can't compute signatures here (Web Crypto needs https or localhost)." }));
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [inputs, url, scheme, header, source, keyHeader, jsonPath, secret, expires, toleranceSeconds]);

  const current = built?.inputs === inputs ? built : null;
  const cmd = current && "cmd" in current && !current.expired ? current.cmd : null;
  const expired = !!current && "cmd" in current && current.expired;
  const error = current && "error" in current ? current.error : null;
  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-center justify-between gap-2">
        <span className="text-[13px] font-medium">Try it with curl</span>
        {cmd && <CopyButton value={cmd} label="curl command" />}
        {expired && (
          <Button size="sm" onClick={() => setRound((r) => r + 1)}>
            Sign again
          </Button>
        )}
      </div>
      <CodeBlock label="Example curl command" className="rounded-control border border-line text-[12px] !whitespace-pre">
        {error ?? (expired ? "The signed timestamp in this example has expired. Sign again for a fresh command." : (cmd ?? "…"))}
      </CodeBlock>
      <p className="m-0 text-[12px] text-subtle">
        {scheme === "none"
          ? "No signature needed."
          : secret
            ? "Signed with the secret shown above."
            : "Replace <secret> with the endpoint's secret (rotate it to see a new one)."}{" "}
        {expires ? `The signed timestamp is only accepted for ${toleranceSeconds} seconds; sign again after that. ` : ""}
        Run it twice: the second request carries the same key and is answered as a duplicate.
      </p>
    </div>
  );
}
