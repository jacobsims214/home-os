package auth_test

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"

	"home-os/mcp/internal/auth"
)

// The revoke path, proved without a database.
//
// The two halves of "a revoked agent token stops working" live in different
// binaries: the UI's DELETE /api/v1/agent-tokens/{id} runs in apps/api
// (internal/agenttoken/repo.go, Revoke) and the check runs in apps/mcp
// (internal/auth.VerifyAgentToken). Both existing suites that cover revoke
// need a live Postgres (apps/api/internal/agenttoken/handler_test.go:
// TEST_DATABASE_URL; apps/mcp/internal/server/auth_middleware_test.go:
// testcontainers), so on a machine with no Docker the property is untested.
//
// These tests close that gap:
//   1. the verifier refuses a token whose row carries revoked_at, reading the
//      value from the row it looked up by token_hash (fake DB, no server);
//   2. the API's revoke UPDATE and the verifier's lookup agree on the table and
//      column, asserted against the real source (a contract test, so a rename
//      on either side fails here instead of silently un-revoking every token).

// fakeRow fills VerifyAgentToken's scan destinations from a row definition, so
// the verifier can run against a token row without a database.
type fakeRow struct {
	tokenID     string
	hash        []byte
	userID      string
	householdID string
	scopes      []string
	revokedAt   *time.Time
	expiresAt   *time.Time
	lastUsedAt  *time.Time
	email       string
	name        string
	active      bool
	role        *string
	now         time.Time
}

func (r fakeRow) Scan(dest ...any) error {
	// Order mirrors the SELECT in VerifyAgentToken (auth.go).
	*dest[0].(*string) = r.tokenID
	*dest[1].(*[]byte) = r.hash
	*dest[2].(*string) = r.userID
	*dest[3].(*string) = r.householdID
	*dest[4].(*[]string) = r.scopes
	*dest[5].(**time.Time) = r.revokedAt
	*dest[6].(**time.Time) = r.expiresAt
	*dest[7].(**time.Time) = r.lastUsedAt
	*dest[8].(*string) = r.email
	*dest[9].(*string) = r.name
	*dest[10].(*bool) = r.active
	*dest[11].(**string) = r.role
	*dest[12].(*time.Time) = r.now
	return nil
}

// fakeDB is the auth.DB the verifier needs, backed by one row.
type fakeDB struct {
	row     fakeRow
	lookups int
}

func (d *fakeDB) QueryRow(_ context.Context, _ string, _ ...any) pgx.Row {
	d.lookups++
	return d.row
}

func (d *fakeDB) Exec(_ context.Context, _ string, _ ...any) (pgconn.CommandTag, error) {
	return pgconn.CommandTag{}, nil
}

// revokedAgentToken is the row the API's Revoke leaves behind: the same row as
// a live token, with revoked_at set (repo.go: `SET revoked_at = COALESCE(...)`).
func revokedAgentToken(t *testing.T, revokedAt *time.Time) (*fakeDB, string) {
	t.Helper()
	raw := newAgentToken(t)
	role := "family_member"
	return &fakeDB{row: fakeRow{
		tokenID:     "8f14e45f-ea3b-4c1d-9a2f-1b2c3d4e5f60",
		hash:        auth.HashAgentToken(raw),
		userID:      "00000000-0000-0000-0000-0000000000a1",
		householdID: "00000000-0000-0000-0000-0000000000b1",
		scopes:      []string{auth.ScopeRead, auth.ScopeWrite},
		revokedAt:   revokedAt,
		email:       "member@test.local",
		name:        "Member",
		active:      true,
		role:        &role,
		now:         time.Now(),
	}}, raw
}

func TestVerifyAgentToken_RevokedRowIsRefusedWithoutADatabase(t *testing.T) {
	revoked := time.Now().Add(-time.Minute)

	db, raw := revokedAgentToken(t, &revoked)
	if _, err := auth.VerifyAgentToken(context.Background(), db, raw); !errors.Is(err, auth.ErrInvalidAgentToken) {
		t.Fatalf("revoked token err = %v, want ErrInvalidAgentToken (a 401, not a 500)", err)
	}
	if db.lookups != 1 {
		t.Fatalf("lookups = %d, want 1: the verifier must read the token's row, the one revoke writes", db.lookups)
	}

	// The same row, not revoked, is accepted: the refusal above is caused by
	// revoked_at and nothing else about the fixture.
	live, rawLive := revokedAgentToken(t, nil)
	claims, err := auth.VerifyAgentToken(context.Background(), live, rawLive)
	if err != nil {
		t.Fatalf("live token refused: %v", err)
	}
	if claims.AgentTokenID != live.row.tokenID || !claims.CanWrite() {
		t.Fatalf("claims = %+v, want the row's id and the write scope", claims)
	}
}

// TestRevokeAndVerifyShareTheRow pins the contract between the two binaries: the
// API's Revoke marks agent_tokens.revoked_at, and the MCP's verifier reads that
// column from agent_tokens. A rename on either side would leave revoked tokens
// working, and nothing else in the suite would notice.
func TestRevokeAndVerifyShareTheRow(t *testing.T) {
	repo := sourceContaining(t, "../../../api/internal/agenttoken/repo.go", "UPDATE agent_tokens")
	if !strings.Contains(repo, "SET revoked_at") {
		t.Fatal("apps/api Revoke no longer sets agent_tokens.revoked_at")
	}
	// Revoke must stay scoped to the owner, or one member could kill another's token.
	if !strings.Contains(repo, "user_id = $3") {
		t.Fatal("apps/api Revoke is no longer scoped to the owning user")
	}

	verify := sourceContaining(t, "auth.go", "FROM agent_tokens t")
	if !strings.Contains(verify, "t.revoked_at") {
		t.Fatal("VerifyAgentToken no longer reads agent_tokens.revoked_at")
	}
	if !strings.Contains(verify, "revokedAt != nil") {
		t.Fatal("VerifyAgentToken no longer refuses a revoked token")
	}
}

// sourceContaining reads a source file the test needs to inspect, skipping when
// the file is not in this checkout (a module-only copy of apps/mcp).
func sourceContaining(t *testing.T, path, marker string) string {
	t.Helper()
	body, err := os.ReadFile(filepath.Clean(path))
	if err != nil {
		t.Skipf("%s not in this checkout: %v", path, err)
	}
	if !strings.Contains(string(body), marker) {
		t.Fatalf("%s does not contain %q", path, marker)
	}
	return string(body)
}
