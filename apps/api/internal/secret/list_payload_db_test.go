package secret

// End-to-end proof of the list-payload invariant, through the real handler and
// repo (needs TEST_DATABASE_URL; skipped otherwise). The pure-shape tests in
// list_payload_test.go pin the struct; this one pins the actual HTTP body.

import (
	"encoding/json"
	"net/http"
	"strings"
	"testing"
)

// TestListSecrets_NeverCarriesTheValue stores a secret whose ciphertext is a
// recognisable marker, then asserts:
//
//   - GET /api/v1/secrets (list, both household-wide and entity-scoped) does
//     not contain that marker, and contains no encrypted_data/iv key at all;
//   - GET /api/v1/secrets/{id} DOES contain it, so the list assertion is not
//     passing because nothing was stored.
//
// This is the regression guard for "a household credential list that returns
// every password in one JSON payload".
func TestListSecrets_NeverCarriesTheValue(t *testing.T) {
	pool := keyTestDB(t)
	h := NewHandler(NewRepo(pool))

	hid := newHousehold(t, pool)
	owner := newMember(t, pool, hid, "owner")

	// Stand-in for a browser AES-GCM blob: high-entropy-looking, unique marker.
	const marker = "CIPHERTEXT-MARKER-9f3a1c7e-do-not-list"
	blob := []byte(marker)
	iv := []byte("123456789012")

	code, body := do(t, h.CreateSecret, owner, http.MethodPost, "", map[string]any{
		"encrypted_data": blob, "iv": iv,
		"key_version": 1, "name": "Bank login", "secret_type": "login",
	})
	if code != http.StatusCreated {
		t.Fatalf("create: %d %s", code, body)
	}
	var created struct{ Data Secret }
	if err := json.Unmarshal([]byte(body), &created); err != nil {
		t.Fatal(err)
	}
	sid := created.Data.ID.String()

	// Both list shapes: household-wide (no filter) and entity-scoped.
	for _, id := range []string{"", hid.String()} {
		code, listBody := do(t, h.ListSecrets, owner, http.MethodGet, id, nil)
		if code != http.StatusOK {
			t.Fatalf("list(%q): %d %s", id, code, listBody)
		}
		if !strings.Contains(listBody, "Bank login") {
			t.Fatalf("list(%q) does not contain the secret at all, so the leak check is vacuous: %s", id, listBody)
		}
		if strings.Contains(listBody, marker) {
			t.Fatalf("LIST LEAKS THE CIPHERTEXT (entity_id=%q): %s", id, listBody)
		}
		for _, forbidden := range []string{`"encrypted_data"`, `"iv"`, `"agent_ciphertext"`} {
			if strings.Contains(listBody, forbidden) {
				t.Fatalf("LIST contains %s (entity_id=%q): %s", forbidden, id, listBody)
			}
		}
	}

	// Counterweight: the single-record read does return the blob.
	code, detail := do(t, h.GetSecret, owner, http.MethodGet, sid, nil)
	if code != http.StatusOK {
		t.Fatalf("get: %d %s", code, detail)
	}
	if !strings.Contains(detail, `"encrypted_data"`) || !strings.Contains(detail, marker) {
		t.Fatalf("GET /secrets/{id} did not return the ciphertext, so reveal is broken: %s", detail)
	}
	// Even the detail response must not carry the server-side agent copy.
	if strings.Contains(detail, "agent_ciphertext") {
		t.Fatalf("detail leaks agent_ciphertext column: %s", detail)
	}
}
