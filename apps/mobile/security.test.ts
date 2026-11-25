import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
// @ts-expect-error -- plain ESM helper shared with after-copy.mjs, no type declarations
import { nativePage } from "./page.mjs";

const read = (path: string) => readFile(new URL(path, import.meta.url), "utf8");
const res = "android/app/src/main/res/xml/";

describe("Android backups", () => {
  it("turns backups off and points at rules that exclude everything", async () => {
    const manifest = await read("android/app/src/main/AndroidManifest.xml");
    expect(manifest).toContain('android:allowBackup="false"');
    expect(manifest).toContain('android:dataExtractionRules="@xml/data_extraction_rules"');
    expect(manifest).toContain('android:fullBackupContent="@xml/backup_rules"');
  });

  it("excludes the WebView storage (root domain) from cloud backup and device transfer", async () => {
    const rules = await read(res + "data_extraction_rules.xml");
    for (const section of ["cloud-backup", "device-transfer"]) {
      const body = new RegExp(`<${section}>([\\s\\S]*?)</${section}>`).exec(rules)?.[1] ?? "";
      for (const domain of ["root", "file", "database", "sharedpref", "device_root"]) expect(body).toContain(`<exclude domain="${domain}" path="." />`);
      expect(body).not.toContain("<include");
    }
    expect(await read(res + "backup_rules.xml")).toContain('<exclude domain="root" path="." />');
  });
});

describe("Android plain-HTTP opt-in", () => {
  it("uses a network security config chosen from the synced Capacitor config", async () => {
    const manifest = await read("android/app/src/main/AndroidManifest.xml");
    expect(manifest).toContain('android:networkSecurityConfig="${botyardNetworkSecurityConfig}"');
    const gradle = await read("android/app/build.gradle");
    expect(gradle).toContain("file('src/main/assets/capacitor.config.json')");
    expect(gradle).toContain("config?.server?.cleartext == true");
    expect(gradle).toMatch(/botyardNetworkSecurityConfig: botyardLanHttp \? "@xml\/network_security_config_lan" : "@xml\/network_security_config"/);
  });

  it("is HTTPS only by default and allows plain HTTP only in the LAN variant", async () => {
    expect(await read(res + "network_security_config.xml")).toContain('<base-config cleartextTrafficPermitted="false" />');
    expect(await read(res + "network_security_config_lan.xml")).toContain('<base-config cleartextTrafficPermitted="true" />');
  });
});

describe("iOS backups", () => {
  it("excludes the WebView storage from backups at launch", async () => {
    const delegate = await read("ios/App/App/AppDelegate.swift");
    expect(delegate).toContain("excludeWebViewStorageFromBackup()");
    expect(delegate).toContain('for name in ["WebKit", "Cookies"]');
    expect(delegate).toContain("values.isExcludedFromBackup = true");
  });
});

describe("the bundled page's content security policy", () => {
  const built = `<!doctype html><html><head>
    <meta charset="utf-8" />
    <meta http-equiv="Content-Security-Policy" content="default-src 'self'; script-src 'self' 'sha256-abc='; connect-src 'self' https: http:; img-src 'self' data: blob:" />
  </head><body></body></html>`;

  it("drops plain http: from connect-src unless the LAN opt-in is on", () => {
    const https = nativePage(built, false) as string;
    expect(https).toContain("connect-src 'self' https:;");
    expect(https).not.toMatch(/connect-src[^;]*http:(?!\/)/);
    expect(https).toContain("script-src 'self' 'sha256-abc='");
    expect(nativePage(built, true)).toContain("connect-src 'self' https: http:;");
  });

  it("keeps one policy and adds the base element", () => {
    const page = nativePage(built, false) as string;
    expect(page.match(/Content-Security-Policy/g)).toHaveLength(1);
    expect(page).toContain('<head>\n    <base href="/" />');
  });

  it("refuses a build without the policy", () => {
    expect(() => nativePage("<html><head></head></html>", false)).toThrow(/no Content-Security-Policy/);
  });
});
