"use client";

/**
 * A person's preferences (#6031): likes, dislikes, dietary needs and anything
 * else, each with an optional category and note — read, added, edited and
 * removed.
 *
 * WHAT EXISTED. The person page rendered the list read-only (grouped by kind,
 * `data-person-preferences`); nothing could be added, changed or removed, and
 * no UI called POST/PUT/DELETE /people/{id}/preferences at all.
 *
 * THE API (apps/api/internal/people/handler.go:66-69), which this follows
 * rather than reinvents:
 *  - `kind` is one of like | dislike | dietary | other (`validKinds`,
 *    handler.go:277). The picker offers exactly those four, so no other value
 *    can be sent.
 *  - `category` is optional and defaults to "general"; at most 50 characters.
 *    Left blank it is omitted from the body, so the API's default applies.
 *  - `value` is required; `notes` is optional and cleared when emptied.
 *  - A duplicate (same kind + category + value) answers 409, which is shown as
 *    "already has that" rather than a failure.
 *  - Writes go through `canEdit` (handler.go:311): managers for anyone, a
 *    family member for their own record, nobody else. The page hides the
 *    controls for a caller who would get a 403, using the same rule
 *    (lib/members/roles.ts `canEditPreferences`).
 *
 * EDITING IN PLACE. Each row carries its own edit and remove control, and one
 * dialog serves "Add" and "Edit" — the fields are identical, and a second
 * nearly-identical form is how the two drift apart.
 */

import { useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { ActionIcon, Button, Menu, Select, Stack, Textarea, Tooltip } from "@mantine/core";
import { notifications } from "@mantine/notifications";
import { IconDots, IconPencil, IconPlus, IconTrash } from "@tabler/icons-react";
import { ApiError, apiFetch } from "@/lib/api";
import { personKeys } from "@/lib/query-keys";
import { ResponsiveModal, ResponsiveModalActions, TextInput } from "@/components/ui";
import ConfirmDialog from "@/components/ui/ConfirmDialog";
import {
  blankPreference,
  preferenceBody,
  preferenceCategory,
  preferenceDraft,
  preferenceGroups,
  preferenceKindOptions,
  type PreferenceDraft,
  type PreferenceLike,
} from "@/components/person/person-facts";

const STROKE = 1.75;

/** The dialog's own state: which draft it is editing, and what is wrong. */
interface FormState {
  /** null = closed; "" = adding; an id = editing that row. */
  id: string | null;
  draft: PreferenceDraft;
  error: string | null;
}

const CLOSED: FormState = { id: null, draft: blankPreference(), error: null };

/**
 * The 409 from the API's unique index: the same kind, category and value is
 * already on this person. It is an answer, not a failure, so it is said in the
 * form rather than as a red toast.
 */
function writeErrorMessage(err: Error): string {
  if (err instanceof ApiError && err.status === 409) return "They already have that preference.";
  if (err instanceof ApiError && err.status === 403) return "You can't change this person's preferences.";
  return err instanceof Error ? err.message : "Couldn't save it. Try again.";
}

export default function PersonPreferences({
  personId,
  preferences,
  canEdit,
}: {
  personId: string;
  preferences: readonly PreferenceLike[];
  /** canEditPreferences() for this caller and this person. False = read only. */
  canEdit: boolean;
}) {
  const queryClient = useQueryClient();
  const [form, setForm] = useState<FormState>(CLOSED);
  const [removing, setRemoving] = useState<PreferenceLike | null>(null);

  const groups = preferenceGroups(preferences);

  /** Every write refreshes the person: GET /people/{id} embeds the list. */
  const afterWrite = () => {
    queryClient.invalidateQueries({ queryKey: personKeys.all });
    setForm(CLOSED);
  };

  const save = useMutation({
    mutationFn: ({ id, body }: { id: string; body: Record<string, unknown> }) =>
      apiFetch<{ data: PreferenceLike }>(
        id
          ? `/api/v1/people/${personId}/preferences/${id}`
          : `/api/v1/people/${personId}/preferences`,
        { method: id ? "PUT" : "POST", body },
      ),
    onSuccess: (_res, vars) => {
      notifications.show({ message: vars.id ? "Preference saved" : "Preference added", color: "teal" });
      afterWrite();
    },
    onError: (err: Error) => setForm((prev) => ({ ...prev, error: writeErrorMessage(err) })),
  });

  const remove = useMutation({
    mutationFn: (id: string) =>
      apiFetch<void>(`/api/v1/people/${personId}/preferences/${id}`, { method: "DELETE" }),
    onSuccess: () => {
      notifications.show({ message: "Preference removed", color: "teal" });
      setRemoving(null);
      queryClient.invalidateQueries({ queryKey: personKeys.all });
    },
    onError: (err: Error) => {
      setRemoving(null);
      notifications.show({
        title: "Couldn't remove it",
        message: writeErrorMessage(err),
        color: "red",
      });
    },
  });

  const openAdd = () => {
    save.reset();
    setForm({ id: "", draft: blankPreference(), error: null });
  };

  const openEdit = (pref: PreferenceLike) => {
    save.reset();
    setForm({ id: pref.id, draft: preferenceDraft(pref), error: null });
  };

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    const { body, error } = preferenceBody(form.draft);
    // A blank category is omitted, so the API's "general" default applies —
    // but an EDIT that omits it would clear the row's own category. Send the
    // edited row's stored category back when the field was left untouched.
    if (!error && form.id) {
      const original = preferences.find((p) => p.id === form.id);
      if (original && !(form.draft.category ?? "").trim()) body.category = original.category;
    }
    if (error) {
      setForm((prev) => ({ ...prev, error }));
      return;
    }
    setForm((prev) => ({ ...prev, error: null }));
    save.mutate({ id: form.id ?? "", body });
  };

  const kindOptions = preferenceKindOptions();
  const editing = form.id !== null;

  return (
    <div data-person-preferences-editor>
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-sm font-semibold text-ink-2">Preferences</h3>
        {canEdit && (
          <Button
            variant="subtle"
            size="compact-sm"
            onClick={openAdd}
            leftSection={<IconPlus size={16} stroke={STROKE} aria-hidden />}
          >
            Add
          </Button>
        )}
      </div>

      {groups.length > 0 ? (
        <dl className="m-0 mt-1 divide-y divide-line" data-person-preferences>
          {groups.map((group) => (
            <div
              key={group.kind}
              data-field={`preferences_${group.kind}`}
              className="flex flex-col gap-1 py-2.5 md:grid md:grid-cols-[minmax(7rem,1fr)_minmax(0,2fr)] md:items-baseline md:gap-x-6"
            >
              <dt className="text-sm font-medium text-ink-3">{group.label}</dt>
              <dd className="m-0 text-sm text-ink [overflow-wrap:anywhere]">
                <ul className="m-0 flex list-none flex-col gap-1 p-0">
                  {group.items.map((pref) => {
                    const category = preferenceCategory(pref.category);
                    return (
                      <li key={pref.id} className="flex items-start justify-between gap-2" data-preference={pref.id}>
                        <span className="min-w-0">
                          {pref.value}
                          {category && <span className="text-ink-3"> · {category}</span>}
                          {pref.notes && <span className="block text-sm text-ink-3">{pref.notes}</span>}
                        </span>
                        {canEdit && (
                          <>
                            {/* Two icon buttons on a tablet and up; a phone
                                keeps the same two in a menu, 44px targets. */}
                            <span className="hidden shrink-0 sm:flex sm:gap-0.5">
                              <Tooltip label={`Edit ${pref.value}`} withArrow>
                                <ActionIcon
                                  variant="subtle"
                                  color="gray"
                                  onClick={() => openEdit(pref)}
                                  aria-label={`Edit ${pref.value}`}
                                >
                                  <IconPencil size={16} stroke={STROKE} aria-hidden />
                                </ActionIcon>
                              </Tooltip>
                              <Tooltip label={`Remove ${pref.value}`} withArrow>
                                <ActionIcon
                                  variant="subtle"
                                  color="red"
                                  onClick={() => setRemoving(pref)}
                                  aria-label={`Remove ${pref.value}`}
                                >
                                  <IconTrash size={16} stroke={STROKE} aria-hidden />
                                </ActionIcon>
                              </Tooltip>
                            </span>
                            <Menu position="bottom-end" withinPortal>
                              <Menu.Target>
                                <ActionIcon
                                  variant="subtle"
                                  color="gray"
                                  className="shrink-0 sm:hidden"
                                  aria-label={`Actions for ${pref.value}`}
                                >
                                  <IconDots size={18} stroke={STROKE} aria-hidden />
                                </ActionIcon>
                              </Menu.Target>
                              <Menu.Dropdown>
                                <Menu.Item
                                  onClick={() => openEdit(pref)}
                                  className="min-h-11"
                                  leftSection={<IconPencil size={18} stroke={STROKE} aria-hidden />}
                                >
                                  Edit
                                </Menu.Item>
                                <Menu.Item
                                  onClick={() => setRemoving(pref)}
                                  className="min-h-11"
                                  style={{ color: "var(--danger)" }}
                                  leftSection={<IconTrash size={18} stroke={STROKE} aria-hidden />}
                                >
                                  Remove
                                </Menu.Item>
                              </Menu.Dropdown>
                            </Menu>
                          </>
                        )}
                      </li>
                    );
                  })}
                </ul>
              </dd>
            </div>
          ))}
        </dl>
      ) : (
        <p className="mt-1 text-sm text-ink-3" data-person-preferences-empty>
          Nothing yet.
          {canEdit ? " Add a like, a dislike or a dietary need — a cook reads this before planning a meal." : ""}
        </p>
      )}

      <ResponsiveModal
        opened={editing}
        onClose={() => {
          if (save.isPending) return;
          setForm(CLOSED);
        }}
        title={form.id ? "Edit preference" : "Add preference"}
        closeOnBack={!save.isPending}
      >
        <form onSubmit={submit} noValidate>
          <Stack gap="md">
            <Select
              label="Kind"
              data-autofocus
              required
              allowDeselect={false}
              data={kindOptions}
              value={form.draft.kind}
              onChange={(kind) =>
                setForm((prev) => ({ ...prev, draft: { ...prev.draft, kind: kind ?? "like" } }))
              }
            />
            <TextInput
              label="What it is"
              required
              placeholder="pizza, mushrooms, no pork, oat milk"
              value={form.draft.value}
              error={form.error ?? undefined}
              onChange={(e) => {
                const value = e.currentTarget.value;
                setForm((prev) => ({ ...prev, draft: { ...prev.draft, value }, error: null }));
              }}
            />
            <TextInput
              label="Category"
              placeholder="general"
              description="Optional. Groups it in the list — e.g. food, drink, texture."
              maxLength={50}
              value={form.draft.category}
              onChange={(e) => {
                const category = e.currentTarget.value;
                setForm((prev) => ({ ...prev, draft: { ...prev.draft, category } }));
              }}
            />
            <Textarea
              label="Notes"
              minRows={2}
              autosize
              placeholder="Only on Fridays. Ask before serving."
              value={form.draft.notes}
              onChange={(e) => {
                const notes = e.currentTarget.value;
                setForm((prev) => ({ ...prev, draft: { ...prev.draft, notes } }));
              }}
            />
          </Stack>
          <ResponsiveModalActions>
            <Button
              variant="default"
              type="button"
              onClick={() => setForm(CLOSED)}
              disabled={save.isPending}
            >
              Cancel
            </Button>
            <Button type="submit" loading={save.isPending}>
              {form.id ? "Save" : "Add"}
            </Button>
          </ResponsiveModalActions>
        </form>
      </ResponsiveModal>

      <ConfirmDialog
        open={removing !== null}
        onClose={() => {
          if (!remove.isPending) setRemoving(null);
        }}
        onConfirm={() => {
          if (removing) remove.mutate(removing.id);
        }}
        title="Remove preference"
        message={
          removing
            ? `Remove "${removing.value}" from their preferences? This only deletes this one entry.`
            : ""
        }
        confirmLabel="Remove"
        loading={remove.isPending}
      />
    </div>
  );
}