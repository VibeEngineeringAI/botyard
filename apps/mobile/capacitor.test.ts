import { afterEach, expect, it, vi } from "vitest";

afterEach(() => vi.unstubAllEnvs());

it.each([["", false], ["0", false], ["1", true]] as const)("sets the Android LAN policy for %j", async (flag, lan) => {
  vi.stubEnv("BOTYARD_LAN_HTTP", flag);
  vi.resetModules();
  const { default: config } = await import("./capacitor.config.ts");
  expect(config.server.cleartext).toBe(lan);
  expect(config.server.androidScheme).toBe(lan ? "http" : "https");
  expect(config.android.allowMixedContent).toBe(false);
  expect(config.webDir).toBe("../web/dist");
});
