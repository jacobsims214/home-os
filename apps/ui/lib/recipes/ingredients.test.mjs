// Run: npm test (node --test strips the TypeScript types natively).
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  cleanIngredients,
  formatIngredient,
  formatQuantity,
  groupBySection,
  ingredientsToText,
  normUnit,
  parseAmount,
  parseIngredientLine,
  parseIngredientLines,
  parseSteps,
} from "./ingredients.ts";

test("parseAmount reads every form the MCP parser accepts", () => {
  assert.deepEqual(parseAmount("2"), { value: 2, ok: true });
  assert.deepEqual(parseAmount("1.5"), { value: 1.5, ok: true });
  assert.deepEqual(parseAmount("1/2"), { value: 0.5, ok: true });
  assert.deepEqual(parseAmount("1 1/2"), { value: 1.5, ok: true });
  assert.deepEqual(parseAmount("½"), { value: 0.5, ok: true });
  assert.deepEqual(parseAmount("1½"), { value: 1.5, ok: true });
  assert.deepEqual(parseAmount("  2  "), { value: 2, ok: true });
});

test("parseAmount refuses text, ranges and nonsense (the quantity stays a string)", () => {
  for (const bad of ["a pinch", "1-2", "", "lots", "1/0", "1 2", "-3"]) {
    assert.equal(parseAmount(bad).ok, false, bad);
  }
});

test("normUnit shortens known units and keeps unknown ones lower-cased", () => {
  assert.equal(normUnit("tablespoons"), "tbsp");
  assert.equal(normUnit("T"), "tbsp");
  assert.equal(normUnit("t"), "tsp");
  assert.equal(normUnit("Cups"), "cup");
  assert.equal(normUnit("lbs"), "lb");
  assert.equal(normUnit("cloves"), "clove");
  assert.equal(normUnit("handful"), "handful");
  assert.equal(normUnit("Smidgen"), "smidgen");
  assert.equal(normUnit("fl oz."), "fl oz");
});

test("parseIngredientLine splits the mockup's example: 2 cups flour, sifted", () => {
  assert.deepEqual(parseIngredientLine("2 cups flour, sifted"), {
    name: "flour",
    quantity: 2,
    unit: "cup",
    note: "sifted",
  });
});

test("parseIngredientLine handles fractions, two-word units, bullets and bare names", () => {
  assert.deepEqual(parseIngredientLine("1½ lb chicken thighs, sliced"), {
    name: "chicken thighs",
    quantity: 1.5,
    unit: "lb",
    note: "sliced",
  });
  assert.deepEqual(parseIngredientLine("2 fl oz vanilla"), { name: "vanilla", quantity: 2, unit: "fl oz", note: null });
  assert.deepEqual(parseIngredientLine("- 3 cloves garlic"), { name: "garlic", quantity: 3, unit: "clove", note: null });
  // No amount: the whole line is the name, exactly like parseLine.
  assert.deepEqual(parseIngredientLine("Salt and pepper to taste"), { name: "Salt and pepper to taste" });
  // A line with no amount has no quantity/unit/note keys at all.
  assert.equal("quantity" in parseIngredientLine("Salt and pepper to taste"), false);
  // "of" is dropped when a unit was found.
  assert.deepEqual(parseIngredientLine("2 cups of rice"), { name: "rice", quantity: 2, unit: "cup", note: null });
  // A bare number with no item keeps the text rather than becoming nameless.
  assert.deepEqual(parseIngredientLine("2"), { name: "2" });
});

test("parseIngredientLines drops blank lines and keeps order", () => {
  const rows = parseIngredientLines("1½ lb Italian sausage\n\n3 bell peppers, sliced\n  \n1 red onion, sliced\n");
  assert.deepEqual(rows.map((r) => r.name), ["Italian sausage", "bell peppers", "red onion"]);
  assert.equal(rows[0].quantity, 1.5);
  assert.equal(rows[1].note, "sliced");
});

test("parseSteps strips leading numbers and blank lines", () => {
  assert.deepEqual(
    parseSteps("1. Heat the oven to 425°F.\n2) Toss everything.\nStep 3: Roast 30 min.\n\n"),
    ["Heat the oven to 425°F.", "Toss everything.", "Roast 30 min."],
  );
});

test("formatQuantity renders fractions the way a recipe does", () => {
  assert.equal(formatQuantity(2), "2");
  assert.equal(formatQuantity(1.5), "1½");
  assert.equal(formatQuantity(0.5), "½");
  assert.equal(formatQuantity(0.25), "¼");
  assert.equal(formatQuantity(1.25), "1¼");
  assert.equal(formatQuantity(2.5), "2½");
  assert.equal(formatQuantity("a pinch"), "a pinch");
  assert.equal(formatQuantity(null), "");
  assert.equal(formatQuantity(undefined), "");
});

test("formatIngredient rebuilds a readable line and round-trips", () => {
  assert.equal(formatIngredient({ name: "flour", quantity: 2, unit: "cup", note: "sifted" }), "2 cup flour (sifted)");
  assert.equal(formatIngredient({ name: "salt" }), "salt");
  const rows = parseIngredientLines("2 cups flour, sifted\n3 cloves garlic");
  assert.equal(ingredientsToText(rows), "2 cup flour (sifted)\n3 clove garlic");
});

test("cleanIngredients drops half-typed rows and trims the rest", () => {
  const cleaned = cleanIngredients([
    { name: "  flour  ", quantity: 2, unit: " cup " },
    { name: "   ", quantity: 3 },
    { name: "salt", quantity: "a pinch" },
  ]);
  assert.deepEqual(cleaned, [
    { name: "flour", quantity: 2, unit: "cup" },
    { name: "salt", quantity: "a pinch" },
  ]);
});

test("groupBySection keeps first-seen order and puts Other last", () => {
  const groups = groupBySection([
    { name: "garlic", section: "Produce" },
    { name: "salt" },
    { name: "limes", section: "Produce" },
    { name: "chicken", section: "Meat" },
  ]);
  assert.deepEqual(groups.map((g) => g.section), ["Produce", "Meat", "Other"]);
  assert.deepEqual(groups[0].items.map((i) => i.name), ["garlic", "limes"]);
  assert.deepEqual(groups[2].items.map((i) => i.name), ["salt"]);
});

// ---------------------------------------------------------------------------
// The DB contract (#6039). `recipes.ingredients` is guarded by
// `recipe_ingredients_valid()` (packages/db/migrations/047_meals.up.sql), and a
// violation is a 500 from a CHECK constraint — the one failure the UI can
// actually cause. `ingredientsValid` below is a port of that SQL predicate,
// kept in sync with the migration by hand: change one, change the other.
//
// The editor cannot produce free text: rows are {quantity, unit, name} boxes,
// and the paste box parses through the same parser. Quantity may be a number, a
// non-empty string ("a pinch") or absent; unit/section a string or absent.
// ---------------------------------------------------------------------------
function ingredientsValid(p) {
  const jsonType = (v) =>
    v === null || v === undefined ? "null"
      : typeof v === "number" ? "number"
      : typeof v === "string" ? "string"
      : Array.isArray(v) ? "array"
      : typeof v === "boolean" ? "boolean"
      : "object";
  if (!Array.isArray(p)) return false;
  return !p.some(
    (e) =>
      jsonType(e) !== "object" ||
      jsonType(e.name) !== "string" ||
      String(e.name).trim() === "" ||
      !["number", "string", "null"].includes(jsonType(e.quantity)) ||
      !["string", "null"].includes(jsonType(e.unit)) ||
      !["string", "null"].includes(jsonType(e.section)),
  );
}

test("what the form saves passes recipe_ingredients_valid()", () => {
  const saved = cleanIngredients(
    parseIngredientLines("2 cups flour, sifted\n1½ lb Italian sausage\n3 bell peppers, sliced\na pinch salt"),
  );
  assert.equal(saved.length, 4);
  assert.equal(ingredientsValid(saved), true);
  assert.equal(ingredientsValid([]), true, "no ingredients is a valid empty array");
});

test("the ingredient JSONB survives the round trip through the form", () => {
  // Save: form rows -> the API payload.
  const saved = cleanIngredients(parseIngredientLines("2 cups flour\n1 red onion\n2 tbsp olive oil"));
  // Load: JSONB out of the API, into the form's own row state (RecipeForm.toRows
  // fills blanks with "" so every box is controlled).
  const loaded = JSON.parse(JSON.stringify(saved)).map((i) => ({
    name: i.name ?? "",
    quantity: i.quantity ?? "",
    unit: i.unit ?? "",
    section: i.section ?? "",
  }));
  // Edit something, re-save unchanged: PUT replaces, so this must come back equal.
  const resaved = cleanIngredients(loaded);
  assert.deepEqual(resaved, saved);
  assert.equal(ingredientsValid(resaved), true);
});

test("the editor cannot emit a free-text blob or a half-typed row", () => {
  // The whole column is never a string: the form always sends an array.
  assert.equal(ingredientsValid("2 cups flour"), false);
  // A row with no name is dropped, not sent — recipe_ingredients_valid()
  // rejects a blank name, and an empty quantity must not become "".
  assert.deepEqual(cleanIngredients([{ name: "  ", quantity: 2 }, { name: "salt" }]), [{ name: "salt" }]);
  // A quantity the parser couldn't number stays a string, which the DB allows.
  assert.equal(ingredientsValid(cleanIngredients([{ name: "salt", quantity: "a pinch" }])), true);
});
