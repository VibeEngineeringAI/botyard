# Client security headers

The web and mobile builds carry a content security policy in a `<meta http-equiv="Content-Security-Policy">` tag that
the build writes (`apps/web/csp.ts`), so the hash of the inline theme script always matches the bytes that ship. The
desktop app sends its own policy as a header from its `app://` handler (`apps/desktop/src/protocol.ts`); a page under
two policies must satisfy both.

## What the built-in policy allows

| Directive | Web build | Native build (desktop, mobile) |
|---|---|---|
| `script-src` | `'self'` and the hash of the theme script | same |
| `style-src` | `'self' 'unsafe-inline'` (React style attributes, the markdown renderer) | same |
| `img-src` | `'self' data: blob:` | same |
| `media-src` | `'self' data: blob:` (the player for a file a bot shared, served by this origin as an attachment) | same in the bundled page; the desktop shell's header policy has no `media-src`, so media is blocked there |
| `font-src` | `'self' data:` | same |
| `connect-src` | `'self'`, the origin of `VITE_API_URL`, and each origin in `BOTYARD_CSP_CONNECT_SRC` | `'self' https: http:`; the mobile copy step drops `http:` unless built with `BOTYARD_LAN_HTTP=1` |
| `object-src`, `frame-src` | `'none'` | same |
| `base-uri`, `form-action` | `'self'` | same (the desktop shell's own header policy sends `'none'` for both) |

**The server address is chosen per device.** In the web build the client refuses an address the policy does not
list, with a plain sentence, so the token never goes to an origin the browser would block anyway. To let a hosted web
build talk to another server, add that origin at build time:

```sh
VITE_API_URL=https://api.example.com BOTYARD_CSP_CONNECT_SRC="https://other.example.org" pnpm --filter @botyard/web build
```

The desktop and mobile apps cannot know the address when they are built, so their `connect-src` allows any `https:`
origin (and `http:` where plain HTTP is opted into). That part cannot be narrowed by a policy fixed at build time.

**Known report.** zod (used by the AI SDK to check stream chunks) tests whether `Function("")` is allowed inside a
try/catch. The policy blocks it, and browsers report one `script-src` (eval) violation per page load. Nothing breaks:
zod uses its normal path. Expect this line if you collect reports.

**Android.** Capacitor injects its bridge as a document-start script when the WebView supports it (any current Android
System WebView). On a WebView too old for that, Capacitor falls back to an inline script in the page, which this policy
blocks. Keep the system WebView updated.

## Headers a web deployment must send

A meta tag cannot set these. Send them from whatever serves the built files (a reverse proxy or a static host; the Botyard
server serves only the API):

```
Content-Security-Policy: frame-ancestors 'none'
X-Frame-Options: DENY
X-Content-Type-Options: nosniff
Referrer-Policy: no-referrer
Strict-Transport-Security: max-age=31536000; includeSubDomains   (https only)
Permissions-Policy: camera=(), microphone=(), geolocation=()
```

- `frame-ancestors 'none'` (and `X-Frame-Options: DENY` for old browsers) stops another site from framing the app to
  trick clicks. This is the one that matters most and the meta tag cannot do it.
- A header CSP may repeat the whole policy. If it does, keep the meta tag: both apply, and the stricter one wins for
  each directive.
- `Cache-Control: no-store` is not needed for the HTML; the API already marks its sign-in responses.

Example for Caddy in front of the server:

```
header {
  Content-Security-Policy "frame-ancestors 'none'"
  X-Frame-Options DENY
  X-Content-Type-Options nosniff
  Referrer-Policy no-referrer
  Strict-Transport-Security "max-age=31536000; includeSubDomains"
}
```

## How it was checked

`apps/web/src/lib/csp.test.ts` checks the policy the build writes. Live, the built app (vite preview, port 5198) ran
against a server on port 8853 in headless Chromium: every main page rendered with the theme applied, an inline script
injected into the page was blocked (`script-src-elem`), an injected `<img>` pointing at another host was blocked
(`img-src`), and the only report from the app itself was the zod probe above.
