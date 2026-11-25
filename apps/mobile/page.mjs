/**
 * The web build's index.html as the mobile app ships it. The build already
 * carries the content security policy (apps/web/csp.ts) with
 * `connect-src 'self' https: http:`, because the server address is chosen on
 * each device. Here plain `http:` is removed again unless the LAN opt-in
 * (BOTYARD_LAN_HTTP=1) is on, so an HTTPS-only build cannot talk plain HTTP even
 * if the WebView would allow it.
 */
export function nativePage(html, lan) {
  const csp = /(<meta http-equiv="Content-Security-Policy" content=")([^"]*)(")/;
  const match = csp.exec(html);
  if (!match) throw new Error("The web build has no Content-Security-Policy meta tag. Build it with `pnpm --filter @botyard/web build:native`.");
  const policy = match[2]
    .split(";")
    .map((d) => d.trim())
    .map((d) => (d.startsWith("connect-src") && !lan ? d.split(/\s+/).filter((s) => s !== "http:").join(" ") : d))
    .join("; ");
  return html.replace(csp, `$1${policy}$3`).replace("<head>", `<head>\n    <base href="/" />`);
}
