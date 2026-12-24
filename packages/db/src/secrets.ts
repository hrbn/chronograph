import { randomBytes, scrypt, scryptSync, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";

const scryptAsync = promisify(scrypt);
const SCRYPT_SALT_BYTES = 16;
const SCRYPT_KEY_BYTES = 32;

/**
 * Single source of truth for Chronograph `scrypt$<salt_hex>$<derived_hex>` credential hashes
 * used by API keys, OAuth2 client_credentials, and worker clients.
 */
export async function hashClientSecret(secret: string): Promise<string> {
  const salt = randomBytes(SCRYPT_SALT_BYTES).toString("hex");
  const derived = (await scryptAsync(secret, salt, SCRYPT_KEY_BYTES)) as Buffer;
  return `scrypt$${salt}$${derived.toString("hex")}`;
}

/**
 * Synchronous variant for test fixtures and offline scripts where blocking the event loop is acceptable.
 * Runtime HTTP handlers should always use `hashClientSecret`.
 */
export function hashClientSecretSync(secret: string): string {
  const salt = randomBytes(SCRYPT_SALT_BYTES).toString("hex");
  const derived = scryptSync(secret, salt, SCRYPT_KEY_BYTES).toString("hex");
  return `scrypt$${salt}$${derived}`;
}

export async function verifyClientSecret(secret: string, storedHash: string): Promise<boolean> {
  const parts = storedHash.split("$");
  if (parts.length !== 3 || parts[0] !== "scrypt") {
    return false;
  }
  const salt = parts[1]!;
  const expectedHex = parts[2]!;
  if (!/^[0-9a-f]+$/i.test(expectedHex) || expectedHex.length % 2 !== 0) {
    return false;
  }
  const derived = (await scryptAsync(secret, salt, expectedHex.length / 2)) as Buffer;
  const expected = Buffer.from(expectedHex, "hex");
  return derived.length === expected.length && timingSafeEqual(derived, expected);
}
