import { INTERNAL_NAMES, SETTINGS, type Setting } from "./catalog.ts";

export interface SettingProblem {
  name: string;
  /** `error`: the server refuses to start, or what the setting is for does not work. */
  level: "error" | "warning";
  message: string;
}

type Env = Record<string, string | undefined>;

const byName = new Map(SETTINGS.map((setting) => [setting.name, setting]));

/** Kubernetes adds these for every Service in the namespace; a release named `botyard` gets BOTYARD_ ones. */
const serviceLink = (name: string, value: string) => /_SERVICE_(HOST|PORT)(_|$)|_PORT_\d+_(TCP|UDP)(_|$)/.test(name) || /^(tcp|udp):\/\//.test(value);

function distance(a: string, b: string): number {
  let row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++) {
      next[j] = Math.min(next[j - 1]! + 1, row[j]! + 1, row[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    row = next;
  }
  return row[b.length]!;
}

function closest(name: string): string | undefined {
  const [best] = SETTINGS.map((setting) => ({ name: setting.name, far: distance(name, setting.name) })).sort((a, b) => a.far - b.far);
  return best && best.far <= 3 ? best.name : undefined;
}

/** What is wrong with one value, without repeating it when it may be sensitive. */
function valueProblem(setting: Setting, value: string): string | undefined {
  const { kind } = setting;
  switch (kind.type) {
    case "text":
      return undefined;
    case "flag":
      return value === "0" || value === "1" ? undefined : `must be 1 (on) or 0 (off). "${value}" has no effect.`;
    case "choice":
      return kind.values.includes(value) ? undefined : `must be one of ${kind.values.join(", ")}, not "${value}".`;
    case "url": {
      const parsed = URL.parse(value);
      return parsed && ["http:", "https:"].includes(parsed.protocol) ? undefined : "must be an address starting with https:// or http://.";
    }
    case "integer":
    case "number": {
      const parsed = Number(value);
      const right = kind.type === "integer" ? Number.isInteger(parsed) : Number.isFinite(parsed);
      if (right && parsed >= (kind.min ?? -Infinity) && parsed <= (kind.max ?? Infinity)) return undefined;
      const range = kind.max !== undefined ? ` from ${kind.min ?? 0} to ${kind.max}` : kind.min !== undefined ? ` of at least ${kind.min}` : "";
      return `must be a ${kind.type === "integer" ? "whole number" : "number"}${range}, not "${value}".`;
    }
  }
}

const REQUIRED: Record<string, string[]> = {
  dynamodb: ["BOTYARD_DYNAMODB_TABLE"],
  cosmos: ["BOTYARD_COSMOS_ENDPOINT"],
  s3: ["BOTYARD_S3_BUCKET"],
  gcs: ["BOTYARD_GCS_BUCKET"],
  "azure-blob": ["BOTYARD_AZURE_BLOB_CONTAINER"],
};

/** Everything wrong with the BOTYARD_* settings that can be told without connecting anywhere. */
export function checkEnv(env: Env): SettingProblem[] {
  const problems: SettingProblem[] = [];
  const add = (level: SettingProblem["level"], name: string, message: string) => void problems.push({ name, level, message });
  // An empty value means unset everywhere: .env files and Compose pass empty strings for blanks.
  const set = (name: string) => env[name]?.trim() || undefined;

  for (const name of Object.keys(env).filter((key) => key.startsWith("BOTYARD_")).sort()) {
    const value = set(name);
    if (!value) continue;
    const setting = byName.get(name);
    if (setting) {
      const message = valueProblem(setting, value);
      if (message) add("error", name, `${name} ${message}`);
    } else if (!INTERNAL_NAMES.has(name) && !name.startsWith("BOTYARD_TEST_") && !serviceLink(name, value)) {
      const guess = closest(name);
      add("warning", name, `${name} is not a Botyard setting, so it has no effect.${guess ? ` Did you mean ${guess}?` : ""}`);
    }
  }

  for (const driver of [set("BOTYARD_DOCUMENTS"), set("BOTYARD_OBJECTS")]) {
    for (const name of REQUIRED[driver ?? ""] ?? []) {
      if (!set(name)) add("error", name, `${name} is required for ${driver} storage.`);
    }
  }
  if (set("BOTYARD_OBJECTS") === "azure-blob" && !set("BOTYARD_AZURE_STORAGE_ACCOUNT_URL") && !set("BOTYARD_AZURE_STORAGE_CONNECTION_STRING")) {
    add("error", "BOTYARD_AZURE_STORAGE_ACCOUNT_URL", "Azure Blob Storage needs BOTYARD_AZURE_STORAGE_ACCOUNT_URL or BOTYARD_AZURE_STORAGE_CONNECTION_STRING.");
  }

  const password = env.BOTYARD_ADMIN_PASSWORD;
  if (Boolean(set("BOTYARD_ADMIN_EMAIL")) !== Boolean(password)) {
    // With Helm or a finished install one of the two may be left over; it is only ever read on first start.
    add("warning", "BOTYARD_ADMIN_EMAIL", "BOTYARD_ADMIN_EMAIL and BOTYARD_ADMIN_PASSWORD work only together. With one missing, first start prints a setup code instead.");
  }
  if (password && password.length < 10) add("error", "BOTYARD_ADMIN_PASSWORD", "BOTYARD_ADMIN_PASSWORD must have at least 10 characters.");

  const issuer = set("BOTYARD_OIDC_ISSUER");
  const mapsAdmins = Boolean(set("BOTYARD_ADMIN_EMAILS") || (set("BOTYARD_OIDC_ADMIN_CLAIM") && set("BOTYARD_OIDC_ADMIN_VALUE")));
  if (issuer) {
    if (!set("BOTYARD_OIDC_CLIENT_ID")) add("error", "BOTYARD_OIDC_CLIENT_ID", "BOTYARD_OIDC_CLIENT_ID is required when BOTYARD_OIDC_ISSUER is set.");
    if (Boolean(set("BOTYARD_OIDC_ADMIN_CLAIM")) !== Boolean(set("BOTYARD_OIDC_ADMIN_VALUE"))) {
      add("warning", "BOTYARD_OIDC_ADMIN_CLAIM", "BOTYARD_OIDC_ADMIN_CLAIM and BOTYARD_OIDC_ADMIN_VALUE work only together, so this admin group is ignored.");
    }
    if (env.BOTYARD_LOCAL_LOGIN === "0" && !mapsAdmins) {
      add("warning", "BOTYARD_ADMIN_EMAILS", "Password sign-in is off and nothing says who is an admin. Set BOTYARD_ADMIN_EMAILS, or an admin group, so an admin can sign in.");
    }
  } else {
    if (set("BOTYARD_OIDC_CLIENT_ID")) add("warning", "BOTYARD_OIDC_ISSUER", "BOTYARD_OIDC_CLIENT_ID is set without BOTYARD_OIDC_ISSUER, so single sign-on is off.");
    if (env.BOTYARD_LOCAL_LOGIN === "0") add("warning", "BOTYARD_LOCAL_LOGIN", "BOTYARD_LOCAL_LOGIN=0 is ignored because single sign-on is not set up. Password sign-in stays on.");
  }
  return problems;
}
