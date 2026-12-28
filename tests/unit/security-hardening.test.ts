import { describe, it, expect } from "vitest";
import { cookieSecureFlag } from "../../apps/server/src/auth/sessions.js";
import { redactSecrets } from "../../apps/server/src/storage/vault.js";

describe("cookie Secure flag derivation (audit F-1)", () => {
  it("is off by default on direct loopback HTTP (no proxy, no env)", () => {
    expect(cookieSecureFlag({ trustProxy: false, env: {} })).toBe(false);
  });

  it("derives Secure from trust proxy alone — no second env var needed", () => {
    expect(cookieSecureFlag({ trustProxy: true, env: {} })).toBe(true);
  });

  it("forces Secure for direct-HTTPS deployments via NOESIS_SECURE_COOKIES=1", () => {
    expect(cookieSecureFlag({ trustProxy: false, env: { NOESIS_SECURE_COOKIES: "1" } })).toBe(true);
  });

  it("explicit NOESIS_SECURE_COOKIES=0 opts out (loopback HTTP testing)", () => {
    expect(cookieSecureFlag({ trustProxy: true, env: { NOESIS_SECURE_COOKIES: "0" } })).toBe(false);
  });

  it("any other env value behaves as unset", () => {
    expect(cookieSecureFlag({ trustProxy: false, env: { NOESIS_SECURE_COOKIES: "true" } })).toBe(false);
    expect(cookieSecureFlag({ trustProxy: true, env: { NOESIS_SECURE_COOKIES: "true" } })).toBe(true);
  });
});

describe("secret redaction blocklist (audit F-5)", () => {
  it("redacts the original credential key families", () => {
    const out = redactSecrets({
      apiKey: "k1", api_key: "k2", token: "k3", password: "k4",
      credential: "k5", authorization: "k6", clientSecret: "k7",
    }) as Record<string, string>;
    expect(Object.values(out).every((v) => v === "[redacted]")).toBe(true);
  });

  it("redacts credential key names the original blocklist missed", () => {
    const out = redactSecrets({
      private_key: "-----BEGIN RSA PRIVATE KEY-----",
      privateKey: "pem-material",
      bearer: "tok",
      client_secret: "oauth",
      clientsecret: "oauth2",
      nested: { PRIVATE_KEY: "deep" },
    }) as Record<string, unknown>;
    expect(out.private_key).toBe("[redacted]");
    expect(out.privateKey).toBe("[redacted]");
    expect(out.bearer).toBe("[redacted]");
    expect(out.client_secret).toBe("[redacted]");
    expect(out.clientsecret).toBe("[redacted]");
    expect((out.nested as Record<string, string>).PRIVATE_KEY).toBe("[redacted]");
  });

  it("leaves non-credential fields untouched, recursing into structures", () => {
    const out = redactSecrets({ name: "conn", modelIds: ["a"], nested: { note: "safe", apiKey: "x" } }) as Record<string, unknown>;
    expect(out.name).toBe("conn");
    expect(out.modelIds).toEqual(["a"]);
    expect((out.nested as Record<string, string>).note).toBe("safe");
    expect((out.nested as Record<string, string>).apiKey).toBe("[redacted]");
  });

  it("handles null, arrays, and scalars", () => {
    expect(redactSecrets(null)).toBe(null);
    expect(redactSecrets("plain")).toBe("plain");
    expect(redactSecrets([{ token: "t" }, { ok: 1 }])).toEqual([{ token: "[redacted]" }, { ok: 1 }]);
  });
});
