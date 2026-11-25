import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";
import type { Secrets } from "@botyard/core";

/** AES-256-GCM with a key derived from BOTYARD_SECRET_KEY. Output: `v1.<iv>.<tag>.<ciphertext>` (base64url). */
export function createSecrets(secretKey: string): Secrets {
  const key = Buffer.from(hkdfSync("sha256", secretKey, "", "botyard secrets v1", 32));
  return {
    encrypt(plain) {
      const iv = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", key, iv);
      const body = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
      return ["v1", iv.toString("base64url"), cipher.getAuthTag().toString("base64url"), body.toString("base64url")].join(".");
    },
    decrypt(encrypted) {
      const [version, iv, tag, body] = encrypted.split(".");
      if (version !== "v1" || !iv || !tag || body === undefined) throw new Error("Unrecognised secret format");
      const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(iv, "base64url"));
      decipher.setAuthTag(Buffer.from(tag, "base64url"));
      return Buffer.concat([decipher.update(Buffer.from(body, "base64url")), decipher.final()]).toString("utf8");
    },
  };
}
