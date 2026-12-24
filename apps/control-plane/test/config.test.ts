import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { DEV_SESSION_SECRET_DEFAULT, loadConfig, loadSchedulerConfig } from "../src/config.js";

const BASE_ENV = {
  DATABASE_URL_API: "postgres://u:p@localhost:5432/db",
};

describe("control-plane loadConfig (*_FILE secret loading, fail-closed oidc session secret & DB_* fallback)", () => {
  it("loads secrets from *_FILE and trims trailing whitespace/newlines", () => {
    const dir = mkdtempSync(join(tmpdir(), "chg-config-test-"));
    try {
      const jwtPath = join(dir, "jwt.pem");
      const sessPath = join(dir, "session_secret");
      writeFileSync(jwtPath, "  -----BEGIN PRIVATE KEY-----\nTEST\n-----END PRIVATE KEY-----\n\n");
      writeFileSync(sessPath, "  prod-session-secret-from-file-0123456789  \n");

      const cfg = loadConfig({
        ...BASE_ENV,
        CHRONOGRAPH_AUTH_MODE: "oidc",
        CHRONOGRAPH_JWT_ACTIVE_KEY_FILE: jwtPath,
        CHRONOGRAPH_SESSION_SECRET_FILE: sessPath,
      });
      expect(cfg.CHRONOGRAPH_JWT_ACTIVE_KEY).toBe(
        "-----BEGIN PRIVATE KEY-----\nTEST\n-----END PRIVATE KEY-----",
      );
      expect(cfg.CHRONOGRAPH_SESSION_SECRET).toBe("prod-session-secret-from-file-0123456789");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("prefers direct env vars over *_FILE when both are set", () => {
    const cfg = loadConfig({
      ...BASE_ENV,
      CHRONOGRAPH_AUTH_MODE: "oidc",
      CHRONOGRAPH_JWT_ACTIVE_KEY: "direct-jwt-key-value",
      CHRONOGRAPH_JWT_ACTIVE_KEY_FILE: "/nonexistent/should-not-be-read.pem",
      CHRONOGRAPH_SESSION_SECRET: "direct-session-secret-0123456789",
      CHRONOGRAPH_SESSION_SECRET_FILE: "/nonexistent/should-not-be-read.txt",
    });
    expect(cfg.CHRONOGRAPH_JWT_ACTIVE_KEY).toBe("direct-jwt-key-value");
    expect(cfg.CHRONOGRAPH_SESSION_SECRET).toBe("direct-session-secret-0123456789");
  });

  it("fails fast when a configured *_FILE is missing, unreadable, or empty", () => {
    const dir = mkdtempSync(join(tmpdir(), "chg-config-empty-"));
    try {
      const emptyPath = join(dir, "empty");
      writeFileSync(emptyPath, "   \n\t\n");

      // Missing file
      expect(() =>
        loadConfig({
          ...BASE_ENV,
          CHRONOGRAPH_JWT_ACTIVE_KEY_FILE: join(dir, "missing.pem"),
        }),
      ).toThrow(/Failed to read CHRONOGRAPH_JWT_ACTIVE_KEY_FILE/);

      // Unreadable path (directory triggers EISDIR reliably even under root in CI containers)
      expect(() =>
        loadConfig({
          ...BASE_ENV,
          CHRONOGRAPH_JWT_ACTIVE_KEY_FILE: dir,
        }),
      ).toThrow(/Failed to read CHRONOGRAPH_JWT_ACTIVE_KEY_FILE/);

      // Empty/whitespace-only file
      expect(() =>
        loadConfig({
          ...BASE_ENV,
          CHRONOGRAPH_SESSION_SECRET_FILE: emptyPath,
        }),
      ).toThrow(/CHRONOGRAPH_SESSION_SECRET_FILE .* is empty/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("fails closed in oidc mode when CHRONOGRAPH_SESSION_SECRET is omitted or uses the dev default, while allowing dev mode default", () => {
    const devCfg = loadConfig({ ...BASE_ENV, CHRONOGRAPH_AUTH_MODE: "dev" });
    expect(devCfg.CHRONOGRAPH_SESSION_SECRET).toBe(DEV_SESSION_SECRET_DEFAULT);

    expect(() =>
      loadConfig({
        ...BASE_ENV,
        CHRONOGRAPH_AUTH_MODE: "oidc",
      }),
    ).toThrow(/CHRONOGRAPH_SESSION_SECRET.*must be explicitly set/);

    expect(() =>
      loadConfig({
        ...BASE_ENV,
        CHRONOGRAPH_AUTH_MODE: "oidc",
        CHRONOGRAPH_SESSION_SECRET: DEV_SESSION_SECRET_DEFAULT,
      }),
    ).toThrow(/CHRONOGRAPH_SESSION_SECRET.*must be explicitly set/);
  });

  it("constructs encoded database URLs from DB_* env vars for control plane and scheduler", () => {
    const rawPassword = "p@ss/w?rd#1:2%3&4";
    const cpCfg = loadConfig({
      DB_HOST: "postgres",
      DB_PORT: "5432",
      DB_NAME: "chronograph",
      DB_API_PASSWORD: rawPassword,
    });
    expect(decodeURIComponent(new URL(cpCfg.DATABASE_URL_API).password)).toBe(rawPassword);

    const schedCfg = loadSchedulerConfig({
      DB_HOST: "postgres",
      DB_PORT: "5432",
      DB_NAME: "chronograph",
      DB_SYSTEM_PASSWORD: rawPassword,
    });
    expect(decodeURIComponent(new URL(schedCfg.DATABASE_URL_SYSTEM).password)).toBe(rawPassword);
  });
});
