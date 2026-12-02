/**
 * Secrets at rest and server-keyed signatures, under a versioned keyring.
 *
 * Keys come from the environment (see `parseSecretKeyring`). The first key is active: everything new is
 * encrypted and signed with it. The others are decrypt/verify only, so a key can be rotated without
 * downtime: add the new key in front, deploy, run `scripts/rotate-secrets.ts --apply`, check with
 * `--verify-retired <old kid>`, then remove the old key.
 *
 * Ciphertext formats (base64url fields):
 * - `v2.<kid>.<salt>.<iv>.<tag>.<ciphertext>`: AES-256-GCM. Each value gets its own 16-byte salt and an
 *   AES key derived from the key material with HKDF-SHA256(salt, "botyard secrets v2" [+ "\0" + aad]).
 *   The GCM additional data is `v2.<kid>` [+ `.<aad>`], so the key id cannot be swapped and a value
 *   bound to one record (`aad`, see `secretAad` in secret-rotation.ts) does not decrypt as another.
 * - `v1.<iv>.<tag>.<ciphertext>`: the original format, one HKDF key per raw key and no key id. Still
 *   decrypted (every configured key is tried, `legacy` first) and always reported by `needsRotation`.
 *
 * Signatures: `k1.<kid>.<mac>`, HMAC-SHA256 under a subkey derived per key and per purpose, so a MAC made
 * for one purpose (library links) is never valid for another (approval pins).
 */
import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes, timingSafeEqual } from "node:crypto";
import type { Secrets } from "@botyard/core";

export interface SecretKey {
  /** Key id stored in every v2 ciphertext and k1 signature. Matches KEY_ID_PATTERN. */
  id: string;
  /** Raw key material, as configured. */
  secret: string;
}

export const KEY_ID_PATTERN = /^[a-zA-Z0-9_-]{1,32}$/;
/** Key id given to BOTYARD_SECRET_KEY, the single-key configuration that predates the keyring. */
export const LEGACY_KEY_ID = "legacy";

export interface EncryptOptions {
  /** Context the value is bound to (which record and field it belongs to). Not secret; not stored. */
  aad?: string;
}

export interface DecryptOptions extends EncryptOptions {
  /**
   * Also accept a v2 value written without `aad` when `aad` is given. For the migration window only:
   * values written before callers passed `aad` are unbound until `rotate-secrets --apply --bind-aad`.
   * (v1 values never carry additional data, so they are accepted with or without `aad`.)
   */
  allowUnbound?: boolean;
}

export interface DecryptInfo {
  keyId: string;
  format: "v1" | "v2";
  needsRotation: boolean;
  /** True when the value was bound to the `aad` the caller passed. */
  aadBound: boolean;
}

export interface VerifyOptions {
  /**
   * Checks a signature made before k1 signatures existed (a plain HMAC under the raw key). Called with
   * each configured raw key until one returns true. Only consulted for signatures without the `k1.` prefix.
   */
  legacyVerify?: (rawKey: string) => boolean;
}

export interface SecretKeyring extends Secrets {
  encrypt(plain: string, options?: EncryptOptions): string;
  decrypt(encrypted: string, options?: DecryptOptions): string;
  /** `k1.<activeKeyId>.<mac>` over `payload`, domain-separated by `purpose`. */
  sign(purpose: string, payload: string | Uint8Array): string;
  /** Constant-time check of a signature made by any configured key for the same purpose. */
  verify(purpose: string, payload: string | Uint8Array, signature: string, options?: VerifyOptions): boolean;
  readonly activeKeyId: string;
  /** Every configured key id, active first. */
  readonly configuredKeyIds: readonly string[];
  /** The key id a value was encrypted under, `"v1"` for the old format, or null when it is not a ciphertext. */
  keyIdOf(encrypted: string): string | null;
  /** True for v1 values and for v2 values under any key but the active one. Format check only. */
  needsRotation(encrypted: string): boolean;
  /** Every configured raw key, without duplicates, for leak detection and log redaction. Never log these. */
  allRawKeys(): readonly string[];
}

export interface KeyringOptions {
  /** Active key first. Must not be empty. */
  keys: readonly SecretKey[];
  /** Called after every successful decrypt, e.g. to count decrypts per key id. Must not throw. */
  onDecrypt?: (info: DecryptInfo) => void;
}

const V2_INFO = "botyard secrets v2";
const V1_INFO = "botyard secrets v1";
const HMAC_INFO = "botyard hmac v1\0";
const SALT_BYTES = 16;
const IV_BYTES = 12;
const TAG_BYTES = 16;

/** Base64url without padding, so lengths can be checked exactly (Buffer.from is lenient about junk). */
const BASE64URL = /^[A-Za-z0-9_-]*$/;

function b64(value: string, bytes?: number): Buffer | null {
  if (!BASE64URL.test(value)) return null;
  const buffer = Buffer.from(value, "base64url");
  if (bytes !== undefined && buffer.length !== bytes) return null;
  return buffer;
}

/** The single-key form, kept for callers and tests that have one key. Writes v2 under key id `legacy`. */
export function createSecrets(secretKey: string): SecretKeyring {
  return createKeyringSecrets({ keys: [{ id: LEGACY_KEY_ID, secret: secretKey }] });
}

/** The keyring the environment describes (see `parseSecretKeyring`). */
export function createSecretsFromEnv(
  env: Record<string, string | undefined>,
  fallbackSecretKey?: string,
  options: Omit<KeyringOptions, "keys"> = {},
): SecretKeyring {
  return createKeyringSecrets({ ...options, keys: parseSecretKeyring(env, fallbackSecretKey) });
}

/**
 * Reads the keyring from the environment. Active key first.
 *
 * - `BOTYARD_SECRET_KEYS=new:<secret>,old:<secret>`: the first is active, the rest decrypt and verify only.
 *   When `BOTYARD_SECRET_KEY` is also set and no key is called `legacy`, it is added last as `legacy`
 *   (decrypt only), so moving from the single key to the list needs no second step.
 * - Otherwise `BOTYARD_SECRET_KEY` (or `fallbackSecretKey` when it is empty) is the active key, `legacy`.
 * - `BOTYARD_SECRET_KEY_PREVIOUS`: comma-separated retired keys, decrypt and verify only. An entry whose text
 *   before the first `:` is a valid key id is `kid:secret`; any other entry is a raw key, named `prev-<n>`
 *   by its position. Lets a single-key setup rotate: move the old key here and set a new BOTYARD_SECRET_KEY.
 *
 * Throws on a malformed entry, a duplicate key id, an empty secret, or when no key is configured at all.
 */
export function parseSecretKeyring(env: Record<string, string | undefined>, fallbackSecretKey?: string): SecretKey[] {
  const keys: SecretKey[] = [];
  const add = (key: SecretKey, source: string) => {
    if (!KEY_ID_PATTERN.test(key.id)) {
      throw new Error(`${source} has an invalid key id "${key.id}". Key ids are 1 to 32 letters, digits, "_" or "-".`);
    }
    if (!key.secret) throw new Error(`${source} has an empty secret for key id "${key.id}".`);
    if (keys.some((existing) => existing.id === key.id)) throw new Error(`${source} repeats key id "${key.id}". Each key id must be unique.`);
    keys.push(key);
  };
  const entries = (value: string | undefined) => (value ?? "").split(",").map((entry) => entry.trim()).filter(Boolean);

  const single = env.BOTYARD_SECRET_KEY || fallbackSecretKey || "";
  const list = entries(env.BOTYARD_SECRET_KEYS);
  if (list.length) {
    for (const entry of list) {
      const colon = entry.indexOf(":");
      if (colon < 0) throw new Error(`BOTYARD_SECRET_KEYS entries must look like "<key id>:<secret>"; one has no ":".`);
      add({ id: entry.slice(0, colon).trim(), secret: entry.slice(colon + 1).trim() }, "BOTYARD_SECRET_KEYS");
    }
    if (single && !keys.some((key) => key.id === LEGACY_KEY_ID)) keys.push({ id: LEGACY_KEY_ID, secret: single });
  } else if (single) {
    keys.push({ id: LEGACY_KEY_ID, secret: single });
  }

  entries(env.BOTYARD_SECRET_KEY_PREVIOUS).forEach((entry, index) => {
    const colon = entry.indexOf(":");
    const named = colon > 0 && KEY_ID_PATTERN.test(entry.slice(0, colon));
    add(named ? { id: entry.slice(0, colon), secret: entry.slice(colon + 1).trim() } : { id: `prev-${index + 1}`, secret: entry }, "BOTYARD_SECRET_KEY_PREVIOUS");
  });

  if (!keys.length) throw new Error("No secret key is configured. Set BOTYARD_SECRET_KEY or BOTYARD_SECRET_KEYS.");
  return keys;
}

function hkdf(material: string, salt: Buffer | string, info: string): Buffer {
  return Buffer.from(hkdfSync("sha256", material, salt, info, 32));
}

function gcmAad(kid: string, aad: string | undefined): Buffer {
  return Buffer.from(`v2.${kid}${aad === undefined ? "" : `.${aad}`}`, "utf8");
}

function openGcm(key: Buffer, iv: Buffer, tag: Buffer, body: Buffer, aad?: Buffer): string | null {
  const decipher = createDecipheriv("aes-256-gcm", key, iv, { authTagLength: TAG_BYTES });
  if (aad) decipher.setAAD(aad);
  decipher.setAuthTag(tag);
  try {
    return Buffer.concat([decipher.update(body), decipher.final()]).toString("utf8");
  } catch {
    // final() throws only when authentication fails: wrong key, wrong additional data or altered bytes.
    return null;
  }
}

function payloadBytes(payload: string | Uint8Array): Buffer {
  return typeof payload === "string" ? Buffer.from(payload, "utf8") : Buffer.from(payload.buffer, payload.byteOffset, payload.byteLength);
}

export function createKeyringSecrets(options: KeyringOptions): SecretKeyring {
  const keys = [...options.keys];
  const active = keys[0];
  if (!active) throw new Error("A secret keyring needs at least one key.");
  const byId = new Map<string, SecretKey>();
  for (const key of keys) {
    if (!KEY_ID_PATTERN.test(key.id)) throw new Error(`Invalid secret key id "${key.id}".`);
    if (!key.secret) throw new Error(`Secret key "${key.id}" is empty.`);
    if (byId.has(key.id)) throw new Error(`Secret key id "${key.id}" is configured twice.`);
    byId.set(key.id, key);
  }
  const configuredKeyIds = Object.freeze(keys.map((key) => key.id));
  const rawKeys = Object.freeze([...new Set(keys.map((key) => key.secret))]);
  // v1 values carry no key id. They were all written under BOTYARD_SECRET_KEY, so try that one first.
  const v1Order = [...keys].sort((a, b) => Number(b.id === LEGACY_KEY_ID) - Number(a.id === LEGACY_KEY_ID));
  const v1Keys = new Map<string, Buffer>();
  const v1KeyOf = (key: SecretKey) => {
    let derived = v1Keys.get(key.id);
    if (!derived) v1Keys.set(key.id, (derived = hkdf(key.secret, "", V1_INFO)));
    return derived;
  };
  const macKeys = new Map<string, Buffer>();
  const macKeyOf = (key: SecretKey, purpose: string) => {
    const cacheKey = `${key.id}\0${purpose}`;
    let derived = macKeys.get(cacheKey);
    if (!derived) macKeys.set(cacheKey, (derived = hkdf(key.secret, "", HMAC_INFO + purpose)));
    return derived;
  };
  const v2Info = (aad: string | undefined) => (aad === undefined ? V2_INFO : `${V2_INFO}\0${aad}`);

  function keyIdOf(encrypted: string): string | null {
    if (typeof encrypted !== "string") return null;
    const parts = encrypted.split(".");
    if (parts[0] === "v1" && parts.length === 4) return "v1";
    if (parts[0] === "v2" && parts.length === 6 && KEY_ID_PATTERN.test(parts[1] ?? "")) return parts[1] ?? null;
    return null;
  }

  function needsRotation(encrypted: string): boolean {
    const kid = keyIdOf(encrypted);
    return kid !== null && kid !== active!.id;
  }

  function report(info: DecryptInfo) {
    options.onDecrypt?.(info);
  }

  function decryptV1(parts: string[]): string {
    const [, ivText = "", tagText = "", bodyText = ""] = parts;
    const iv = b64(ivText, IV_BYTES);
    const tag = b64(tagText, TAG_BYTES);
    const body = b64(bodyText);
    if (!iv || !tag || !body) throw new Error("Unrecognised secret format.");
    for (const key of v1Order) {
      const plain = openGcm(v1KeyOf(key), iv, tag, body);
      if (plain !== null) {
        report({ keyId: key.id, format: "v1", needsRotation: true, aadBound: false });
        return plain;
      }
    }
    throw new Error("Could not decrypt a stored secret: none of the configured keys opens it, or it was altered.");
  }

  function decryptV2(parts: string[], decryptOptions: DecryptOptions): string {
    const [, kid = "", saltText = "", ivText = "", tagText = "", bodyText = ""] = parts;
    const salt = b64(saltText, SALT_BYTES);
    const iv = b64(ivText, IV_BYTES);
    const tag = b64(tagText, TAG_BYTES);
    const body = b64(bodyText);
    if (!salt || !iv || !tag || !body || !KEY_ID_PATTERN.test(kid)) throw new Error("Unrecognised secret format.");
    const key = byId.get(kid);
    if (!key) {
      throw new Error(`Could not decrypt a stored secret: it was encrypted with key "${kid}", which is not configured. Add that key to BOTYARD_SECRET_KEYS (decrypt only) until the secrets are rotated.`);
    }
    const { aad } = decryptOptions;
    const bound = openGcm(hkdf(key.secret, salt, v2Info(aad)), iv, tag, body, gcmAad(kid, aad));
    if (bound !== null) {
      report({ keyId: kid, format: "v2", needsRotation: kid !== active!.id, aadBound: aad !== undefined });
      return bound;
    }
    if (aad !== undefined && decryptOptions.allowUnbound) {
      const unbound = openGcm(hkdf(key.secret, salt, v2Info(undefined)), iv, tag, body, gcmAad(kid, undefined));
      if (unbound !== null) {
        report({ keyId: kid, format: "v2", needsRotation: kid !== active!.id, aadBound: false });
        return unbound;
      }
    }
    throw new Error("Could not decrypt a stored secret: it was altered, or it belongs to a different record.");
  }

  return {
    activeKeyId: active.id,
    configuredKeyIds,
    keyIdOf,
    needsRotation,
    allRawKeys: () => rawKeys,

    encrypt(plain, encryptOptions = {}) {
      const { aad } = encryptOptions;
      const salt = randomBytes(SALT_BYTES);
      const iv = randomBytes(IV_BYTES);
      const cipher = createCipheriv("aes-256-gcm", hkdf(active.secret, salt, v2Info(aad)), iv, { authTagLength: TAG_BYTES });
      cipher.setAAD(gcmAad(active.id, aad));
      const body = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
      return ["v2", active.id, salt.toString("base64url"), iv.toString("base64url"), cipher.getAuthTag().toString("base64url"), body.toString("base64url")].join(".");
    },

    decrypt(encrypted, decryptOptions = {}) {
      if (typeof encrypted !== "string") throw new Error("Unrecognised secret format.");
      const parts = encrypted.split(".");
      if (parts[0] === "v1" && parts.length === 4) return decryptV1(parts);
      if (parts[0] === "v2" && parts.length === 6) return decryptV2(parts, decryptOptions);
      throw new Error("Unrecognised secret format.");
    },

    sign(purpose, payload) {
      const mac = createHmac("sha256", macKeyOf(active, purpose)).update(payloadBytes(payload)).digest("base64url");
      return `k1.${active.id}.${mac}`;
    },

    verify(purpose, payload, signature, verifyOptions = {}) {
      if (typeof signature !== "string") return false;
      const parsed = parseSignature(signature);
      if (parsed) {
        const key = byId.get(parsed.keyId);
        const given = b64(parsed.mac, 32);
        if (!key || !given) return false;
        const expected = createHmac("sha256", macKeyOf(key, purpose)).update(payloadBytes(payload)).digest();
        return timingSafeEqual(given, expected);
      }
      if (signature.startsWith("k1.") || !verifyOptions.legacyVerify) return false;
      return rawKeys.some((raw) => verifyOptions.legacyVerify!(raw));
    },
  };
}

/** The key id and MAC of a `k1.<kid>.<mac>` signature, or null for anything else. */
export function parseSignature(signature: string): { keyId: string; mac: string } | null {
  const parts = signature.split(".");
  if (parts.length !== 3 || parts[0] !== "k1" || !KEY_ID_PATTERN.test(parts[1] ?? "") || !parts[2] || !BASE64URL.test(parts[2])) return null;
  return { keyId: parts[1]!, mac: parts[2] };
}

// ---------------------------------------------------------------------------
// Envelope encryption seam
// ---------------------------------------------------------------------------
//
// Callers keep using the synchronous `SecretKeyring`. A cloud KMS (AWS KMS, Google Cloud KMS, Azure Key
// Vault) plugs in one level below it: the keyring's key material becomes data-encryption keys (DEKs) that
// are stored wrapped by the KMS and unwrapped once at startup with `unwrapKeyring`. Encrypting and
// decrypting values never calls the KMS, so it stays synchronous and the KMS sees one call per key per boot.
//
//   const keys = await unwrapKeyring(provider, [{ id: "k2", wrapped: JSON.parse(env.BOTYARD_WRAPPED_KEY_K2) }]);
//   ctx.secrets = createKeyringSecrets({ keys });
//
// Rotating the KMS master key re-wraps the DEKs (`provider.wrap(await provider.unwrap(...))`); rotating a
// DEK is the ordinary keyring rotation.

export interface WrappedDek {
  /** Which MasterKeyProvider made it (e.g. "local", "aws-kms"). */
  provider: string;
  /** The provider's id of the master key that wrapped it (a KMS key ARN, a keyring kid). */
  masterKeyId: string;
  /** The wrapped bytes, base64url. Safe to store next to the data. */
  wrapped: string;
}

export interface MasterKeyProvider {
  readonly name: string;
  /** Wraps a DEK, bound to `aad` (the same `aad` must be given to unwrap it). */
  wrap(dek: Buffer, aad: string): Promise<WrappedDek>;
  unwrap(wrapped: WrappedDek, aad: string): Promise<Buffer>;
}

/** AAD a keyring DEK is wrapped under: its key id, so a wrapped key cannot be relabelled. */
export const dekAad = (keyId: string) => `botyard keyring dek\0${keyId}`;

/**
 * A MasterKeyProvider that wraps DEKs under a local keyring (BOTYARD_SECRET_KEYS). The reference
 * implementation and the one tests and single-machine installs use; KMS providers have the same shape.
 */
export function createLocalKeyringProvider(keyring: SecretKeyring): MasterKeyProvider {
  return {
    name: "local",
    async wrap(dek, aad) {
      const wrapped = keyring.encrypt(dek.toString("base64url"), { aad });
      return { provider: "local", masterKeyId: keyring.activeKeyId, wrapped: Buffer.from(wrapped, "utf8").toString("base64url") };
    },
    async unwrap(wrapped, aad) {
      if (wrapped.provider !== "local") throw new Error(`This key was wrapped by "${wrapped.provider}", not by the local keyring.`);
      return Buffer.from(keyring.decrypt(Buffer.from(wrapped.wrapped, "base64url").toString("utf8"), { aad }), "base64url");
    },
  };
}

/** A fresh 32-byte DEK for key id `keyId`, and its wrapped form to store. */
export async function generateWrappedKey(provider: MasterKeyProvider, keyId: string): Promise<{ key: SecretKey; wrapped: WrappedDek }> {
  if (!KEY_ID_PATTERN.test(keyId)) throw new Error(`Invalid secret key id "${keyId}".`);
  const dek = randomBytes(32);
  return { key: { id: keyId, secret: dek.toString("hex") }, wrapped: await provider.wrap(dek, dekAad(keyId)) };
}

/** Unwraps stored DEKs into keyring keys (order kept: active first). */
export async function unwrapKeyring(provider: MasterKeyProvider, entries: readonly { id: string; wrapped: WrappedDek }[]): Promise<SecretKey[]> {
  return Promise.all(entries.map(async ({ id, wrapped }) => ({ id, secret: (await provider.unwrap(wrapped, dekAad(id))).toString("hex") })));
}
