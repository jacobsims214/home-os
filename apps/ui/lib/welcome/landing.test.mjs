// Run: npm test (node --test strips the TypeScript types natively).
import { test } from "node:test";
import assert from "node:assert/strict";
import { landingPath, mustOnboard, WELCOME_PATH, TODAY_PATH } from "./landing.ts";

const read = (families, over = {}) => ({ isLoading: false, isError: false, families, ...over });

test("a signed-in person with zero households is sent to /welcome (#6023)", () => {
  assert.equal(landingPath(read(0)), WELCOME_PATH);
  assert.equal(mustOnboard(read(0)), true);
});

test("someone with at least one household is sent to Today, unchanged", () => {
  for (const families of [1, 2, 7]) {
    assert.equal(landingPath(read(families)), TODAY_PATH);
    assert.equal(mustOnboard(read(families)), false);
  }
});

test("not knowing yet decides nothing: no destination and no onboarding (#5409)", () => {
  assert.equal(landingPath({ isLoading: true, isError: false, families: 0 }), null);
  assert.equal(landingPath({ isLoading: true, isError: false, families: null }), null);
  assert.equal(mustOnboard({ isLoading: true, isError: false, families: 0 }), false);
});

test("a failed household read never becomes /welcome or /login (#5409, #6023)", () => {
  // The API's 403 for an account with no membership, a 401/503 session race, or
  // an offline device all arrive here as isError. None of them proves the
  // person has no family, so all of them fail safe to Today -- never to
  // /welcome, and never to /login.
  for (const families of [null, 0, 2]) {
    const failed = read(families, { isError: true });
    assert.equal(landingPath(failed), TODAY_PATH, `failed read (families=${families})`);
    assert.equal(mustOnboard(failed), false, `failed read (families=${families})`);
  }
});

test("a payload that is not a list is unknown, not empty", () => {
  assert.equal(landingPath(read(null)), TODAY_PATH);
  assert.equal(mustOnboard(read(null)), false);
});

test("this module never reads the home-os-household cookie (#4574, #5307)", async () => {
  const { readFile } = await import("node:fs/promises");
  const src = await readFile(new URL("./landing.ts", import.meta.url), "utf8");
  assert.doesNotMatch(src, /household-cookie|cookies\(\)|document\.cookie/);
});
