import { createHash, randomBytes, randomInt, scrypt as scryptCallback, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";

const scrypt = promisify(scryptCallback);
const pepper = process.env.APP_SECRET;
if (!pepper) throw new Error("APP_SECRET is required");

export async function hashPassword(password) {
  const salt = randomBytes(16).toString("hex");
  const derived = await scrypt(`${pepper}:${String(password)}`, salt, 64);
  return `scrypt:${salt}:${Buffer.from(derived).toString("hex")}`;
}

export async function verifyPassword(password, stored) {
  const [scheme, salt, hash] = String(stored).split(":");
  if (scheme !== "scrypt" || !salt || !hash) return false;
  const derived = Buffer.from(await scrypt(`${pepper}:${String(password)}`, salt, 64));
  const expected = Buffer.from(hash, "hex");
  return expected.length === derived.length && timingSafeEqual(expected, derived);
}

export function generateEightDigitCode() {
  return String(randomInt(10_000_000, 100_000_000));
}

export function generateFilePassword() {
  return String(randomInt(100_000, 1_000_000));
}
