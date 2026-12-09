import test from "node:test";
import assert from "node:assert/strict";

process.env.APP_SECRET = "test-secret-with-more-than-thirty-two-characters";
const security = await import("../src/security.js");

test("generated access codes contain exactly eight digits", () => {
  for (let i = 0; i < 1000; i += 1) assert.match(security.generateEightDigitCode(), /^\d{8}$/);
});

test("password hashes verify and reject a wrong password", async () => {
  const hash = await security.hashPassword("correct-horse-battery");
  assert.equal(await security.verifyPassword("correct-horse-battery", hash), true);
  assert.equal(await security.verifyPassword("wrong-password", hash), false);
});

test("upload tokens are unguessable and digest deterministically", () => {
  const token = security.makeToken();
  assert.ok(token.length >= 40);
  assert.equal(security.tokenDigest(token), security.tokenDigest(token));
  assert.notEqual(security.tokenDigest(token), security.tokenDigest("different-token"));
});
