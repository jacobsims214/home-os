"use client";

/**
 * Delete a guide (HOME-OS-6042).
 *
 * The one verb of the guides object that had no UI: `DELETE /api/v1/guides/{id}`
 * existed since #4479 and nothing in the app called it, so a guide written by
 * mistake could only be removed through the MCP tool or psql.
 *
 * Two things this deliberately does NOT do:
 *
 * 1. **Act on the first tap.** 049's cascade takes the guide's
 *    `guide_revisions` with it (and re-homes its notes, files, secrets, lists
 *    and links), so there is no undo. The confirm names the guide and says the
 *    saved versions go with it.
 * 2. **Leave the person on a dead page.** A successful delete routes to the
 *    list; the guide they deleted can no longer be loaded, and the reading
 *    view's "It may have been deleted" error would be alarming for something
 *    they did on purpose.
 *
 * Roles (#4689): the button is drawn for writers only, and the API refuses the
 * rest anyway — this component assumes its caller already checked, the same way
 * the Edit action does.
 */

import { useState } from "react";
import { useRouter } from "next/navigation";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { notifications } from "@mantine/notifications";
import { IconTrash } from "@tabler/icons-react";
import { apiFetch } from "@/lib/api";
import { guideKeys } from "@/lib/query-keys";
import ConfirmDialog from "@/components/ui/ConfirmDialog";

const STROKE = 1.75;

export default function GuideDeleteButton({
  guideId,
  title,
  className,
}: {
  guideId: string;
  /** Named in the confirm, so the dialog says WHAT is about to go. */
  title: string;
  className?: string;
}) {
  const router = useRouter();
  const queryClient = useQueryClient();
  const [confirming, setConfirming] = useState(false);

  const remove = useMutation({
    mutationFn: () => apiFetch<void>(`/api/v1/guides/${guideId}`, { method: "DELETE" }),
    onSuccess: () => {
      setConfirming(false);
      // The `guides` root, not just this id: the list and the reference list
      // share the section's page family (see guideKeys), so a narrower key
      // would leave the Guides count and the cards stale.
      queryClient.invalidateQueries({ queryKey: guideKeys.all });
      notifications.show({ message: "Guide deleted", color: "teal" });
      router.push("/dashboard/guides");
    },
    onError: (err: unknown) => {
      // Stay on the page: the guide still exists, so leaving would lie about
      // what happened. The notification carries the reason.
      setConfirming(false);
      notifications.show({
        title: "Couldn't delete it",
        message: err instanceof Error ? err.message : "Try again in a moment.",
        color: "red",
      });
    },
  });

  return (
    <>
      <button
        type="button"
        onClick={() => setConfirming(true)}
        aria-label="Delete this guide"
        className={className}
        data-guide-delete-button
      >
        <IconTrash size={20} stroke={STROKE} aria-hidden />
      </button>

      <ConfirmDialog
        open={confirming}
        onClose={() => setConfirming(false)}
        onConfirm={() => remove.mutate()}
        title="Delete guide"
        message={`Delete “${title}”? Its saved versions go with it. This cannot be undone.`}
        loading={remove.isPending}
      />
    </>
  );
}
