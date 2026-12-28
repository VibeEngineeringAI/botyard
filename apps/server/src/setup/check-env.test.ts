import { expect, it } from "vitest";
import { checkEnv } from "./check-env.ts";

const messages = (env: Record<string, string>) => checkEnv(env).map((problem) => problem.message);

it("accepts a working setup, blanks and variables that are not ours", () => {
  expect(messages({
    PATH: "/bin", OPENAI_API_KEY: "sk", BOTYARD_PORT: "8787", BOTYARD_WEB_DIR: "", BOTYARD_SEED: "", BOTYARD_LOCAL_LOGIN: "0", BOTYARD_SESSION_IDLE_HOURS: "1.5",
    BOTYARD_OIDC_ISSUER: "https://id.example.com", BOTYARD_OIDC_CLIENT_ID: "a", BOTYARD_ADMIN_EMAILS: "a@example.com",
  })).toEqual([]);
});

it("ignores what Kubernetes adds for a release named botyard", () => {
  expect(messages({
    BOTYARD_SERVICE_HOST: "10.0.0.1", BOTYARD_SERVER_SERVICE_PORT_HTTP: "80", BOTYARD_SERVER_PORT: "tcp://10.0.0.1:80", BOTYARD_SERVER_PORT_8787_TCP_ADDR: "10.0.0.1",
  })).toEqual([]);
});

it("names the setting a typo was meant to be", () => {
  expect(messages({ BOTYARD_PUBLIC_ULR: "https://x.example" })).toEqual(["BOTYARD_PUBLIC_ULR is not a Botyard setting, so it has no effect. Did you mean BOTYARD_PUBLIC_URL?"]);
  expect(messages({ BOTYARD_SOMETHING_ELSE_ENTIRELY: "1" })[0]).not.toContain("Did you mean");
});

it("says when a switch is ignored, which leaves password sign-in on", () => {
  expect(messages({ BOTYARD_LOCAL_LOGIN: "false" })).toEqual(['BOTYARD_LOCAL_LOGIN must be 1 (on) or 0 (off). "false" has no effect.']);
});

it.each([
  [{ BOTYARD_PORT: "http" }, "whole number from 1 to 65535"],
  [{ BOTYARD_DOCUMENTS: "postgres" }, "one of sqlite, dynamodb"],
  [{ BOTYARD_PUBLIC_URL: "botyard.example.com" }, "https://"],
  [{ BOTYARD_OBJECTS: "s3" }, "BOTYARD_S3_BUCKET is required"],
  [{ BOTYARD_OBJECTS: "azure-blob", BOTYARD_AZURE_BLOB_CONTAINER: "c" }, "BOTYARD_AZURE_STORAGE_ACCOUNT_URL or"],
  [{ BOTYARD_OIDC_ISSUER: "https://id.example.com" }, "BOTYARD_OIDC_CLIENT_ID is required"],
  [{ BOTYARD_OIDC_CLIENT_ID: "a" }, "single sign-on is off"],
  [{ BOTYARD_LOCAL_LOGIN: "0" }, "Password sign-in stays on"],
  [{ BOTYARD_OIDC_ISSUER: "https://id.example.com", BOTYARD_OIDC_CLIENT_ID: "a", BOTYARD_LOCAL_LOGIN: "0" }, "nothing says who is an admin"],
  [{ BOTYARD_ADMIN_EMAIL: "a@example.com" }, "work only together"],
] as [Record<string, string>, string][])("reports %o", (env, expected) => {
  const found = messages(env);
  expect(found).toHaveLength(1);
  expect(found[0]).toContain(expected);
});

it("never repeats a secret", () => {
  const found = messages({ BOTYARD_ADMIN_EMAIL: "a@example.com", BOTYARD_ADMIN_PASSWORD: "hunter2", BOTYARD_COSMOS_ENDPOINT: "user:hunter2@host" });
  expect(found).toHaveLength(2);
  expect(found.join()).not.toContain("hunter2");
});
