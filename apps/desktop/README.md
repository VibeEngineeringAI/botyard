# Botyard desktop

This Electron shell serves the bundled React client from disk at `app://botyard/`. The API runs on your own Botyard server. Rust is unavailable on this build machine, which rules out building Tauri here. The native boundary is confined to this package. TypeScript compiles the main process with `tsc`; the sandboxed preload is CommonJS.

## Run

Use the workspace Node 26 and pnpm 12 toolchain. Run these commands at the repository root.

```sh
export TMPDIR="$PWD/.tmp"
mkdir -p "$TMPDIR"
pnpm --filter @botyard/desktop build
pnpm --filter @botyard/desktop start
```

On first launch no server is set, so the app says it couldn't reach the server: choose **Change** next to the server address, enter the server's full HTTP(S) origin (for example `https://botyard.example.com`) and choose **Connect**, then sign in with your email and password or single sign-on (a new server first asks you to create the first account). There is no API token to paste; the app keeps the session from sign-in. After signing in you can change the server under Settings → This device → Server address. The window remembers its size and position, and moves back onto a visible display if that display has shrunk or been disconnected. Installed builds register links such as `botyard://settings` and `botyard://chats/conv_atlas`. The native process accepts known routes and opens them in the existing window.

For live development, use two terminals.

```sh
PORT=5194 BOTYARD_API_TARGET=http://localhost:8804 pnpm --filter @botyard/web dev
BOTYARD_VITE_URL=http://localhost:5194 pnpm --filter @botyard/desktop dev
```

The development URL must resolve syntactically to a loopback host. Packaged applications always use their local bundle. Production CSP permits HTTP(S) fetch and streaming to the device's server. Scripts and fonts come from the bundle. Web permission requests are denied, and external HTTP(S) links open through the OS.

## Installers

The package pins electron-builder 27.0.0-alpha.15. pnpm rejected the 26.18.0 dependency tree with `ERR_PNPM_IGNORED_BUILDS` for `electron-winstaller@5.4.0`. The pinned packager installs under the repository policy. No build approvals are needed.

On Linux, supply the real project homepage for Debian package metadata when the checkout has no published repository URL. For example, set `BOTYARD_PROJECT_URL` to your project's URL before running the first command. The bundled fpm tool needs the host's libcrypt.so.1 compatibility library. On macOS and Windows use the corresponding build host and supply your release signing credentials through its build environment.

```sh
pnpm --filter @botyard/desktop dist:linux --config.extraMetadata.homepage="$BOTYARD_PROJECT_URL"
pnpm --filter @botyard/desktop dist:mac
pnpm --filter @botyard/desktop dist:win
```

Build products land in `apps/desktop/release`. The targets are AppImage, deb, DMG and NSIS. Signing and publishing belong to the release operator.

## Smoke capture

Start the server in one terminal, then run the build and capture in another. The smoke process uses a disposable profile, sets the per-device endpoint, checks health and the event stream, and opens the first available conversation before capturing the renderer. A fresh empty workspace shows the chat list.

```sh
export TMPDIR="$PWD/.tmp"
BOTYARD_PORT=8804 BOTYARD_DOCUMENTS=memory BOTYARD_OBJECTS=memory BOTYARD_COMPUTERS=mock pnpm --filter @botyard/server start
pnpm --filter @botyard/desktop build
pnpm --filter @botyard/desktop smoke --ozone-platform=x11 --disable-gpu
```

The last command worked on this Linux display. Other platforms can use `pnpm --filter @botyard/desktop smoke`. The screenshot is written to `docs/screenshots/desktop-chat.png`.

## Security notes

- Deep links: `botyard://auth?code=…` opens the web client's `/auth` screen, which trades the code only for a single sign-on flow this window started (the verifier is in its session storage; see `apps/web/src/lib/sso.ts`). `botyard://auth?authError=…` shows the failure on the sign-in screen. Nothing else under `auth` is accepted (`src/urls.ts`).
- Content security policy: `src/protocol.ts` sends one as a header with the hash of the bundled theme script; the web build also carries its own meta policy. Both apply. `connect-src` allows any `http:`/`https:` server because the address is chosen per device. The `app://` scheme is not registered as secure (so plain-HTTP LAN servers stay reachable), which means WebCrypto's digest is unavailable; the client computes the sign-on challenge with its own SHA-256.
