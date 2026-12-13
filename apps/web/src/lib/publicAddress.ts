/**
 * The server accepts sign-in only from pages on its own address
 * (BOTYARD_PUBLIC_URL) and BOTYARD_TRUSTED_ORIGINS, and builds webhook and
 * download links from the public URL. When Botyard is opened at a LAN address,
 * a tailnet name or through a proxy while the public URL still says localhost,
 * both go wrong quietly. These helpers find that mismatch and the env line that
 * fixes it.
 */
import type { AuthConfig } from "@botyard/core";
import { ApiError } from "./api.ts";
import { getApiBaseUrl } from "./connection.ts";

/** Names only this machine reaches: localhost, *.localhost, 127.0.0.0/8 and ::1. */
export function isLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  return host === "localhost" || host.endsWith(".localhost") || host === "::1" || /^127(\.\d{1,3}){3}$/.test(host);
}

function hostnameOf(url: string): string | null {
  return URL.parse(url)?.hostname ?? null;
}

/** The address this app reaches the server at: the configured API address, or the page's own. */
export function serverAddress(): string {
  return getApiBaseUrl() || window.location.origin;
}

/**
 * True when this page would get 403 `forbidden_origin` on sign-in, as the server answered for the origin
 * `api.auth.config` sent it. Unknown (older server, a page that is not plain http(s)) counts as fine.
 */
export function originRejected(origins: AuthConfig["origins"]): boolean {
  return origins?.pageAccepted === false;
}

export function isForbiddenOrigin(err: unknown): boolean {
  return err instanceof ApiError && err.status === 403 && err.code === "forbidden_origin";
}

export interface EnvLine {
  name: "BOTYARD_PUBLIC_URL" | "BOTYARD_TRUSTED_ORIGINS";
  line: string;
}

/**
 * The env lines that would let `pageOrigin` sign in, most likely first. A
 * public URL left at localhost while the page is elsewhere wants the public
 * URL changed; a public URL that was set on purpose, or a page that is itself on
 * localhost (the Vite dev server), wants the page added to the trusted list.
 * The server does not publish that list, so the line names only this page and
 * the notice says to keep any origins already there.
 */
export function originFixes(pageOrigin: string, origins: AuthConfig["origins"]): [EnvLine, EnvLine] {
  const publicLine: EnvLine = { name: "BOTYARD_PUBLIC_URL", line: `BOTYARD_PUBLIC_URL=${pageOrigin}` };
  const trustedLine: EnvLine = { name: "BOTYARD_TRUSTED_ORIGINS", line: `BOTYARD_TRUSTED_ORIGINS=${pageOrigin}` };
  const publicHost = origins ? hostnameOf(origins.publicUrl) : null;
  const pageHost = hostnameOf(pageOrigin);
  const keepPublic = (publicHost !== null && !isLoopbackHost(publicHost)) || (pageHost !== null && isLoopbackHost(pageHost));
  return keepPublic ? [trustedLine, publicLine] : [publicLine, trustedLine];
}

/**
 * True when `url` (a webhook or other link the server built from its public
 * URL) points at localhost while this app reaches the server some other way,
 * so nothing outside the server machine can open it.
 */
export function unreachableFromOutside(url: string, server: string = serverAddress()): boolean {
  const host = hostnameOf(url);
  const serverHost = hostnameOf(server);
  return host !== null && serverHost !== null && isLoopbackHost(host) && !isLoopbackHost(serverHost);
}
