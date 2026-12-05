"use client";

/**
 * RoomThingsModal (#4578): the things in one room, opened from a room card.
 *
 * There is no room route yet, so the room opens as a sheet
 * (ResponsiveModal: bottom sheet on a phone) instead of a dead link: the
 * person sees what is in the room, opens any thing's own page, and adds the
 * next thing with the room already chosen.
 *
 * `room === null` means the "Not in a room" group: things that belong to the
 * house itself. Adding from there leaves room_id off, which is what keeps a
 * roof a roof.
 *
 * #6025 adds the room's own actions, in the sheet because that is the only
 * place a room is shown:
 * - Rename (PUT /api/v1/properties/{id}/rooms/{roomId}).
 * - Move a thing to another room — the same room_id field on the asset the
 *   asset page's Room select already writes (PUT /api/v1/assets/{id}), so the
 *   move and that select cannot disagree.
 * - Delete, which first says in words what happens to the things in it: they
 *   stay in the property under "Not in a room" (assets.room_id is ON DELETE
 *   SET NULL, 038; assets_derive_property() leaves property_id alone) and are
 *   never deleted with the room. The API asks for confirm=true when the room
 *   holds anything, so the sentence is also what the request repeats.
 */

import { useEffect, useState, type FormEvent } from "react";
import Link from "next/link";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Button, Select, Stack } from "@mantine/core";
import { notifications } from "@mantine/notifications";
import { IconBox, IconChevronRight, IconPencil, IconPlus, IconTrash } from "@tabler/icons-react";
import { apiFetch } from "@/lib/api";
import { ResponsiveModal, ResponsiveModalActions, TextInput } from "@/components/ui";
import { assetKeys, propertyKeys } from "@/lib/query-keys";
import { roomsKey } from "./AddRoomModal";
import { thingsLabel, type TreeAsset, type TreeRoom } from "./property-tree";
import { moveTargets, roomDeleteWarning, thingsWord } from "./room-actions";

const STROKE = 1.75;

interface RoomThingsModalProps {
  opened: boolean;
  onClose: () => void;
  propertyId: string;
  room: TreeRoom | null;
  things: TreeAsset[];
  canWrite: boolean;
  onAddThing: (roomId?: string) => void;
  /** Every room of the property, for the move select (the open room excluded). */
  rooms?: TreeRoom[];
}

export default function RoomThingsModal({
  opened,
  onClose,
  propertyId,
  room,
  things,
  canWrite,
  onAddThing,
  rooms = [],
}: RoomThingsModalProps) {
  const queryClient = useQueryClient();
  const title = room?.name ?? "Not in a room";
  const count = things.length;

  const [mode, setMode] = useState<"view" | "rename" | "delete">("view");
  const [name, setName] = useState(room?.name ?? "");
  const [error, setError] = useState<string | null>(null);

  // A sheet that reopens on another room starts clean, not on last room's
  // delete prompt (which would read as if it were about this room).
  useEffect(() => {
    if (opened) {
      setMode("view");
      setName(room?.name ?? "");
      setError(null);
    }
  }, [opened, room?.id, room?.name]);

  const refresh = () => {
    queryClient.invalidateQueries({ queryKey: roomsKey(propertyId) });
    queryClient.invalidateQueries({ queryKey: assetKeys.byProperty(propertyId) });
    queryClient.invalidateQueries({ queryKey: propertyKeys.detail(propertyId) });
  };

  const rename = useMutation({
    mutationFn: (body: { name: string }) =>
      apiFetch(`/api/v1/properties/${propertyId}/rooms/${room?.id}`, { method: "PUT", body }),
    onSuccess: () => {
      refresh();
      notifications.show({ message: `Room renamed to ${name.trim()}`, color: "teal" });
      onClose();
    },
    onError: (err: Error) => setError(err.message || "Couldn't rename the room. Try again."),
  });

  const remove = useMutation({
    mutationFn: () =>
      apiFetch(`/api/v1/properties/${propertyId}/rooms/${room?.id}?confirm=true`, {
        method: "DELETE",
      }),
    onSuccess: () => {
      refresh();
      notifications.show({
        message:
          count > 0
            ? `${title} deleted. Its ${thingsWord(count)} are now not in a room.`
            : `${title} deleted`,
        color: "teal",
      });
      onClose();
    },
    onError: (err: Error) => setError(err.message || "Couldn't delete the room. Try again."),
  });

  const move = useMutation({
    mutationFn: ({ thingId, roomId }: { thingId: string; roomId: string }) =>
      apiFetch(`/api/v1/assets/${thingId}`, { method: "PUT", body: { room_id: roomId } }),
    onSuccess: () => {
      refresh();
      notifications.show({ message: "Thing moved", color: "teal" });
    },
    onError: (err: Error) => setError(err.message || "Couldn't move the thing. Try again."),
  });

  const submitRename = (e: FormEvent) => {
    e.preventDefault();
    const trimmed = name.trim();
    if (!trimmed) {
      setError("Give the room a name.");
      return;
    }
    setError(null);
    rename.mutate({ name: trimmed });
  };

  return (
    <ResponsiveModal opened={opened} onClose={onClose} title={mode === "rename" ? `Rename ${title}` : title}>
      {mode === "rename" ? (
        <form onSubmit={submitRename} noValidate>
          <Stack gap="sm">
            <TextInput
              label="Room name"
              required
              data-autofocus
              value={name}
              error={error ?? undefined}
              onChange={(e) => setName(e.currentTarget.value)}
            />
          </Stack>
          <ResponsiveModalActions>
            <Button variant="default" type="button" onClick={() => setMode("view")}>
              Cancel
            </Button>
            <Button type="submit" loading={rename.isPending}>
              Save
            </Button>
          </ResponsiveModalActions>
        </form>
      ) : mode === "delete" ? (
        <Stack gap="sm">
          <p className="text-sm text-ink">
            Delete <span className="font-semibold">{title}</span>?
          </p>
          {/* The one sentence that has to be true before the button: the
              schema keeps the things (assets.room_id ON DELETE SET NULL) and
              derives their property from the room only while it is set, so
              they land in the property, not in the bin. */}
          <p className="text-sm text-ink-2">{roomDeleteWarning(count, title)}</p>
          {error && (
            <p role="alert" className="text-sm text-danger">
              {error}
            </p>
          )}
          <ResponsiveModalActions>
            <Button variant="default" type="button" onClick={() => setMode("view")}>
              Keep it
            </Button>
            <Button color="red" type="button" loading={remove.isPending} onClick={() => remove.mutate()}>
              Delete room
            </Button>
          </ResponsiveModalActions>
        </Stack>
      ) : (
        <Stack gap="sm">
          <p className="text-sm text-ink-3">
            {count === 0 ? "Nothing in here yet." : thingsLabel(count)}
            {room?.floor !== null && room?.floor !== undefined && ` · Floor ${room.floor}`}
          </p>

          {count > 0 && (
            <ul aria-label={`Things in ${title}`} className="divide-y divide-line rounded-token-md border border-line">
              {things.map((thing) => (
                <li key={thing.id} className="px-3 py-2.5">
                  <div className="flex items-center gap-3">
                    <span className="grid size-9 shrink-0 place-items-center rounded-[9px] bg-surface-2 text-ink-2">
                      <IconBox size={18} stroke={STROKE} aria-hidden />
                    </span>
                    <Link
                      href={`/dashboard/assets/${thing.id}`}
                      onClick={onClose}
                      className="flex min-h-11 min-w-0 flex-1 items-center gap-1 transition-colors hover:underline"
                    >
                      <span className="block text-sm font-medium text-ink [overflow-wrap:anywhere]">
                        {thing.name}
                      </span>
                      <IconChevronRight size={18} stroke={STROKE} className="shrink-0 text-ink-3" aria-hidden />
                    </Link>
                  </div>
                  {canWrite && room && (
                    <Select
                      aria-label={`Move ${thing.name} to another room`}
                      size="xs"
                      mt={6}
                      placeholder="Move to…"
                      value={null}
                      data={moveTargets(rooms, room.id)}
                      onChange={(value) => {
                        if (value === null || value === thing.room_id) return;
                        move.mutate({ thingId: thing.id, roomId: value });
                      }}
                      disabled={move.isPending && move.variables?.thingId === thing.id}
                      comboboxProps={{ withinPortal: true }}
                    />
                  )}
                </li>
              ))}
            </ul>
          )}

          {error && (
            <p role="alert" className="text-sm text-danger">
              {error}
            </p>
          )}

          {canWrite && (
            <Stack gap="xs">
              <Button
                onClick={() => {
                  onAddThing(room?.id);
                  onClose();
                }}
                leftSection={<IconPlus size={16} stroke={STROKE} />}
                aria-haspopup="dialog"
                className="max-md:min-h-11"
                fullWidth
              >
                {room ? `Add a thing to ${room.name}` : "Add a thing"}
              </Button>
              {room && (
                <div className="flex gap-2">
                  <Button
                    variant="default"
                    onClick={() => {
                      setName(room.name);
                      setError(null);
                      setMode("rename");
                    }}
                    leftSection={<IconPencil size={16} stroke={STROKE} />}
                    className="max-md:min-h-11 flex-1"
                  >
                    Rename
                  </Button>
                  <Button
                    variant="default"
                    color="red"
                    onClick={() => {
                      setError(null);
                      setMode("delete");
                    }}
                    leftSection={<IconTrash size={16} stroke={STROKE} />}
                    className="max-md:min-h-11 flex-1"
                  >
                    Delete
                  </Button>
                </div>
              )}
            </Stack>
          )}
          {/* The property id is what the sheet's things belong to; kept in the
              DOM so the sheet never renders without its subject. */}
          <span data-room-property={propertyId} className="sr-only" />
        </Stack>
      )}
    </ResponsiveModal>
  );
}
