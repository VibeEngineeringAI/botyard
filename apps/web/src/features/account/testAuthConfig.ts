/** Test helper: GET /api/auth/config handlers shaped exactly as the auth module answers them. */
import type { AuthConfig } from "@botyard/core";

export const authConfig =
  ({ password = true, sso = null as string | null } = {}) =>
  (): AuthConfig => ({ setupRequired: false, local: { enabled: password }, oidc: { enabled: sso !== null, name: sso ?? "" } });

export const passwordOnly = authConfig();
export const passwordAndSso = authConfig({ sso: "Pocket ID" });
/** The server allows turning password sign-in off only when single sign-on is configured. */
export const ssoOnly = authConfig({ password: false, sso: "Pocket ID" });
