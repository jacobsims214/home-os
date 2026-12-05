/**
 * rotate — regenerating a credential's VALUE, the fourth secrets verb.
 *
 * Why a separate module: rotate is a decision, not a widget. It has to answer
 * three questions that a diff cannot show, and all three are security-relevant:
 *
 *  1. Which secret types have a value that CAN be rotated? A login's password
 *     and an API key's value can; a free-form note and a card number cannot
 *     (regenerating a card number is not "rotation", it is a different card).
 *  2. What is the new value, and is it strong? A rotation that produces a weak
 *     password is worse than no rotation button: it launders a weak secret
 *     through a workflow that looks like hygiene.
 *  3. What does the user get told they lost? Rotation overwrites the old value
 *     irrecoverably — there is no history, by design (a secret history would be
 *     a second copy of every password).
 *
 * The module is deliberately free of runtime imports so `rotate.test.mjs` can
 * import it directly under `node --test`. Encryption and the PATCH stay in
 * SecretEditor.tsx, which already holds the in-memory CryptoKey and the update
 * mutation: this module never sees a CryptoKey and never touches the network.
 *
 * Rotation does NOT change the vault key. That is a different, household-wide
 * operation ("rekey": new master password, every blob re-encrypted, new
 * key_version) and it is out of scope here — see architecture/secrets-management.md.
 */

import type { SecretType } from "@/lib/types/api";

/**
 * The value field a rotation replaces, per secret type. `null` means the type
 * has no rotatable value — the UI must not offer rotate for it.
 */
export function rotatableField(type: SecretType): "password" | "key_value" | null {
  switch (type) {
    case "login":
      return "password";
    case "api_key":
      return "key_value";
    // A note is prose the person wrote; a card is issued by a bank. Neither is
    // something this app can generate a replacement for.
    case "note":
    case "card":
      return null;
    default:
      return null;
  }
}

/** True when rotate may be offered for this type. */
export function canRotate(type: SecretType): boolean {
  return rotatableField(type) !== null;
}

/**
 * Character classes for a generated password. Ambiguous glyphs (0/O, 1/l/I)
 * are excluded: a credential the person has to retype from a screen is a
 * support ticket, and the entropy cost of dropping ~5 of 62 symbols is nil at
 * these lengths.
 */
const LOWER = "abcdefghijkmnopqrstuvwxyz";
const UPPER = "ABCDEFGHJKLMNPQRSTUVWXYZ";
const DIGITS = "23456789";
const SYMBOLS = "!@#$%^&*-_=+?";

/** Default length. 20 chars over this alphabet is ~118 bits. */
export const ROTATE_DEFAULT_LENGTH = 20;

/**
 * Uniform index in [0, max), rejection-sampled so a modulo bias cannot favour
 * the first characters of an alphabet. `rng` is injectable for tests.
 */
function uniform(max: number, rng: () => number): number {
  // Reject the tail that would skew the distribution: values >= limit are
  // discarded and redrawn.
  const limit = Math.floor(0x100000000 / max) * max;
  let v: number;
  do {
    v = Math.floor(rng() * 0x100000000);
  } while (v >= limit);
  return v % max;
}

/**
 * Generate a replacement password. Guarantees at least one character from each
 * class, so the result satisfies the "must contain upper, lower, digit, symbol"
 * rules most sites impose, then shuffles so the guaranteed characters are not
 * always in the same positions.
 *
 * @param length  Total length; clamped to the minimum needed for the guarantee
 *                (4) and capped at 128.
 * @param rng     Source of randomness in [0,1); defaults to Web Crypto. Tests
 *                pass a deterministic function.
 */
export function generatePassword(
  length: number = ROTATE_DEFAULT_LENGTH,
  rng: () => number = defaultRng,
): string {
  const n = Math.min(128, Math.max(4, Math.floor(length)));
  const pools = [LOWER, UPPER, DIGITS, SYMBOLS];
  const all = pools.join("");

  const chars: string[] = pools.map((pool) => pool[uniform(pool.length, rng)]);
  while (chars.length < n) {
    chars.push(all[uniform(all.length, rng)]);
  }
  // Fisher-Yates so the one-per-class characters are not always first.
  for (let i = chars.length - 1; i > 0; i--) {
    const j = uniform(i + 1, rng);
    [chars[i], chars[j]] = [chars[j], chars[i]];
  }
  return chars.join("");
}

function defaultRng(): number {
  const buf = new Uint32Array(1);
  globalThis.crypto.getRandomValues(buf);
  return buf[0] / 0x100000000;
}

/**
 * A strength read-out for the value in the field, so the person rotating sees
 * whether the replacement is actually better than what they had. Deliberately
 * coarse: length plus class coverage. It is guidance, not a gate — the app
 * never refuses to save a credential the person typed themselves.
 */
export function strengthOf(value: string): {
  score: 0 | 1 | 2 | 3 | 4;
  label: "Very weak" | "Weak" | "Fair" | "Strong" | "Very strong";
} {
  if (!value) return { score: 0, label: "Very weak" };
  let classes = 0;
  if (/[a-z]/.test(value)) classes++;
  if (/[A-Z]/.test(value)) classes++;
  if (/[0-9]/.test(value)) classes++;
  if (/[^A-Za-z0-9]/.test(value)) classes++;

  const score = Math.min(
    4,
    Math.max(0, (value.length >= 8 ? 1 : 0) + (value.length >= 12 ? 1 : 0) + (value.length >= 16 ? 1 : 0) + (classes >= 3 ? 1 : 0)),
  ) as 0 | 1 | 2 | 3 | 4;

  return {
    score,
    label: (["Very weak", "Weak", "Fair", "Strong", "Very strong"] as const)[score],
  };
}

/**
 * Apply a rotation to a form's fields: replace the type's value field with the
 * new value and leave every other field untouched. Returns a new object; the
 * caller's state is never mutated. Returns `fields` unchanged for a type with
 * no rotatable field, so a mis-wired caller cannot blank a card number.
 */
export function applyRotation<T extends Record<string, string>>(
  type: SecretType,
  fields: T,
  newValue: string,
): T {
  const field = rotatableField(type);
  if (!field) return fields;
  return { ...fields, [field]: newValue };
}

/**
 * The confirmation copy for the dialog that precedes a rotation. Rotation is
 * destructive and irreversible (no history is kept), so the person is told
 * what disappears and, when it applies, that agent access will be dropped.
 */
export function rotationWarning(
  type: SecretType,
  name: string,
  sharedWithAgents: boolean,
): string {
  const field = rotatableField(type);
  const what = field === "key_value" ? "API key" : "password";
  const label = name.trim() || "This credential";
  const base = `The current ${what} for ${label} will be replaced. This cannot be undone — Home OS keeps no history of previous values.`;
  return sharedWithAgents
    ? `${base} Saving also re-seals the copy agents can read (an owner or family manager must be the one to save).`
    : base;
}
