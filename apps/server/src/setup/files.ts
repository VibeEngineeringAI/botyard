/** Turns the wizard's answers into the files a deployment needs. Pure: writing them is the caller's job. */
import type { IdentityPreset } from "./identity.ts";

export const MODEL_PROVIDERS = [
  { id: "openrouter", label: "OpenRouter", env: "OPENROUTER_API_KEY" },
  { id: "openai", label: "OpenAI", env: "OPENAI_API_KEY" },
  { id: "anthropic", label: "Anthropic", env: "ANTHROPIC_API_KEY" },
  { id: "google", label: "Google Gemini", env: "GEMINI_API_KEY" },
  { id: "xai", label: "xAI Grok", env: "XAI_API_KEY" },
] as const;

export interface SsoAnswers {
  preset: IdentityPreset;
  issuer: string;
  clientId: string;
  clientSecret?: string;
  adminEmails: string[];
  /** Everyone who can sign in at the provider gets an account; otherwise only people an admin adds. */
  everyone: boolean;
}

export interface Answers {
  url: string;
  model?: { env: string; key: string };
  sso?: SsoAnswers;
}

export interface ClusterAnswers extends Answers {
  registry: string;
  tag: string;
  ingressClass?: string;
}

/** Values as .env files hold them: read the same by Docker Compose and Node. */
export function envValue(value: string): string {
  if (/^[\w@%+=:,./-]*$/.test(value)) return value;
  // Single quotes are literal in both; inside double quotes Compose would expand `$`.
  if (/['\r\n]/.test(value)) throw new Error("A value with a single quote or a line break cannot be kept in .env. Set it in the server's environment instead.");
  return `'${value}'`;
}

/** Sets each key in an existing .env, keeping every other line and comment as it is. */
export function mergeEnv(existing: string, values: Record<string, string>): string {
  const left = new Map(Object.entries(values));
  const lines = existing.replace(/\n+$/, "").split("\n").flatMap((line) => {
    const name = /^\s*(?:export\s+)?([A-Za-z_]\w*)\s*=/.exec(line)?.[1];
    if (!name || !(name in values)) return [line];
    // A repeated key would override the first one, so only one survives.
    if (!left.has(name)) return [];
    left.delete(name);
    return [`${name}=${envValue(values[name]!)}`];
  });
  const added = [...left].map(([name, value]) => `${name}=${envValue(value)}`);
  if (added.length) lines.push(...(lines.at(-1) ? [""] : []), "# Added by botyard setup", ...added);
  return `${lines.join("\n").replace(/^\n+/, "")}\n`;
}

export function composeEnv({ url, model, sso }: Answers): Record<string, string> {
  const { hostname, port, protocol } = new URL(url);
  // Opened directly, the address's port is the one to publish. Behind an https proxy the proxy owns it.
  const direct = protocol === "http:";
  return {
    BOTYARD_PUBLIC_URL: url,
    ...(direct ? { BOTYARD_PORT: port || (hostname === "localhost" ? "8787" : "80") } : {}),
    ...(model ? { [model.env]: model.key } : {}),
    ...(sso
      ? {
          BOTYARD_OIDC_ISSUER: sso.issuer,
          BOTYARD_OIDC_CLIENT_ID: sso.clientId,
          BOTYARD_OIDC_CLIENT_SECRET: sso.clientSecret ?? "",
          BOTYARD_OIDC_NAME: sso.preset.name,
          BOTYARD_ADMIN_EMAILS: sso.adminEmails.join(","),
          BOTYARD_OIDC_AUTO_CREATE: sso.everyone ? "1" : "0",
          BOTYARD_OIDC_TRUST_EMAIL: sso.preset.trustEmail ? "1" : "0",
        }
      : {}),
  };
}

export const SECRET_NAME = "botyard-secrets";
export const MODEL_SECRET_NAME = "botyard-model-keys";

/** A JSON string is also a YAML string, whatever it contains. */
const q = (value: string) => JSON.stringify(value);

const secretManifest = (name: string, data: Record<string, string>) =>
  [
    "apiVersion: v1", "kind: Secret", "metadata:", `  name: ${name}`, "type: Opaque", "stringData:",
    ...Object.entries(data).map(([key, value]) => `  ${key}: ${q(value)}`),
  ].join("\n");

export function clusterSecrets({ model, sso }: Answers, secretKey: string): string {
  return [
    "# Holds secrets: do not commit it. Keep a copy of secret-key somewhere safe:",
    "# without it, stored provider keys and webhook secrets cannot be read.",
    secretManifest(SECRET_NAME, { "secret-key": secretKey, ...(sso?.clientSecret ? { "oidc-client-secret": sso.clientSecret } : {}) }),
    ...(model ? ["---", secretManifest(MODEL_SECRET_NAME, { [model.env]: model.key })] : []),
    "",
  ].join("\n");
}

export function clusterValues({ url, model, sso, registry, tag, ingressClass }: ClusterAnswers): string {
  const { hostname, protocol } = new URL(url);
  const image = (name: string) => [`  ${name}:`, `    repository: ${q(`${registry}/botyard-${name}`)}`, `    tag: ${q(tag)}`];
  return [
    "# Written by `pnpm botyard setup`. Holds no secrets, so it can be committed.",
    "# Every other option is in deploy/helm/botyard/values.yaml.",
    `publicUrl: ${q(url)}`,
    "image:",
    ...image("server"),
    ...image("web"),
    "auth:",
    `  existingSecret: ${SECRET_NAME}`,
    ...(sso
      ? [
          "  oidc:",
          "    enabled: true",
          `    name: ${q(sso.preset.name)}`,
          `    issuer: ${q(sso.issuer)}`,
          `    clientId: ${q(sso.clientId)}`,
          `    adminEmails: [${sso.adminEmails.map(q).join(", ")}]`,
          `    autoCreate: ${sso.everyone}`,
          `    trustEmail: ${Boolean(sso.preset.trustEmail)}`,
        ]
      : []),
    ...(model ? ["server:", "  extraEnvFrom:", "    - secretRef:", `        name: ${MODEL_SECRET_NAME}`] : []),
    ...(ingressClass
      ? [
          "ingress:",
          "  enabled: true",
          `  className: ${q(ingressClass)}`,
          `  host: ${q(hostname)}`,
          ...(protocol === "https:" ? ["  tls:", `    - hosts: [${q(hostname)}]`, "      secretName: botyard-tls"] : []),
        ]
      : []),
    "",
  ].join("\n");
}
