import { useQuery } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { authedFetch } from "../../lib/api.ts";
import { apiUrl } from "../../lib/connection.ts";
import { Button, SafeImage } from "../../ui/index.ts";

function isImageContentType(header: string | null): boolean {
  const mime = header?.split(";")[0]?.trim().toLowerCase();
  return Boolean(mime && mime.startsWith("image/"));
}

async function fetchComputerImage(conversationId: string, imageId: string, signal?: AbortSignal): Promise<Blob> {
  const path = `/api/conversations/${encodeURIComponent(conversationId)}/images/${encodeURIComponent(imageId)}`;
  const response = await authedFetch(apiUrl(path), { signal, redirect: "error" });
  if (!response.ok || !isImageContentType(response.headers.get("content-type"))) {
    throw new Error("Image unavailable.");
  }
  return response.blob();
}

export function ComputerImage({ conversationId, imageId, alt }: { conversationId: string; imageId: string; alt: string }) {
  const containerRef = useRef<HTMLDivElement>(null);
  // Without IntersectionObserver there is no way to wait for the image to scroll into view, so load it now.
  const [inView, setInView] = useState(() => typeof IntersectionObserver === "undefined");
  const [src, setSrc] = useState<string>();

  useEffect(() => {
    if (inView) return;
    const el = containerRef.current;
    if (!el) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setInView(true);
          observer.disconnect();
        }
      },
      { rootMargin: "200px" },
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, [inView]);

  const query = useQuery({
    queryKey: ["conversations", "image", conversationId, imageId] as const,
    queryFn: ({ signal }) => fetchComputerImage(conversationId, imageId, signal),
    enabled: inView,
    staleTime: Infinity,
    gcTime: 10 * 60_000,
    retry: false,
  });

  useEffect(() => {
    const blob = query.data;
    if (!blob) {
      setSrc(undefined);
      return;
    }
    const objectUrl = URL.createObjectURL(blob);
    setSrc(objectUrl);
    return () => {
      URL.revokeObjectURL(objectUrl);
    };
  }, [query.data]);

  if (query.isError && !query.isFetching) {
    return (
      <div ref={containerRef} className="flex items-center gap-2 text-sm text-subtle">
        <p className="m-0">This image could not be loaded.</p>
        <Button size="sm" onClick={() => void query.refetch()}>
          Retry
        </Button>
      </div>
    );
  }
  if (!src) {
    return (
      <div ref={containerRef}>
        <p className="m-0 text-sm text-subtle">Loading image…</p>
      </div>
    );
  }
  return <SafeImage src={src} alt={alt} className="max-h-[320px] max-w-full rounded-panel border border-line" />;
}
