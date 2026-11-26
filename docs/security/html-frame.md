# Pages a bot draws: threat model and defences

A bot can call `show_html` to show a page it wrote (a chart, a table, a mockup) inline in the chat. This note says what could go wrong, what stops it, what was tested, and what is left.

## What is being defended

The page comes from a model. A model can be steered by a web page, a file or a message it read, so the page is treated as written by an attacker who wants to:

- run script as the person looking at the chat (read their session, act as them);
- get data out: the conversation, or anything else the bot was talked into putting in the page;
- take the person somewhere, or trick them (a fake sign-in box);
- break the chat for them.

Other people in a group chat see the same page, so one person's bot output is another person's input.

## The defences

Three layers, each of which holds on its own for the first goal, and which are all needed for the second. Code: `apps/web/src/features/chat/htmlFrame/`.

| Layer | What it does | What it stops alone |
|---|---|---|
| Sanitiser (`sanitize.ts`) | Reduces the HTML to an explicit allowlist of tags and attributes with DOMPurify. Nothing that can name a host survives except a `data:` image and a `#id` reference. Links become a data attribute. Refuses to work where its self-test fails. | Scripts, and every tag browsers act on outside their content policy. |
| Sandboxed frame (`policy.ts`, `document.ts`) | `<iframe sandbox="allow-scripts" srcdoc>`: an origin of its own. The frame's policy is `default-src 'none'` with one script allowed by hash. | The page reaching the app, its cookies or storage; popups; form posts; top-level navigation; all ordinary loading; all scripts but ours. |
| App policy (`apps/web/csp.ts`) | `frame-src 'none'`. | The frame being navigated to another address. |

The one script in the frame reports the page's height and hands link clicks to the app. It takes what it needs from the browser's built-ins before the page exists, so page markup cannot stand in for them. The app accepts two messages from the frame's own window (a height, which it clamps and applies at most five times a second, and a link, which must be a plain web address and is shown with its host for the person to open) and stops listening after 400.

There is no URL that serves a bot's HTML: the server carries it as JSON inside a message, and the client builds the frame document itself.

## Why the sanitiser is not optional

The frame and its policy were built first, and hostile pages were run against them in Chromium. Twelve of them reached the network without running any script:

- `<link rel="prerender">` was fetched in full, despite `default-src 'none'`.
- `<link rel="preconnect">` and `dns-prefetch` opened connections.
- Every navigation attempt (`<meta http-equiv="refresh">`, a nested `<iframe src>`, a link at the moment it is pressed, a form being submitted, a download link) made Chromium connect to the target host before the navigation was refused.

A connection carries no page content, but it carries a host name the page chose, and a host name can spell out anything. So the sanitiser removes every element and attribute that can name a host. With it in place, none of the hostile pages contact the network at all.

## What was tested

`frame.browser.test.ts` runs the hostile pages in `attacks.ts` through the real pipeline in headless Chromium, under the app's real policy. It fails if any script the page wrote runs, any request or connection reaches the attacker's server, or the attacker's host name appears anywhere in Chromium's own network log (so a DNS lookup counts). It also lets one script through on purpose, to record what a script could do if one ever ran: it gets an origin of `null`, no cookies, no storage, no access to the app's page, no popups, no top-level navigation, and no network.

```sh
cd apps/web
BOTYARD_BROWSER=1 pnpm exec vitest run src/features/chat/htmlFrame/frame.browser.test.ts
# without the sanitiser, to see what the other two layers hold alone:
BOTYARD_BROWSER=1 BOTYARD_FRAME_RAW=1 pnpm exec vitest run src/features/chat/htmlFrame/frame.browser.test.ts
# with more pages of your own:
BOTYARD_BROWSER=1 BOTYARD_FRAME_ATTACKS=/path/pages.json pnpm exec vitest run src/features/chat/htmlFrame/frame.browser.test.ts
```

It needs `chromium` on the PATH and is skipped otherwise.

## Independent review

Two reviewers attacked the design before it shipped, each running its own pages through the same browser harness. Neither got anything through the three layers. Their 109 pages are kept in `attacks.reviewed.json` and run with the built-in ones (179 hostile pages in all).

| Reviewer | Looked at | Changed as a result |
|---|---|---|
| GLM 5.3 | The sanitiser: allowlists, hooks, mutation XSS, address checks | A `<style>` holding child elements or tag-like text is emptied (a `<style>` inside `<svg>` could carry such text through unchanged; Chromium writes it back out escaped, but nothing should rely on that). The self-test covers that case. A link with an empty sign-in part (`https://:@host/`) is not offered. |
| DeepSeek 1017 | The frame, its policy, the frame script, messages, harm to the viewer, other browsers | A link in a frame message is validated where the message is read, not only where it is shown. Height changes are applied at most five times a second. A frame whose script never reports gets a fixed height and scrolls. `webrtc 'block'` was removed from the policy: Chromium ignores it, so it only looked like protection. Inputs are limited to harmless kinds (no file picker, password box or submit button). The dev server now sends `frame-src 'none'` too. |

Things the review confirmed and that are worth knowing:

- The frame's script hash is in the app's own policy (a `srcdoc` frame inherits it), so those exact bytes may also run in the app's page. The script only measures, listens and posts to its parent; keep it that way.
- If a script ever ran in the frame, it could read the app's address (`document.referrer`) and the screen size. Do not put secrets in the app's URLs.
- A deployment that sends its own `Content-Security-Policy` header must keep `frame-src 'none'` and must include the frame script's hash in `script-src`, or the frame stops reporting its height.

## What is left

- **Only Chromium was run.** Safari and Firefox were not available. The design uses standard features (frame sandboxing, `srcdoc`, hash sources, policy inheritance); the reviewers rate hash sources in a meta policy and `frame-src` on later navigations as unknown in WebKit. If WebKit refuses the frame's script, the page still shows, at a fixed height. If it does not apply `frame-src` to a frame's later navigations, the sanitiser is what stands in the way, because no link, redirect or form survives it.
- **The sanitiser does not work in every DOM.** In the test suite's stand-in DOM it loads and then returns markup untouched. Its self-test catches that and nothing is shown; the page's source is offered as text instead.
- **A page can still look like anything inside its box.** It cannot submit, send or script, so a fake sign-in box collects nothing, and the frame is labelled as written by the bot. It can still mislead.
- **A page can be slow.** The reviewers found no page that froze the tab (100,000 pixel layouts, thousands of gradients and shadows), but heavy CSS costs time while it is on screen. Pages are capped at 120,000 characters and frames load only when scrolled near.
- **Bots cannot use scripts.** Charts are static HTML, CSS and SVG. Allowing bot-written scripts would mean relying on the sandbox and the no-network policy alone; a script could then still leak a host name by trying to navigate the frame, and reach WebRTC.
