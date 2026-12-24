import { describe, expect, it } from "vitest";
import { createPublicKey } from "node:crypto";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  formatCredentialStatus,
  generateKeygenBundle,
  isDirectEntrypoint,
  parseCliArgs,
  resolveAdminDatabaseUrl,
  resolveSystemOrAdminDatabaseUrl,
  runAdminCli,
} from "../src/cli/admin.js";

function makeCaptureIo() {
  const out: string[] = [];
  const err: string[] = [];
  return {
    out,
    err,
    io: {
      stdout: (m: string) => out.push(m),
      stderr: (m: string) => err.push(m),
    },
  };
}

describe("chronograph-admin CLI parsing, keygen, and DB-URL partitioning", () => {
  it("parses positional args, value flags, equals flags, and boolean flags", () => {
    const parsed = parseCliArgs([
      "api-key",
      "create",
      "--tenant-id",
      "00000000-0000-4000-8000-000000000001",
      "--name=ci-bot",
      "--roles",
      "operator,viewer",
      "--json",
    ]);
    expect(parsed.positionals).toEqual(["api-key", "create"]);
    expect(parsed.flags).toEqual({
      "tenant-id": "00000000-0000-4000-8000-000000000001",
      name: "ci-bot",
      roles: "operator,viewer",
      json: true,
    });
  });

  it("generates a valid Ed25519 PKCS8/SPKI keypair and 64-hex session secret in keygen --json", async () => {
    const cap = makeCaptureIo();
    const code = await runAdminCli(["keygen", "--json"], {}, cap.io);
    expect(code).toBe(0);
    expect(cap.err).toHaveLength(0);

    const parsed = JSON.parse(cap.out.join("\n")) as ReturnType<typeof generateKeygenBundle>;
    expect(parsed.jwtActiveKeyPem).toContain("-----BEGIN PRIVATE KEY-----");
    expect(parsed.jwtPublicKeyPem).toContain("-----BEGIN PUBLIC KEY-----");
    expect(parsed.sessionSecret).toMatch(/^[0-9a-f]{64}$/);

    // Verify public key derives cleanly from private key
    const derivedPub = createPublicKey(parsed.jwtActiveKeyPem)
      .export({ type: "spki", format: "pem" })
      .toString();
    expect(derivedPub).toBe(parsed.jwtPublicKeyPem);
  });

  it("rejects admin-only commands (migrate, setup-roles, db-role pin) when only DATABASE_URL_SYSTEM is set", async () => {
    const sysOnlyEnv = { DATABASE_URL_SYSTEM: "postgres://chronograph_system:pw@localhost:5432/db" };

    for (const argv of [
      ["migrate"],
      ["setup-roles", "--api-password", "a", "--system-password", "b"],
      [
        "db-role",
        "pin",
        "--role",
        "app_user",
        "--tenant-id",
        "00000000-0000-4000-8000-000000000001",
      ],
    ]) {
      const cap = makeCaptureIo();
      const code = await runAdminCli(argv, sysOnlyEnv, cap.io);
      expect(code).toBe(1);
      expect(cap.err.join("\n")).toContain("requires DATABASE_URL_ADMIN");
    }
  });

  it("validates UUID flags and missing DB URLs cleanly", async () => {
    const capBadUuid = makeCaptureIo();
    expect(
      await runAdminCli(
        ["user", "list", "--tenant-id", "not-a-uuid"],
        { DATABASE_URL_SYSTEM: "postgres://u:p@localhost:5432/db" },
        capBadUuid.io,
      ),
    ).toBe(1);
    expect(capBadUuid.err.join("\n")).toContain("must be a valid UUID");

    const capNoDb = makeCaptureIo();
    expect(await runAdminCli(["tenant", "create", "--slug", "acme"], {}, capNoDb.io)).toBe(1);
    expect(capNoDb.err.join("\n")).toContain("requires DATABASE_URL_SYSTEM or DATABASE_URL_ADMIN");

    // DB_* fallback encodes URI-delimiter passwords safely
    const adminUrl = resolveAdminDatabaseUrl({
      DB_HOST: "postgres",
      DB_PORT: "5432",
      DB_NAME: "chronograph",
      DB_ADMIN_USER: "admin",
      DB_ADMIN_PASSWORD: "a/b?c#d@e",
    });
    expect(adminUrl).toBeDefined();
    expect(decodeURIComponent(new URL(adminUrl!).password)).toBe("a/b?c#d@e");

    const sysUrl = resolveSystemOrAdminDatabaseUrl({
      DB_HOST: "postgres",
      DB_NAME: "chronograph",
      DB_SYSTEM_PASSWORD: "s/y?s#pw",
    });
    expect(sysUrl).toBeDefined();
    expect(new URL(sysUrl!).username).toBe("chronograph_system");
    expect(decodeURIComponent(new URL(sysUrl!).password)).toBe("s/y?s#pw");
  });

  it("detects direct CLI invocation even when invoked through a symlink", () => {
    const dir = mkdtempSync(join(tmpdir(), "chg-admin-symlink-"));
    try {
      const target = join(dir, "admin.js");
      const other = join(dir, "other.js");
      const link = join(dir, "chronograph-admin");
      writeFileSync(target, "// target\n");
      writeFileSync(other, "// other\n");
      symlinkSync(target, link);

      const metaUrl = pathToFileURL(target).href;
      expect(isDirectEntrypoint(metaUrl, target)).toBe(true);
      expect(isDirectEntrypoint(metaUrl, link)).toBe(true);
      expect(isDirectEntrypoint(metaUrl, other)).toBe(false);
      expect(isDirectEntrypoint(metaUrl, undefined)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("emits structured JSON errors when --json is passed and validates unknown commands/subcommands", async () => {
    const capJsonErr = makeCaptureIo();
    expect(
      await runAdminCli(
        ["user", "list", "--tenant-id", "not-a-uuid", "--json"],
        { DATABASE_URL_SYSTEM: "postgres://u:p@localhost:5432/db" },
        capJsonErr.io,
      ),
    ).toBe(1);
    const errPayload = JSON.parse(capJsonErr.err.join("\n")) as { error: string };
    expect(errPayload.error).toContain("must be a valid UUID");

    const capUnknownSub = makeCaptureIo();
    expect(await runAdminCli(["tenant", "bogus"], {}, capUnknownSub.io)).toBe(1);
    expect(capUnknownSub.err.join("\n")).toContain("Unknown tenant subcommand: bogus");
    expect(capUnknownSub.err.join("\n")).toContain("create");

    const capUnknownCmd = makeCaptureIo();
    expect(await runAdminCli(["nope"], {}, capUnknownCmd.io)).toBe(1);
    expect(capUnknownCmd.err.join("\n")).toContain("Unknown command: nope");
  });

  it("reports ACTIVE, EXPIRED, and REVOKED credential statuses accurately", () => {
    const now = Date.parse("2030-06-01T00:00:00.000Z");
    expect(formatCredentialStatus({ revokedAt: null }, now)).toBe("ACTIVE");
    expect(formatCredentialStatus({ revokedAt: null, expiresAt: null }, now)).toBe("ACTIVE");
    expect(
      formatCredentialStatus({ revokedAt: null, expiresAt: "2030-06-01T00:00:01.000Z" }, now),
    ).toBe("ACTIVE");
    expect(
      formatCredentialStatus({ revokedAt: null, expiresAt: "2030-06-01T00:00:00.000Z" }, now),
    ).toBe("EXPIRED(2030-06-01T00:00:00.000Z)");
    expect(
      formatCredentialStatus({ revokedAt: null, expiresAt: "2030-05-31T23:59:59.000Z" }, now),
    ).toBe("EXPIRED(2030-05-31T23:59:59.000Z)");
    expect(
      formatCredentialStatus(
        {
          revokedAt: "2030-05-01T00:00:00.000Z",
          expiresAt: "2030-05-31T23:59:59.000Z",
        },
        now,
      ),
    ).toBe("REVOKED(2030-05-01T00:00:00.000Z)");
  });
});
