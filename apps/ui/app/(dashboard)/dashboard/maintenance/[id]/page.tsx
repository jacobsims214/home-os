"use client";

/**
 * One maintenance task (#6035) — open, edit, complete and delete, in the
 * DetailPageLayout frame (#4531) the other entity pages use.
 *
 * WHY THIS PAGE EXISTS
 * Before #6035 the upkeep board was the whole feature: `dashboard/maintenance`
 * had no `[id]` route and no link to one, so a task could be completed, snoozed
 * or skipped from the list and otherwise not opened at all. The war-game found
 * the cost: the pending "Change HVAC filter" task had `asset_id: null` while its
 * own description said "Recurring every 90 days" — nothing in the UI could
 * attach it to the furnace it is about.
 *
 * WHAT IT OFFERS
 *  - The task's fields (name, description, due date, notes) read-only, then
 *    Editable through the layout's Edit → Save (44 px buttons on a phone).
 *  - An ASSET PICKER: every asset in the family, the ones in the task's own
 *    property grouped first ("Water heater — Basement"), plus vehicles and
 *    "The family's, not a thing" — the same one-subject rule the API enforces
 *    (subject.Fields.Apply: a vehicle excludes the others; an asset derives its
 *    property).
 *  - The schedule relation (`schedule_id`): read-only as "Repeats from <name>",
 *    because a schedule is a separate row and this page must not invent one.
 *  - Mark done / Reopen, and Delete.
 *
 * ROLES (roles.go ResMaintenance, mirrored by lib/resource-access):
 *  - read: family, viewer, vendor. A housesitter never reaches the page — the
 *    page says so rather than drawing a form the API answers 403 for.
 *  - ActUpdateStatus (status, completed_at, notes): family and vendor. A vendor
 *    gets Done / Reopen and no Edit; its PATCH may carry those three fields
 *    and nothing else (statusOnly in handler.go).
 *  - ActWrite (the rest): family only.
 *  - A viewer sees the task and can change nothing.
 *
 * MAINTENANCE IS NOT A MONEY SURFACE (KB ui/maintenance-page.md): `cost` is not
 * rendered and no currency is formatted here. The board's foot note says where
 * costs live; this page does not become the exception.
 */

import { useState } from "react";
import Link from "next/link";
import { useParams, useRouter } from "next/navigation";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Alert, Badge, Button, Skeleton, Stack, Textarea } from "@mantine/core";
import { notifications } from "@mantine/notifications";
import {
  IconBox,
  IconCalendar,
  IconCar,
  IconHome,
  IconRepeat,
} from "@tabler/icons-react";
import { apiFetch } from "@/lib/api";
import {
  assetKeys,
  maintenanceKeys,
  propertyKeys,
  vendorKeys,
} from "@/lib/query-keys";
import { canSeeEntity, roleKnown } from "@/lib/resource-access";
import { useNavRole } from "@/components/shared/use-nav-role";
import DetailPageLayout from "@/components/layout/DetailPageLayout";
import ConfirmDialog from "@/components/ui/ConfirmDialog";
import { Select, TextInput } from "@/components/ui";
import {
  assetChoices,
  assetLabel,
  dayValue,
  editBody,
  subjectOf,
  vehicleName,
} from "@/lib/maintenance/model";
import { fetchMaintenanceTasks } from "@/components/maintenance/MaintenanceKanban";
import type { MaintenanceTask } from "@/components/maintenance/types";

const ICON_STROKE = 1.75;
const FAMILY = ["owner", "family_manager", "family_member"];

interface Named {
  id: string;
  name: string;
}

interface AssetOption {
  id: string;
  name: string;
  property_id?: string | null;
  room_id?: string | null;
}

interface VehicleOption {
  id: string;
  year?: number | null;
  make?: string | null;
  model?: string | null;
}

interface ScheduleOption {
  id: string;
  name: string;
  rrule?: string;
}

interface VendorOption {
  id: string;
  name: string;
}

const STATUS_LABEL: Record<MaintenanceTask["status"], string> = {
  pending: "To do",
  in_progress: "In progress",
  done: "Done",
  skipped: "Skipped",
};

const FIELD = "flex flex-col gap-3 md:gap-4";

function Row({
  label,
  children,
}: {
  label: string;
  children: React.ReactNode;
}) {
  return (
    <div
      data-task-field={label.toLowerCase().replace(/\s+/g, "-")}
      className="flex flex-col gap-1 py-2.5"
    >
      <dt className="text-sm font-medium text-ink-3">{label}</dt>
      <dd className="m-0 whitespace-pre-line text-sm text-ink [overflow-wrap:anywhere]">
        {children}
      </dd>
    </div>
  );
}

export default function MaintenanceTaskPage() {
  const params = useParams<{ id: string }>();
  const id = typeof params?.id === "string" ? params.id : "";
  const router = useRouter();
  const queryClient = useQueryClient();
  const role = useNavRole();

  const [isEditing, setIsEditing] = useState(false);
  const [showDelete, setShowDelete] = useState(false);
  const [form, setForm] = useState({
    name: "",
    description: "",
    notes: "",
    dueDate: "",
    subjectKind: "family" as "family" | "property" | "asset" | "vehicle",
    subjectId: "",
  });
  const [nameError, setNameError] = useState("");

  // The maintenance API has no GET /tasks/{id} — only the list, PATCH and
  // DELETE (cmd/api/routes.go). So the page reads the same list the board
  // does, with the board's query key AND its queryFn, unchanged: sharing the
  // key means a row tap opens from cache, and a different shape under the same
  // key (a `select` here, an array there) is what threw `res.data.find` once.
  // `select` shapes only this component's view; the cache keeps the array.
  const taskQuery = useQuery({
    queryKey: maintenanceKeys.list("all"),
    queryFn: fetchMaintenanceTasks,
    enabled: !!id,
    select: (tasks: MaintenanceTask[]) => tasks.find((t) => t.id === id) ?? null,
    retry: false,
  });

  const propertiesQuery = useQuery({
    queryKey: propertyKeys.lists(),
    queryFn: () => apiFetch<{ data: Named[] }>("/api/v1/properties"),
  });
  const assetsQuery = useQuery({
    queryKey: assetKeys.lists(),
    queryFn: () => apiFetch<{ data: AssetOption[] }>("/api/v1/assets"),
  });
  const vehiclesQuery = useQuery({
    queryKey: ["vehicles", "list"],
    queryFn: () => apiFetch<{ data: VehicleOption[] }>("/api/v1/vehicles"),
  });
  const schedulesQuery = useQuery({
    queryKey: [...maintenanceKeys.all, "schedules"],
    queryFn: () =>
      apiFetch<{ data: ScheduleOption[] }>("/api/v1/maintenance/schedules"),
  });
  const vendorsQuery = useQuery({
    queryKey: vendorKeys.lists(),
    queryFn: () => apiFetch<{ data: VendorOption[] }>("/api/v1/vendors"),
  });

  const task = (taskQuery.data as MaintenanceTask | null | undefined) ?? null;
  const properties = propertiesQuery.data?.data ?? [];
  const assets = assetsQuery.data?.data ?? [];
  const vehicles = vehiclesQuery.data?.data ?? [];
  const schedules = schedulesQuery.data?.data ?? [];
  const vendors = vendorsQuery.data?.data ?? [];

  const canChangeStatus =
    role !== null && (FAMILY.includes(role) || role === "vendor");
  const canEdit = role !== null && FAMILY.includes(role);

  const invalidate = () => {
    queryClient.invalidateQueries({ queryKey: maintenanceKeys.all });
  };

  const patch = useMutation({
    mutationFn: (body: Record<string, unknown>) =>
      apiFetch<{ data: MaintenanceTask }>(`/api/v1/maintenance/tasks/${id}`, {
        method: "PATCH",
        body,
      }),
    onSuccess: () => {
      // The list is the page's source: invalidating it refetches the task and
      // the board together.
      invalidate();
    },
  });

  const remove = useMutation({
    mutationFn: () =>
      apiFetch<void>(`/api/v1/maintenance/tasks/${id}`, { method: "DELETE" }),
    onSuccess: () => {
      invalidate();
      notifications.show({ message: "Task deleted", color: "teal" });
      router.push("/dashboard/maintenance");
    },
  });

  const startEdit = () => {
    if (!task) return;
    const subj = subjectOf(task);
    setForm({
      name: task.name,
      description: task.description ?? "",
      notes: task.notes ?? "",
      dueDate: dayValue(task.due_date),
      subjectKind: subj.kind,
      subjectId: subj.kind === "family" ? "" : subj.id,
    });
    setNameError("");
    setIsEditing(true);
  };

  const submit = () => {
    if (!task) return;
    if (!form.name.trim()) {
      setNameError("A name is required");
      return;
    }
    patch.mutate(
      editBody(task, {
        name: form.name,
        description: form.description,
        notes: form.notes,
        dueDate: form.dueDate,
        subject: { kind: form.subjectKind, id: form.subjectId || undefined },
      }),
      {
        onSuccess: () => {
          setIsEditing(false);
          notifications.show({ message: "Saved", color: "teal" });
        },
      },
    );
  };

  const set = (patchValues: Partial<typeof form>) =>
    setForm((prev) => ({ ...prev, ...patchValues }));

  if (!roleKnown(role)) {
    return (
      <Stack
        role="status"
        aria-busy="true"
        aria-label="Loading maintenance task"
      >
        <Skeleton height={28} width={220} radius="sm" />
        <Skeleton height={180} radius="md" />
      </Stack>
    );
  }

  if (!canSeeEntity(role, "maintenance")) {
    return (
      <div data-testid="task-no-access">
        <Alert color="gray" title="Maintenance isn't available to you">
          Your role in this family doesn&apos;t include the house&apos;s upkeep
          tasks.
        </Alert>
      </div>
    );
  }

  const propertyName = (pid: string | null | undefined) =>
    pid ? (properties.find((p) => p.id === pid)?.name ?? null) : null;

  const schedule = task?.schedule_id
    ? (schedules.find((s) => s.id === task.schedule_id) ?? null)
    : null;
  const vendor = task?.vendor_id
    ? (vendors.find((v) => v.id === task.vendor_id) ?? null)
    : null;
  const status = task?.status ?? "pending";
  const done = status === "done";
  const title = task?.name ?? "Maintenance task";

  const subjectLabel = (() => {
    if (!task) return null;
    const s = subjectOf(task);
    if (s.kind === "asset") {
      const a = assets.find((x) => x.id === s.id);
      return {
        icon: <IconBox size={15} stroke={ICON_STROKE} aria-hidden />,
        text: a?.name ?? "An asset",
        kind: "asset",
      };
    }
    if (s.kind === "vehicle") {
      const v = vehicles.find((x) => x.id === s.id);
      return {
        icon: <IconCar size={15} stroke={ICON_STROKE} aria-hidden />,
        text: v ? vehicleName(v) : "A vehicle",
        kind: "vehicle",
      };
    }
    if (s.kind === "property") {
      return {
        icon: <IconHome size={15} stroke={ICON_STROKE} aria-hidden />,
        text: propertyName(s.id) ?? "A property",
        kind: "property",
      };
    }
    return {
      icon: <IconHome size={15} stroke={ICON_STROKE} aria-hidden />,
      text: "The family's, not a particular thing",
      kind: "family",
    };
  })();

  const view = task && (
    <div className="flex flex-col gap-5">
      <div
        className="flex flex-wrap items-center gap-2"
        data-task-status={status}
      >
        <Badge
          variant="light"
          color={
            done
              ? "green"
              : status === "in_progress"
                ? "blue"
                : status === "skipped"
                  ? "gray"
                  : "orange"
          }
        >
          {STATUS_LABEL[status]}
        </Badge>
        {task.due_date && (
          <span className="inline-flex items-center gap-1 text-sm text-ink-2">
            <IconCalendar size={15} stroke={ICON_STROKE} aria-hidden />
            Due {dayValue(task.due_date)}
          </span>
        )}
        {schedule && (
          <span
            className="inline-flex items-center gap-1 text-sm text-ink-2"
            data-task-schedule={schedule.id}
          >
            <IconRepeat size={15} stroke={ICON_STROKE} aria-hidden />
            Repeats from {schedule.name}
          </span>
        )}
      </div>

      <div>
        <h3 className="text-sm font-semibold text-ink-2">About</h3>
        <dl className="m-0 divide-y divide-line">
          <Row label="What it's about">
            {subjectLabel ? (
              <span
                className="inline-flex items-center gap-1.5"
                data-task-subject={subjectLabel.kind}
              >
                {subjectLabel.icon}
                {subjectLabel.text}
              </span>
            ) : (
              "\u2014"
            )}
          </Row>
          {task.property_id &&
            subjectLabel?.kind !== "property" &&
            propertyName(task.property_id) && (
              <Row label="Property">
                <Link
                  href={`/dashboard/properties/${task.property_id}`}
                  className="text-accent hover:underline"
                >
                  {propertyName(task.property_id)}
                </Link>
              </Row>
            )}
          <Row label="Assigned to">{vendor ? vendor.name : "\u2014"}</Row>
          {done && task.completed_at && (
            <Row label="Completed">{dayValue(task.completed_at)}</Row>
          )}
        </dl>
      </div>

      {task.description && (
        <div>
          <h3 className="text-sm font-semibold text-ink-2">Description</h3>
          <p className="mt-2 whitespace-pre-line text-sm text-ink [overflow-wrap:anywhere]">
            {task.description}
          </p>
        </div>
      )}

      {task.notes && (
        <div>
          <h3 className="text-sm font-semibold text-ink-2">Notes</h3>
          <p className="mt-2 whitespace-pre-line text-sm text-ink [overflow-wrap:anywhere]">
            {task.notes}
          </p>
        </div>
      )}

      {canChangeStatus && (
        <div className="flex flex-wrap gap-2">
          <Button
            onClick={() =>
              patch.mutate(done ? { status: "pending" } : { status: "done" })
            }
            loading={patch.isPending}
            variant={done ? "default" : "filled"}
            className="max-md:min-h-11"
          >
            {done ? "Move back to to-do" : "Mark done"}
          </Button>
          {!done && (
            <Button
              variant="default"
              onClick={() => patch.mutate({ status: "in_progress" })}
              loading={patch.isPending}
              className="max-md:min-h-11"
            >
              Start
            </Button>
          )}
        </div>
      )}
      {patch.isError && (
        <p role="alert" className="text-sm text-danger">
          Couldn&apos;t update:{" "}
          {patch.error instanceof Error ? patch.error.message : "try again"}
        </p>
      )}
    </div>
  );

  const assetOptions = assetChoices(
    assets.map((a) => {
      const p = properties.find((x) => x.id === a.property_id);
      return { ...a, property_name: p?.name ?? null };
    }),
    task?.property_id,
  );

  const edit = task && (
    <form
      id="maintenance-task-edit"
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
      noValidate
    >
      <Stack gap="lg" className={FIELD}>
        <TextInput
          label="Name"
          required
          error={nameError}
          value={form.name}
          onChange={(e) => {
            set({ name: e.currentTarget.value });
            setNameError("");
          }}
        />
        <TextInput
          label="Due date"
          type="date"
          value={form.dueDate}
          onChange={(e) => set({ dueDate: e.currentTarget.value })}
          description="Clearing a due date isn't supported yet; pick another date instead."
        />

        {/* The subject: one thing. An asset names the furnace the filter goes
            in; a vehicle excludes the others (the API rejects the pair). */}
        <div className="flex flex-col gap-3 rounded-token-md border border-line bg-surface-2/40 p-3">
          <span className="text-sm font-medium text-ink">
            What it&apos;s about
          </span>
          <Select
            label="Type"
            data={[
              { value: "asset", label: "A thing (asset)" },
              { value: "property", label: "A property" },
              { value: "vehicle", label: "A vehicle" },
              { value: "family", label: "The family's, not a thing" },
            ]}
            value={form.subjectKind}
            onChange={(v) =>
              v &&
              set({ subjectKind: v as typeof form.subjectKind, subjectId: "" })
            }
            allowDeselect={false}
          />
          {form.subjectKind === "asset" && (
            <Select
              label="Asset"
              placeholder={
                assetOptions.length
                  ? "Pick the thing this is about"
                  : "No assets yet"
              }
              data={assetOptions.map((a) => ({
                value: a.id,
                label: assetLabel(a, task.property_id),
              }))}
              searchable
              clearable
              value={form.subjectId || null}
              onChange={(v) => set({ subjectId: v ?? "" })}
            />
          )}
          {form.subjectKind === "property" && (
            <Select
              label="Property"
              placeholder="Pick a property"
              data={properties.map((p) => ({ value: p.id, label: p.name }))}
              searchable
              clearable
              value={form.subjectId || null}
              onChange={(v) => set({ subjectId: v ?? "" })}
            />
          )}
          {form.subjectKind === "vehicle" && (
            <Select
              label="Vehicle"
              placeholder="Pick a vehicle"
              data={vehicles.map((v) => ({
                value: v.id,
                label: vehicleName(v),
              }))}
              searchable
              clearable
              value={form.subjectId || null}
              onChange={(v) => set({ subjectId: v ?? "" })}
            />
          )}
          {form.subjectKind === "asset" && assetOptions.length === 0 && (
            <p className="text-xs text-ink-3">
              Nothing to attach yet.{" "}
              <Link href="/dashboard/assets" className="text-accent underline">
                Add a thing
              </Link>{" "}
              and it appears here.
            </p>
          )}
        </div>

        <Textarea
          label="Description"
          autosize
          minRows={3}
          value={form.description}
          onChange={(e) => set({ description: e.currentTarget.value })}
          description="An empty box is left as it was: this API can set a description, not clear it."
        />
        <Textarea
          label="Notes"
          autosize
          minRows={2}
          value={form.notes}
          onChange={(e) => set({ notes: e.currentTarget.value })}
        />

        {schedule && (
          <p className="text-sm text-ink-2" data-task-schedule={schedule.id}>
            Repeats from the schedule{" "}
            <b className="font-semibold text-ink">{schedule.name}</b>
            {schedule.rrule ? ` (${schedule.rrule})` : ""}. The schedule belongs
            to Upkeep › schedules, not this task.
          </p>
        )}

        {patch.isError && (
          <p role="alert" className="text-sm text-danger">
            Couldn&apos;t save:{" "}
            {patch.error instanceof Error ? patch.error.message : "try again"}
          </p>
        )}
        <button type="submit" className="sr-only" tabIndex={-1} aria-hidden />
      </Stack>
    </form>
  );

  return (
    <div data-testid="maintenance-task-detail">
      <DetailPageLayout
        entityType="maintenance"
        entityId={id}
        title={isEditing ? `Edit ${title}` : title}
        // The board lives at maintenance (singular): the default plural path
        // would be /dashboard/maintenances, which does not exist.
        backHref="/dashboard/maintenance"
        backLabel="Back to Upkeep"
        isEditing={isEditing}
        canEdit={canEdit}
        onEdit={startEdit}
        // Delete is ActWrite (family only), like Edit: passing it for a viewer
        // or a vendor would draw a control the API answers 403 for.
        onDelete={canEdit ? () => setShowDelete(true) : undefined}
        onCancel={() => setIsEditing(false)}
        onSave={submit}
        isSaving={patch.isPending}
      >
        {taskQuery.isLoading && (
          <Stack role="status" aria-busy="true" aria-label="Loading task">
            <Skeleton height={32} radius="sm" />
            <Skeleton height={160} radius="sm" />
          </Stack>
        )}
        {taskQuery.isError && (
          <Alert color="red" title="Couldn't load this task">
            {taskQuery.error instanceof Error
              ? taskQuery.error.message
              : "Try again in a moment."}
            <Button
              variant="default"
              size="sm"
              mt="sm"
              onClick={() => taskQuery.refetch()}
              loading={taskQuery.isRefetching}
            >
              Try again
            </Button>
          </Alert>
        )}
        {!taskQuery.isLoading && !taskQuery.isError && !task && (
          <p className="text-sm text-ink-3">
            No maintenance task with that id.
          </p>
        )}
        {task && (isEditing ? edit : view)}

        <ConfirmDialog
          open={showDelete}
          onClose={() => setShowDelete(false)}
          onConfirm={() => remove.mutate()}
          title="Delete task"
          confirmLabel="Delete task"
          message={`Delete ${title}? This cannot be undone.`}
          loading={remove.isPending}
        />
      </DetailPageLayout>
    </div>
  );
}
