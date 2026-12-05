package secret

// Guard for the invariant that matters more than any button in this package:
// NO list/index response may carry a secret's value, in plaintext or in
// ciphertext. Two layers are pinned here.
//
//  1. The wire shape of SecretListItem (what GET /api/v1/secrets marshals) is
//     an exact whitelist. A future field added to the struct fails this test
//     until someone consciously decides it may travel in a list — so a value
//     column can never be appended by accident.
//  2. metaColumns (repo.go), the only column list shared by ListSecrets and the
//     agent-share paths, never names a value column.
//
// TestListSecrets_NeverCarriesTheValue (integration, needs TEST_DATABASE_URL)
// then proves it end to end through the handler: the list body lacks the
// ciphertext while GetSecret still returns it, so the assertion cannot pass
// vacuously.

import (
	"encoding/json"
	"sort"
	"strings"
	"testing"
	"time"
)

// listItemWireKeys is the complete set of JSON keys SecretListItem may emit.
// Adding to this list is a security decision, not a refactor.
var listItemWireKeys = []string{
	"agent_shared_at",
	"created_at",
	"entity_id",
	"entity_type",
	"household_id",
	"id",
	"key_version",
	"name",
	"secret_type",
	"shared_with_agents",
	"updated_at",
}

func TestSecretListItem_WireShapeHasNoValue(t *testing.T) {
	// Populate the optional field too: agent_shared_at is omitempty, so a zero
	// value would hide it and shrink the whitelist by accident.
	sharedAt := time.Unix(0, 0).UTC()
	item := &SecretListItem{Name: "Netflix", SecretType: SecretTypeLogin, AgentSharedAt: &sharedAt}
	b, err := json.Marshal(item)
	if err != nil {
		t.Fatal(err)
	}

	var got map[string]json.RawMessage
	if err := json.Unmarshal(b, &got); err != nil {
		t.Fatal(err)
	}
	keys := make([]string, 0, len(got))
	for k := range got {
		keys = append(keys, k)
	}
	sort.Strings(keys)

	if strings.Join(keys, ",") != strings.Join(listItemWireKeys, ",") {
		t.Fatalf("SecretListItem wire shape changed — a list response must never gain a value field\n got  %v\n want %v", keys, listItemWireKeys)
	}

	// Belt and braces: name the columns that must not appear under any spelling.
	for _, forbidden := range []string{"encrypted_data", "ciphertext", "iv", "value", "password", "key_hash", "verifier", "key_salt"} {
		if _, ok := got[forbidden]; ok {
			t.Fatalf("SecretListItem emits %q; list responses are metadata only", forbidden)
		}
	}
}

func TestMetaColumns_NoValueColumns(t *testing.T) {
	// metaColumns is the single list-column constant shared by ListSecrets and
	// the agent-share UPDATE/SELECT paths. Nothing that holds a value may be in
	// it, or a list response would carry ciphertext.
	for _, col := range strings.Split(metaColumns, ",") {
		col = strings.TrimSpace(col)
		// "agent_ciphertext IS NOT NULL" is a boolean (shared flag), never the
		// blob itself — that is the one allowed mention.
		if col == "agent_ciphertext IS NOT NULL" {
			continue
		}
		switch col {
		case "encrypted_data", "iv", "agent_ciphertext":
			t.Fatalf("metaColumns selects %q; a list response must never carry a secret value", col)
		}
	}
	if strings.Contains(metaColumns, "encrypted_data") {
		t.Fatalf("metaColumns mentions encrypted_data: %s", metaColumns)
	}
}

func TestSecret_WireShapeCarriesTheBlob(t *testing.T) {
	// The counterweight to the two tests above: the SINGLE-record type does
	// carry the blob (the browser needs it to decrypt client-side). If this
	// ever stops being true, the reveal flow is broken rather than secured.
	b, err := json.Marshal(&Secret{Name: "Netflix", EncryptedData: []byte("ciphertext"), IV: []byte("123456789012")})
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{`"encrypted_data"`, `"iv"`} {
		if !strings.Contains(string(b), want) {
			t.Fatalf("Secret no longer emits %s; GET /secrets/{id} could not be decrypted by the browser: %s", want, b)
		}
	}
}
