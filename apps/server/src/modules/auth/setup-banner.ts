/**
 * The plain-text block the server prints to stderr while no account exists.
 * Every line a person needs mentions "setup code", so
 * `docker compose logs botyard | grep -i "setup code"` shows the code and the link.
 */

/**
 * Where to open the setup screen, best first. The code rides in the URL fragment,
 * which browsers never send to a server or proxy, and the setup screen removes it
 * from the address bar. When the server does not serve the web client itself
 * (no BOTYARD_WEB_DIR, as under `pnpm dev`), the other trusted origins are where
 * the web client lives, so they come first.
 */
export function setupLinks(code: string, publicUrl: string, trustedOrigins: Iterable<string>, servesWeb: boolean): string[] {
  const fragment = `/setup#code=${encodeURIComponent(code)}`;
  const publicLink = publicUrl.replace(/\/+$/, "") + fragment;
  const publicOrigin = new URL(publicUrl).origin;
  const others = [...trustedOrigins].filter((origin) => origin !== publicOrigin).map((origin) => origin + fragment);
  return servesWeb ? [publicLink, ...others] : [...others, publicLink];
}

export function setupBanner(code: string, links: readonly string[], codesKept: number): string {
  const [first, ...rest] = links;
  const lines = [
    `Botyard setup code: ${code}`,
    "",
    "No accounts exist yet. Create the first admin in the app.",
    ...(first ? [`Open this link to use the setup code: ${first}`] : []),
    ...rest.map((link) => `Or open this link to use the setup code: ${link}`),
    "",
    "A new setup code is printed each time the server starts.",
    `Codes from the last ${codesKept} starts work until the first admin exists.`,
  ];
  const rule = "=".repeat(72);
  return ["", rule, ...lines.map((line) => (line ? `  ${line}` : "")), rule, ""].join("\n") + "\n";
}
