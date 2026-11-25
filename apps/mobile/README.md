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

The opt-in keeps `http:` in the bundled page's content security policy (`page.mjs`; otherwise it is removed). On Android, `app/build.gradle` reads the synced `capacitor.config.json` and picks `res/xml/network_security_config_lan.xml` (plain HTTP allowed) instead of `network_security_config.xml` (HTTPS only), and Capacitor serves the local assets under HTTP. Android cannot limit plain HTTP to private addresses, so a LAN build allows it to any host: never ship one to a store. The scheme change creates a separate localStorage origin, so re-enter device settings when switching modes. iOS enables the scoped ATS local-network exception. Use a local hostname such as `botyard.local`. Run sync with the variable unset and rebuild for the HTTPS-only configuration.

## Backups and the session token

The session token lives in the WebView's storage. Android: `allowBackup="false"`, and `data_extraction_rules.xml` / `backup_rules.xml` exclude every domain from cloud backup and device-to-device transfer. iOS has no setting for this, so `AppDelegate.swift` marks `Library/WebKit` and `Library/Cookies` as excluded from backup at each launch. After a restore or a new phone, sign in again.

## Single sign-on

The app opens the identity provider in the system browser with a `challenge` and keeps the verifier in the WebView's session storage; the `botyard://auth?code=…` link is traded only with that verifier. If the OS ends the app while the browser is open, the session storage is gone and the link is refused ("This sign-in link was not started from this device."): start again from the sign-in screen.

## Assets and release

The launcher, splash and web icons share `apps/web/public/icons/mark.svg`. Regenerate with Python 3 and librsvg from the repository root.

```sh
python apps/mobile/generate-art.py
pnpm --filter @botyard/mobile sync
node apps/mobile/check-manifest.mjs
```

For Play distribution configure a private upload keystore in the release build environment, set the version code and version name, then build a signed Android App Bundle. For App Store distribution assign the Apple Developer team and provisioning profile in Xcode, set the marketing version and build number, then Archive and distribute through App Store Connect.

## WebView integration

Handled in the web client (`apps/web/src/lib/native.ts`, wired in `Shell.tsx`), feature-detecting `window.Capacitor`:

- Safe areas: the shell pads the top and side insets, the tab bar and composer the bottom one, drawers their edges.
- Keyboard: the shell is sized to the visual viewport (`--app-height`), so the composer stays above the keyboard.
- Android Back (needs `@capacitor/app`, a dependency of this package): closes the topmost dialog or drawer, else goes back in router history, else leaves the app.
- Resume / network back: the live event stream is restarted at once (dropping a reader the OS suspended) and every query is refetched.

Not yet verified on a device: keyboard resizing on iOS and Android, inset values on notched devices, and Back on Android hardware. Run `pnpm --filter @botyard/mobile sync` after installing so the App plugin is registered natively.

The hosted PWA uses the manifest and install icons without a service worker. Offline startup would require a versioned asset list so each cached index and its lazy chunks update together. The native packages include their shell on disk.
