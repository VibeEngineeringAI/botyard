/**
 * Shows and rotates the encryption of every secret Botyard stores (provider API keys, webhook
 * secrets, install secrets, notification channels, the VAPID key). Prints counts and key ids only,
 * never a secret or a ciphertext.
 *
 * Run it with the server's own environment (BOTYARD_DOCUMENTS, BOTYARD_DATA_DIR, the storage
 * driver's variables and the keyring: BOTYARD_SECRET_KEYS / BOTYARD_SECRET_KEY / BOTYARD_SECRET_KEY_PREVIOUS).
 * It is safe while the server runs: every write is conditional on the version it read. Every server
 * process must already run with the new active key, or they keep writing under the old one.
 *
 *   node scripts/rotate-secrets.ts --status
 *   node scripts/rotate-secrets.ts --dry-run [--bind-aad]
 *   node scripts/rotate-secrets.ts --apply [--bind-aad]
 *   node scripts/rotate-secrets.ts --verify-retired <kid>
 *
 * Extra notification owners (ids that are not accounts) can be named with --user <id>, repeatable.
 *
 * Exit status: 0 done (for --verify-retired: nothing left under that key or in v1), 1 something
 * failed or remains, 2 bad usage.
 */
import { parseArgs } from "node:util";
import { loadConfig } from "../apps/server/src/app.ts";
import { openStorage } from "../apps/server/src/storage.ts";
import { createSecretsFromEnv } from "../apps/server/src/lib/secrets.ts";
import { inspectEncryptedSecrets, rotateEncryptedSecrets, verifyRetiredKey, SECRET_CATEGORIES } from "../apps/server/src/lib/secret-rotation.ts";

const USAGE = "Usage: node scripts/rotate-secrets.ts (--status | --dry-run | --apply | --verify-retired <kid>) [--bind-aad] [--user <id>...]";

const counts = (byKeyId: Record<string, number>) =>
  Object.entries(byKeyId).sort(([a], [b]) => a.localeCompare(b)).map(([kid, n]) => `${kid}=${n}`).join(" ") || "none";

async function main(): Promise<number> {
  let args;
  try {
    args = parseArgs({
      options: {
        status: { type: "boolean" },
        "dry-run": { type: "boolean" },
        apply: { type: "boolean" },
        "verify-retired": { type: "string" },
        "bind-aad": { type: "boolean" },
        user: { type: "string", multiple: true },
        help: { type: "boolean", short: "h" },
      },
      strict: true,
    }).values;
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    console.error(USAGE);
    return 2;
  }
  const modes = [args.status, args["dry-run"], args.apply, args["verify-retired"] !== undefined].filter(Boolean).length;
  if (args.help || modes !== 1) {
    (args.help ? console.log : console.error)(USAGE);
    return args.help ? 0 : 2;
  }

  const config = loadConfig(process.env);
  if (config.documents === "memory") {
    console.error("BOTYARD_DOCUMENTS is memory: there is nothing stored to rotate.");
    return 2;
  }
  const secrets = createSecretsFromEnv(config.env);
  const { docs, objects } = await openStorage(config);
  const scan = { extraUserIds: args.user ?? [] };
  try {
    console.log(`Active key: ${secrets.activeKeyId}. Configured: ${secrets.configuredKeyIds.join(", ")}.`);

    if (args.status) {
      const inventory = await inspectEncryptedSecrets(docs, secrets, { ...scan, verifyDecrypt: true });
      console.log(`Stored secrets: ${inventory.totalFields}. By key: ${counts(inventory.byKeyId)}. Need rotation: ${inventory.needsRotationCount}.`);
      for (const category of SECRET_CATEGORIES) {
        const c = inventory.categories[category];
        console.log(`  ${category}: ${c.records} records, ${c.fields} fields (${counts(c.byKeyId)}), ${c.needsRotation} need rotation, ${c.undecryptable} unreadable`);
      }
      if (inventory.unconfiguredKeyIds.length) console.log(`Values under keys this environment lacks: ${inventory.unconfiguredKeyIds.join(", ")}.`);
      if (inventory.undecryptableCount) console.log(`${inventory.undecryptableCount} values no configured key opens.`);
      return inventory.undecryptableCount ? 1 : 0;
    }

    const retired = args["verify-retired"];
    if (retired !== undefined) {
      const check = await verifyRetiredKey(docs, secrets, retired, scan);
      const per = SECRET_CATEGORIES.filter((category) => check.byCategory[category]).map((category) => `${category}=${check.byCategory[category]}`).join(" ");
      if (check.ok) console.log(`No stored secret is under "${retired}" or in the v1 format. The key can be removed.`);
      else console.log(`Still in use: ${check.remaining} under "${retired}", ${check.remainingV1} in v1 (${per}). Run --apply first.`);
      return check.ok ? 0 : 1;
    }

    const summary = await rotateEncryptedSecrets(docs, secrets, { ...scan, dryRun: Boolean(args["dry-run"]), bindAad: Boolean(args["bind-aad"]) });
    const verb = summary.dryRun ? "Would rotate" : "Rotated";
    console.log(`${verb} ${summary.rotatedFields} fields in ${summary.rotatedRecords} records to "${summary.activeKeyId}"${summary.bindAad ? ", bound to their records" : ""}.`);
    console.log(`Unchanged: ${summary.unchangedFields}. Unreadable, left as they are: ${summary.skippedFields}.`);
    console.log(`Before: ${counts(summary.byKeyIdBefore)}. After: ${counts(summary.byKeyIdAfter)}.`);
    for (const failure of summary.failedRecords) console.log(`  failed ${failure.category} ${failure.pk} ${failure.sk}: ${failure.reason}`);
    return summary.failedRecords.length || summary.skippedFields ? 1 : 0;
  } finally {
    await docs.close();
    await objects.close();
  }
}

process.exitCode = await main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  return 1;
});
