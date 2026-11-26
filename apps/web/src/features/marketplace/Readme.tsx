import { Streamdown, defaultRehypePlugins, type Components } from "streamdown";
import { ImageInsideLink, SafeImage } from "../../ui/SafeImage.tsx";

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
    <ImageInsideLink value={true}>
      <a href={href} target="_blank" rel="noopener noreferrer nofollow" className="text-accent underline-offset-2 hover:underline">
        {children}
      </a>
    </ImageInsideLink>
  ),
  img: ({ src, alt }) => (typeof src === "string" && src ? <SafeImage src={src} alt={alt} className="max-w-full rounded-panel" /> : null),
};

export function Readme({ markdown }: { markdown: string }) {
  return (
    <div className="md text-[14px] leading-[1.55]">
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
