"use client";

/**
 * Settings -> Household (#4560): the family's name, its time zone, the house a
 * new record is filed under by default, and how Home OS looks on this device.
 *
 * Who may change what:
 * - name, time zone and default property: owners and family managers only.
 *   PATCH /api/v1/households/{id} (#4820, default_property_id #6057) grants
 *   this to exactly those two roles (api/household-settings.md,
 *   decisions/2026-11-15-role-policy.md): a wrong time zone changes what every
 *   date means for every member and every agent, so it sits with the roles that
 *   already manage members. Everyone else gets THE SAME VALUES read-only, with
 *   a line naming who can change them — rendering the form disabled would
 *   suggest they are one permission away.
 * - theme: everyone. It is a per-device choice (#4529), not family data, and it
 *   is the "colour" part of this section.
 *
 * The time zone is validated in components/settings/timezone.ts with the API's
 * own four rules BEFORE the request, so a bad value is refused inline and no
 * PATCH is sent (a bad zone that reaches the database silently shifts every
 * date the family sees). The API stays the authority: its 400 message is shown
 * verbatim under the field.
 */

import { useEffect, useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Alert, Button, Select, TextInput } from "@mantine/core";
import { notifications } from "@mantine/notifications";
import { IconAlertTriangle, IconCheck } from "@tabler/icons-react";
import { apiFetch, ApiError } from "@/lib/api";
import { propertyKeys } from "@/lib/query-keys";
import ColorSchemeControl from "@/components/ui/ColorSchemeControl";
import { useCurrentHousehold, useNavRole } from "@/components/shared/use-nav-role";
import { householdRoleWithArticle } from "@/lib/household-roles";
import { SectionHeader, SettingsCard } from "./SettingsFrame";
import TimezoneField from "./TimezoneField";
import { canManageHousehold } from "./settings-sections";
import { validateTimezone } from "./timezone";
import classes from "./settings.module.css";

/** The PATCH body's response: lowercase keys, RFC 3339 times (#4820). */
interface HouseholdResponse {
  data: {
    id: string;
    name: string;
    timezone: string;
    /** Null when the family has not chosen a default house (#6057). */
    default_property_id: string | null;
    updated_at: string;
  };
}

/** The properties list's entry: only the two fields this card needs. */
interface NamedProperty {
  id: string;
  name: string;
}

/** The PATCH body. `default_property_id: null` clears the default. */
interface HouseholdPatch {
  name?: string;
  timezone?: string;
  default_property_id?: string | null;
}

/**
 * The picker's "no default" option. A sentinel rather than "", because "" is
 * falsy to Mantine's Select (it doubles as "cleared") and this value has to
 * survive a round trip through the form: it means "the family has no default",
 * which is a real, storable state — not "the field is empty".
 */
const NO_DEFAULT = "__none__";

/** A rough "Central Time" style name, for the read-only row. */
function zoneHint(timezone: string): string {
  try {
    const long = new Intl.DateTimeFormat("en-US", {
      timeZone: timezone,
      timeZoneName: "long",
    })
      .formatToParts(new Date())
      .find((p) => p.type === "timeZoneName")?.value;
    return long ? `${long} · ${timezone}` : timezone;
  } catch {
    return timezone;
  }
}

export default function HouseholdSection() {
  const household = useCurrentHousehold();
  const role = useNavRole();
  const canManage = canManageHousehold(role);
  const queryClient = useQueryClient();

  const [name, setName] = useState("");
  const [timezone, setTimezone] = useState("");
  // NO_DEFAULT when the family has no default property; mapped to null in the
  // request body.
  const [defaultPropertyId, setDefaultPropertyId] = useState<string>(NO_DEFAULT);
  const [nameError, setNameError] = useState<string | null>(null);
  const [timezoneErr, setTimezoneErr] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);

  // The family's houses, for the picker and for naming the current default in
  // the read-only view. Household-scoped by the API (X-Household-ID), like
  // every other property read.
  const properties = useQuery({
    queryKey: propertyKeys.list(household?.id ?? "unknown"),
    queryFn: () => apiFetch<{ data: NamedProperty[] }>("/api/v1/properties"),
    enabled: household != null,
  });
  const propertiesById = useMemo(() => {
    const map = new Map<string, string>();
    for (const p of properties.data?.data ?? []) map.set(p.id, p.name);
    return map;
  }, [properties.data]);

  // Seed the form from the household once it loads (and after a save, when the
  // query is refreshed with the API's own answer).
  useEffect(() => {
    if (!household) return;
    setName(household.name);
    setTimezone(household.timezone);
    setDefaultPropertyId(household.default_property_id ?? NO_DEFAULT);
    // Depend on the values, not the object: useCurrentHousehold returns a new
    // object each render.
  }, [household?.id, household?.name, household?.timezone, household?.default_property_id]);

  const mutation = useMutation({
    mutationFn: (body: HouseholdPatch) =>
      apiFetch<HouseholdResponse>(`/api/v1/households/${household!.id}`, {
        method: "PATCH",
        body,
      }),
    onSuccess: (res) => {
      // Trust the API's answer over the form: refresh the family list the whole
      // app reads (header chip, sidebar card, this page). Every date in the app
      // is derived from household.timezone (householdToday), so invalidating
      // this query is what makes a time zone change take effect without a
      // reload: each page's [household?.timezone] effect recomputes "today".
      queryClient.invalidateQueries({ queryKey: ["me", "households"] });
      setName(res.data.name);
      setTimezone(res.data.timezone);
      setDefaultPropertyId(res.data.default_property_id ?? NO_DEFAULT);
      setSaved(true);
      notifications.show({ message: "Household settings saved.", color: "green" });
    },
    onError: (error: unknown) => {
      const message =
        error instanceof ApiError && error.status === 403
          ? "Only an owner or a family manager can change the household."
          : error instanceof ApiError && error.status === 400
            ? // The API names the bad field ("timezone must be an IANA time
              // zone name…"), so the person can correct it without guessing.
              errorBodyMessage(error) ?? error.message
            : "That didn't save. Nothing was changed — check your connection and try again.";
      setTimezoneErr(message);
      notifications.show({ message, color: "red" });
    },
  });

  function submit(event: React.FormEvent) {
    event.preventDefault();
    setSaved(false);
    const trimmedName = name.trim();
    const nextNameError =
      trimmedName === ""
        ? "Enter a name for your household"
        : trimmedName.length > 255
          ? "Use at most 255 characters"
          : null;
    const tz = validateTimezone(timezone);
    setNameError(nextNameError);
    setTimezoneErr(tz.error);
    if (nextNameError || !tz.ok) return;

    // Only the fields that changed: the API refuses an empty body and treats an
    // absent field as "leave it alone". default_property_id null CLEARS the
    // default, so it is compared as null-vs-id, not ""-vs-id.
    const body: HouseholdPatch = {};
    if (trimmedName !== household?.name) body.name = trimmedName;
    if (tz.value !== household?.timezone) body.timezone = tz.value;
    const nextDefault = defaultPropertyId === NO_DEFAULT ? null : defaultPropertyId;
    if (nextDefault !== (household?.default_property_id ?? null)) {
      body.default_property_id = nextDefault;
    }
    if (Object.keys(body).length === 0) {
      setSaved(true);
      return;
    }
    mutation.mutate(body);
  }

  return (
    <>
      <SectionHeader
        title="Household"
        description="The family's name, time zone and default property, and how Home OS looks on this device."
      />

      {canManage ? (
        <SettingsCard
          title="Family details"
          description="The name everyone sees, the time zone that decides when reminders, bills and “today” roll over, and the house new records go to by default."
        >
          <form onSubmit={submit} noValidate>
            <div className={classes.formRow}>
              <TextInput
                label="Family name"
                value={name}
                onChange={(event) => {
                  setName(event.currentTarget.value);
                  setNameError(null);
                  setSaved(false);
                }}
                error={nameError ?? undefined}
                data-settings-field="household-name"
                autoComplete="organization"
              />
              <TimezoneField
                value={timezone}
                onChange={(value) => {
                  setTimezone(value);
                  setTimezoneErr(null);
                  setSaved(false);
                }}
                error={timezoneErr}
              />
            </div>
            <Select
              label="Default property"
              description="The house Home OS files a new bill, record or job under when nobody picks one."
              value={defaultPropertyId}
              onChange={(value) => {
                setDefaultPropertyId(value ?? NO_DEFAULT);
                setSaved(false);
              }}
              data={[
                { value: NO_DEFAULT, label: "No default — ask each time" },
                ...(properties.data?.data ?? []).map((p) => ({ value: p.id, label: p.name })),
              ]}
              allowDeselect={false}
              searchable
              mt="md"
              data-settings-field="household-default-property"
            />
            <div className={classes.formActions} style={{ marginTop: 16, alignItems: "center" }}>
              <Button type="submit" loading={mutation.isPending}>
                Save household
              </Button>
              {saved && !mutation.isPending && (
                <span role="status" className={classes.indexHint}>
                  <IconCheck size={16} stroke={2} aria-hidden /> Saved
                </span>
              )}
            </div>
          </form>
        </SettingsCard>
      ) : (
        <SettingsCard
          title="Family details"
          description={`You're ${householdRoleWithArticle(role)} here, so these are read-only. An owner or family manager can change them.`}
        >
          <div className={classes.readOnlyGrid}>
            <div>
              <div className={classes.readOnlyLabel}>Family name</div>
              <div className={classes.readOnlyValue} data-settings-readonly="household-name">
                {household?.name ?? "…"}
              </div>
            </div>
            <div>
              <div className={classes.readOnlyLabel}>Time zone</div>
              <div className={classes.readOnlyValue} data-settings-readonly="household-timezone">
                {household ? zoneHint(household.timezone) : "…"}
              </div>
            </div>
            <div>
              <div className={classes.readOnlyLabel}>Default property</div>
              <div className={classes.readOnlyValue} data-settings-readonly="household-default-property">
                {/* Unknown (list still loading) is not the same as "no default"
                    — the #5300 rule. Only a loaded household with a null id
                    may say "No default". */}
                {household == null || (household.default_property_id != null && properties.isLoading)
                  ? "…"
                  : household.default_property_id == null
                    ? "No default"
                    : (propertiesById.get(household.default_property_id) ?? "…")}
              </div>
            </div>
          </div>
          <Alert
            mt={16}
            color="blue"
            variant="light"
            icon={<IconAlertTriangle size={16} />}
            title="Changing the time zone changes every date the family sees"
          >
            Ask an owner or a family manager if it is wrong.
          </Alert>
        </SettingsCard>
      )}

      <SettingsCard
        title="Appearance"
        description="Saved on this device. System follows your phone or computer."
      >
        <ColorSchemeControl />
      </SettingsCard>
    </>
  );
}

/**
 * The API's own message for a 400: apierr wraps it as
 * {"error":{"code","message"}}. Falls back to null so the caller can use its
 * generic copy.
 */
function errorBodyMessage(error: ApiError): string | null {
  const body = error.body as { error?: { message?: unknown } } | undefined;
  const message = body?.error?.message;
  return typeof message === "string" && message.trim() !== "" ? message : null;
}
