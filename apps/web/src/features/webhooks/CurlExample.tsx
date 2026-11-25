import { useEffect, useState } from "react";
import type { WebhookIdempotency, WebhookSignature } from "@botyard/core";
import { CodeBlock } from "../../ui/index.ts";
import { CopyButton } from "../../ui/CopyButton.tsx";
import { buildCurl, sampleBody } from "./signing.ts";

/**
 * A `curl` that posts a sample body signed for the endpoint's scheme. With the
 * secret on screen the signature is computed here (Web Crypto); otherwise the
 * command signs in the shell with openssl and a `<secret>` placeholder.
 * Running it twice sends the same idempotency key, so the second is a duplicate.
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
  const [cmd, setCmd] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const { scheme, header, toleranceSeconds } = signature;
  const { source, header: keyHeader, jsonPath } = idempotency;
  useEffect(() => {
    let live = true;
    buildCurl({ url, signature: { scheme, header }, idempotency: { source, header: keyHeader, jsonPath }, body: sampleBody(scheme), secret })
      .then((c) => live && (setCmd(c), setError(null)))
      .catch(() => live && setError("This browser can't compute signatures here (Web Crypto needs https or localhost)."));
    return () => {
      live = false;
    };
  }, [url, scheme, header, source, keyHeader, jsonPath, secret]);
  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-center justify-between gap-2">
        <span className="text-[13px] font-medium">Try it with curl</span>
        {cmd && <CopyButton value={cmd} label="curl command" />}
      </div>
      <CodeBlock label="Example curl command" className="rounded-control border border-line text-[12px] !whitespace-pre">
        {error ?? cmd ?? "…"}
      </CodeBlock>
      <p className="m-0 text-[12px] text-subtle">
        {scheme === "none"
          ? "No signature needed."
          : secret
            ? "Signed with the secret shown above."
            : "Replace <secret> with the endpoint's secret (rotate it to see a new one)."}{" "}
        {scheme === "stripe" && secret ? `The signed timestamp is only accepted for ${toleranceSeconds} seconds; reload to sign again. ` : ""}
        Run it twice: the second request carries the same key and is answered as a duplicate.
      </p>
    </div>
  );
}
