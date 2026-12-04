package property

import (
	"encoding/json"
	"testing"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	"home-os/api/internal/auth"
)

// #6024: "a created property cannot be opened in the UI". The two things the
// UI depends on for that, pinned here without a database so the diagnosis
// cannot rot:
//
//  1. the LIST item carries the key `id` — the properties list builds its link
//     as `/dashboard/properties/${property.id}`
//     (apps/ui/app/(dashboard)/dashboard/properties/page.tsx:69 and :234). A
//     response that named it `property_id` or `ID` would make the href
//     `/dashboard/properties/undefined`;
//  2. the SINGLE-property response is the same object under `data`, which is
//     what the detail page reads as `propertyQuery.data?.data`
//     (apps/ui/app/(dashboard)/dashboard/properties/[id]/page.tsx:126).
//
// Both go through toPropertyResponse, the one place a property becomes JSON
// (handler.go:289), so this covers list, create and get alike.

func bareProperty(t *testing.T) *Property {
	t.Helper()
	return &Property{
		ID:          uuid.MustParse("11111111-2222-4333-8444-555555555555"),
		HouseholdID: uuid.MustParse("00000000-0000-4000-8000-0000000000aa"),
		Name:        "Newly Created House",
		// The acceptance case: a property created in the UI has a name and
		// nothing else — no rooms, no assets, no loans, no bills. Every
		// nullable field is nil, which must still serialize as JSON null (the
		// TS type is `string | null`, never absent).
	}
}

// jsonOf marshals v the way apierr.JSON does and decodes it back to a map.
func jsonOf(t *testing.T, v any) map[string]any {
	t.Helper()
	raw, err := json.Marshal(v)
	require.NoError(t, err)
	var out map[string]any
	require.NoError(t, json.Unmarshal(raw, &out))
	return out
}

func TestListedPropertyCarriesID(t *testing.T) {
	p := bareProperty(t)

	// The list wraps the array in {"data": [...]} (handler.go:356-360).
	listed := jsonOf(t, map[string]any{
		"data": []propertyResponse{toPropertyResponse(p, auth.RoleOwner)},
	})

	data, ok := listed["data"].([]any)
	require.True(t, ok, "list response must have a data array")
	require.Len(t, data, 1)

	item, ok := data[0].(map[string]any)
	require.True(t, ok)

	// The key the link is built from, and the value it must hold.
	require.Contains(t, item, "id", "the list item must carry `id`; the properties list links with ${property.id}")
	require.Equal(t, "11111111-2222-4333-8444-555555555555", item["id"])
	require.NotContains(t, item, "property_id", "the id is `id`, not `property_id`")
	require.NotContains(t, item, "ID", "the id is `id`, not the Go field name `ID`")
}

func TestSinglePropertyIsTheSameShapeUnderData(t *testing.T) {
	p := bareProperty(t)

	// GET/POST/PUT /api/v1/properties[/{id}] all answer {"data": <property>}
	// (handler.go:426-428, :398-400, :469).
	one := jsonOf(t, map[string]any{"data": toPropertyResponse(p, auth.RoleOwner)})

	item, ok := one["data"].(map[string]any)
	require.True(t, ok, "the detail response must be the property object under `data`")

	require.Equal(t, "11111111-2222-4333-8444-555555555555", item["id"])
	require.Equal(t, "Newly Created House", item["name"])

	// A bare property must still answer every key the TS type declares, as
	// null rather than absent, or the page's `property.x ?? fallback` reads
	// undefined where it means "not set" (types/property.ts:8-35).
	for _, key := range []string{
		"id", "household_id", "name", "created_at", "updated_at",
		"purchase_price", "purchase_date", "current_value", "down_payment",
		"mortgage_amount", "mortgage_rate", "mortgage_term_months",
		"mortgage_start_date", "mortgage_lender", "mortgage_account_number",
		"property_tax_annual", "property_tax_due_months",
		"insurance_annual", "insurance_provider", "hoa_fee_monthly",
	} {
		require.Contains(t, item, key, "a property with nothing set must still send %q", key)
	}
	require.Nil(t, item["current_value"], "an unset money field is null, not absent and not zero")
}

// A role without money read gets the identity fields and every money field as
// null (#4806). The id must survive that redaction, or the housesitter's list
// links nowhere.
func TestRedactedPropertyStillCarriesID(t *testing.T) {
	item := jsonOf(t, toPropertyResponse(bareProperty(t), auth.RoleVendor))

	require.Equal(t, "11111111-2222-4333-8444-555555555555", item["id"])
	require.Equal(t, "Newly Created House", item["name"])
	require.Nil(t, item["current_value"])
}
