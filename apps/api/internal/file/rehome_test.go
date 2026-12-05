package file

// #6045 — a file whose subject was deleted stays reachable.
//
// rehome_entity_refs() (packages/db/migrations/038, body last replaced by 070)
// re-points a file from ('vehicle', <id>) to ('household', household_id) when
// the vehicle row is deleted. The claim this ticket audits is that the
// documents hub still shows that file afterwards, and that it can still be
// opened and deleted.
//
// Why that is not obvious from the trigger alone: GET /files filters by
// household AND, when the caller passes entity_type/entity_id, by the subject.
// If the hub asked for one subject, a re-homed file would drop out of the list
// while remaining perfectly readable by id — the worst kind of missing
// document, since nothing errors. The hub calls GET /files with NO entity
// filter (apps/ui/lib/documents/api.ts:97 -> useDocuments), so the household
// filter is the only one that applies. This test pins both halves:
//
//   1. the file is NOT in the deleted subject's list any more (it moved);
//   2. it IS in the household's unfiltered list, and GetFileContent still
//      returns its bytes — so the hub's row, the detail page and the Download
//      button all keep working;
//   3. it now reads as attached to the household, so the detail page says
//      "The whole family" (apps/ui/lib/documents/entity-links.ts:79) instead
//      of linking to a page for a vehicle that no longer exists.
//
// Needs TEST_DATABASE_URL with every migration applied, like the rest of this
// package's integration tests; skips without it.

import (
	"context"
	"testing"

	"github.com/google/uuid"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestDeletedSubjectFileIsRehomedAndStillReachable(t *testing.T) {
	pool := testDB(t)
	ctx := context.Background()
	hh := household(t, pool)

	var vehicleID uuid.UUID
	require.NoError(t, pool.QueryRow(ctx,
		`INSERT INTO vehicles (household_id, make, model) VALUES ($1, 'Subaru', 'Outback') RETURNING id`,
		hh).Scan(&vehicleID))

	repo := NewRepo(pool)
	body := "Outback service record — 30,000 km"
	created, err := repo.CreateFile(ctx, hh, &File{
		Name: "outback-service.txt", ContentType: "text/plain",
		EntityType: "vehicle", EntityID: vehicleID,
	}, []byte(body))
	require.NoError(t, err)
	require.Equal(t, "vehicle", created.EntityType, "the file starts out attached to the vehicle")

	// Before: the vehicle's own Files section lists it.
	before, err := repo.ListFiles(ctx, hh, ListFilter{EntityType: "vehicle", EntityID: vehicleID})
	require.NoError(t, err)
	require.Len(t, before, 1, "before the delete, the vehicle's list holds the file")

	// Delete the subject. The AFTER DELETE trigger does the re-homing.
	_, err = pool.Exec(ctx, `DELETE FROM vehicles WHERE id = $1`, vehicleID)
	require.NoError(t, err)

	// 1. It is gone from the dead subject's list, not left pointing at a
	//    row that no longer exists.
	after, err := repo.ListFiles(ctx, hh, ListFilter{EntityType: "vehicle", EntityID: vehicleID})
	require.NoError(t, err)
	assert.Empty(t, after, "a re-homed file is not still listed under the deleted vehicle")

	// 2. The hub's query — household only, no entity filter
	//    (apps/ui/lib/documents/api.ts:97) — still returns it.
	hub, err := repo.ListFiles(ctx, hh, ListFilter{})
	require.NoError(t, err)
	require.Len(t, hub, 1, "the re-homed file is still in the household's documents list")
	assert.Equal(t, created.ID, hub[0].ID)
	assert.Equal(t, "household", hub[0].EntityType, "rehome_entity_refs re-pointed it at the family")
	assert.Equal(t, hh, hub[0].EntityID, "entity_id is the household's own id")
	assert.Equal(t, int64(len(body)), hub[0].Size, "size survives the re-home — the row shows it")
	assert.Equal(t, "text/plain", hub[0].ContentType, "content type survives the re-home")

	// 3. Open/download still works: the bytes come back by id, which is what
	//    GET /files/{id}/content does for the preview and the Download button.
	got, err := repo.GetFileContent(ctx, hh, created.ID)
	require.NoError(t, err)
	require.NotNil(t, got, "a re-homed file's bytes are still readable")
	assert.Equal(t, body, string(got))

	// And deleting it still works from the family list — the last action the
	// ticket asks for, on the row a person actually sees.
	require.NoError(t, repo.DeleteFile(ctx, hh, created.ID))
	var remaining int
	require.NoError(t, pool.QueryRow(ctx,
		`SELECT count(*) FROM files WHERE id = $1`, created.ID).Scan(&remaining))
	assert.Zero(t, remaining, "a re-homed file can be deleted from where it now appears")
}

// A re-homed file must not be reachable from another household: the re-home
// keeps household_id, and every read is household-scoped.
func TestRehomedFileStaysInItsOwnHousehold(t *testing.T) {
	pool := testDB(t)
	ctx := context.Background()
	hh := household(t, pool)
	other := household(t, pool)

	var vehicleID uuid.UUID
	require.NoError(t, pool.QueryRow(ctx,
		`INSERT INTO vehicles (household_id, make) VALUES ($1, 'Honda') RETURNING id`,
		hh).Scan(&vehicleID))

	repo := NewRepo(pool)
	created, err := repo.CreateFile(ctx, hh, &File{
		Name: "civic.txt", ContentType: "text/plain",
		EntityType: "vehicle", EntityID: vehicleID,
	}, []byte("Civic recall notice"))
	require.NoError(t, err)

	_, err = pool.Exec(ctx, `DELETE FROM vehicles WHERE id = $1`, vehicleID)
	require.NoError(t, err)

	// The other family's list does not gain it, and cannot read its bytes.
	theirs, err := repo.ListFiles(ctx, other, ListFilter{})
	require.NoError(t, err)
	assert.Empty(t, theirs, "a re-home never moves a file between families")

	bytes, err := repo.GetFileContent(ctx, other, created.ID)
	require.NoError(t, err)
	assert.Nil(t, bytes, "another household cannot read a re-homed file's bytes")
}
