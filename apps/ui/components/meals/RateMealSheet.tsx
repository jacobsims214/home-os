"use client";

/**
 * "How was it?" — rate a planned meal, per person (#4568), and take a rating
 * back (#6041).
 *
 * The mockup's "Rate a meal" state (#106 v3), and the manager's roster rule:
 * one row per person, 1-5 plus an optional comment. Owners and family managers
 * rate for anyone because kids have no login; a family_member rates only as
 * their own person. The API enforces the rule (meals.Policy) — this sheet only
 * offers what the role can actually do, so nobody types four ratings and then
 * gets three 403s.
 *
 * The stars start at what is already recorded (`meal.feedback`, embedded in
 * every meal-plan row), so reopening the sheet shows who liked the meal rather
 * than four empty rows pretending nobody rated it, and a person with a rating
 * gets a Remove action (DELETE /meals/{id}/feedback/{personId}). Removing is
 * offered on the same permission as rating: a parent for anyone, a member for
 * themselves.
 *
 * Uses the recipe detail page's `useRateMeal` (PUT /meals/{id}/feedback/{personId}
 * upserts one row per person per meal), so there is one implementation of the
 * rating write, not two.
 */

import { useEffect, useMemo, useState } from "react";
import { ActionIcon, Button, Divider, Drawer, Group, Rating, Stack, Text, Textarea } from "@mantine/core";
import { notifications } from "@mantine/notifications";
import { IconTrash } from "@tabler/icons-react";
import { useDeleteFeedback, useRateMeal } from "@/lib/recipes/api";
import type { Meal, Person } from "@/lib/recipes/types";

export interface RateMealSheetProps {
  opened: boolean;
  onClose: () => void;
  meal: Meal | null;
  /** "Mon, November 16". */
  dayLabel: string;
  people: Person[];
  /** True for owner/family_manager: they may rate for kids. */
  canRateOthers: boolean;
  /** The signed-in person, when the role may only rate for themselves. */
  selfPersonId?: string | null;
}

export default function RateMealSheet({
  opened,
  onClose,
  meal,
  dayLabel,
  people,
  canRateOthers,
  selfPersonId,
}: RateMealSheetProps) {
  const rate = useRateMeal(meal?.id ?? "");
  const remove = useDeleteFeedback(meal?.id ?? "");
  const [values, setValues] = useState<Record<string, number>>({});
  const [comment, setComment] = useState("");
  // The person whose removal is in flight, so only that row spins.
  const [removing, setRemoving] = useState<string | null>(null);
  // People whose rating this sheet just removed. `meal` is a snapshot the page
  // took when the sheet opened (meals/page.tsx `setRateMeal({ meal: day.dinner })`),
  // so the refetch that follows a DELETE does not reach it. Without this set
  // the Remove button would come straight back on the next render.
  const [removedIds, setRemovedIds] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);

  // Who gets a row: everyone for a parent, only yourself for a family_member.
  const rows = canRateOthers ? people : people.filter((p) => p.id === selfPersonId);

  // What is already recorded on this meal, per person (one row per person per
  // meal is the API's contract, so the map is exact).
  const existing = useMemo(() => {
    const map = new Map<string, { rating?: number | null; comment?: string | null }>();
    for (const f of meal?.feedback ?? []) {
      if (f.person_id) map.set(f.person_id, f);
    }
    return map;
  }, [meal]);

  // The server's rows minus what this sheet removed, which is what the rows
  // render and what a save preserves.
  const recorded = useMemo(() => {
    const map = new Map(existing);
    for (const id of removedIds) map.delete(id);
    return map;
  }, [existing, removedIds]);

  // Seed the stars from the meal's feedback every time the sheet opens on a
  // meal: an empty grid when Sam already gave it 5 is the bug this fixes.
  useEffect(() => {
    if (!opened) return;
    const seeded: Record<string, number> = {};
    for (const [personId, f] of existing) {
      if (typeof f.rating === "number" && f.rating > 0) seeded[personId] = f.rating;
    }
    setValues(seeded);
    setComment("");
    setRemovedIds([]);
    setError(null);
    // `existing` is memoised on the meal, which is what changes between opens.
  }, [opened, existing]);

  const removeRating = async (personId: string, name: string) => {
    if (!meal) return;
    setRemoving(personId);
    setError(null);
    try {
      await remove.mutateAsync({ personId });
      setRemovedIds((prev) => (prev.includes(personId) ? prev : [...prev, personId]));
      setValues((prev) => {
        const next = { ...prev };
        delete next[personId];
        return next;
      });
      notifications.show({ message: `${name}'s rating removed.`, color: "teal" });
    } catch (err) {
      // 404 means another device already removed it — the row is gone either
      // way, so say so instead of an error nobody can act on.
      if ((err as { status?: number })?.status === 404) {
        setRemovedIds((prev) => (prev.includes(personId) ? prev : [...prev, personId]));
        setValues((prev) => {
          const next = { ...prev };
          delete next[personId];
          return next;
        });
        notifications.show({ message: `${name}'s rating was already removed.`, color: "gray" });
      } else {
        setError("Could not remove that rating. Try again in a moment.");
      }
    } finally {
      setRemoving(null);
    }
  };

  const submit = async () => {
    const entries = Object.entries(values).filter(([, v]) => v > 0);
    if (entries.length === 0) {
      // Someone who only took a rating back is done: the removal already hit the
      // server, so closing beats scolding them for not picking a new rating.
      if (removedIds.length > 0) {
        onClose();
        return;
      }
      setError("Pick a star rating for at least one person.");
      return;
    }
    try {
      for (const [personId, rating] of entries) {
        // PUT replaces the row, so an empty comment box would wipe a comment
        // saved earlier. Keep theirs when the box is untouched, and only send
        // the box when the user actually typed one.
        const kept = comment.trim() || recorded.get(personId)?.comment || undefined;
        await rate.mutateAsync({ personId, rating, comment: kept });
      }
      notifications.show({ message: "Ratings saved — thanks!", color: "teal" });
      setValues({});
      setComment("");
      onClose();
    } catch {
      setError("Could not save the ratings. Try again in a moment.");
    }
  };

  return (
    <Drawer
      opened={opened}
      onClose={() => {
        setError(null);
        onClose();
      }}
      position="bottom"
      size="auto"
      title="How was it?"
      radius="token-lg"
      data-rate-sheet
      styles={{
        title: { fontWeight: 600, fontSize: 17 },
        body: { paddingBottom: "calc(16px + env(safe-area-inset-bottom))" },
      }}
    >
      {/* The marker goes on the visible body; Drawer's root is a hidden wrapper. */}
      <Stack gap="sm" data-rate-body>
        <Text size="sm" style={{ color: "var(--ink-3)", marginTop: 0 }}>
          {dayLabel}: <b style={{ color: "var(--ink)" }}>{meal?.title ?? "dinner"}</b>. Ratings help the family&apos;s
          suggestions pick better dinners — one rating per person, kids included.
        </Text>

        {rows.map((p) => {
          const prev = recorded.get(p.id);
          const hasPrev = typeof prev?.rating === "number" && prev.rating > 0;
          return (
            <Group
              key={p.id}
              justify="space-between"
              wrap="nowrap"
              gap="sm"
              style={{ minHeight: 44 }}
              data-rate-row={p.id}
            >
              <div style={{ minWidth: 0 }}>
                <Text size="sm" fw={600} style={{ overflowWrap: "anywhere" }}>
                  {p.display_name}
                </Text>
                {!p.has_login && (
                  <Text size="xs" style={{ color: "var(--ink-3)" }}>
                    no login — rate for them
                  </Text>
                )}
                {hasPrev && (
                  <Text size="xs" style={{ color: "var(--ink-3)" }} data-rate-existing={p.id}>
                    rated {prev!.rating}
                    {prev!.comment ? ` · “${prev!.comment}”` : ""}
                  </Text>
                )}
              </div>
              {/*
                Each star is its own accessible control: Mantine renders one
                radio per star and labels it from getSymbolLabel, so "4 stars
                for Nora" is what a screen reader (and the e2e) actually finds.
                Passing one aria-label on <Rating> would name none of them.
              */}
              <Rating
                value={values[p.id] ?? 0}
                onChange={(v) => {
                  setError(null);
                  setValues((prevValues) => ({ ...prevValues, [p.id]: v }));
                }}
                size="lg"
                getSymbolLabel={(v) => `${v} ${v === 1 ? "star" : "stars"} for ${p.display_name}`}
                data-rate-person={p.id}
              />
              {/* Take a rating back (#6041). Only offered for a person who has
                  one, and on the same permission as rating them. */}
              {hasPrev && (
                <ActionIcon
                  variant="subtle"
                  color="red"
                  size="lg"
                  loading={removing === p.id}
                  onClick={() => removeRating(p.id, p.display_name)}
                  aria-label={`Remove ${p.display_name}'s rating`}
                  data-rate-remove={p.id}
                >
                  <IconTrash size={16} stroke={1.75} />
                </ActionIcon>
              )}
            </Group>
          );
        })}

        {!canRateOthers && (
          <Text size="xs" style={{ color: "var(--ink-3)" }}>
            You can rate as yourself; a parent can rate for everyone.
          </Text>
        )}

        <Textarea
          label="Comment (optional, applies to your rating)"
          description="Saving keeps a comment someone already left unless you type a new one."
          value={comment}
          onChange={(e) => setComment(e.currentTarget.value)}
          autosize
          minRows={2}
          placeholder="More peppers next time"
          className="max-md:[&_input]:text-base"
        />

        {error && (
          <Text size="sm" role="alert" style={{ color: "var(--danger)" }}>
            {error}
          </Text>
        )}

        <Divider />
        <Group justify="flex-end" gap={8}>
          <Button variant="default" onClick={onClose} className="max-md:min-h-11">
            Cancel
          </Button>
          <Button onClick={submit} loading={rate.isPending} disabled={!meal} className="max-md:min-h-11">
            Save ratings
          </Button>
        </Group>
      </Stack>
    </Drawer>
  );
}
