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

The one script in the frame reports the page's height and hands link clicks to the app. It takes what it needs from the browser's built-ins before the page exists, so page markup cannot stand in for them. The app accepts two messages from the frame's own window (a height, which it clamps, and a link, which it shows with its host for the person to open) and stops listening after 400.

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

## What is left

- **Only Chromium was run.** Safari and Firefox were not available. The design uses standard features (frame sandboxing, `srcdoc`, hash sources, policy inheritance), but their behaviour there is reasoned, not measured.
- **The sanitiser does not work in every DOM.** In the test suite's stand-in DOM it loads and then returns markup untouched. Its self-test catches that and nothing is shown; the page's source is offered as text instead.
- **A page can still look like anything inside its box.** It cannot submit, send or script, so a fake sign-in box collects nothing, and the frame is labelled as the bot's. It can still mislead.
- **A page can be slow.** Heavy CSS can make the chat sluggish while it is on screen. Pages are capped at 120,000 characters and frames load only when scrolled near.
- **Bots cannot use scripts.** Charts are static HTML, CSS and SVG. Allowing bot-written scripts would mean relying on the sandbox and the no-network policy alone; if a script ran, it could still leak a host name by trying to navigate the frame.
