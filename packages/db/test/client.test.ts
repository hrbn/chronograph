import { describe, expect, it } from "vitest";
import { buildPostgresUrl, resolvePostgresUrlFromEnv } from "../src/client.js";

describe("@hrbn/chronograph-db PostgreSQL URL builders", () => {
  it("percent-encodes credentials and database names and brackets IPv6 hosts", () => {
    const rawPassword = "p@ss/w?rd#1:2%3&4";
    const ipv4Url = buildPostgresUrl({
      host: "postgres",
      port: "5433",
      database: "my/db",
      user: "chronograph_api",
      password: rawPassword,
    });
    const parsed = new URL(ipv4Url);
    expect(parsed.hostname).toBe("postgres");
    expect(parsed.port).toBe("5433");
    expect(decodeURIComponent(parsed.password)).toBe(rawPassword);
    expect(decodeURIComponent(parsed.pathname.slice(1))).toBe("my/db");

    expect(
      buildPostgresUrl({
        host: "::1",
        database: "db",
        user: "u",
        password: "p/w?a#b",
      }),
    ).toBe("postgres://u:p%2Fw%3Fa%23b@[::1]:5432/db");
  });

  it("prefers direct DATABASE_URL_* over DB_* env vars and returns undefined when incomplete", () => {
    expect(
      resolvePostgresUrlFromEnv(
        {
          DATABASE_URL_API: "postgres://direct:pw@db:5432/app",
          DB_HOST: "ignored",
          DB_NAME: "ignored",
          DB_API_PASSWORD: "ignored",
        },
        { urlKey: "DATABASE_URL_API", userKey: "DB_API_USER", defaultUser: "chronograph_api", passwordKey: "DB_API_PASSWORD" },
      ),
    ).toBe("postgres://direct:pw@db:5432/app");

    const fromParts = resolvePostgresUrlFromEnv(
      {
        DB_HOST: "postgres",
        DB_NAME: "chronograph",
        DB_API_PASSWORD: "a/b?c#d",
      },
      { urlKey: "DATABASE_URL_API", userKey: "DB_API_USER", defaultUser: "chronograph_api", passwordKey: "DB_API_PASSWORD" },
    );
    expect(fromParts).toBe("postgres://chronograph_api:a%2Fb%3Fc%23d@postgres:5432/chronograph");

    expect(
      resolvePostgresUrlFromEnv(
        { DB_HOST: "postgres", DB_NAME: "chronograph" },
        { urlKey: "DATABASE_URL_ADMIN", userKey: "DB_ADMIN_USER", passwordKey: "DB_ADMIN_PASSWORD" },
      ),
    ).toBeUndefined();
  });
});
