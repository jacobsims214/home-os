// Run: npm test (node --test strips the TypeScript types natively).
//
// The secrets "rotate" verb (ticket #6046). The point of these tests is the
// three facts a diff cannot show: rotate is offered only where a value can
// actually be regenerated, a generated value always satisfies the password
// rules real sites impose, and rotation leaves every other field alone.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  ROTATE_DEFAULT_LENGTH,
  applyRotation,
  canRotate,
  generatePassword,
  rotatableField,
  rotationWarning,
  strengthOf,
} from "./rotate.ts";

// ── Determinism ───────────────────────────────────────────────
// mulberry32: a small seeded PRNG so the generator tests are reproducible.
function seeded(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 0x100000000;
  };
}

test("a login rotates its password and an api_key its key value", () => {
  assert.equal(rotatableField("login"), "password");
  assert.equal(rotatableField("api_key"), "key_value");
  assert.ok(canRotate("login"));
  assert.ok(canRotate("api_key"));
});

test("a note and a card have no rotatable value, so rotate is never offered", () => {
  // A note is prose the person wrote; a card number is issued by a bank.
  // Offering rotate there would replace the value with something meaningless.
  assert.equal(rotatableField("note"), null);
  assert.equal(rotatableField("card"), null);
  assert.equal(canRotate("note"), false);
  assert.equal(canRotate("card"), false);
});

test("a generated password always has one character of every class", () => {
  // Real sites reject a password without a digit or a symbol, so a rotation
  // that produced one would look like hygiene and behave like a bug.
  for (let i = 0; i < 200; i++) {
    const pw = generatePassword(20, seeded(i));
    assert.match(pw, /[a-z]/, `no lowercase in ${pw}`);
    assert.match(pw, /[A-Z]/, `no uppercase in ${pw}`);
    assert.match(pw, /[0-9]/, `no digit in ${pw}`);
    assert.match(pw, /[^A-Za-z0-9]/, `no symbol in ${pw}`);
    assert.ok(!/\s/.test(pw), `whitespace in ${pw}`);
  }
});

test("the requested length is respected and clamped", () => {
  assert.equal(generatePassword(32, seeded(7)).length, 32);
  assert.equal(generatePassword(ROTATE_DEFAULT_LENGTH, seeded(7)).length, ROTATE_DEFAULT_LENGTH);
  // Below the 4 classes the guarantee needs, it clamps rather than breaks it.
  assert.equal(generatePassword(1, seeded(7)).length, 4);
  assert.equal(generatePassword(9999, seeded(7)).length, 128);
});

test("ambiguous glyphs never appear, because a person retypes these", () => {
  for (let i = 0; i < 200; i++) {
    const pw = generatePassword(64, seeded(i));
    assert.doesNotMatch(pw, /[0O1lI]/, `ambiguous glyph in ${pw}`);
  }
});

test("two rotations differ, even at the same length", () => {
  // A rotation that could repeat the previous value would silently do nothing.
  const seen = new Set();
  for (let i = 0; i < 100; i++) seen.add(generatePassword(20, seeded(i)));
  assert.equal(seen.size, 100);
});

test("generation is uniform enough not to favour the alphabet's head", () => {
  // A modulo-biased generator would over-represent the first letters. Sample
  // the first character of many passwords and check no letter dominates.
  const counts = new Map();
  const n = 3000;
  for (let i = 0; i < n; i++) {
    // Use a long password and take the LAST character position after shuffle
    // so the guaranteed one-per-class prefix cannot skew the sample.
    const c = generatePassword(20, seeded(i))[19];
    counts.set(c, (counts.get(c) ?? 0) + 1);
  }
  const observed = counts.get("a") ?? 0;
  // With 66 possible glyphs the expected count is ~45; a biased generator
  // would push one glyph far past 150.
  assert.ok(observed < 150, `suspiciously many "a"s: ${observed}/${n}`);
  assert.ok(counts.size > 40, `too few distinct glyphs: ${counts.size}`);
});

test("rotation replaces only the value field", () => {
  const fields = {
    name: "GitHub",
    username: "dana",
    password: "old-password",
    url: "https://github.com",
    content: "",
    key_name: "",
    key_value: "",
    cardholder: "",
    number: "4111111111111111",
    expiry: "12/29",
    cvv: "123",
  };
  const next = applyRotation("login", fields, "new-password");
  assert.equal(next.password, "new-password");
  assert.deepEqual(
    { ...next, password: "old-password" },
    fields,
    "rotation touched a field other than the password",
  );
  // The input object is not mutated.
  assert.equal(fields.password, "old-password");

  const keyed = applyRotation("api_key", fields, "sk-new");
  assert.equal(keyed.key_value, "sk-new");
  assert.equal(keyed.password, "old-password");
});

test("rotation refuses to write into a type with no rotatable field", () => {
  const card = { name: "Visa", cardholder: "Dana", number: "4111111111111111", cvv: "123" };
  const next = applyRotation("card", card, "would-blank-the-number");
  assert.deepEqual(next, card);
});

test("strength reads length and class coverage", () => {
  assert.equal(strengthOf("").label, "Very weak");
  // Pinned tiers: <8 chars scores 0 whatever the classes, then +1 for each of
  // 8/12/16 chars and +1 for >=3 classes.
  assert.equal(strengthOf("hunter2").label, "Very weak"); // 0
  assert.equal(strengthOf("hunter22").label, "Weak"); // 1: 8 chars only
  assert.equal(strengthOf("correcthorse").label, "Fair"); // 1: 12 chars only
  assert.equal(strengthOf("CorrectHorse1").label, "Strong");
  assert.equal(strengthOf("Aaaa1111!!!!aaaa").label, "Very strong");
  const generated = generatePassword(24, seeded(3));
  assert.equal(strengthOf(generated).label, "Very strong");
  // Guidance only, never a gate: a strong-looking score does not imply a
  // generated value, and a weak one is still saveable.
  assert.ok(strengthOf("aaaa").score < strengthOf("Aaaa1111!!!!aaaa").score);
});

test("the warning names the value, the loss, and the agent consequence", () => {
  const plain = rotationWarning("login", "Bank", false);
  assert.match(plain, /password/);
  assert.match(plain, /Bank/);
  assert.match(plain, /cannot be undone/);
  assert.doesNotMatch(plain, /agents/);

  const keyed = rotationWarning("api_key", "Stripe", false);
  assert.match(keyed, /API key/);

  // Shared: the person must know saving also re-seals the agent copy.
  const shared = rotationWarning("login", "Bank", true);
  assert.match(shared, /agents/);

  // An unnamed credential still reads as a sentence.
  assert.match(rotationWarning("login", "   ", false), /This credential/);
});
