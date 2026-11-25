import { readFile } from "node:fs/promises";
import { expect, it } from "vitest";

// Single sign-on leaves the WebView and comes back as botyard://auth?code=…; the web client reads it from @capacitor/app's appUrlOpen.
it("registers the botyard://auth link on Android", async () => {
  const manifest = await readFile(new URL("android/app/src/main/AndroidManifest.xml", import.meta.url), "utf8");
  expect(manifest).toMatch(/<intent-filter>\s*<action android:name="android.intent.action.VIEW" \/>[\s\S]*?<category android:name="android.intent.category.BROWSABLE" \/>\s*<data android:scheme="botyard" android:host="auth" \/>\s*<\/intent-filter>/);
});

it("registers the botyard URL scheme on iOS", async () => {
  const plist = await readFile(new URL("ios/App/App/Info.plist", import.meta.url), "utf8");
  expect(plist).toMatch(/<key>CFBundleURLSchemes<\/key>\s*<array>\s*<string>botyard<\/string>/);
  // The app uses scenes: opened URLs reach Capacitor (and appUrlOpen) through the scene delegate.
  const delegate = await readFile(new URL("ios/App/App/SceneDelegate.swift", import.meta.url), "utf8");
  expect(delegate).toContain("SceneDelegateProxy.shared.scene(scene, openURLContexts: URLContexts)");
});
