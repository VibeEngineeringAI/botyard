import { afterEach, describe, expect, it, vi } from "vitest";
import {
  classifyWebPushSupport,
  getDevicePushChannelId,
  readWebPushEnvironment,
  setDevicePushChannelId,
  type WebPushEnvironment,
} from "./webPush.ts";

const supportedEnv: WebPushEnvironment = {
  isSecureContext: true,
  hasNotification: true,
  hasServiceWorker: true,
  hasPushManager: true,
  notificationPermission: "default",
  userAgent: "Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 Chrome/131.0.0.0 Mobile Safari/537.36",
  platform: "Linux armv8l",
  maxTouchPoints: 5,
  standalone: false,
};

describe("classifyWebPushSupport", () => {
  it("marks a secure browser with PushManager, ServiceWorker, and Notification as supported", () => {
    expect(classifyWebPushSupport(supportedEnv)).toMatchObject({
      status: "supported",
      supported: true,
    });
    expect(classifyWebPushSupport({ ...supportedEnv, notificationPermission: "granted" })).toMatchObject({
      status: "supported",
      supported: true,
    });
  });

  it("instructs iPhone Safari tabs to add Botyard to the Home Screen", () => {
    const result = classifyWebPushSupport({
      ...supportedEnv,
      hasNotification: false,
      hasPushManager: false,
      userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 Version/18.1 Mobile/15E148 Safari/604.1",
      platform: "iPhone",
      maxTouchPoints: 5,
      standalone: false,
    });
    expect(result.status).toBe("ios-install-required");
    expect(result.supported).toBe(false);
    expect(result.message).toMatch(/Share/);
    expect(result.message).toMatch(/Add to Home Screen/);
    expect(result.message).toMatch(/sign in/i);
  });

  it("detects iPadOS reporting itself as a Mac with touch points when not installed", () => {
    const result = classifyWebPushSupport({
      ...supportedEnv,
      hasNotification: false,
      hasPushManager: false,
      userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Version/18.1 Safari/605.1.15",
      platform: "MacIntel",
      maxTouchPoints: 5,
      standalone: false,
    });
    expect(result.status).toBe("ios-install-required");
    expect(result.supported).toBe(false);
  });

  it("allows iOS/iPadOS once installed to the Home Screen", () => {
    const result = classifyWebPushSupport({
      ...supportedEnv,
      userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1",
      platform: "iPhone",
      maxTouchPoints: 5,
      standalone: true,
    });
    expect(result.status).toBe("supported");
    expect(result.supported).toBe(true);
  });

  it("does not misclassify a desktop Mac (0 touch points) as iPadOS", () => {
    const result = classifyWebPushSupport({
      ...supportedEnv,
      userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Version/18.1 Safari/605.1.15",
      platform: "MacIntel",
      maxTouchPoints: 0,
      standalone: false,
    });
    expect(result.status).toBe("supported");
    expect(result.supported).toBe(true);
  });

  it("reports insecure context when not HTTPS/localhost", () => {
    const result = classifyWebPushSupport({ ...supportedEnv, isSecureContext: false });
    expect(result.status).toBe("insecure-context");
    expect(result.supported).toBe(false);
    expect(result.message).toMatch(/HTTPS/i);
  });

  it("reports permission blocked when Notification.permission is denied", () => {
    const result = classifyWebPushSupport({ ...supportedEnv, notificationPermission: "denied" });
    expect(result.status).toBe("permission-denied");
    expect(result.supported).toBe(false);
    expect(result.message).toMatch(/blocked/i);
    expect(result.message).toMatch(/site settings/i);
  });

  it("reports unsupported when Notification, serviceWorker, or PushManager is missing", () => {
    expect(classifyWebPushSupport({ ...supportedEnv, hasPushManager: false }).status).toBe("unsupported");
    expect(classifyWebPushSupport({ ...supportedEnv, hasServiceWorker: false }).status).toBe("unsupported");
    expect(classifyWebPushSupport({ ...supportedEnv, hasNotification: false }).status).toBe("unsupported");
    // Older iOS installed to Home Screen without PushManager falls back to unsupported.
    expect(
      classifyWebPushSupport({
        ...supportedEnv,
        hasPushManager: false,
        userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 15_0 like Mac OS X) AppleWebKit/605.1.15",
        standalone: true,
      }).status,
    ).toBe("unsupported");
  });
});

describe("readWebPushEnvironment", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    Reflect.deleteProperty(navigator, "standalone");
  });

  it("treats navigator.standalone or display-mode: standalone as installed", () => {
    Object.defineProperty(navigator, "standalone", { value: true, configurable: true });
    expect(readWebPushEnvironment().standalone).toBe(true);

    Object.defineProperty(navigator, "standalone", { value: false, configurable: true });
    vi.spyOn(window, "matchMedia").mockImplementation((query: string) => ({
      matches: query === "(display-mode: standalone)",
      media: query,
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    }));
    expect(readWebPushEnvironment().standalone).toBe(true);
  });
});

describe("device push channel storage", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("scopes remembered channel id per server and user and clears cleanly", () => {
    const scopeA = { server: "", userId: "u_1" };
    const scopeB = { server: "", userId: "u_2" };
    const scopeOtherServer = { server: "https://other.example.com", userId: "u_1" };

    setDevicePushChannelId(scopeA, "ch_a");
    setDevicePushChannelId(scopeB, "ch_b");
    expect(getDevicePushChannelId(scopeA)).toBe("ch_a");
    expect(getDevicePushChannelId(scopeB)).toBe("ch_b");
    expect(getDevicePushChannelId(scopeOtherServer)).toBeNull();

    setDevicePushChannelId(scopeA, null);
    expect(getDevicePushChannelId(scopeA)).toBeNull();
    expect(getDevicePushChannelId(scopeB)).toBe("ch_b");
  });

  it("does not throw if localStorage is blocked", () => {
    const desc = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      get() {
        throw new Error("SecurityError");
      },
    });
    try {
      expect(() => setDevicePushChannelId({ server: "", userId: "u_1" }, "ch_1")).not.toThrow();
      expect(getDevicePushChannelId({ server: "", userId: "u_1" })).toBeNull();
    } finally {
      if (desc) Object.defineProperty(globalThis, "localStorage", desc);
    }
  });
});
