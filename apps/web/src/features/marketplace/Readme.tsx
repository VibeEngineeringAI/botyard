import { Streamdown, defaultRehypePlugins, type Components } from "streamdown";

/**
 * Item readmes come from the catalog or from third-party registries, so they
 * are rendered as untrusted markdown: raw HTML is dropped (no rehype-raw,
 * `skipHtml`), the sanitizer and URL hardening stay on, links open in a new
 * tab without an opener, and images are shown as links instead of being
 * loaded (a remote image would tell its host who viewed the page).
 */
const rehypePlugins = Object.entries(defaultRehypePlugins)
  .filter(([name]) => name !== "raw")
  .map(([, plugin]) => plugin);

const components: Components = {
  a: ({ href, children }) => (
    <a href={href} target="_blank" rel="noopener noreferrer nofollow" className="text-accent underline-offset-2 hover:underline">
      {children}
    </a>
  ),
  img: ({ src, alt }) =>
    typeof src === "string" && src ? (
      <a href={src} target="_blank" rel="noopener noreferrer nofollow" className="text-accent underline-offset-2 hover:underline">
        Image: {alt || src}
      </a>
    ) : null,
};

export function Readme({ markdown }: { markdown: string }) {
  return (
    <div className="md text-[14px] leading-[1.55] [&>div>*:not(:first-child)]:mt-3!">
      <Streamdown
        mode="static"
        skipHtml
        rehypePlugins={rehypePlugins}
        components={components}
        controls={false}
        lineNumbers={false}
        linkSafety={{ enabled: false }}
      >
        {markdown}
      </Streamdown>
    </div>
  );
}
