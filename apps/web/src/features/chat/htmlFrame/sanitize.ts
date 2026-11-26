/**
 * The first of the frame's three layers: the bot's HTML is reduced to an
 * allowlist before it is ever given to a browser to show.
 *
 * The sandbox and the frame's policy (document.ts) already stop scripts and
 * ordinary loading. They do not stop everything: a browser acts on some tags
 * before, or outside, its content policy. Found by running hostile pages in
 * Chromium (frame.browser.test.ts):
 *
 * - `<link rel="prerender">` is fetched in full;
 * - `<link rel="preconnect">` and `dns-prefetch` open a connection;
 * - anything that starts a navigation (`<meta http-equiv="refresh">`, a nested
 *   `<iframe src>`, a link at the moment it is pressed, a form being
 *   submitted) makes the browser connect to the target host before the
 *   navigation is refused.
 *
 * A connection carries no page content, but it does carry a host name the
 * page chose, and a host name can spell out anything ("the-secret.evil.com").
 * So nothing that can name a host survives here: no link, meta, base, frame
 * or form elements, and no attribute that holds an address except a `data:`
 * image and a reference to something inside the page (`#id`). Real links are
 * kept as plain data for the app to show and open itself.
 *
 * DOMPurify does the walking (it also handles the parser tricks known as
 * mutation XSS); the lists of what may stay are ours and are spelled out, so
 * a new tag or attribute is refused until someone adds it on purpose.
 */
import createDOMPurify, { type DOMPurify } from "dompurify";

/** Where a link the bot wrote is kept: read by the frame's script, never followed by the browser. */
export const LINK_ATTRIBUTE = "data-botyard-link";
export const MAX_LINK_LENGTH = 2048;

const HTML_TAGS = [
  "a", "abbr", "address", "article", "aside", "b", "bdi", "bdo", "blockquote", "br", "caption", "cite", "code", "col", "colgroup",
  "dd", "del", "details", "dfn", "div", "dl", "dt", "em", "figcaption", "figure", "footer", "h1", "h2", "h3", "h4", "h5", "h6",
  "header", "hgroup", "hr", "i", "img", "ins", "kbd", "li", "main", "mark", "nav", "ol", "p", "pre", "q", "rp", "rt", "ruby", "s",
  "samp", "section", "small", "span", "strong", "style", "sub", "summary", "sup", "table", "tbody", "td", "tfoot", "th", "thead",
  "time", "tr", "u", "ul", "var", "wbr",
  // Controls, for mockups. There is no <form>: nothing can be submitted.
  "button", "fieldset", "input", "label", "legend", "meter", "optgroup", "option", "progress", "select", "textarea",
];

const SVG_TAGS = [
  "svg", "g", "path", "rect", "circle", "ellipse", "line", "polyline", "polygon", "text", "tspan", "textPath", "defs", "linearGradient",
  "radialGradient", "stop", "clipPath", "mask", "pattern", "marker", "symbol", "use", "title", "desc", "image",
  "filter", "feBlend", "feColorMatrix", "feComposite", "feDropShadow", "feFlood", "feGaussianBlur", "feMerge", "feMergeNode", "feMorphology", "feOffset",
];

const HTML_ATTRIBUTES = [
  "alt", "checked", "class", "colspan", "datetime", "dir", "disabled", "for", "headers", "height", "hidden", "high", "href", "id", "lang",
  "low", "max", "maxlength", "min", "multiple", "open", "optimum", "placeholder", "readonly", "reversed", "role", "rows", "cols", "rowspan",
  "scope", "selected", "span", "src", "start", "step", "style", "tabindex", "title", "type", "value", "width", "wrap",
];

const SVG_ATTRIBUTES = [
  "viewBox", "xmlns", "x", "y", "x1", "y1", "x2", "y2", "cx", "cy", "r", "rx", "ry", "d", "points", "dx", "dy", "rotate", "textLength",
  "lengthAdjust", "fill", "fill-opacity", "fill-rule", "stroke", "stroke-width", "stroke-opacity", "stroke-linecap", "stroke-linejoin",
  "stroke-dasharray", "stroke-dashoffset", "stroke-miterlimit", "opacity", "transform", "transform-origin", "text-anchor",
  "dominant-baseline", "alignment-baseline", "baseline-shift", "font-family", "font-size", "font-weight", "font-style", "letter-spacing",
  "gradientUnits", "gradientTransform", "spreadMethod", "offset", "stop-color", "stop-opacity", "fx", "fy", "fr", "clip-path", "clip-rule",
  "clipPathUnits", "mask", "maskUnits", "maskContentUnits", "marker-start", "marker-mid", "marker-end", "markerWidth", "markerHeight",
  "markerUnits", "refX", "refY", "orient", "preserveAspectRatio", "patternUnits", "patternContentUnits", "patternTransform", "filter",
  "filterUnits", "primitiveUnits", "in", "in2", "result", "stdDeviation", "mode", "values", "operator", "k1", "k2", "k3", "k4",
  "flood-color", "flood-opacity", "radius", "vector-effect", "shape-rendering", "text-rendering", "paint-order", "pathLength",
  "startOffset", "side", "method", "spacing", "display", "visibility", "overflow", "color",
];

/** Attributes whose value is an address. Each is checked by `addressAllowed`; an attribute not listed above never gets this far. */
const ADDRESS_ATTRIBUTES = new Set(["href", "xlink:href", "src"]);
const INPUT_TYPES = new Set(["text", "search", "number", "range", "checkbox", "radio", "date", "time", "color"]);
/** A picture carried in the page itself. SVG pictures are fine here: as an image, an SVG runs nothing and loads nothing. */
const DATA_IMAGE = /^data:image\/(?:png|jpeg|gif|webp|svg\+xml)[;,]/i;
/** Something inside the page: `#id`. */
const FRAGMENT = /^#[\w.:-]*$/;

/** An address a person may be shown and choose to open: absolute, http or https, no credentials. Anything else is not a link. */
export function openableLink(value: string): string | null {
  const text = value.trim();
  if (!text || text.length > MAX_LINK_LENGTH || !/^https?:\/\//i.test(text)) return null;
  // No sign-in part, not even an empty one ("https://:@host/"): a link shown to a person names a host and nothing else.
  if (/^https?:\/\/[^/?#]*@/i.test(text)) return null;
  const url = URL.parse(text);
  if (!url || (url.protocol !== "https:" && url.protocol !== "http:") || url.username || url.password) return null;
  return url.href.length <= MAX_LINK_LENGTH ? url.href : null;
}

function addressAllowed(tag: string, name: string, value: string): boolean {
  const text = value.trim();
  if (FRAGMENT.test(text)) return name !== "src";
  if (DATA_IMAGE.test(text)) return (tag === "img" && name === "src") || (tag === "image" && name !== "src");
  return false;
}

let purifier: DOMPurify | undefined;
let unusable = false;

function getPurifier(): DOMPurify | undefined {
  if (purifier || unusable) return purifier;
  purifier = makePurifier();
  unusable = !purifier;
  return purifier;
}

function makePurifier(): DOMPurify | undefined {
  if (typeof window === "undefined") return undefined;
  const instance = createDOMPurify(window);
  if (!instance.isSupported) return undefined;
  const links = new WeakMap<Element, string>();
  instance.addHook("beforeSanitizeAttributes", (node) => {
    if (node.nodeName.toLowerCase() !== "a") return;
    const link = openableLink(node.getAttribute("href") ?? node.getAttribute("xlink:href") ?? "");
    if (link) links.set(node, link);
  });
  instance.addHook("uponSanitizeElement", (node, data) => {
    // A <style> holds CSS and nothing else. Markup inside one is how a page tries to survive being
    // written out and read back in (a <style> inside <svg> can hold child elements, and text that
    // looks like tags). No browser we tested reads such text back as tags, but nothing here should
    // depend on that, so a <style> with children or tag-like text is emptied.
    if (data.tagName !== "style" || !(node instanceof Element)) return;
    if (node.firstElementChild || /<[a-z!/?]/i.test(node.textContent ?? "")) node.textContent = "";
  });
  instance.addHook("uponSanitizeAttribute", (node, data) => {
    const tag = node.nodeName.toLowerCase();
    if (ADDRESS_ATTRIBUTES.has(data.attrName) && !addressAllowed(tag, data.attrName, data.attrValue)) data.keepAttr = false;
    // Inputs are for mockups. Not the kinds that open a file picker, look like a password box or act as a submit button.
    if (tag === "input" && data.attrName === "type" && !INPUT_TYPES.has(data.attrValue.trim().toLowerCase())) data.keepAttr = false;
  });
  instance.addHook("afterSanitizeAttributes", (node) => {
    const link = links.get(node);
    if (!link) return;
    // The browser never sees an address it could act on; the frame's script hands this one to the app on a click.
    node.removeAttribute("href");
    node.setAttribute(LINK_ATTRIBUTE, link);
    node.setAttribute("role", "link");
    node.setAttribute("tabindex", "0");
  });
  // Trust the sanitiser only where it demonstrably works. Some DOMs (old
  // webviews, test stand-ins) let it load and then hand markup back untouched.
  return passesSelfTest(instance) ? instance : undefined;
}

const SELF_TEST =
  '<a href="https://a.example/" onclick="x()">a</a><script>x()</script><link rel="prerender" href="https://b.example/">' +
  '<img src="https://c.example/x" onerror="x()"><p style="color:red">kept</p>' +
  // Text that would become tags if this DOM wrote it out unescaped (found in review; see the <style> hook).
  '<svg><style><g/>&lt;meta http-equiv="refresh" content="0;url=https://d.example/"&gt;</style><title>&lt;link rel="prerender"&gt;</title></svg>';

function passesSelfTest(instance: DOMPurify): boolean {
  try {
    const out = clean(instance, SELF_TEST);
    return (
      !/script|onclick|onerror|<link|<meta|href=|[bcd]\.example/i.test(out) &&
      // The title's text must come back escaped, as text.
      out.includes("&lt;link") &&
      out.includes(`${LINK_ATTRIBUTE}="https://a.example/"`) &&
      out.includes('<p style="color:red">kept</p>')
    );
  } catch {
    return false;
  }
}

/**
 * A bot's HTML with everything outside the allowlist removed. Null when this
 * environment cannot sanitise (no DOM, or one the sanitiser does not work in):
 * the caller must then show nothing.
 */
export function sanitizeFrameHtml(html: string): string | null {
  const instance = getPurifier();
  return instance ? clean(instance, html) : null;
}

function clean(instance: DOMPurify, html: string): string {
  return instance.sanitize(html, {
    ALLOWED_TAGS: [...HTML_TAGS, ...SVG_TAGS],
    ALLOWED_ATTR: [...HTML_ATTRIBUTES, ...SVG_ATTRIBUTES],
    ALLOW_ARIA_ATTR: true,
    // The app's own link attribute is a data attribute; pages must not be able to write it themselves.
    ALLOW_DATA_ATTR: false,
    ALLOW_UNKNOWN_PROTOCOLS: false,
    ALLOW_SELF_CLOSE_IN_ATTR: false,
    // Keep a <style> that comes first, which the parser would otherwise move out of the body.
    FORCE_BODY: true,
    WHOLE_DOCUMENT: false,
    SAFE_FOR_XML: true,
    // Ids that would shadow a property of the document are dropped. Other ids are left as written:
    // prefixing them all would break every `url(#id)`, `href="#id"` and `#id` selector in a chart,
    // and the only script in the frame takes what it needs before the page exists (policy.ts).
    SANITIZE_DOM: true,
    SANITIZE_NAMED_PROPS: false,
    RETURN_DOM: false,
    RETURN_TRUSTED_TYPE: false,
  });
}
