import { createHash, randomInt, scrypt as scryptCallback, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";

const scrypt = promisify(scryptCallback);

export async function hashPassword(password) {
  const salt = createHash("sha256").update(cryptoRandom()).digest("hex").slice(0, 32);
  const derived = await scrypt(String(password), salt, 64);
  return `scrypt:${salt}:${Buffer.from(derived).toString("hex")}`;
}

export async function verifyPassword(password, stored) {
  const [scheme, salt, hash] = String(stored).split(":");
  if (scheme !== "scrypt" || !salt || !hash) return false;
  const derived = Buffer.from(await scrypt(String(password), salt, 64));
  const expected = Buffer.from(hash, "hex");
  return expected.length === derived.length && timingSafeEqual(expected, derived);
}

function cryptoRandom() {
  return `${Date.now()}-${randomInt(0, 2 ** 31)}-${randomInt(0, 2 ** 31)}`;
}

export function generateEightDigitCode() {
  return String(randomInt(10_000_000, 100_000_000));
}
