/**
 * Pure Node 26 Web Push VAPID (RFC 8292 ES256 JWT) and payload encryption (RFC 8291 aes128gcm).
 * Zero native/install-script dependencies.
 */
import {
  createCipheriv,
  createECDH,
  createPrivateKey,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
  sign,
  type KeyObject,
} from "node:crypto";
import { ConditionFailedError, keys } from "@botyard/core";
import type { AppContext } from "../../context.ts";
import { secretAad } from "../../lib/secret-rotation.ts";

export interface VapidKeyPair {
  /** Base64url-encoded 65-byte uncompressed P-256 public key (applicationServerKey). */
  publicKey: string;
  /** PKCS#8 PEM private key (encrypted at rest via `ctx.secrets`). */
  privateKeyPem: string;
}

interface StoredVapid {
  publicKey: string;
  privateKeyEnc: string;
  createdAt: number;
}

function base64UrlEncode(buf: Buffer | Uint8Array): string {
  return Buffer.from(buf).toString("base64url");
}

function base64UrlDecode(str: string): Buffer {
  return Buffer.from(str, "base64url");
}

/** Generates a fresh P-256 VAPID key pair. */
export function generateVapidKeys(): VapidKeyPair {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const jwk = publicKey.export({ format: "jwk" }) as { x: string; y: string };
  const x = base64UrlDecode(jwk.x);
  const y = base64UrlDecode(jwk.y);
  const rawPub = Buffer.concat([Buffer.from([0x04]), x, y]);
  const privateKeyPem = privateKey.export({ format: "pem", type: "pkcs8" }).toString();
  return { publicKey: base64UrlEncode(rawPub), privateKeyPem };
}

/**
 * Returns the server's VAPID key pair: env vars (`BOTYARD_VAPID_PUBLIC_KEY` +
 * `BOTYARD_VAPID_PRIVATE_KEY`) take precedence; otherwise auto-generates once
 * and persists the private key encrypted under `ctx.secrets` in `ws#default`.
 */
export async function getOrCreateVapidKeys(ctx: AppContext): Promise<VapidKeyPair> {
  const envPub = ctx.config.env.BOTYARD_VAPID_PUBLIC_KEY?.trim();
  const envPriv = ctx.config.env.BOTYARD_VAPID_PRIVATE_KEY?.trim();
  if (envPub && envPriv) {
    return { publicKey: envPub, privateKeyPem: envPriv };
  }
  const existing = await ctx.docs.get<StoredVapid>(keys.workspace, keys.vapidConfig);
  if (existing) {
    return {
      publicKey: existing.data.publicKey,
      privateKeyPem: ctx.secrets.decrypt(existing.data.privateKeyEnc, { aad: secretAad.vapid(), allowUnbound: true }),
    };
  }
  const generated = generateVapidKeys();
  const record: StoredVapid = {
    publicKey: generated.publicKey,
    privateKeyEnc: ctx.secrets.encrypt(generated.privateKeyPem, { aad: secretAad.vapid() }),
    createdAt: ctx.now(),
  };
  try {
    await ctx.docs.put(keys.workspace, keys.vapidConfig, record, { condition: "absent" });
    return generated;
  } catch (error) {
    if (error instanceof ConditionFailedError) {
      const winner = await ctx.docs.get<StoredVapid>(keys.workspace, keys.vapidConfig);
      if (winner) {
        return {
          publicKey: winner.data.publicKey,
          privateKeyPem: ctx.secrets.decrypt(winner.data.privateKeyEnc, { aad: secretAad.vapid(), allowUnbound: true }),
        };
      }
    }
    throw error;
  }
}

/** Creates an RFC 8292 `Authorization: vapid t=<jwt>, k=<pub>` header for `endpoint`. */
export function vapidAuthHeader(
  endpoint: string,
  subject: string,
  vapid: VapidKeyPair,
  nowMs: number,
): string {
  const origin = new URL(endpoint).origin;
  const exp = Math.floor(nowMs / 1000) + 12 * 3600;
  const header = base64UrlEncode(Buffer.from(JSON.stringify({ typ: "JWT", alg: "ES256" })));
  const claims = base64UrlEncode(Buffer.from(JSON.stringify({ aud: origin, exp, sub: subject })));
  const signingInput = `${header}.${claims}`;
  const keyObj: KeyObject = createPrivateKey(vapid.privateKeyPem);
  const sig = sign("sha256", Buffer.from(signingInput), { key: keyObj, dsaEncoding: "ieee-p1363" });
  const jwt = `${signingInput}.${base64UrlEncode(sig)}`;
  return `vapid t=${jwt}, k=${vapid.publicKey}`;
}

/**
 * Encrypts `plaintext` per RFC 8291 (`aes128gcm` content encoding) for a browser Web Push subscription.
 */
export function encryptWebPushPayload(
  plaintext: string,
  subscription: { p256dh: string; auth: string },
): Buffer {
  const uaPublic = base64UrlDecode(subscription.p256dh);
  const authSecret = base64UrlDecode(subscription.auth);
  if (uaPublic.length !== 65 || uaPublic[0] !== 0x04) {
    throw new Error("Invalid Web Push p256dh public key.");
  }
  if (authSecret.length !== 16) {
    throw new Error("Invalid Web Push auth secret.");
  }

  const ecdh = createECDH("prime256v1");
  ecdh.generateKeys();
  const asPublic = ecdh.getPublicKey();
  const sharedSecret = ecdh.computeSecret(uaPublic);
  const salt = randomBytes(16);

  const keyInfo = Buffer.concat([Buffer.from("WebPush: info\0", "utf8"), uaPublic, asPublic]);
  const ikm = Buffer.from(hkdfSync("sha256", sharedSecret, authSecret, keyInfo, 32));
  const cek = Buffer.from(hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: aes128gcm\0", "utf8"), 16));
  const nonce = Buffer.from(hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: nonce\0", "utf8"), 12));

  // RFC 8188 record: plaintext || 0x02 delimiter (final record).
  const padded = Buffer.concat([Buffer.from(plaintext, "utf8"), Buffer.from([0x02])]);
  const cipher = createCipheriv("aes-128-gcm", cek, nonce);
  const ciphertext = Buffer.concat([cipher.update(padded), cipher.final(), cipher.getAuthTag()]);

  // RFC 8188 header: salt (16) || rs (4, big-endian uint32) || idlen (1 = 65) || keyid (65).
  const rs = Buffer.alloc(4);
  rs.writeUInt32BE(4096, 0);
  const header = Buffer.concat([salt, rs, Buffer.from([asPublic.length]), asPublic]);
  return Buffer.concat([header, ciphertext]);
}
