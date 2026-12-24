/**
 * `botyard setup`: a few questions, then the files for Docker Compose or Kubernetes.
 * Every question has a flag, so a script can answer them; secrets come from the
 * environment instead, never from the command line, where other users can see them.
 */
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { createOidc } from "../modules/auth/oidc.ts";
import { loadAuthSettings } from "../lib/security.ts";
import { clusterSecrets, clusterValues, composeEnv, envValue, mergeEnv, MODEL_PROVIDERS, type Answers, type SsoAnswers } from "./files.ts";
import { IDENTITY_PRESETS } from "./identity.ts";
import type { Prompt } from "./prompt.ts";

export interface WizardFlags {
  target?: string;
  url?: string;
  model?: string;
  sso?: string;
  "sso-issuer"?: string;
  "client-id"?: string;
  admins?: string;
  join?: string;
  registry?: string;
  tag?: string;
  namespace?: string;
  "ingress-class"?: string;
  "skip-checks"?: boolean;
}

export interface WizardOptions {
  flags: WizardFlags;
  env: Record<string, string | undefined>;
  /** Absent: nobody to ask, so anything a flag leaves out takes its default or fails. */
  prompt?: Prompt;
  /** Where .env goes: Compose reads it from the repository's folder. */
  root: string;
  /** Where the Kubernetes files go. */
  out: string;
  /** The folder the person is in, so paths can be shown the way they would type them. */
  from: string;
  say: (line: string) => void;
  fetch?: typeof fetch;
}

export function publicUrl(answer: string): string {
  const url = URL.parse(answer.includes("://") ? answer : `https://${answer}`);
  if (!url || !["http:", "https:"].includes(url.protocol) || url.username || url.pathname !== "/" || url.search || url.hash) {
    throw new Error("Use only the start of the address, such as https://botyard.example.com.");
  }
  return url.origin;
}

function emails(answer: string): string[] {
  const list = answer.split(",").map((item) => item.trim().toLowerCase()).filter(Boolean);
  const wrong = list.find((item) => !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(item));
  if (!list.length || wrong) throw new Error(wrong ? `"${wrong}" is not an email address.` : "Name at least one admin.");
  return list;
}

function pick<T extends string>(name: string, value: string, options: readonly { id: T }[]): T {
  const found = options.find((option) => option.id === value);
  if (!found) throw new Error(`--${name} must be one of ${options.map((option) => option.id).join(", ")}, not "${value}".`);
  return found.id;
}

export async function runWizard({ flags, env, prompt, root, out, from, say, fetch: fetchImpl = fetch }: WizardOptions): Promise<void> {
  const show = (path: string) => {
    const short = relative(from, path);
    return short.startsWith("..") ? path : short;
  };
  /** A flag wins, then the person, then the default. */
  const choose = async <T extends string>(name: keyof WizardFlags, question: string, options: readonly { id: T; label: string }[], fallback: T): Promise<T> => {
    const flag = flags[name];
    if (typeof flag === "string") return pick(name, flag, options);
    return prompt ? prompt.choose(question, options, fallback) : fallback;
  };
  const text = async (name: keyof WizardFlags, question: string, options: { fallback?: string; optional?: boolean; check?: (answer: string) => string } = {}): Promise<string> => {
    const flag = flags[name];
    const { check = (answer: string) => answer } = options;
    if (typeof flag === "string" && flag.trim()) return check(flag.trim());
    if (prompt) return prompt.text(question, options);
    if (options.fallback) return check(options.fallback);
    if (options.optional) return "";
    throw new Error(`--${name} is needed. ${question}.`);
  };

  const target = await choose("target", "Where will Botyard run?", [
    { id: "compose", label: "On one machine, with Docker Compose" },
    { id: "kubernetes", label: "On Kubernetes, with Helm" },
  ], "compose");
  const secretFile = join(out, "botyard-secret.yaml");
  const valuesFile = join(out, "botyard-values.yaml");
  // Asked for first, so nobody answers everything only to be refused.
  if (target === "kubernetes" && existsSync(secretFile)) {
    throw new Error(`${show(secretFile)} already exists and holds an encryption key, so it was left alone. Move it away, or delete it if nothing was ever installed with it.`);
  }

  const url = await text("url", "Address people will open", {
    ...(target === "compose" ? { fallback: "http://localhost:8787" } : {}),
    check: publicUrl,
  });

  const modelId = await choose("model", "Which AI models should bots use? You can add more later.", [
    ...MODEL_PROVIDERS,
    { id: "later", label: "Decide later (bots use a demo model until then)" },
  ], "later");
  const provider = MODEL_PROVIDERS.find((item) => item.id === modelId);
  let model: Answers["model"];
  if (provider) {
    const key = env[provider.env]?.trim() || (prompt ? await prompt.secret(`${provider.label} API key`) : "");
    if (!key) throw new Error(`Set ${provider.env} to your ${provider.label} API key first.`);
    model = { env: provider.env, key };
  }

  const ssoId = await choose("sso", "How do people sign in?", [
    { id: "none", label: "With an email and password each" },
    ...IDENTITY_PRESETS.map(({ id, label }) => ({ id, label })),
  ], "none");
  const preset = IDENTITY_PRESETS.find((item) => item.id === ssoId);
  let sso: SsoAnswers | undefined;
  if (preset) {
    say(`\n${preset.register}`);
    say(`Use this redirect address there:\n  ${url}/api/auth/oidc/callback\n`);
    const clientLoads = async (issuer: string) => {
      const settings = loadAuthSettings({ publicUrl: url, env: { BOTYARD_OIDC_ISSUER: issuer, BOTYARD_OIDC_CLIENT_ID: "check" } });
      if (!flags["skip-checks"]) await createOidc(settings.oidc!, Date.now, fetchImpl).begin(`${url}/api/auth/oidc/callback`);
    };
    let issuer: string;
    for (;;) {
      issuer = flags["sso-issuer"] ? asIssuer(flags["sso-issuer"]) : preset.question ? await text("sso-issuer", preset.question, { check: preset.issuer }) : preset.issuer("");
      try {
        await clientLoads(issuer);
        break;
      } catch (error) {
        const reason = `${issuer} did not work: ${error instanceof Error ? error.message : String(error)}`;
        if (!prompt || flags["sso-issuer"] || !preset.question) throw new Error(`${reason} Use --skip-checks if only this machine cannot reach it.`);
        say(`  ${reason}`);
      }
    }
    const clientId = await text("client-id", "Client ID");
    const clientSecret = env.BOTYARD_OIDC_CLIENT_SECRET?.trim() || (prompt ? await prompt.secret("Client secret (Enter for none)", { optional: true }) : "");
    const adminEmails = emails(await text("admins", "Emails of the admins, comma-separated", { check: (answer) => emails(answer).join(",") }));
    const who = await choose("join", "Who gets an account?", [
      { id: "everyone", label: `Everyone who can sign in with ${preset.name}` },
      { id: "invited", label: "Only people an admin adds" },
    ], preset.openToAnyone ? "invited" : "everyone");
    sso = { preset, issuer, clientId, ...(clientSecret ? { clientSecret } : {}), adminEmails, everyone: who === "everyone" };
  }

  const answers: Answers = { url, ...(model ? { model } : {}), ...(sso ? { sso } : {}) };
  if (target === "compose") {
    const path = join(root, ".env");
    const values = composeEnv(answers);
    Object.values(values).forEach(envValue); // Refuses an unusable value before anything is touched.
    writePrivate(path, mergeEnv(existsSync(path) ? readFileSync(path, "utf8") : "", values));
    say(`\nSaved ${show(path)}. It holds secrets, so only you can read it and git ignores it.\n`);
    say("Next:");
    say("  1. docker compose up --build -d");
    say(sso ? `  2. Open ${url} and continue with ${sso.preset.name}` : `  2. docker compose logs botyard | grep -i "setup code"\n     Open the link it shows to create your admin account`);
    say("  3. docker compose exec botyard node src/cli.ts doctor");
    if (url.startsWith("https:")) say(`\nPoint your https proxy for ${url} at port ${env.BOTYARD_PORT || "8787"} of this machine.`);
  } else {
    const registry = (await text("registry", "Registry your images are in, such as registry.example.com/team")).replace(/\/+$/, "");
    const tag = await text("tag", "Image tag");
    const namespace = await text("namespace", "Namespace", { fallback: "botyard" });
    const ingressClass = await text("ingress-class", "Ingress class (Enter for no ingress)", { optional: true });
    writePrivate(secretFile, clusterSecrets(answers, randomBytes(32).toString("hex")));
    writeFileSync(valuesFile, clusterValues({ ...answers, registry, tag, ...(ingressClass ? { ingressClass } : {}) }));
    say(`\nSaved ${show(valuesFile)} and ${show(secretFile)}. The second holds secrets: do not commit it.\n`);
    say("Next:");
    say(`  1. kubectl create namespace ${namespace}`);
    say(`  2. kubectl -n ${namespace} apply -f ${show(secretFile)}`);
    say(`  3. helm upgrade --install botyard ${show(join(root, "deploy/helm/botyard"))} -n ${namespace} -f ${show(valuesFile)}`);
    say(sso ? `  4. Open ${url} and continue with ${sso.preset.name}` : `  4. kubectl -n ${namespace} logs deploy/botyard-server | grep -i "setup code"\n     Open the link it shows to create your admin account`);
    say(`  5. kubectl -n ${namespace} exec deploy/botyard-server -- node src/cli.ts doctor`);
    if (ingressClass && url.startsWith("https:")) say("\nThe ingress takes its certificate from a TLS secret named botyard-tls.");
  }
  if (sso) say("\nOnce an admin has signed in, you can turn password sign-in off (BOTYARD_LOCAL_LOGIN=0, or auth.localLogin: false in Helm).");
}

const asIssuer = (value: string) => value.trim().replace(/\/+$/, "");

function writePrivate(path: string, content: string): void {
  writeFileSync(path, content, { mode: 0o600 });
  chmodSync(path, 0o600); // The mode above applies only to a new file.
}
