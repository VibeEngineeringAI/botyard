# Botyard mobile

The Android and iOS projects embed the static Botyard client. They share the web app's Settings, local device preferences and API client. App identifier is `dev.botyard.app`.

## First build

Use Node 26 and pnpm 12 from the workspace. Android needs Android Studio, SDK platform 36, JDK 21 and a USB-debuggable device or emulator (minimum API 24). iOS needs a Mac with Xcode 26, Swift Package Manager and an iOS 15+ destination. Android SDK and Xcode are unavailable on the implementation machine. Both projects were scaffolded and synced here. Native compilation, keyboard behavior, signing and device execution require those toolchains.

```sh
export TMPDIR="$PWD/.tmp"
mkdir -p "$TMPDIR"
pnpm --filter @botyard/mobile sync
pnpm --filter @botyard/mobile run:android
```

Alternatively use `pnpm --filter @botyard/mobile open:android` or `pnpm --filter @botyard/mobile open:ios`, select a device in the IDE and press Run. Sync after changing web code. It runs the relative-path Vite build, copies it to each WebView, generates the iOS build plist and updates native dependencies. Initial native builds need network access for Gradle and Swift dependencies. The Android and iOS directories come from the installed CLI's bundled templates.

## Connect a device

Under Settings → This device enter the HTTPS server URL and optional bearer token. Use an address reachable from the device. On a phone, localhost refers to the phone itself. The Android emulator can reach the development machine at 10.0.2.2. iOS can request local-network permission when connecting to a LAN host.

**Plain HTTP exposes tokens and conversations to others on the network.** For a trusted home LAN, explicitly opt in at build time.

```sh
BOTYARD_LAN_HTTP=1 pnpm --filter @botyard/mobile run:android
BOTYARD_LAN_HTTP=1 pnpm --filter @botyard/mobile sync
pnpm --filter @botyard/mobile open:ios
```

The opt-in permits HTTP fetch in the bundled page. Android also enables cleartext transport and serves its local assets under HTTP. The scheme change creates a separate localStorage origin, so re-enter device settings when switching modes. iOS enables the scoped ATS local-network exception. Use a local hostname such as `botyard.local`. Run sync with the variable unset and rebuild for the HTTPS-only configuration.

## Assets and release

The launcher, splash and web icons share `apps/web/public/icons/mark.svg`. Regenerate with Python 3 and librsvg from the repository root.

```sh
python apps/mobile/generate-art.py
pnpm --filter @botyard/mobile sync
node apps/mobile/check-manifest.mjs
```

For Play distribution configure a private upload keystore in the release build environment, set the version code and version name, then build a signed Android App Bundle. For App Store distribution assign the Apple Developer team and provisioning profile in Xcode, set the marketing version and build number, then Archive and distribute through App Store Connect.

## WebView integration for the web maintainer

- `apps/web/src/app/Shell.tsx` already reserves the bottom inset in the tab bar. Reserve the top and horizontal safe areas at the outer shell for edge-to-edge layouts. Capacitor SystemBars supplies Android insets and the document uses viewport-fit=cover.
- `apps/web/src/features/chat/Composer.tsx` already pads its bottom inset. Verify on-screen keyboard open/close in a thread. If the keyboard covers the composer, size the flex shell in `Shell.tsx` to the visual viewport on resize and remove listeners on unmount. Android requests adjustResize.
- `apps/web/src/app/router.tsx` uses browser history on Android's local HTTP(S) origin and hashes on iOS. Wire Android hardware Back to router history (dismiss an open dialog first, return to the system at the root). The mobile copy sets a root base URL for nested Android history entries.
- `apps/web/src/lib/events.ts` retries a failed stream. On resume or visible-again, abort any suspended reader, start exactly one replacement stream and invalidate queries on reconnect.

The hosted PWA uses the manifest and install icons without a service worker. Offline startup would require a versioned asset list so each cached index and its lazy chunks update together. The native packages include their shell on disk.
