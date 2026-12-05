"use client";

/**
 * Calendars, managed (#6058).
 *
 * The calendar page could SHOW the household's calendars (the filter, and the
 * kind under each name) but there was no way to make one, rename one, or
 * remove one: `calendars` had a list and a create route on the API and nothing
 * in the UI that called them. This sheet is that missing half.
 *
 * WHAT IT SAYS RATHER THAN HIDES:
 *
 *  1. BILLS AND MAINTENANCE ARE NOT YOURS TO RENAME. They are the mirror of
 *     Money's bills and Upkeep's maintenance tasks: their entries are those
 *     records, their name is the feature's, and their sync finds them by type.
 *     So the row says "Kept by Money" instead of offering a Rename button that
 *     would earn a 409, and the API still refuses it (the guard is on both
 *     sides — this is the explanation, not the enforcement).
 *  2. A REFUSAL IS AN EXPLANATION. If a rename or delete does come back 409
 *     (a stale page, a houseitter, a kind added later), the dialog prints the
 *     API's own sentence, which names where the thing IS changed. It never
 *     degrades to "That didn't save."
 *  3. DELETE SAYS WHAT IT TAKES WITH IT. calendar_objects is ON DELETE
 *     CASCADE (migration 013), so deleting a calendar deletes its events. The
 *     confirm names the calendar and says so, rather than asking "Are you
 *     sure?" about an unknown thing.
 *  4. NOTHING IS OFFERED THAT CANNOT WORK. Only a household role that may
 *     write calendars (the same WRITER_ROLES rule the events use) sees the
 *     controls; a housesitter reads the list and is told why.
 *
 * The kinds a person may create are the API's ValidCalendarType: family,
 * vehicles, properties, custom. Custom is the default because "a calendar of
 * my own" is the common want; the other three give an existing kind a second
 * name, which is what a person with two properties does per household.
 */
import { useEffect, useState, type ReactNode } from "react";
import { Button, Select, TextInput } from "@mantine/core";
import { notifications } from "@mantine/notifications";
import { IconPencil, IconPlus, IconTrash } from "@tabler/icons-react";
import ResponsiveModal, { ResponsiveModalActions } from "@/components/ui/ResponsiveModal";
import { apiErrorMessage, useCreateCalendar, useDeleteCalendar, useRenameCalendar } from "@/lib/calendar/api";
import { isSystemCalendar, systemCalendarReason, type CalendarRow } from "@/lib/calendar/model";

const ICON_STROKE = 1.75;

/** The kinds the create form offers, in the order a person thinks of them. */
const CREATE_KINDS: { value: string; label: string }[] = [
  { value: "custom", label: "Custom — a calendar of its own" },
  { value: "family", label: "Family — the family's own events" },
  { value: "properties", label: "Property — this house's dates" },
  { value: "vehicles", label: "Vehicles — car and bike dates" },
];

/**
 * The colour a new calendar gets, cycled through the palette the page already
 * draws with, so two custom calendars are told apart in the filter by colour
 * before anyone renames them.
 */
const NEW_COLORS = ["#6366f1", "#0ea5e9", "#10b981", "#f59e0b", "#ec4899", "#8b5cf6"];

export interface CalendarManagerProps {
  opened: boolean;
  onClose: () => void;
  calendars: readonly CalendarRow[];
  canWrite: boolean;
}

type Dialog =
  | { kind: "create" }
  | { kind: "rename"; calendar: CalendarRow }
  | { kind: "delete"; calendar: CalendarRow }
  | null;

export default function CalendarManager({ opened, onClose, calendars, canWrite }: CalendarManagerProps) {
  const [dialog, setDialog] = useState<Dialog>(null);

  // Closing the sheet closes whatever was open inside it: a confirm left
  // floating over the page behind is the classic half-closed modal.
  useEffect(() => {
    if (!opened) setDialog(null);
  }, [opened]);

  return (
    <>
      <ResponsiveModal opened={opened} onClose={onClose} title="Calendars" size="md" centered>
        <p className="mb-3 text-[13px] leading-relaxed text-ink-2">
          Every event lives on one of these. Bills and Maintenance are filled by Money and Upkeep; your own
          calendars are yours to rename or remove.
        </p>

        <ul className="flex flex-col divide-y divide-line" data-testid="calendar-manager-list">
          {calendars.map((c) => {
            const system = isSystemCalendar(c);
            const keeps = c.type === "bills" ? "Money" : c.type === "maintenance" ? "Upkeep" : null;
            return (
              <li key={c.id} className="flex min-h-14 items-center gap-3 py-2.5" data-testid="calendar-row">
                <span
                  className="h-3 w-3 flex-none rounded-[4px]"
                  style={{ background: c.color || "var(--accent)" }}
                  aria-hidden
                />
                <span className="min-w-0 flex-1">
                  <b className="block truncate text-sm font-medium text-ink">{c.name}</b>
                  <span className="block truncate text-[12px] text-ink-3">
                    {system ? `Kept by ${keeps}: rename it there` : kindLabel(c.type)}
                  </span>
                </span>
                {canWrite && !system && (
                  <span className="flex flex-none items-center gap-1">
                    <button
                      type="button"
                      onClick={() => setDialog({ kind: "rename", calendar: c })}
                      className="grid h-9 w-9 place-items-center rounded-token-sm text-ink-2 hover:bg-surface-2"
                      aria-label={`Rename ${c.name}`}
                      data-testid="calendar-row-rename"
                    >
                      <IconPencil size={17} stroke={ICON_STROKE} />
                    </button>
                    <button
                      type="button"
                      onClick={() => setDialog({ kind: "delete", calendar: c })}
                      className="grid h-9 w-9 place-items-center rounded-token-sm text-ink-2 hover:bg-surface-2 hover:text-danger"
                      aria-label={`Delete ${c.name}`}
                      data-testid="calendar-row-delete"
                    >
                      <IconTrash size={17} stroke={ICON_STROKE} />
                    </button>
                  </span>
                )}
              </li>
            );
          })}
        </ul>

        {!canWrite && (
          <p className="mt-3 rounded-token-sm bg-surface-2 px-3 py-2 text-[13px] text-ink-2" data-testid="calendar-manager-readonly">
            You can see the family&apos;s calendars here. Only a family member can add or rename one.
          </p>
        )}

        <div className="mt-4 flex justify-end gap-2">
          <Button variant="subtle" onClick={onClose}>
            Done
          </Button>
          {canWrite && (
            <Button
              leftSection={<IconPlus size={16} />}
              onClick={() => setDialog({ kind: "create" })}
              data-testid="calendar-manager-add"
            >
              New calendar
            </Button>
          )}
        </div>
      </ResponsiveModal>

      {dialog?.kind === "create" && (
        <CreateCalendarDialog
          onClose={() => setDialog(null)}
          existing={calendars}
          onCreated={(name) => {
            setDialog(null);
            notifications.show({ message: `${name} is ready. Everyone in the family sees it.`, color: "cyan" });
          }}
        />
      )}

      {dialog?.kind === "rename" && (
        <RenameCalendarDialog
          opened
          calendar={dialog.calendar}
          onClose={() => setDialog(null)}
          onRenamed={(name) => {
            setDialog(null);
            notifications.show({ message: `Renamed to ${name}.`, color: "cyan" });
          }}
        />
      )}

      {dialog?.kind === "delete" && (
        <DeleteCalendarDialog
          opened
          calendar={dialog.calendar}
          onClose={() => setDialog(null)}
          onDeleted={(name) => {
            setDialog(null);
            notifications.show({ message: `${name} and its events were removed.`, color: "cyan" });
          }}
        />
      )}
    </>
  );
}

/** One form's shared body: a name field, the API's answer, Save and Cancel. */
function CalendarForm({
  title,
  hint,
  initialName,
  saveLabel,
  saving,
  error,
  canSave,
  onClose,
  onSave,
  extra,
  testId,
}: {
  title: string;
  hint?: string;
  initialName: string;
  saveLabel: string;
  saving: boolean;
  error: string | null;
  canSave: boolean;
  onClose: () => void;
  onSave: (name: string) => void;
  extra?: ReactNode;
  testId: string;
}) {
  const [name, setName] = useState(initialName);
  const trimmed = name.trim();

  return (
    <ResponsiveModal opened onClose={onClose} title={title} size="sm" centered>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (trimmed && canSave) onSave(trimmed);
        }}
        data-testid={testId}
      >
        <label className="mb-1 block text-[13px] font-medium text-ink" htmlFor="calendar-name">
          Name
        </label>
        <TextInput
          id="calendar-name"
          value={name}
          onChange={(e) => setName(e.currentTarget.value)}
          placeholder="e.g. Cabin weekends"
          maxLength={255}
          autoFocus
          data-testid="calendar-name-input"
        />
        {hint && <p className="mt-1.5 text-[12px] text-ink-3">{hint}</p>}
        {extra}
        {error && (
          <p className="mt-3 rounded-token-sm bg-surface-2 px-3 py-2 text-[13px] text-danger" role="alert" data-testid="calendar-form-error">
            {error}
          </p>
        )}
        <ResponsiveModalActions>
          <Button variant="subtle" onClick={onClose} disabled={saving} type="button">
            Cancel
          </Button>
          <Button type="submit" loading={saving} disabled={!trimmed || !canSave} data-testid="calendar-form-save">
            {saveLabel}
          </Button>
        </ResponsiveModalActions>
      </form>
    </ResponsiveModal>
  );
}

function CreateCalendarDialog({
  onClose,
  existing,
  onCreated,
}: {
  onClose: () => void;
  existing: readonly CalendarRow[];
  onCreated: (name: string) => void;
}) {
  const create = useCreateCalendar();
  const [kind, setKind] = useState<string>("custom");
  const [error, setError] = useState<string | null>(null);

  return (
    <CalendarForm
      title="New calendar"
      initialName=""
      saveLabel="Create calendar"
      saving={create.isPending}
      error={error}
      canSave
      onClose={onClose}
      testId="calendar-create-form"
      hint="You can rename it later. Its colour is picked for you."
      extra={
        <>
          <label className="mb-1 mt-3 block text-[13px] font-medium text-ink" htmlFor="calendar-kind">
            Kind
          </label>
          <Select
            id="calendar-kind"
            value={kind}
            onChange={(value) => setKind(value ?? "custom")}
            data={CREATE_KINDS}
            allowDeselect={false}
            data-testid="calendar-kind-select"
          />
          <p className="mt-1.5 text-[12px] text-ink-3">
            Bills and Maintenance aren&apos;t offered: Home OS keeps them in step with Money and Upkeep.
          </p>
        </>
      }
      onSave={(name) => {
        setError(null);
        create.mutate(
          { name, type: kind, color: NEW_COLORS[existing.length % NEW_COLORS.length] },
          {
            onSuccess: (res) => onCreated(res?.data?.name ?? name),
            onError: (err) => setError(apiErrorMessage(err) ?? "That didn't create a calendar. Check your connection and try again."),
          },
        );
      }}
    />
  );
}

function RenameCalendarDialog({
  opened,
  calendar,
  onClose,
  onRenamed,
}: {
  opened: boolean;
  calendar: CalendarRow;
  onClose: () => void;
  onRenamed: (name: string) => void;
}) {
  const rename = useRenameCalendar();
  const [error, setError] = useState<string | null>(null);

  return (
    <CalendarForm
      title="Rename calendar"
      initialName={calendar.name}
      saveLabel="Save name"
      saving={rename.isPending}
      error={error}
      canSave
      onClose={onClose}
      testId="calendar-rename-form"
      hint={
        isSystemCalendar(calendar)
          ? systemCalendarReason(calendar.type)
          : "Phones that use this calendar (CalDAV) see the new name the next time they sync."
      }
      onSave={(name) => {
        setError(null);
        rename.mutate(
          { id: calendar.id, name },
          {
            onSuccess: (res) => onRenamed(res?.data?.name ?? name),
            onError: (err) =>
              setError(
                apiErrorMessage(err) ??
                  "That name didn't save. Nothing changed — check your connection and try again.",
              ),
          },
        );
      }}
    />
  );
}

function DeleteCalendarDialog({
  opened,
  calendar,
  onClose,
  onDeleted,
}: {
  opened: boolean;
  calendar: CalendarRow;
  onClose: () => void;
  onDeleted: (name: string) => void;
}) {
  const remove = useDeleteCalendar();
  const [error, setError] = useState<string | null>(null);

  return (
    <ResponsiveModal opened={opened} onClose={onClose} title={`Delete ${calendar.name}?`} size="sm" centered>
      <p className="text-[13px] leading-relaxed text-ink-2">
        The calendar and every event on it are removed for everyone in the family. This can&apos;t be undone.
      </p>
      <p className="mt-2 text-[13px] leading-relaxed text-ink-2">
        Only want it out of the way? Close this and uncheck it in the calendar filter instead — the events stay.
      </p>
      {isSystemCalendar(calendar) && (
        <p className="mt-3 rounded-token-sm bg-surface-2 px-3 py-2 text-[13px] text-ink-2">
          {systemCalendarReason(calendar.type)}
        </p>
      )}
      {error && (
        <p className="mt-3 rounded-token-sm bg-surface-2 px-3 py-2 text-[13px] text-danger" role="alert" data-testid="calendar-form-error">
          {error}
        </p>
      )}
      <ResponsiveModalActions>
        <Button variant="subtle" onClick={onClose} disabled={remove.isPending}>
          Cancel
        </Button>
        <Button
          color="red"
          loading={remove.isPending}
          onClick={() => {
            setError(null);
            remove.mutate(calendar.id, {
              onSuccess: () => onDeleted(calendar.name),
              onError: (err) =>
                setError(
                  apiErrorMessage(err) ?? "That didn't delete the calendar. Nothing changed — try again.",
                ),
            });
          }}
          data-testid="calendar-delete-confirm"
        >
          Delete calendar
        </Button>
      </ResponsiveModalActions>
    </ResponsiveModal>
  );
}

function kindLabel(type: string): string {
  switch (type) {
    case "family":
      return "The family's own events";
    case "properties":
      return "This property";
    case "vehicles":
      return "Vehicle dates";
    default:
      return "Your own calendar";
  }
}
