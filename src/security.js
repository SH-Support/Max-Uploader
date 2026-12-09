import { createHmac, randomBytes, randomInt, scrypt as scryptCallback, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";

const scrypt = promisify(scryptCallback);
const pepper = process.env.APP_SECRET;
if (!pepper || pepper.length < 32) throw new Error("APP_SECRET must contain at least 32 characters");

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
  return String(randomInt(10000000, 100000000));
}

export function generateFilePassword() {
  return randomBytes(12).toString("base64url");
}

export function makeToken() {
  return randomBytes(32).toString("base64url");
}

export function tokenDigest(token) {
  return createHmac("sha256", pepper).update(String(token)).digest("hex");
}

export function safeEqual(a, b) {
  const left = Buffer.from(String(a));
  const right = Buffer.from(String(b));
  return left.length === right.length && timingSafeEqual(left, right);
}
