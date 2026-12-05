"use client";

/**
 * "Wednesday's meals" — set, change and clear ANY date+slot (#6040).
 *
 * WHY THIS EXISTS. The week view (`dashboard/meals/page.tsx`) plans dinners and
 * nothing else: its only two writes pass `slot: "dinner"` (page.tsx's
 * planRecipe/clearDinner), so breakfast, lunch and snack could be read (they
 * were counted in a "1 more meal" line) but never written. The API has accepted
 * all four the whole time — `validSlots` in apps/api/internal/meals/handler.go
 * accepts breakfast/lunch/dinner/snack on
 * `PUT|DELETE /api/v1/meal-plans/{date}/{slot}`. This sheet closes that gap: one
 * row per slot, each with the meal in it, and the two acts a person needs —
 * plan/change and clear.
 *
 * THE WRITE IS AN UPSERT ON THE SERVER, AND THAT IS WHY "CHANGE" IS SAFE.
 * `meal_plans` is `UNIQUE (household_id, date, slot)` and Repo.SetMeal is
 * `INSERT … ON CONFLICT (household_id, date, slot) DO UPDATE` (repo.go), so
 * setting a slot that already holds a meal REPLACES it in one statement and
 * keeps the ratings already on the slot — it never errors and never 409s. This
 * component relies on that: "Change" is the same `usePlanMeal` call as "Plan",
 * with no delete-then-insert and no error branch for "that slot is taken".
 *
 * A MEAL IS A RECIPE *OR* FREE TEXT. Title without recipe_id is legal in the
 * API (`mealRequest.input`) and is right for the meals a family actually eats
 * ("Leftovers", "Takeaway", "Grandma's"). Leaving the title blank on a slot
 * that already holds a recipe re-plans that recipe; clearing is its own button,
 * never a side effect of a blank title.
 *
 * Rating stays on the dinner row (`RateMealSheet`) — meal_feedback is its own
 * ticket, and a slot with no meal has nothing to rate.
 */

import { useEffect, useMemo, useState } from "react";
import {
  Badge,
  Button,
  Drawer,
  Group,
  Stack,
  Text,
  TextInput,
  UnstyledButton,
} from "@mantine/core";
import { notifications } from "@mantine/notifications";
import { IconPlus, IconTrash } from "@tabler/icons-react";
import { useClearMeal, usePlanMeal } from "@/lib/recipes/api";
import { SLOTS, slotLabel } from "@/lib/recipes/week";
import type { Meal, Recipe } from "@/lib/recipes/types";

const ICON_STROKE = 1.75;

export interface MealSlotSheetProps {
  opened: boolean;
  onClose: () => void;
  /** The day being edited, "YYYY-MM-DD", or null when the sheet is closed. */
  date: string | null;
  /** "Wed, November 18" for the heading. */
  dayLabel: string;
  /** Every meal already planned on that date, in any slot. */
  meals: readonly Meal[];
  /** The recipe box, for the "plan a recipe" list. */
  recipes: readonly Recipe[];
  recipesLoading?: boolean;
  /** False for a viewer/housesitter: the sheet is then read-only. */
  canWrite: boolean;
}

export default function MealSlotSheet({
  opened,
  onClose,
  date,
  dayLabel,
  meals,
  recipes,
  recipesLoading = false,
  canWrite,
}: MealSlotSheetProps) {
  const plan = usePlanMeal();
  const clear = useClearMeal();

  // Which slot has its picker open, and what was typed. Local, because the
  // write is a single PUT — there is no draft to lose and nothing to restore.
  const [editing, setEditing] = useState<Meal["slot"] | null>(null);
  const [title, setTitle] = useState("");
  const [busySlot, setBusySlot] = useState<Meal["slot"] | null>(null);

  // Reopening on another day must not inherit the previous day's picker.
  useEffect(() => {
    if (!opened) {
      setEditing(null);
      setTitle("");
      setBusySlot(null);
    }
  }, [opened]);

  const bySlot = useMemo(() => {
    const m = new Map<Meal["slot"], Meal>();
    for (const meal of meals) m.set(meal.slot, meal);
    return m;
  }, [meals]);

  const setMeal = async (
    slot: Meal["slot"],
    input: { recipeId?: string; title?: string },
  ) => {
    if (!date || !canWrite) return;
    setBusySlot(slot);
    try {
      await plan.mutateAsync({ date, slot, ...input });
      const had = bySlot.get(slot);
      notifications.show({
        message: `${slotLabel(slot)} ${had ? "changed" : "planned"} for ${dayLabel}.`,
        color: "teal",
      });
      setEditing(null);
      setTitle("");
    } catch {
      notifications.show({
        message: `Could not save ${slotLabel(slot).toLowerCase()}. Try again in a moment.`,
        color: "red",
      });
    } finally {
      setBusySlot(null);
    }
  };

  const clearSlot = async (slot: Meal["slot"]) => {
    if (!date || !canWrite) return;
    setBusySlot(slot);
    try {
      await clear.mutateAsync({ date, slot });
      notifications.show({ message: `${slotLabel(slot)} cleared for ${dayLabel}.`, color: "teal" });
      setEditing(null);
      setTitle("");
    } catch {
      notifications.show({
        message: `Could not clear ${slotLabel(slot).toLowerCase()}. Try again in a moment.`,
        color: "red",
      });
    } finally {
      setBusySlot(null);
    }
  };

  /** A free-text meal: the title alone. Blank means "unchanged", never a clear. */
  const saveText = async (slot: Meal["slot"], existing?: Meal) => {
    const t = title.trim();
    if (t) {
      await setMeal(slot, { title: t });
      return;
    }
    // Nothing typed: keep a recipe-planned meal as it is (re-planning the
    // recipe is a no-op upsert), and refuse to invent a title.
    if (existing?.recipe_id) {
      await setMeal(slot, { recipeId: existing.recipe_id });
      return;
    }
    notifications.show({
      message: "Type what's for that meal, or pick a recipe.",
      color: "red",
    });
  };

  return (
    <Drawer
      opened={opened}
      onClose={onClose}
      position="bottom"
      size="auto"
      title={dayLabel ? `Meals on ${dayLabel}` : "Meals"}
      radius="token-lg"
      data-meal-slot-sheet
      styles={{
        title: { fontWeight: 600, fontSize: 17 },
        body: { paddingBottom: "calc(16px + env(safe-area-inset-bottom))" },
      }}
    >
      {/*
        The marker goes on the visible body: Drawer's root is a hidden wrapper,
        so a test asking "is the sheet open" must look at the content that shows.
      */}
      <Stack gap="sm" data-meal-slot-body>
        {!canWrite && (
          <Text size="sm" style={{ color: "var(--ink-3)" }}>
            You can see the plan, but only the family can change it.
          </Text>
        )}

        {SLOTS.map((slot) => {
          const meal = bySlot.get(slot);
          const isEditing = editing === slot;
          const busy = busySlot === slot;
          return (
            <div
              key={slot}
              data-meal-slot={slot}
              data-meal-slot-meal={meal?.id}
              style={{
                border: "1px solid var(--line)",
                borderRadius: "var(--r-md)",
                background: meal ? "var(--surface-2)" : "var(--surface)",
                padding: "10px 12px",
              }}
            >
              <Group justify="space-between" wrap="nowrap" gap="sm" align="flex-start">
                <div style={{ minWidth: 0, flex: 1 }}>
                  <Text size="xs" fw={600} style={{ color: "var(--ink-3)", textTransform: "uppercase", letterSpacing: ".04em" }}>
                    {slotLabel(slot)}
                  </Text>
                  {meal ? (
                    <Text fw={600} size="sm" style={{ overflowWrap: "anywhere", lineHeight: 1.3 }} data-meal-slot-title>
                      {meal.title}
                    </Text>
                  ) : (
                    <Text size="sm" style={{ color: "var(--ink-3)" }}>
                      Nothing planned
                    </Text>
                  )}
                  {meal?.recipe_id ? (
                    <Badge size="sm" variant="light" color="gray" style={{ textTransform: "none" }}>
                      Recipe
                    </Badge>
                  ) : null}
                </div>

                {canWrite && (
                  <Group gap={4} wrap="nowrap">
                    <Button
                      variant="subtle"
                      size="compact-sm"
                      onClick={() => {
                        setEditing(isEditing ? null : slot);
                        setTitle("");
                      }}
                      className="max-md:min-h-11"
                      data-meal-slot-edit
                    >
                      {meal ? "Change" : "Plan"}
                    </Button>
                    {meal && (
                      <Button
                        variant="subtle"
                        size="compact-sm"
                        color="red"
                        onClick={() => clearSlot(slot)}
                        loading={busy}
                        leftSection={<IconTrash size={14} stroke={ICON_STROKE} />}
                        className="max-md:min-h-11"
                        aria-label={`Clear ${slotLabel(slot).toLowerCase()} on ${dayLabel}`}
                        data-meal-slot-clear
                      >
                        Clear
                      </Button>
                    )}
                  </Group>
                )}
              </Group>

              {isEditing && canWrite && (
                <Stack gap="xs" mt="xs" data-meal-slot-picker>
                  <Group gap="xs" wrap="nowrap" align="flex-end">
                    <TextInput
                      value={title}
                      onChange={(e) => setTitle(e.currentTarget.value)}
                      placeholder={`${slotLabel(slot)} — e.g. Leftovers, Takeaway`}
                      aria-label={`What's for ${slotLabel(slot).toLowerCase()} on ${dayLabel}`}
                      style={{ flex: 1, minWidth: 0 }}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") void saveText(slot, meal);
                      }}
                      data-meal-slot-text
                    />
                    <Button
                      onClick={() => void saveText(slot, meal)}
                      loading={busy}
                      className="max-md:min-h-11"
                      data-meal-slot-save
                    >
                      Save
                    </Button>
                  </Group>

                  {/* The recipe box, in a bounded scroll region: a family with
                      40 recipes must not push the other slots off-screen. */}
                  <div style={{ maxHeight: 200, overflowY: "auto", border: "1px solid var(--line)", borderRadius: "var(--r-md)" }}>
                    {recipesLoading ? (
                      <Text size="sm" p="xs" style={{ color: "var(--ink-3)" }}>
                        Loading recipes…
                      </Text>
                    ) : recipes.length === 0 ? (
                      <Text size="sm" p="xs" style={{ color: "var(--ink-3)" }}>
                        No recipes yet — type the meal above instead.
                      </Text>
                    ) : (
                      recipes.map((r, i) => (
                        <UnstyledButton
                          key={r.id}
                          onClick={() => void setMeal(slot, { recipeId: r.id })}
                          disabled={busy}
                          data-meal-slot-recipe={r.id}
                          style={{
                            display: "flex",
                            alignItems: "center",
                            gap: 8,
                            width: "100%",
                            minHeight: 44,
                            padding: "8px 10px",
                            textAlign: "left",
                            borderBottom: i === recipes.length - 1 ? "none" : "1px solid var(--line)",
                          }}
                        >
                          <IconPlus size={14} stroke={ICON_STROKE} style={{ flex: "none", color: "var(--ink-3)" }} aria-hidden />
                          <Text size="sm" style={{ overflowWrap: "anywhere", lineHeight: 1.3 }}>
                            {r.title}
                          </Text>
                        </UnstyledButton>
                      ))
                    )}
                  </div>
                </Stack>
              )}
            </div>
          );
        })}
      </Stack>
    </Drawer>
  );
}