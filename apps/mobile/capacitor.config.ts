import type { CapacitorConfig } from "@capacitor/cli";

const lan = process.env.BOTYARD_LAN_HTTP === "1";

export default {
  appId: "dev.botyard.app",
  appName: "Botyard",
  webDir: "../web/dist",
  server: { androidScheme: lan ? "http" : "https", cleartext: lan },
  android: { allowMixedContent: false, backgroundColor: "#F6F7F9" },
  ios: { contentInset: "never", backgroundColor: "#F6F7F9" },
  plugins: { SystemBars: { style: "DEFAULT", insetsHandling: "native", initialViewportFitValueHint: "cover" } },
} satisfies CapacitorConfig;
