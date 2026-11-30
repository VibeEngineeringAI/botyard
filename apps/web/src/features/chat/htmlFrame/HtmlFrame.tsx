/**
 * A page of HTML a bot wrote (the `show_html` tool), shown inline in the chat.
 * Everything about keeping that page harmless is in document.ts, policy.ts
 * and sanitize.ts. This component only places the frame and listens to the
 * frame’s size reports and clicks on links or graphics, and offers the page
 * as a picture (snapshot.ts) or as its source.
 */
import { useEffect, useEffectEvent, useMemo, useRef, useState } from "react";
import { useTheme } from "../../../lib/theme.ts";
import { MediaViewer } from "../../../ui/MediaViewer.tsx";
import { SafeImage } from "../../../ui/SafeImage.tsx";
import { imageFilename } from "../../../ui/imageActions.ts";
import { Icon, IconButton, Menu, useToast, type MenuItem } from "../../../ui/index.ts";
import { useDetailOpen } from "../detailState.ts";
import { str, type ToolView } from "../tools.ts";
import { buildFrame, frameBackground, FRAME_MIN_HEIGHT, FRAME_SANDBOX, openableLink, readFrameMessage } from "./document.ts";
import { copySnapshot, saveBlob, snapshotPng, snapshotWidth } from "./snapshot.ts";

/** How tall the frame is before its page has reported a height. */
const STARTING_HEIGHT = 120;
/**
 * The height used when the page never reports one (a browser that will not run the frame's
 * script). The page then scrolls inside the frame instead of being cut off at the starting height.
 */
const SILENT_HEIGHT = 420;
const SILENT_AFTER_MS = 1500;
/** Height changes are applied at most this often, so a page that keeps resizing cannot make the chat jitter. */
const RESIZE_EVERY_MS = 200;
/**
 * How many messages a frame is listened to. Its script sends a few as the page
 * lays out. A page that somehow sent a flood would only make the chat jump
 * around, so after this many the frame keeps its last height and is ignored.
 */
const MESSAGE_BUDGET = 400;

export function HtmlFrame({ view }: { view: ToolView }) {
  const { resolved: theme } = useTheme();
  const title = str(view.input.title) ?? "Page";
  const html = typeof view.input.html === "string" ? view.input.html : "";
  const ready = view.state === "output-available";
  const failed = view.state === "output-error" || view.state === "output-denied";
  // Sanitised and wrapped once per page and theme; null when it cannot be made safe here.
  const doc = useMemo(() => (ready && html ? buildFrame(html, theme) : null), [ready, html, theme]);

  // Extract only images from the already sanitised document. The frame stays isolated.
  const images = useMemo(() => {
    if (!doc) return [];
    const parsed = new DOMParser().parseFromString(doc, 'text/html');
    return Array.from(parsed.querySelectorAll('img')).flatMap((image) => {
      const src = image.getAttribute('src');
      return src?.startsWith('data:image/') ? [{ src, alt: image.getAttribute('alt') || 'Page image' }] : [];
    });
  }, [doc]);
  const [expanded, setExpanded] = useState(false);
  const isExpanded = useEffectEvent(() => expanded);
  const expandButton = useRef<HTMLButtonElement>(null);
  const frame = useRef<HTMLIFrameElement>(null);
  const budget = useRef(MESSAGE_BUDGET);
  const [height, setHeight] = useState(STARTING_HEIGHT);
  const [link, setLink] = useState<string | null>(null);
  const [showSource, setShowSource] = useDetailOpen(false);
  const toast = useToast();

  /** A picture of the page as it is laid out in the chat now. */
  const picture = () => {
    if (!doc) return Promise.reject(new Error("The page is not shown."));
    const width = snapshotWidth(frame.current?.clientWidth || 640);
    return snapshotPng(doc, { width, height: Math.max(FRAME_MIN_HEIGHT, height), background: frameBackground(theme) });
  };
  const actions: MenuItem[] = [
    ...(doc
      ? [
          {
            label: "Copy image",
            // Called straight from the click: the clipboard write has to start inside it.
            onSelect: () =>
              copySnapshot(picture()).then(
                () => toast.success("Image copied."),
                () => toast.error("Couldn’t copy the image here. Try Save image."),
              ),
          },
          {
            label: "Save image",
            onSelect: () =>
              picture().then(
                (png) => saveBlob(png, imageFilename(title, png.type)),
                () => toast.error("Couldn’t make an image of this page."),
              ),
          },
        ]
      : []),
    {
      label: "Copy HTML",
      separatorBefore: Boolean(doc),
      onSelect: () =>
        navigator.clipboard.writeText(html).then(
          () => toast.success("HTML copied."),
          () => toast.error("Couldn’t copy the HTML. Open Source and copy it from there."),
        ),
    },
  ];

  useEffect(() => {
    if (!doc) return;
    budget.current = MESSAGE_BUDGET;
    let heard = false;
    let pending: number | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let lastApplied = 0;
    const apply = () => {
      timer = undefined;
      lastApplied = Date.now();
      if (pending !== undefined) setHeight(pending);
      pending = undefined;
    };
    const onMessage = (event: MessageEvent) => {
      // Only this frame's own window, whatever else is posting on the page. (Its origin says nothing: every sandboxed frame's is "null".)
      if (!frame.current || event.source !== frame.current.contentWindow) return;
      if (budget.current <= 0) return;
      budget.current--;
      const message = readFrameMessage(event.data);
      if (!message) return;
      if (message.kind === "size") {
        if (isExpanded()) return;
        heard = true;
        pending = message.height;
        const wait = RESIZE_EVERY_MS - (Date.now() - lastApplied);
        if (wait <= 0) apply();
        else timer ??= setTimeout(apply, wait);
      } else if (message.kind === "expand") {
        setExpanded(true);
      } else {
        // The link is only ever shown; a person opens it, with the address in front of them.
        setLink(openableLink(message.href));
      }
    };
    window.addEventListener("message", onMessage);
    const silent = setTimeout(() => {
      if (!heard) setHeight(SILENT_HEIGHT);
    }, SILENT_AFTER_MS);
    return () => {
      window.removeEventListener("message", onMessage);
      clearTimeout(silent);
      clearTimeout(timer);
    };
  }, [doc]);

  if (failed) {
    return (
      <p role="note" className="m-0 flex items-start gap-2 text-[13px] text-subtle">
        <Icon.Alert size={15} className="mt-0.5 shrink-0 text-danger" />
        Couldn&rsquo;t show &ldquo;{title}&rdquo;.{view.errorText ? ` ${view.errorText}` : ""}
      </p>
    );
  }
  if (!ready) {
    return (
      <p role="status" className="m-0 flex items-center gap-2 text-[13px] text-subtle">
        <Icon.File size={15} className="shrink-0" />
        Drawing &ldquo;{title}&rdquo;&hellip;
      </p>
    );
  }

  const target = link ? URL.parse(link) : null;
  const linkNotice = target && (
    <p role="status" className="m-0 flex flex-wrap items-center gap-x-2 gap-y-1 border-t border-line bg-surface px-3 py-2 text-[13px]">
      <span className="text-subtle">The page links to</span>
      <strong className="min-w-0 break-all font-semibold">{target.host}</strong>
      <a href={target.href} target="_blank" rel="noopener noreferrer nofollow" className="font-medium" title={target.href}>
        Open link
      </a>
      <button type="button" onClick={() => setLink(null)} className="ml-auto cursor-pointer rounded-control px-1.5 py-0.5 text-[12px] text-subtle hover:bg-sunken">
        Dismiss
      </button>
      <span className="basis-full truncate font-mono text-[12px] text-subtle">{target.href}</span>
    </p>
  );
  const page = doc && (
    <iframe
      ref={frame}
      title={title}
      // Scripts only: never allow-same-origin (see policy.ts). The document's own policy admits a single script, ours.
      sandbox={FRAME_SANDBOX}
      srcDoc={doc}
      // No browser feature is handed to the frame: no camera, microphone, location, clipboard, fullscreen.
      allow=""
      referrerPolicy="no-referrer"
      loading={expanded ? "eager" : "lazy"}
      className="block w-full border-0"
      style={{ height: expanded ? "100%" : Math.max(FRAME_MIN_HEIGHT, height) }}
    />
  );
  return (
    <figure className="m-0 flex min-w-0 flex-col overflow-hidden rounded-panel border border-line bg-ground">
      <figcaption className="flex items-center gap-2 border-b border-line bg-surface px-3 py-1.5 text-[12px] text-subtle">
        <Icon.File size={14} className="shrink-0" />
        <span className="min-w-0 flex-1 truncate font-medium text-ink">{title}</span>
        <span className="inline-flex shrink-0 items-center gap-1" title="This page was written by the bot. It is shown in a sandbox: it cannot run scripts, load anything from the internet, or reach your account.">
          <Icon.Shield size={13} />
          <span className="max-sm:sr-only">Written by the bot · sandboxed</span>
        </span>
        {doc && <button ref={expandButton} type="button" aria-haspopup="dialog" onClick={() => setExpanded(true)}
          className="shrink-0 cursor-zoom-in rounded-control px-1.5 py-0.5 font-medium text-ink hover:bg-sunken">
          Expand
        </button>}
        <Menu
          trigger={
            <IconButton label={`Copy or save “${title}”`} size="sm" className="-my-1 shrink-0">
              <Icon.More size={16} />
            </IconButton>
          }
          items={actions}
        />
        <button type="button" aria-expanded={showSource} onClick={() => setShowSource(!showSource)} className="shrink-0 cursor-pointer rounded-control px-1.5 py-0.5 font-medium text-ink hover:bg-sunken">
          {showSource ? "Hide source" : "Source"}
        </button>
      </figcaption>
      {expanded && <div aria-hidden="true" style={{ height }} />}
      {doc && (
        <MediaViewer expanded={expanded} title={title} notice={expanded && linkNotice}
          onClose={() => {
            setExpanded(false);
            expandButton.current?.focus();
          }}>
          {page}
        </MediaViewer>
      )}
      {!doc && (
        <p role="note" className="m-0 px-3 py-2.5 text-[13px] text-subtle">
          This page can&rsquo;t be shown safely in this browser, so it isn&rsquo;t shown. Its source is below.
        </p>
      )}
      {images.length > 0 && <details className="border-t border-line px-3 py-2"><summary className="cursor-pointer text-[13px]">Page images</summary><div className="flex flex-wrap gap-3 py-2">{images.map((image, index) => <SafeImage key={index} src={image.src} alt={image.alt} className="max-h-40 max-w-full" />)}</div></details>}
      {!expanded && linkNotice}
      {(showSource || !doc) && (
        <pre className="m-0 max-h-80 overflow-auto whitespace-pre-wrap break-words border-t border-line bg-surface px-3 py-2.5 font-mono text-[12px] leading-relaxed">{html}</pre>
      )}
    </figure>
  );
}
