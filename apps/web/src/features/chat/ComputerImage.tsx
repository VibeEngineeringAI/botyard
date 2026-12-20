import { useEffect, useState } from "react";
import { authedFetch } from "../../lib/api.ts";
import { apiUrl } from "../../lib/connection.ts";
import { SafeImage } from "../../ui/index.ts";

export function ComputerImage({ conversationId, imageId, alt }: { conversationId: string; imageId: string; alt: string }) {
  const [src, setSrc] = useState<string | null>();
  useEffect(() => {
    const controller = new AbortController();
    let objectUrl: string | undefined;
    async function load() {
      try {
        const path = `/api/conversations/${encodeURIComponent(conversationId)}/images/${encodeURIComponent(imageId)}`;
        const response = await authedFetch(apiUrl(path), { signal: controller.signal, redirect: "error" });
        if (!response.ok || response.headers.get("content-type") !== "image/png") throw new Error("Image unavailable.");
        const blob = await response.blob();
        if (controller.signal.aborted) return;
        objectUrl = URL.createObjectURL(blob);
        setSrc(objectUrl);
      } catch {
        if (!controller.signal.aborted) setSrc(null);
      }
    }
    void load();
    return () => {
      controller.abort();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [conversationId, imageId]);
  if (!src) return <p className="m-0 text-sm text-subtle">{src === null ? "This image could not be loaded." : "Loading image…"}</p>;
  return <SafeImage src={src} alt={alt} className="max-h-[320px] max-w-full rounded-panel border border-line" />;
}
