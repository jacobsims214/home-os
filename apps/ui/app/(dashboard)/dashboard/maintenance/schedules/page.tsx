"use client";

/**
 * Recurring upkeep (#6036) — the schedules screen.
 *
 * WHY THIS PAGE EXISTS
 * A household's upkeep is mostly recurring: the HVAC filter, the boiler service,
 * the gutters. The API has listed and created `maintenance_schedules` since
 * migration 008, but nothing in the app ever showed one:
 * `dashboard/maintenance` is the task board and nothing under `dashboard/` was
 * named schedule, so a family could neither see what repeats nor change how
 * often. Nobody could say "this repeats every 6 months, and the last one was
 * attached to the wrong furnace".
 *
 * WHAT IT DOES
 *  - LISTS every schedule the family has: its cadence in words ("Every 3
 *    months"), the thing it is about ("Furnace — Basement"), and its next due
 *    date, or "Nothing scheduled" when the cadence has no open task.
 *  - EDITS one in place: cadence (presets, or the raw RRULE for anything else),
 *    the next due date, and the subject — the asset, vehicle or property it is
 *    about. Viewers see everything and change nothing (the lock banner, the
 *    same rule as the board).
 *  - CREATES A TASK FROM a schedule: "do the next one now", which is also how a
 *    schedule that has never run gets its first task.
 *
 * WHERE "NEXT DUE" LIVES
 * `maintenance_schedules` stores an rrule and no date. The date a family sees
 * is the schedule's earliest open task, and the API returns it as `next_due`.
 * Editing it writes that task, or makes the first one when the schedule has
 * none open — so the field always means something a person can act on, and the
 * cadence itself is never forked (apps/mcp nextDue() advances it on completion).
 *
 * ROLES (roles.go ResMaintenance, mirrored by lib/resource-access): read is
 * family, viewer and vendor; writing a schedule is family only (ActWrite).
 * A housesitter does not get here — lib/resource-access says so before any
 * request is made.
 */

import { useMemo, useState } from "react";
import Link from "next/link";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Badge,
  Button,
  Card,
  Group,
  Skeleton,
  Stack,
  Text,
  Textarea,
  Title,
} from "@mantine/core";
import { notifications } from "@mantine/notifications";
import {
  IconArrowLeft,
  IconBox,
  IconCar,
  IconCheck,
  IconHome,
  IconLock,
  IconRepeat,
  IconTool,
} from "@tabler/icons-react";
import { apiFetch } from "@/lib/api";
import { assetKeys, maintenanceKeys, propertyKeys, vehicleKeys } from "@/lib/query-keys";
import { canSeeEntity, roleKnown } from "@/lib/resource-access";
import { useNavRole } from "@/components/shared/use-nav-role";
import { Select, TextInput } from "@/components/ui";
import {
  CADENCE_PRESETS,
  describeCadence,
  dayValue,
  nextDueLabel,
  repeatsAutomatically,
  type MaintenanceSchedule,
} from "@/lib/maintenance/schedules";
import type { MaintenanceTask } from "@/components/maintenance/types";

const ICON_STROKE = 1.75;
const FAMILY = ["owner", "family_manager", "family_member"];

// ── data ────────────────────────────────────────────────────

async function fetchSchedules(): Promise<MaintenanceSchedule[]> {
  const res = await apiFetch<{ data: MaintenanceSchedule[] }>("/api/v1/maintenance/schedules");
  return res.data;
}

interface SchedulePatch {
  name?: string;
  description?: string;
  rrule?: string;
  due_date?: string;
  asset_id?: string | null;
  vehicle_id?: string | null;
  property_id?: string | null;
  /** "The family's, not a thing": the pointer fields cannot express a clear. */
  clear_subject?: boolean;
}

async function patchSchedule(id: string, body: SchedulePatch): Promise<MaintenanceSchedule> {
  const res = await apiFetch<{ data: MaintenanceSchedule }>(`/api/v1/maintenance/schedules/${id}`, {
    method: "PATCH",
    body,
  });
  return res.data;
}

async function createTaskFromSchedule(id: string, dueDate?: string): Promise<MaintenanceTask> {
  const res = await apiFetch<{ data: MaintenanceTask }>(`/api/v1/maintenance/schedules/${id}/tasks`, {
    method: "POST",
    body: dueDate ? { due_date: dueDate } : {},
  });
  return res.data;
}

interface Named {
  id: string;
  name: string;
}

function useNames(enabled: boolean) {
  const properties = useQuery({
    queryKey: propertyKeys.lists(),
    queryFn: () => apiFetch<{ data: Named[] }>("/api/v1/properties"),
    enabled,
    retry: false,
    staleTime: 5 * 60_000,
  });
  const assets = useQuery({
    queryKey: assetKeys.lists(),
    queryFn: () => apiFetch<{ data: Array<Named & { property_id?: string | null }> }>("/api/v1/assets"),
    enabled,
    retry: false,
    staleTime: 5 * 60_000,
  });
  const vehicles = useQuery({
    queryKey: vehicleKeys.lists(),
    queryFn: () =>
      apiFetch<{ data: Array<{ id: string; year: number | null; make: string | null; model: string | null }> }>(
        "/api/v1/vehicles",
      ),
    enabled,
    retry: false,
    staleTime: 5 * 60_000,
  });

  return useMemo(() => {
    const propertiesMap = new Map((properties.data?.data ?? []).map((p) => [p.id, p.name]));
    const assetsList = assets.data?.data ?? [];
    const assetsMap = new Map(assetsList.map((a) => [a.id, a]));
    const vehiclesList = vehicles.data?.data ?? [];
    const vehiclesMap = new Map(
      vehiclesList.map((v) => [v.id, [v.year, v.make, v.model].filter(Boolean).join(" ") || "Vehicle"]),
    );
    return { propertiesMap, assetsList, assetsMap, vehiclesList, vehiclesMap };
  }, [properties.data, assets.data, vehicles.data]);
}

type Names = ReturnType<typeof useNames>;

/** The one thing a schedule is about, in the order the API's subject rule allows. */
function subjectLabel(s: MaintenanceSchedule, names: Names): { icon: "asset" | "vehicle" | "property" | "none"; label: string } {
  if (s.vehicle_id) {
    return { icon: "vehicle", label: names.vehiclesMap.get(s.vehicle_id) ?? "Vehicle" };
  }
  if (s.asset_id) {
    const asset = names.assetsMap.get(s.asset_id);
    const house = asset?.property_id ? names.propertiesMap.get(asset.property_id) : undefined;
    if (asset) return { icon: "asset", label: house ? `${asset.name} — ${house}` : asset.name };
    return { icon: "asset", label: "That thing" };
  }
  if (s.property_id) {
    return { icon: "property", label: names.propertiesMap.get(s.property_id) ?? "The house" };
  }
  return { icon: "none", label: "The family's, not a thing" };
}

const SUBJECT_ICON = { asset: IconBox, vehicle: IconCar, property: IconHome, none: IconTool };

// ── the row, and its editor ─────────────────────────────────

interface RowProps {
  schedule: MaintenanceSchedule;
  names: Names;
  canEdit: boolean;
}

function ScheduleRow({ schedule, names, canEdit }: RowProps) {
  const [editing, setEditing] = useState(false);
  const subject = subjectLabel(schedule, names);
  const SubjectIcon = SUBJECT_ICON[subject.icon];

  return (
    <Card padding="md" radius="md" withBorder data-testid="schedule-row">
      <Group justify="space-between" align="flex-start" wrap="nowrap" gap="sm">
        <div className="min-w-0">
          <Text fw={600} className="truncate">
            {schedule.name}
          </Text>
          <Group gap={6} mt={4} wrap="wrap">
            <Badge
              variant="light"
              size="sm"
              leftSection={<IconRepeat size={12} stroke={ICON_STROKE} aria-hidden />}
              data-testid="schedule-cadence"
            >
              {describeCadence(schedule.rrule)}
            </Badge>
          </Group>
          <span className="mt-1 flex items-center gap-1.5 text-xs text-ink-3" data-testid="schedule-subject">
            <SubjectIcon size={13} stroke={ICON_STROKE} aria-hidden />
            {subject.label}
          </span>
        </div>
        <div className="text-right shrink-0">
          <Text size="xs" c="dimmed">
            Next due
          </Text>
          <Text size="sm" fw={600} data-testid="schedule-next-due">
            {nextDueLabel(schedule)}
          </Text>
        </div>
      </Group>

      {editing ? (
        <ScheduleEditor schedule={schedule} names={names} onDone={() => setEditing(false)} />
      ) : (
        <Group gap="xs" mt="md">
          {canEdit && (
            <Button
              size="sm"
              variant="light"
              onClick={() => setEditing(true)}
              data-testid="schedule-edit"
            >
              Edit
            </Button>
          )}
          {canEdit && <CreateTaskButton schedule={schedule} />}
        </Group>
      )}
    </Card>
  );
}

function CreateTaskButton({ schedule }: { schedule: MaintenanceSchedule }) {
  const qc = useQueryClient();
  const m = useMutation({
    mutationFn: () => createTaskFromSchedule(schedule.id),
    onSuccess: (task) => {
      notifications.show({
        message: task.due_date
          ? `"${task.name}" added, due ${dayValue(task.due_date)}`
          : `"${task.name}" added to the board`,
        color: "green",
        icon: <IconCheck size={16} stroke={ICON_STROKE} />,
      });
      qc.invalidateQueries({ queryKey: maintenanceKeys.all });
    },
    onError: (err) => {
      notifications.show({
        message: err instanceof Error ? err.message : "That didn't save",
        color: "red",
      });
    },
  });

  return (
    <Button
      size="sm"
      variant="subtle"
      loading={m.isPending}
      onClick={() => m.mutate()}
      data-testid="schedule-create-task"
    >
      Do the next one
    </Button>
  );
}

interface EditorProps {
  schedule: MaintenanceSchedule;
  names: Names;
  onDone: () => void;
}

/** The edit form: cadence, next due and subject — the three things a person changes. */
function ScheduleEditor({ schedule, names, onDone }: EditorProps) {
  const qc = useQueryClient();
  const preset = CADENCE_PRESETS.some((p) => p.value === schedule.rrule) ? schedule.rrule : "custom";
  const [cadenceChoice, setCadenceChoice] = useState(preset);
  const [customRule, setCustomRule] = useState(preset === "custom" ? schedule.rrule : "");
  const [nextDue, setNextDue] = useState(dayValue(schedule.next_due));
  const [name, setName] = useState(schedule.name);
  const [description, setDescription] = useState(schedule.description ?? "");

  // One control for "what is this about": the value carries the kind, so the
  // three id columns stay a single choice (the API's one-subject rule).
  const subjectValue = schedule.vehicle_id
    ? `vehicle:${schedule.vehicle_id}`
    : schedule.asset_id
      ? `asset:${schedule.asset_id}`
      : schedule.property_id
        ? `property:${schedule.property_id}`
        : "none";

  const [subject, setSubject] = useState(subjectValue);

  const subjectOptions = useMemo(() => {
    const house = Array.from(names.propertiesMap, ([id, label]) => ({ value: `property:${id}`, label: `House — ${label}` }));
    const things = names.assetsList.map((a) => ({
      value: `asset:${a.id}`,
      label: `Thing — ${a.name}${
        a.property_id && names.propertiesMap.get(a.property_id) ? ` (${names.propertiesMap.get(a.property_id)})` : ""
      }`,
    }));
    const cars = Array.from(names.vehiclesMap, ([id, label]) => ({ value: `vehicle:${id}`, label: `Vehicle — ${label}` }));
    return [{ value: "none", label: "The family's, not a thing" }, ...house, ...things, ...cars];
  }, [names]);

  const rrule = cadenceChoice === "custom" ? customRule.trim() : cadenceChoice;

  const m = useMutation({
    mutationFn: () => {
      const body: SchedulePatch = { name: name.trim(), description, rrule };
      // The due date is only sent when it actually changed: sending it always
      // would create a task every time somebody fixed a typo in the name.
      if (nextDue !== dayValue(schedule.next_due)) body.due_date = nextDue;
      const [kind, id] = subject.split(":");
      if (kind === "asset") body.asset_id = id;
      else if (kind === "vehicle") body.vehicle_id = id;
      else if (kind === "property") body.property_id = id;
      else if (subject !== subjectValue) body.clear_subject = true;
      return patchSchedule(schedule.id, body);
    },
    onSuccess: () => {
      notifications.show({ message: "Schedule saved", color: "green" });
      qc.invalidateQueries({ queryKey: maintenanceKeys.all });
      onDone();
    },
    onError: (err) => {
      notifications.show({
        message: err instanceof Error ? err.message : "That didn't save",
        color: "red",
      });
    },
  });

  const warn = rrule !== "" && !repeatsAutomatically(rrule);

  return (
    <Stack gap="sm" mt="md" data-testid="schedule-editor">
      <TextInput
        label="What it is"
        value={name}
        onChange={(e) => setName(e.currentTarget.value)}
        data-testid="schedule-edit-name"
      />
      <Select
        label="Repeats"
        value={cadenceChoice}
        onChange={(v) => setCadenceChoice(v ?? "custom")}
        data={[...CADENCE_PRESETS, { value: "custom", label: "Something else…" }]}
        allowDeselect={false}
        data-testid="schedule-edit-cadence"
      />
      {cadenceChoice === "custom" && (
        <TextInput
          label="Cadence rule"
          description="FREQ=DAILY, WEEKLY, MONTHLY or YEARLY, with INTERVAL — e.g. FREQ=MONTHLY;INTERVAL=4"
          value={customRule}
          onChange={(e) => setCustomRule(e.currentTarget.value)}
          data-testid="schedule-edit-rrule"
        />
      )}
      {warn && (
        <Text size="xs" c="orange.7">
          This rule saves, but nothing will repeat from it: only every-N-days/weeks/months/years steps a new task.
        </Text>
      )}
      <TextInput
        label="Next due"
        type="date"
        value={nextDue}
        onChange={(e) => setNextDue(e.currentTarget.value)}
        description={
          schedule.next_due
            ? "Moves the open task on the board."
            : "Sets the first task this schedule produces."
        }
        data-testid="schedule-edit-next-due"
      />
      <Select
        label="What it is about"
        value={subject}
        onChange={(v) => setSubject(v ?? "none")}
        data={subjectOptions}
        searchable
        allowDeselect={false}
        data-testid="schedule-edit-subject"
      />
      <Textarea
        label="Notes"
        value={description}
        onChange={(e) => setDescription(e.currentTarget.value)}
        autosize
        minRows={2}
        data-testid="schedule-edit-description"
      />
      <Group gap="xs" justify="flex-end">
        <Button size="sm" variant="subtle" onClick={onDone}>
          Cancel
        </Button>
        <Button size="sm" loading={m.isPending} onClick={() => m.mutate()} data-testid="schedule-save">
          Save
        </Button>
      </Group>
    </Stack>
  );
}

// ── the page ────────────────────────────────────────────────

export default function MaintenanceSchedulesPage() {
  const role = useNavRole();
  // role is null while the household is still loading; fail closed, as the
  // task detail page does (#6067: the build had never run past the import).
  const canEdit = role !== null && FAMILY.includes(role);

  const schedules = useQuery({
    queryKey: [...maintenanceKeys.all, "schedules"],
    queryFn: fetchSchedules,
    retry: false,
    enabled: roleKnown(role) && canSeeEntity(role, "maintenance"),
  });
  const names = useNames(roleKnown(role) && canSeeEntity(role, "maintenance"));

  if (!roleKnown(role)) {
    return (
      <div className="mx-auto w-full max-w-3xl" role="status" aria-busy="true" aria-label="Loading schedules">
        <Skeleton height={28} width={200} radius="sm" mb="md" />
        <Skeleton height={140} radius="md" mb="sm" />
        <Skeleton height={140} radius="md" />
      </div>
    );
  }

  if (!canSeeEntity(role, "maintenance")) {
    return (
      <div className="mx-auto w-full max-w-3xl" data-testid="schedules-no-access">
        <div className="flex items-start gap-3 rounded-token-md border border-line bg-surface p-4">
          <span className="grid h-9 w-9 flex-none place-items-center rounded-[10px] bg-surface-2 text-ink-2" aria-hidden>
            <IconLock size={18} stroke={ICON_STROKE} />
          </span>
          <div className="min-w-0">
            <Title order={3} className="text-lg font-semibold">
              Recurring upkeep isn&apos;t available to you
            </Title>
            <p className="mt-1 max-w-prose text-sm text-ink-2">
              Your role in this family doesn&apos;t include the house&apos;s upkeep tasks. Ask an owner or a family
              manager if you need to see what repeats.
            </p>
          </div>
        </div>
      </div>
    );
  }

  const rows = schedules.data ?? [];

  return (
    <div className="mx-auto w-full max-w-3xl" data-testid="schedules-route">
      <Group justify="space-between" align="center" mb="xs" wrap="nowrap">
        <Title order={2} className="text-xl font-semibold">
          Recurring upkeep
        </Title>
        <Button
          component={Link}
          href="/dashboard/maintenance"
          size="xs"
          variant="subtle"
          leftSection={<IconArrowLeft size={14} stroke={ICON_STROKE} />}
        >
          The board
        </Button>
      </Group>
      <Text size="sm" c="dimmed" mb="md">
        What the house does on a schedule. Edit how often it repeats, when it is next due, and the thing it is about.
      </Text>

      {!canEdit && (
        <div
          className="mb-4 flex items-start gap-2.5 rounded-token-md border border-line bg-surface-2 px-3.5 py-3 text-sm text-ink-2"
          data-testid="view-only"
        >
          <IconLock size={18} stroke={ICON_STROKE} className="mt-0.5 shrink-0 text-ink-3" aria-hidden />
          <span>
            <b className="font-semibold text-ink">View only.</b> A family member can change a schedule.
          </span>
        </div>
      )}

      {schedules.isPending && (
        <Stack gap="sm" role="status" aria-busy="true" aria-label="Loading schedules">
          <Skeleton height={120} radius="md" />
          <Skeleton height={120} radius="md" />
        </Stack>
      )}

      {schedules.isError && (
        <Card padding="md" radius="md" withBorder data-testid="schedules-error">
          <Text size="sm" c="red.7">
            {schedules.error instanceof Error ? schedules.error.message : "Schedules didn't load."}
          </Text>
          <Button size="xs" mt="sm" variant="light" onClick={() => schedules.refetch()}>
            Try again
          </Button>
        </Card>
      )}

      {schedules.isSuccess && rows.length === 0 && (
        <Card padding="lg" radius="md" withBorder data-testid="schedules-empty">
          <Text size="sm" fw={600}>
            Nothing repeats yet
          </Text>
          <Text size="sm" c="dimmed" mt={4}>
            Filters, the boiler service, the gutters — the things that come back around. A schedule added here keeps a
            task on the board as it comes due.
          </Text>
        </Card>
      )}

      {rows.length > 0 && (
        <Stack gap="sm">
          {rows.map((s) => (
            <ScheduleRow key={s.id} schedule={s} names={names} canEdit={canEdit} />
          ))}
        </Stack>
      )}
    </div>
  );
}
