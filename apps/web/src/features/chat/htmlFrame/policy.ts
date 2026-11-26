/**
 * What the frame that shows a bot's HTML is allowed to do. Kept free of
 * imports, because the build reads it too: the app's own policy (csp.ts) has
 * to allow the frame's one script, since a `srcdoc` frame inherits the policy
 * of the page that embeds it. See document.ts for how the layers fit together.
 */

/** The only sandbox permission the frame gets. Never add `allow-same-origin`: with scripts allowed it would undo the sandbox. */
export const FRAME_SANDBOX = "allow-scripts";

/**
 * The one script that runs in the frame. It reports the page's height so the
 * frame can fit it, and hands a click on a link to the app, which shows where
 * the link goes before anyone opens it (sanitize.ts has already turned every
 * link into plain data the browser cannot follow). It runs before any of
 * the model's HTML exists and takes what it needs from the built-ins at once,
 * so nothing the page declares (elements named `parent`, `closest` and so on)
 * can stand in for them.
 *
 * Its bytes are hashed into two policies. Change it and FRAME_SCRIPT_HASH
 * must change with it; document.test.ts fails until it does.
 *
 * Because a srcdoc frame inherits the app's policy, the app's policy names this
 * hash too, which means these exact bytes would also be allowed to run in the
 * app's own page. Keep the script harmless there: it only measures, listens
 * and posts to its parent, and it must never read or change anything else.
 */
export const FRAME_SCRIPT =
  '(()=>{"use strict";const w=window,post=w.parent.postMessage.bind(w.parent),root=document.documentElement,' +
  "rect=root.getBoundingClientRect.bind(root),closest=Element.prototype.closest,attr=Element.prototype.getAttribute," +
  "listen=w.addEventListener.bind(w),ceil=Math.ceil;let last=-1;" +
  'const size=()=>{const h=ceil(rect().height);if(h!==last){last=h;post({botyardFrame:"size",height:h},"*")}};' +
  'new ResizeObserver(size).observe(root);listen("load",size);' +
  'const link=e=>{const t=e.target;if(!(t instanceof Element))return;const a=closest.call(t,"[data-botyard-link]");if(!a){' +
  'if(e.type==="click"&&e.isTrusted&&closest.call(t,"svg,img,[role=img]"))post({botyardFrame:"expand"},"*");return;}' +
  'const href=attr.call(a,"data-botyard-link");if(typeof href!=="string")return;e.preventDefault();' +
  'post({botyardFrame:"link",href:href.slice(0,2048)},"*")};' +
  'listen("click",link,true);listen("keydown",e=>{if(e.key==="Enter")link(e)},true);size()})();';

/** `'sha256-…'` of FRAME_SCRIPT, as a policy source. */
export const FRAME_SCRIPT_HASH = "'sha256-Dv6PxiiW3NdYHAxZYcH0yoq6emEiZWcRM8syHIhEiaI='";

/** What the frame may do: run the one hashed script, style itself inline, and show `data:` images and fonts. Nothing else. */
export const FRAME_POLICY = [
  "default-src 'none'",
  `script-src ${FRAME_SCRIPT_HASH}`,
  "script-src-attr 'none'",
  "style-src 'unsafe-inline'",
  "img-src data:",
  "font-src data:",
  "connect-src 'none'",
  "frame-src 'none'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
].join("; ");
// Not in the policy: `webrtc 'block'`. Chromium does not recognise the directive (it logs a warning
// and ignores it), so it would only look like protection. Peer connections need a script, and no
// script but FRAME_SCRIPT runs.
