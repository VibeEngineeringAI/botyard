#!/usr/bin/env node
/** `pnpm botyard <command>` in a checkout, `node src/cli.ts <command>` in the server image. */
import { existsSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { doctor, formatChecks } from "./setup/doctor.ts";
import { terminalPrompt } from "./setup/prompt.ts";
import { settingsReference } from "./setup/reference.ts";
import { runWizard } from "./setup/wizard.ts";

const HELP = `Usage: pnpm botyard <command>

  setup    Answer a few questions and get the files to run Botyard
  doctor   Check the settings, storage, sign-in and everything else a team needs
  docs     Regenerate docs/SETTINGS.md

setup asks for whatever these leave out:
  --target compose|kubernetes      --url https://botyard.example.com
  --model openrouter|openai|anthropic|google|xai|later
  --sso none|entra|okta|google|keycloak|other
  --sso-issuer <url>  --client-id <id>  --admins <emails>  --join everyone|invited
  --registry <registry>  --tag <tag>  --namespace <name>  --ingress-class <class>
  --out <folder>      Where the Kubernetes files go (default: this folder)
  --skip-checks       Do not contact the identity provider
  --yes               Do not ask; use the default for anything left out
  Secrets come from the environment: BOTYARD_OIDC_CLIENT_SECRET and the model provider's key, such as OPENAI_API_KEY.

doctor takes --json. It exits with 1 when something is broken.
`;

const serverDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const root = resolve(serverDir, "../..");
// pnpm runs scripts in the package's folder and keeps the caller's here.
const calledFrom = process.env.INIT_CWD ?? process.cwd();

async function main(): Promise<number> {
  const string = { type: "string" } as const;
  const boolean = { type: "boolean" } as const;
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      target: string, url: string, model: string, sso: string, "sso-issuer": string, "client-id": string, admins: string, join: string,
      registry: string, tag: string, namespace: string, "ingress-class": string, out: string,
      "skip-checks": boolean, yes: boolean, json: boolean, help: boolean,
    },
  });
  const [command, ...extra] = positionals;
  if (values.help || !command || extra.length) {
    process.stdout.write(HELP);
    return values.help ? 0 : 2;
  }
  if (command === "setup") {
    const prompt = !values.yes && process.stdin.isTTY ? terminalPrompt() : undefined;
    try {
      await runWizard({ flags: values, env: process.env, root, from: calledFrom, out: resolve(calledFrom, values.out ?? "."), say: (line) => console.log(line), ...(prompt ? { prompt } : {}) });
    } finally {
      prompt?.close();
    }
    return 0;
  }
  if (command === "doctor") {
    // The same .env and data folder `pnpm dev` uses. In the image neither exists here, and the environment rules.
    if (existsSync(join(root, ".env"))) process.loadEnvFile(join(root, ".env"));
    process.chdir(serverDir);
    const checks = await doctor(process.env);
    process.stdout.write(values.json ? `${JSON.stringify({ checks }, null, 2)}\n` : formatChecks(checks));
    return checks.some((check) => check.status === "error") ? 1 : 0;
  }
  if (command === "docs") {
    writeFileSync(join(root, "docs/SETTINGS.md"), settingsReference());
    return 0;
  }
  process.stderr.write(`Unknown command "${command}".\n\n${HELP}`);
  return 2;
}

try {
  process.exitCode = await main();
} catch (error) {
  const stopped = error instanceof Error && error.name === "AbortError";
  console.error(stopped ? "\nStopped. Nothing was written." : error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
