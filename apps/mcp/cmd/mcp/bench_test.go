package main

// MCP latency benchmark (#4386).
//
// TestMCPLatency calls every tool in wantTools through the production HTTP
// handler (Origin check, Bearer auth with a signed OIDC token and the
// membership lookup, the stateless Streamable HTTP transport) against a
// household seeded with a year of a busy family's data, next to three equally
// busy neighbour households, and reports p50/p95 per tool. It fails when a
// tool's p95 exceeds the budget in a way that reproduces (see benchPass and
// newBenchPass).
//
// It also reports the tools/list payload with and without outputSchema, and
// traces every SQL statement each tool runs: per-tool query counts, and
// EXPLAIN (ANALYZE, BUFFERS) for the slowest statements, the input for index
// work.
//
// It is skipped unless BENCH=1:
//
//	BENCH=1 go test ./cmd/mcp -run TestMCPLatency -count=1 -v
//	make -C apps/mcp bench
//
// Knobs: BENCH_N calls per tool (default 50), BENCH_P95_MS budget (default
// 100), BENCH_RETRIES confirmation passes after an over-budget pass (default
// 1, 0 disables them), BENCH_EXPLAIN_MS explain statements slower than this
// (default 2), BENCH_REPORT write the markdown report to this path.

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"regexp"
	"slices"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"home-os/mcp/internal/config"
	"home-os/mcp/internal/credential"
	"home-os/mcp/internal/server"
	"home-os/mcp/internal/testutil"
)

const benchWarmup = 2

func envInt(name string, def int) int {
	if v, err := strconv.Atoi(os.Getenv(name)); err == nil && v > 0 {
		return v
	}
	return def
}

// envIntMin is envInt for a knob where 0 is a meaningful value (BENCH_RETRIES
// turns the confirmation pass off).
func envIntMin(name string, def, lo int) int {
	if v, err := strconv.Atoi(os.Getenv(name)); err == nil && v >= lo {
		return v
	}
	return def
}

// benchCase is one tool and how to build the arguments of its i-th call.
type benchCase struct {
	tool string
	args func(i int) map[string]any
}

func benchCases(f benchFixtures, today time.Time) []benchCase {
	day := func(offset int) string { return today.AddDate(0, 0, offset).Format("2006-01-02") }
	month := today.Format("2006-01")
	at := func(i int) string {
		return today.AddDate(0, 1, i%28).Add(15 * time.Hour).Format(time.RFC3339)
	}
	pick := func(ids []string, i int) string { return ids[i] }
	static := func(m map[string]any) func(int) map[string]any { return func(int) map[string]any { return m } }

	return []benchCase{
		{"activity_find", static(map[string]any{"since": day(-7)})},
		{"agenda_get", static(map[string]any{"from": day(0), "to": day(30)})},
		{"asset_create", func(i int) map[string]any {
			return map[string]any{"name": fmt.Sprintf("Bench blender %d", i), "category": "appliance", "property_id": f.Property, "purchase_price": 49.99}
		}},
		{"asset_delete", func(i int) map[string]any { return map[string]any{"asset_id": pick(f.DisposableAssets, i)} }},
		{"asset_find", static(map[string]any{"query": "furnace"})},
		{"asset_update", func(i int) map[string]any { return map[string]any{"asset_id": f.Asset, "current_value": 100 + i} }},
		{"bill_create", func(i int) map[string]any {
			return map[string]any{"name": fmt.Sprintf("Bench bill %d", i), "amount": 12.5, "due_day": 1 + i%28}
		}},
		{"bill_delete", func(i int) map[string]any { return map[string]any{"bill_id": pick(f.DisposableBills, i)} }},
		{"bill_find", static(map[string]any{"due_within_days": 14})},
		{"bill_pay", func(i int) map[string]any { return map[string]any{"bill_id": pick(f.PayableBills, i)} }},
		{"bill_update", func(i int) map[string]any { return map[string]any{"bill_id": f.Bill, "amount": 100 + i} }},
		{"budget_set_category", func(i int) map[string]any {
			return map[string]any{"category": "Groceries", "monthly_amount": 600 + i}
		}},
		{"budget_summary", static(map[string]any{"month": month})},
		{"calendar_create", func(i int) map[string]any { return map[string]any{"name": fmt.Sprintf("Bench calendar %d", i)} }},
		{"calendar_find", static(map[string]any{})},
		{"calendar_find_free_time", static(map[string]any{"from": day(1), "to": day(7), "duration_minutes": 120})},
		{"contact_create", func(i int) map[string]any {
			// Not a plumber: contact_find trade=plumbing runs after this and
			// must measure the same 10 seeded plumbers on every run.
			return map[string]any{"name": fmt.Sprintf("Bench contact %d", i), "trades": []any{"Piano Tuner"}, "phone": "555-0100"}
		}},
		{"contact_delete", func(i int) map[string]any { return map[string]any{"contact_id": pick(f.DisposableContacts, i)} }},
		{"contact_find", static(map[string]any{"trade": "plumbing"})},
		{"contact_update", func(i int) map[string]any {
			return map[string]any{"contact_id": f.Contact, "phone": fmt.Sprintf("555-02%02d", i%100)}
		}},
		{"credential_find", static(map[string]any{"query": "wi-fi"})},
		{"credential_reveal", static(map[string]any{"credential_id": f.Credential})},
		{"document_delete", func(i int) map[string]any { return map[string]any{"document_id": pick(f.DisposableDocuments, i)} }},
		{"document_find", static(map[string]any{"query": "insurance"})},
		{"document_get", static(map[string]any{"document_id": f.Document})},
		{"document_update", func(i int) map[string]any {
			return map[string]any{"document_id": f.Document, "title": fmt.Sprintf("Bench policy %d", i), "tags": []string{"bench"}}
		}},
		{"document_upload", func(i int) map[string]any {
			return map[string]any{"name": fmt.Sprintf("bench-%d.txt", i), "text": "Bench uploaded document " + strconv.Itoa(i), "category": "receipt"}
		}},
		{"event_create", func(i int) map[string]any {
			s := at(i)
			e, _ := time.Parse(time.RFC3339, s)
			return map[string]any{"title": fmt.Sprintf("Bench event %d", i), "start": s, "end": e.Add(time.Hour).Format(time.RFC3339), "calendar_id": f.Calendar}
		}},
		{"event_delete", func(i int) map[string]any { return map[string]any{"event_id": pick(f.DisposableEvents, i)} }},
		{"event_find", static(map[string]any{"from": day(0), "to": day(30)})},
		{"event_update", func(i int) map[string]any {
			return map[string]any{"event_id": f.Event, "location": fmt.Sprintf("Room %d", i)}
		}},
		{"family_overview", static(map[string]any{})},
		{"family_update", func(i int) map[string]any { return map[string]any{"name": fmt.Sprintf("The Bench Family %d", i)} }},
		{"guide_create", func(i int) map[string]any {
			return map[string]any{"title": fmt.Sprintf("Bench guide %d", i), "body": "1. Bench step.\n2. Another step.", "tags": []string{"bench"}}
		}},
		{"guide_delete", func(i int) map[string]any { return map[string]any{"guide_id": pick(f.DisposableGuides, i)} }},
		{"guide_find", static(map[string]any{"query": "how do I replace the furnace filter"})},
		{"guide_get", static(map[string]any{"guide_id": f.Guide})},
		{"guide_update", func(i int) map[string]any {
			return map[string]any{"guide_id": f.Guide, "body": fmt.Sprintf("Step. Revision %d.", i), "change_note": "bench"}
		}},
		{"kb_get", static(map[string]any{"path": "how-to/bench-vet"})},
		{"kb_list", static(map[string]any{})},
		{"kb_search", static(map[string]any{"query": "what do we do if the furnace stops working in winter"})},
		{"kb_write", func(i int) map[string]any {
			return map[string]any{"path": fmt.Sprintf("how-to/bench-%d", i), "title": fmt.Sprintf("Bench doc %d", i),
				"body": "Call the bench plumber. " + strconv.Itoa(i), "tags": []any{"bench"}}
		}},
		{"list_add_items", func(i int) map[string]any {
			return map[string]any{"list_id": "grocery", "items": []any{map[string]any{"text": fmt.Sprintf("Bench item %d", i)}, "milk"}}
		}},
		{"list_check_items", func(i int) map[string]any {
			return map[string]any{"list_id": f.List, "texts": []string{fmt.Sprintf("Grocery item %d", 1+i%40)}, "checked": i%2 == 0}
		}},
		{"list_create", func(i int) map[string]any {
			return map[string]any{"name": fmt.Sprintf("Bench list %d", i), "kind": "todo"}
		}},
		{"list_find", static(map[string]any{"kind": "grocery"})},
		{"list_get", static(map[string]any{"list_id": "Grocery", "checked": "open"})},
		{"list_remove_items", func(i int) map[string]any {
			return map[string]any{"list_id": f.List, "item_ids": []string{pick(f.DisposableListItems, i)}}
		}},
		{"list_update", func(i int) map[string]any {
			return map[string]any{"list_id": f.List, "kind": []string{"grocery", "shopping"}[i%2]}
		}},
		{"list_update_item", func(i int) map[string]any { return map[string]any{"item_id": f.ListItem, "quantity": 1 + i} }},
		{"loan_create", func(i int) map[string]any {
			return map[string]any{"name": fmt.Sprintf("Bench loan %d", i), "original_amount": 1000, "remaining_balance": 500}
		}},
		{"loan_delete", func(i int) map[string]any { return map[string]any{"loan_id": pick(f.DisposableLoans, i)} }},
		{"loan_find", static(map[string]any{})},
		{"loan_update", func(i int) map[string]any { return map[string]any{"loan_id": f.Loan, "remaining_balance": 240000 - i} }},
		{"maintenance_complete", func(i int) map[string]any {
			return map[string]any{"task_id": pick(f.PendingTasks, i), "cost": 25}
		}},
		{"maintenance_create", func(i int) map[string]any {
			return map[string]any{"name": fmt.Sprintf("Bench chore %d", i), "due_date": day(10 + i%30), "property_id": f.Property}
		}},
		{"maintenance_delete", func(i int) map[string]any { return map[string]any{"task_id": pick(f.DisposableTasks, i)} }},
		{"maintenance_find", static(map[string]any{"due_within_days": 30})},
		{"maintenance_update", func(i int) map[string]any {
			return map[string]any{"task_id": f.Task, "description": fmt.Sprintf("Updated %d", i)}
		}},
		{"meal_build_grocery_list", func(i int) map[string]any {
			return map[string]any{"from": day(i % 30), "to": day(i%30 + 6), "slots": []any{"dinner"}}
		}},
		{"meal_rate", func(i int) map[string]any {
			return map[string]any{"date": day(-1 - i%30), "slot": "dinner", "person_id": f.Person, "rating": 1 + i%5}
		}},
		{"meal_set", func(i int) map[string]any {
			return map[string]any{"meals": []any{
				map[string]any{"date": day(i % 60), "slot": "lunch", "recipe_id": f.Recipe},
				map[string]any{"date": day(i % 60), "slot": "snack", "text": fmt.Sprintf("Bench snack %d", i)},
			}}
		}},
		{"meal_suggest", func(i int) map[string]any {
			return map[string]any{"date": day(i % 30), "slot": "dinner", "max_minutes": 60}
		}},
		{"note_create", func(i int) map[string]any {
			return map[string]any{"title": fmt.Sprintf("Bench note %d", i), "content": "Remember the bench."}
		}},
		{"note_delete", func(i int) map[string]any { return map[string]any{"note_id": pick(f.DisposableNotes, i)} }},
		{"note_find", static(map[string]any{"query": "passports"})},
		{"note_get", static(map[string]any{"note_id": f.Note})},
		{"note_update", func(i int) map[string]any {
			return map[string]any{"note_id": f.Note, "append_text": fmt.Sprintf("line %d", i)}
		}},
		{"notification_find", static(map[string]any{"unread_only": true})},
		{"notification_get", func(i int) map[string]any {
			return map[string]any{"notification_id": pick(f.UnreadNotifications, i)}
		}},
		{"notification_mark_read", func(i int) map[string]any {
			return map[string]any{"notification_ids": []string{pick(f.UnreadNotifications, i)}}
		}},
		{"person_create", func(i int) map[string]any {
			return map[string]any{"display_name": fmt.Sprintf("Bench kid %d", i), "relationship": "child", "birthdate": "2018-05-01"}
		}},
		{"person_delete", func(i int) map[string]any { return map[string]any{"person_id": pick(f.DisposablePeople, i)} }},
		{"person_find", static(map[string]any{})},
		{"person_get", static(map[string]any{"person_id": "Nora"})},
		{"person_update", func(i int) map[string]any {
			return map[string]any{"person_id": f.Person, "grade": strconv.Itoa(1 + i%12),
				"add_preferences": []any{map[string]any{"kind": "like", "item": fmt.Sprintf("Bench food %d", i%5)}}}
		}},
		{"pet_create", func(i int) map[string]any {
			return map[string]any{"name": fmt.Sprintf("Bench pup %d", i), "species": "dog", "vet_name": "Bench Vet Clinic"}
		}},
		{"pet_delete", func(i int) map[string]any { return map[string]any{"pet_id": pick(f.DisposablePets, i)} }},
		{"pet_find", static(map[string]any{})},
		{"pet_update", func(i int) map[string]any {
			return map[string]any{"pet_id": f.Pet, "notes": fmt.Sprintf("Bench note %d", i)}
		}},
		{"property_create", func(i int) map[string]any {
			return map[string]any{"name": fmt.Sprintf("Bench property %d", i), "property_type": "rental", "rooms": []string{"Kitchen", "Den"}}
		}},
		{"property_delete", func(i int) map[string]any { return map[string]any{"property_id": pick(f.DisposableProperties, i)} }},
		{"property_find", static(map[string]any{})},
		{"property_update", func(i int) map[string]any {
			return map[string]any{"property_id": f.Property, "current_value": 420000 + i, "add_rooms": []string{"Office"}}
		}},
		{"recipe_create", func(i int) map[string]any {
			return map[string]any{"name": fmt.Sprintf("Bench recipe %d", i), "servings": 4, "total_minutes": 30,
				"ingredients": []any{map[string]any{"item": "pasta", "quantity": 1, "unit": "lb"}, "2 cups tomato sauce"},
				"steps":       []any{"Boil the pasta.", "Add the sauce."}, "tags": []any{"bench"}}
		}},
		{"recipe_delete", func(i int) map[string]any { return map[string]any{"recipe_id": pick(f.DisposableRecipes, i)} }},
		{"recipe_find", static(map[string]any{"ingredient": "chicken"})},
		{"recipe_get", static(map[string]any{"recipe_id": f.Recipe})},
		{"recipe_update", func(i int) map[string]any { return map[string]any{"recipe_id": f.Recipe, "servings": 1 + i%12} }},
		{"room_delete", func(i int) map[string]any { return map[string]any{"room_id": pick(f.DisposableRooms, i)} }},
		{"search_all", static(map[string]any{"query": "insurance"})},
		{"vehicle_create", func(i int) map[string]any {
			return map[string]any{"make": "Bench", "model": fmt.Sprintf("Wagon %d", i), "year": 2015 + i%10, "license_plate": fmt.Sprintf("BEN%03d", i)}
		}},
		{"vehicle_delete", func(i int) map[string]any { return map[string]any{"vehicle_id": pick(f.DisposableVehicles, i)} }},
		{"vehicle_find", static(map[string]any{})},
		{"vehicle_update", func(i int) map[string]any {
			return map[string]any{"vehicle_id": f.Vehicle, "current_value": 18000 - i}
		}},
	}
}

func TestMCPLatency(t *testing.T) {
	if os.Getenv("BENCH") != "1" {
		t.Skip("MCP latency benchmark: set BENCH=1 to run")
	}
	n := envInt("BENCH_N", 50)
	budget := time.Duration(envInt("BENCH_P95_MS", 100)) * time.Millisecond
	retries := envIntMin("BENCH_RETRIES", 1, 0)
	explainOver := time.Duration(envInt("BENCH_EXPLAIN_MS", 2)) * time.Millisecond
	// Every pass makes benchWarmup untimed calls per tool before its n timed
	// ones, and each write tool consumes one seeded row per call, so the seed
	// has to cover the worst case: an initial pass plus every confirmation.
	calls := 1 + (retries+1)*(benchWarmup+n)

	// Seed: the measured household plus three equally busy neighbours, so
	// household_id filters are as selective as in a shared instance.
	pool := testutil.NewPool(t)
	seedStart := time.Now()
	_, hh := testutil.SeedHousehold(t, pool)
	seedBusyFamily(t, pool, hh.HouseholdID, hh.UserID, calls)
	for range 3 {
		_, other := testutil.SeedHousehold(t, pool)
		seedBusyFamily(t, pool, other.HouseholdID, other.UserID, calls)
	}
	if _, err := pool.Exec(context.Background(), `ANALYZE`); err != nil {
		t.Fatalf("analyze: %v", err)
	}
	fx := loadFixtures(t, pool, hh.HouseholdID)
	agentKey, secretLen := seedSharedCredential(t, pool, hh.HouseholdID, &fx)
	for name, ids := range map[string][]string{
		"disposable assets": fx.DisposableAssets, "disposable bills": fx.DisposableBills,
		"disposable loans": fx.DisposableLoans, "disposable tasks": fx.DisposableTasks,
		"disposable notes": fx.DisposableNotes, "disposable events": fx.DisposableEvents,
		"disposable list items": fx.DisposableListItems, "disposable people": fx.DisposablePeople,
		"disposable properties": fx.DisposableProperties, "disposable rooms": fx.DisposableRooms, "disposable vehicles": fx.DisposableVehicles,
		"disposable documents": fx.DisposableDocuments,
		"payable bills":        fx.PayableBills, "pending tasks": fx.PendingTasks, "unread notifications": fx.UnreadNotifications,
	} {
		if len(ids) < calls {
			t.Fatalf("seed has %d %s, need %d (lower BENCH_N)", len(ids), name, calls)
		}
	}
	counts := seedCounts(t, pool, hh.HouseholdID)
	t.Logf("seeded 4 households in %v; measured household: %s", time.Since(seedStart).Round(time.Millisecond), counts)

	// The server runs on a traced pool so every statement is attributed to
	// the tool being called.
	tr := &queryTracer{stats: map[queryKey]*queryStat{}}
	pcfg := pool.Config()
	pcfg.ConnConfig.Tracer = tr
	traced, err := pgxpool.NewWithConfig(context.Background(), pcfg)
	if err != nil {
		t.Fatalf("traced pool: %v", err)
	}
	t.Cleanup(traced.Close)

	cfg := &config.Config{
		PublicBaseURL:       "https://mcp.test",
		ResourceURL:         "https://mcp.test/mcp",
		DexIssuer:           testutil.TestIssuer,
		AcceptedAudiences:   []string{testutil.TestAudience},
		AllowedOrigins:      []string{"https://mcp.test"},
		AgentCredentialsKey: agentKey,
	}
	iss := testutil.NewTokenIssuer(t)
	srv := server.NewServer(cfg, traced, iss.Verifier(traced))
	registerAll(srv, cfg, traced)
	ts := httptest.NewServer(srv.Handler())
	t.Cleanup(ts.Close)
	c := &benchClient{t: t, url: ts.URL + "/mcp", token: iss.Token("bench-owner", hh.Email)}

	var initRes json.RawMessage
	c.call("initialize", map[string]any{
		"protocolVersion": "2025-06-18", "capabilities": map[string]any{},
		"clientInfo": map[string]any{"name": "bench", "version": "0.0.1"},
	}, &initRes)

	report := &strings.Builder{}
	fmt.Fprintf(report, "# MCP latency benchmark\n\n%s, %d timed calls per tool after a warm-up pass and %d warm-up calls each, absolute budget p95 < %v (see the budget line below for the full rule).\n\nMeasured household: %s, plus 3 neighbour households of the same size.\n\n",
		time.Now().Format("2006-01-02"), n, benchWarmup, budget, counts)

	toolsListReport(t, c, report)

	// Location of "today" for date arguments: the household's timezone.
	loc, err := time.LoadLocation("America/Chicago")
	if err != nil {
		loc = time.UTC
	}
	today := time.Now().In(loc)
	cases := benchCases(fx, today)
	var names []string
	for _, bc := range cases {
		names = append(names, bc.tool)
	}
	if !slices.Equal(names, wantTools) {
		t.Fatalf("benchmark covers %v, want exactly wantTools %v", names, wantTools)
	}

	// One untimed pass over every tool first, so the pool's connections,
	// prepared statements and Postgres caches are warm before any tool is
	// timed (otherwise whichever tool runs first pays for it). Each tool then
	// gets benchWarmup more untimed calls before n timed ones. Untimed calls
	// are not traced.
	for _, bc := range cases {
		c.callTool(bc.tool, bc.args(0))
	}
	checkReveal(t, c, fx.Credential, secretLen)

	passes := []benchPass{runBenchPass(t, c, cases, n, 0, tr, budget)}
	// A pass with tools over budget is measured again, and the verdict comes
	// from the last pass: a spike that does not reproduce on the next pass of
	// the same tools against the same data was the host, not the tool.
	for len(passes[len(passes)-1].over) > 0 && len(passes) <= retries {
		passes = append(passes, runBenchPass(t, c, cases, n, len(passes)*(n+benchWarmup), tr, budget))
	}
	final := passes[len(passes)-1]
	rows := final.rows

	// Tools that were over budget in an earlier pass and are inside it in the
	// deciding pass: reported, not failed.
	flaky := map[string]bool{}
	for _, p := range passes[:len(passes)-1] {
		for _, name := range p.over {
			flaky[name] = true
		}
	}
	for _, name := range final.over {
		delete(flaky, name)
	}

	sort.SliceStable(rows, func(i, j int) bool { return rows[i].p95 > rows[j].p95 })
	fmt.Fprintf(report, "## Per tool (slowest p95 first)\n\nAll times are full HTTP round trips including token verification and the membership lookup. text = bytes of content[0].text the model reads (~4 bytes/token); queries = SQL statements per call, auth included.\n\n")
	if len(passes) == 1 {
		fmt.Fprintf(report, "Budget: p95 < %v, or under %d× the pass's median p50 of %s when the host is contended (%v this pass).\n\n",
			budget, benchContentionFactor, ms(final.medianP50), final.floor)
	} else {
		fmt.Fprintf(report, "Budget: p95 < %v, or under %d× the pass's median p50 when the host is contended. This run took %d passes and the verdict is the last one: %v (median p50 %s). The first pass is kept below because a spike that does not reproduce is the host, not the tool.\n\n",
			budget, benchContentionFactor, len(passes), final.floor, ms(final.medianP50))
	}
	if len(passes) == 1 {
		fmt.Fprintf(report, "| tool | p50 | p95 | max | text bytes | ~tokens | queries |\n|---|---:|---:|---:|---:|---:|---:|\n")
	} else {
		fmt.Fprintf(report, "| tool | p50 | p95 | p95 (first pass) | max | text bytes | ~tokens | queries |\n|---|---:|---:|---:|---:|---:|---:|---:|\n")
	}
	first := map[string]time.Duration{}
	if len(passes) > 1 {
		for _, r := range passes[0].rows {
			first[r.tool] = r.p95
		}
	}
	for _, r := range rows {
		mark := ""
		if slices.Contains(final.over, r.tool) {
			mark = " **over budget**"
		} else if flaky[r.tool] {
			mark = " _spiked once, not reproduced_"
		}
		if len(passes) == 1 {
			fmt.Fprintf(report, "| %s%s | %s | %s | %s | %d | %d | %d |\n", r.tool, mark, ms(r.p50), ms(r.p95), ms(r.max), r.textBytes, r.textBytes/4, r.queries)
		} else {
			fmt.Fprintf(report, "| %s%s | %s | %s | %s | %s | %d | %d | %d |\n", r.tool, mark, ms(r.p50), ms(r.p95), ms(first[r.tool]), ms(r.max), r.textBytes, r.textBytes/4, r.queries)
		}
	}

	explainReport(t, pool, tr, explainOver, report)

	out := report.String()
	t.Log("\n" + out)
	if path := os.Getenv("BENCH_REPORT"); path != "" {
		if err := os.WriteFile(path, []byte(out), 0o644); err != nil {
			t.Errorf("write report: %v", err)
		} else {
			t.Logf("report written to %s", path)
		}
	}
	if len(final.over) > 0 {
		// List every tool's p95 too (slowest first), so a CI failure shows
		// whether one tool regressed or the whole run was slow (a loaded
		// runner) without opening the report.
		all := make([]string, len(rows))
		for i, r := range rows {
			all[i] = fmt.Sprintf("%s %s", r.tool, ms(r.p95))
		}
		firstPass := ""
		if len(passes) > 1 {
			firstPass = fmt.Sprintf("\nfirst pass was over budget on: %s", strings.Join(passes[0].over, ", "))
		}
		t.Errorf("tools over the %v p95 budget (%v on this pass) in %d consecutive passes: %s%s\np95 per tool (slowest first): %s",
			budget, final.floor, len(passes), strings.Join(final.over, ", "), firstPass, strings.Join(all, ", "))
	}
}

// benchContentionFactor is how many times the pass's median p50 a tool's p95
// may reach before it counts as over budget.
//
// The number is set from the two regimes this bench actually meets. On a quiet
// machine every tool's p50 is 1-6 ms (testing/mcp-latency-benchmark.md), so
// the median is about 3 ms, 10× it is about 30 ms, and the absolute 100 ms
// budget decides every verdict exactly as it did before. Under the contention
// that produced the false reds (#4713: p95 spikes of 100-250 ms on random
// tools, while every list_* tool stayed in budget) the median p50 is tens of
// ms and a p95 spike that moved with it is the host, not the tool. A single
// genuinely slow tool moves neither: its own p95 rises, the median of
// everyone else's p50 does not, so it is still caught.
const benchContentionFactor = 10

// benchPass is one full timing pass over every tool.
type benchPass struct {
	rows []benchRow
	// medianP50 is the typical tool's median latency in this pass: the
	// pass's own measurement of how fast the host was.
	medianP50 time.Duration
	// floor is the p95 a tool had to stay under: the absolute budget, or
	// benchContentionFactor × medianP50 when the host was busy enough that
	// the absolute number no longer measures the tool.
	floor time.Duration
	// over lists the tools whose p95 exceeded floor, in rows order.
	over []string
}

type benchRow struct {
	tool               string
	p50, p95, max      time.Duration
	textBytes, queries int
}

// runBenchPass times every tool n times and returns the pass. base is the
// argument index to start at, so a second pass does not consume the same
// disposable rows as the first.
func runBenchPass(t *testing.T, c *benchClient, cases []benchCase, n, base int, tr *queryTracer, budget time.Duration) benchPass {
	t.Helper()
	var rows []benchRow
	for _, bc := range cases {
		var took []time.Duration
		var textBytes int
		tr.queries.Store(0)
		for i := base + 1; i <= base+benchWarmup+n; i++ {
			measured := i > base+benchWarmup
			if measured {
				tr.setTool(bc.tool)
			}
			start := time.Now()
			text := c.callTool(bc.tool, bc.args(i))
			d := time.Since(start)
			tr.setTool("")
			if measured {
				took = append(took, d)
				textBytes = len(text)
			}
		}
		sort.Slice(took, func(i, j int) bool { return took[i] < took[j] })
		rows = append(rows, benchRow{
			tool: bc.tool, p50: percentile(took, 50), p95: percentile(took, 95), max: took[len(took)-1],
			textBytes: textBytes, queries: int(tr.queries.Load()) / n,
		})
	}

	p50s := make([]time.Duration, len(rows))
	for i, r := range rows {
		p50s[i] = r.p50
	}
	sort.Slice(p50s, func(i, j int) bool { return p50s[i] < p50s[j] })
	return newBenchPass(rows, percentile(p50s, 50), budget)
}

// newBenchPass decides which tools in rows are over budget, given how fast the
// host was (medianP50, the median of every tool's p50 in this pass).
func newBenchPass(rows []benchRow, medianP50, budget time.Duration) benchPass {
	p := benchPass{rows: rows, medianP50: medianP50}
	p.floor = max(budget, benchContentionFactor*medianP50)
	for _, r := range rows {
		if r.p95 > p.floor {
			p.over = append(p.over, r.tool)
		}
	}
	return p
}

func percentile(sorted []time.Duration, p int) time.Duration {
	if len(sorted) == 0 {
		return 0
	}
	// Nearest-rank.
	idx := (p*len(sorted)+99)/100 - 1
	return sorted[max(0, min(idx, len(sorted)-1))]
}

func ms(d time.Duration) string { return fmt.Sprintf("%.1f ms", float64(d)/float64(time.Millisecond)) }

func seedCounts(t *testing.T, pool *pgxpool.Pool, hh any) string {
	t.Helper()
	var ev, bills, tasks, notes, docs, assets, notifs int
	if err := pool.QueryRow(context.Background(), `SELECT
		(SELECT count(*) FROM calendar_objects co JOIN calendars c ON c.id = co.calendar_id WHERE c.household_id = $1),
		(SELECT count(*) FROM bills WHERE household_id = $1),
		(SELECT count(*) FROM maintenance_tasks WHERE household_id = $1),
		(SELECT count(*) FROM notes WHERE household_id = $1),
		(SELECT count(*) FROM files WHERE household_id = $1),
		(SELECT count(*) FROM assets WHERE household_id = $1),
		(SELECT count(*) FROM notifications WHERE household_id = $1)`, hh,
	).Scan(&ev, &bills, &tasks, &notes, &docs, &assets, &notifs); err != nil {
		t.Fatalf("counts: %v", err)
	}
	return fmt.Sprintf("%d events, %d bills, %d maintenance tasks, %d notes, %d documents, %d assets, %d notifications",
		ev, bills, tasks, notes, docs, assets, notifs)
}

// toolsListReport measures tools/list and what it would cost without
// outputSchema.
func toolsListReport(t *testing.T, c *benchClient, report *strings.Builder) {
	t.Helper()
	var took []time.Duration
	var raw json.RawMessage
	for i := range 10 {
		start := time.Now()
		c.call("tools/list", map[string]any{}, &raw)
		if i > 0 {
			took = append(took, time.Since(start))
		}
	}
	sort.Slice(took, func(i, j int) bool { return took[i] < took[j] })

	var list struct {
		Tools []map[string]json.RawMessage `json:"tools"`
	}
	if err := json.Unmarshal(raw, &list); err != nil {
		t.Fatalf("decode tools/list: %v", err)
	}
	var withSchema, withoutSchema, outputOnly int
	for _, tool := range list.Tools {
		b, _ := json.Marshal(tool)
		withSchema += len(b)
		outputOnly += len(tool["outputSchema"])
		delete(tool, "outputSchema")
		b, _ = json.Marshal(tool)
		withoutSchema += len(b)
	}
	fmt.Fprintf(report, "## tools/list\n\n%d tools; p50 %s, p95 %s.\n\n", len(list.Tools), ms(percentile(took, 50)), ms(percentile(took, 95)))
	fmt.Fprintf(report, "| payload | bytes | ~tokens (bytes/4) |\n|---|---:|---:|\n")
	fmt.Fprintf(report, "| full result | %d | %d |\n| tools with outputSchema | %d | %d |\n| tools without outputSchema (what moltis sends the model) | %d | %d |\n| outputSchema alone | %d | %d |\n\n",
		len(raw), len(raw)/4, withSchema, withSchema/4, withoutSchema, withoutSchema/4, outputOnly, outputOnly/4)
}

// explainReport runs EXPLAIN (ANALYZE, BUFFERS) on every distinct statement
// whose slowest traced run took at least over, with that run's arguments,
// inside a rolled-back transaction (so writes leave no trace).
func explainReport(t *testing.T, pool *pgxpool.Pool, tr *queryTracer, over time.Duration, report *strings.Builder) {
	t.Helper()
	tr.mu.Lock()
	var stats []*queryStat
	for _, s := range tr.stats {
		stats = append(stats, s)
	}
	tr.mu.Unlock()
	sort.Slice(stats, func(i, j int) bool { return stats[i].max > stats[j].max })

	fmt.Fprintf(report, "\n## Slowest statements (max >= %v)\n\nEXPLAIN (ANALYZE, BUFFERS) re-run with the slowest call's arguments. Seq scans on a table with a household_id filter are index candidates.\n\n", over)
	seqRE := regexp.MustCompile(`Seq Scan on (\w+)`)
	shown := 0
	for _, s := range stats {
		if s.max < over || shown >= 25 {
			break
		}
		shown++
		plan, err := explain(pool, s.sql, s.args)
		seq := map[string]bool{}
		for _, m := range seqRE.FindAllStringSubmatch(plan, -1) {
			seq[m[1]] = true
		}
		var seqList []string
		for k := range seq {
			seqList = append(seqList, k)
		}
		sort.Strings(seqList)
		fmt.Fprintf(report, "### %d. %s — max %s, avg %s over %d runs\n\nSeq scans: %s\n\n```sql\n%s\n```\n\n",
			shown, s.key.tool, ms(s.max), ms(s.total/time.Duration(s.count)), s.count, orNone(seqList), compactSQL(s.sql))
		if err != nil {
			fmt.Fprintf(report, "EXPLAIN failed: %v\n\n", err)
			continue
		}
		fmt.Fprintf(report, "```\n%s```\n\n", plan)
	}
	if shown == 0 {
		fmt.Fprintf(report, "None.\n")
	}
}

func orNone(s []string) string {
	if len(s) == 0 {
		return "none"
	}
	return strings.Join(s, ", ")
}

var spaceRE = regexp.MustCompile(`\s+`)

func compactSQL(sql string) string { return strings.TrimSpace(spaceRE.ReplaceAllString(sql, " ")) }

func explain(pool *pgxpool.Pool, sql string, args []any) (string, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	tx, err := pool.Begin(ctx)
	if err != nil {
		return "", err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	rows, err := tx.Query(ctx, "EXPLAIN (ANALYZE, BUFFERS) "+sql, args...)
	if err != nil {
		return "", err
	}
	defer rows.Close()
	var b strings.Builder
	for rows.Next() {
		var line string
		if err := rows.Scan(&line); err != nil {
			return "", err
		}
		b.WriteString(line + "\n")
	}
	return b.String(), rows.Err()
}

// queryTracer attributes every statement to the tool being called.
type queryTracer struct {
	tool    atomic.Pointer[string]
	queries atomic.Int64

	mu    sync.Mutex
	stats map[queryKey]*queryStat
}

type queryKey struct{ tool, sql string }

type queryStat struct {
	key        queryKey
	sql        string
	args       []any // arguments of the slowest run
	count      int
	total, max time.Duration
}

type traceStartKey struct{}

type traceStart struct {
	at   time.Time
	sql  string
	args []any
}

func (q *queryTracer) setTool(name string) { q.tool.Store(&name) }

func (q *queryTracer) TraceQueryStart(ctx context.Context, _ *pgx.Conn, data pgx.TraceQueryStartData) context.Context {
	return context.WithValue(ctx, traceStartKey{}, traceStart{at: time.Now(), sql: data.SQL, args: data.Args})
}

func (q *queryTracer) TraceQueryEnd(ctx context.Context, _ *pgx.Conn, data pgx.TraceQueryEndData) {
	st, ok := ctx.Value(traceStartKey{}).(traceStart)
	if !ok {
		return
	}
	q.record(st.sql, st.args, time.Since(st.at))
}

// Batched statements carry no per-statement timing; they are counted.
func (q *queryTracer) TraceBatchStart(ctx context.Context, _ *pgx.Conn, _ pgx.TraceBatchStartData) context.Context {
	return ctx
}

func (q *queryTracer) TraceBatchQuery(_ context.Context, _ *pgx.Conn, data pgx.TraceBatchQueryData) {
	q.record(data.SQL, data.Args, 0)
}

func (q *queryTracer) TraceBatchEnd(context.Context, *pgx.Conn, pgx.TraceBatchEndData) {}

func (q *queryTracer) record(sql string, args []any, d time.Duration) {
	tool := ""
	if p := q.tool.Load(); p != nil {
		tool = *p
	}
	if tool == "" {
		return
	}
	q.queries.Add(1)
	key := queryKey{tool, sql}
	q.mu.Lock()
	defer q.mu.Unlock()
	s := q.stats[key]
	if s == nil {
		s = &queryStat{key: key, sql: sql}
		q.stats[key] = s
	}
	s.count++
	s.total += d
	if d >= s.max {
		s.max = d
		s.args = args
	}
}

// benchClient speaks JSON-RPC to /mcp with a Bearer token, as an MCP client
// on protocol 2025-06-18 (the one moltis uses) does.
type benchClient struct {
	t      *testing.T
	url    string
	token  string
	nextID int
	http   http.Client
}

func (c *benchClient) call(method string, params any, out any) {
	c.t.Helper()
	c.nextID++
	raw, err := json.Marshal(map[string]any{"jsonrpc": "2.0", "id": c.nextID, "method": method, "params": params})
	if err != nil {
		c.t.Fatalf("marshal: %v", err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, c.url, bytes.NewReader(raw))
	if err != nil {
		c.t.Fatalf("new request: %v", err)
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "application/json, text/event-stream")
	req.Header.Set("MCP-Protocol-Version", "2025-06-18")
	req.Header.Set("Authorization", "Bearer "+c.token)
	resp, err := c.http.Do(req)
	if err != nil {
		c.t.Fatalf("POST %s: %v", method, err)
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(resp.Body)
	if err != nil {
		c.t.Fatalf("%s: read body: %v", method, err)
	}
	if resp.StatusCode != http.StatusOK {
		c.t.Fatalf("%s: status %d: %s", method, resp.StatusCode, body)
	}
	payload := body
	if strings.HasPrefix(resp.Header.Get("Content-Type"), "text/event-stream") {
		if payload, err = lastSSEData(body); err != nil {
			c.t.Fatalf("%s: %v", method, err)
		}
	}
	var env struct {
		Result json.RawMessage `json:"result"`
		Error  *struct {
			Code    int    `json:"code"`
			Message string `json:"message"`
		} `json:"error"`
	}
	if err := json.Unmarshal(payload, &env); err != nil {
		c.t.Fatalf("%s: decode: %v", method, err)
	}
	if env.Error != nil {
		c.t.Fatalf("%s: JSON-RPC error %d: %s", method, env.Error.Code, env.Error.Message)
	}
	if err := json.Unmarshal(env.Result, out); err != nil {
		c.t.Fatalf("%s: decode result: %v", method, err)
	}
}

// callTool calls a tool and returns its text content; a tool error fails
// the benchmark, since timing a refusal measures nothing.
func (c *benchClient) callTool(name string, args map[string]any) string {
	c.t.Helper()
	var res struct {
		IsError bool `json:"isError"`
		Content []struct {
			Text string `json:"text"`
		} `json:"content"`
	}
	c.call("tools/call", map[string]any{"name": name, "arguments": args}, &res)
	var text strings.Builder
	for _, part := range res.Content {
		text.WriteString(part.Text)
	}
	if res.IsError {
		c.t.Fatalf("%s(%v) returned a tool error: %s", name, args, text.String())
	}
	return text.String()
}

// seedSharedCredential adds one credential the family shared with agents,
// sealed with a fresh random agent key, so credential_reveal has something
// to open. It returns the key (base64, for config) and the length of the
// random password; the plaintext itself is never logged or returned.
func seedSharedCredential(t testing.TB, pool *pgxpool.Pool, hh uuid.UUID, fx *benchFixtures) (string, int) {
	t.Helper()
	raw := make([]byte, 32)
	if _, err := rand.Read(raw); err != nil {
		t.Fatal(err)
	}
	keyB64 := base64.StdEncoding.EncodeToString(raw)
	key, err := credential.ParseAgentKey(keyB64)
	if err != nil {
		t.Fatalf("agent key: %v", err)
	}
	pw := make([]byte, 18)
	if _, err := rand.Read(pw); err != nil {
		t.Fatal(err)
	}
	password := base64.RawURLEncoding.EncodeToString(pw)
	ctx := context.Background()
	var sid uuid.UUID
	if err := pool.QueryRow(ctx, `INSERT INTO secrets (household_id, entity_type, entity_id, encrypted_data, iv, name, secret_type)
		VALUES ($1, 'household', $1, '\x656e637279707465642d62792d62726f77736572', '\x313233343536373839303132', 'Bench Wi-Fi', 'login')
		RETURNING id`, hh).Scan(&sid); err != nil {
		t.Fatalf("seed credential: %v", err)
	}
	plain, _ := json.Marshal(map[string]string{"username": "bench", "password": password})
	blob, err := key.Seal(hh, sid, plain)
	if err != nil {
		t.Fatalf("seal credential: %v", err)
	}
	if _, err := pool.Exec(ctx, `UPDATE secrets SET agent_ciphertext = $2, agent_shared_at = now() WHERE id = $1`, sid, blob); err != nil {
		t.Fatalf("share credential: %v", err)
	}
	fx.Credential = sid.String()
	return keyB64, len(password)
}

// checkReveal proves credential_reveal really opened the shared copy: the
// password it returns has the seeded length. Only the length is compared.
func checkReveal(t *testing.T, c *benchClient, id string, wantLen int) {
	t.Helper()
	var env struct {
		Data struct {
			Value map[string]any `json:"value"`
		} `json:"data"`
	}
	if err := json.Unmarshal([]byte(c.callTool("credential_reveal", map[string]any{"credential_id": id})), &env); err != nil {
		t.Fatalf("credential_reveal result is not JSON")
	}
	pw, _ := env.Data.Value["password"].(string)
	if len(pw) != wantLen {
		t.Fatalf("credential_reveal returned a password of length %d, want %d", len(pw), wantLen)
	}
}

// TestBenchBudgetRule pins the rule that decides whether a tool is over
// budget, because the two regimes it has to separate are the whole point of
// the ticket (#6069): a contended host moves every tool's p50 and p95
// together, while a slow tool moves only its own p95.
func TestBenchBudgetRule(t *testing.T) {
	const budget = 100 * time.Millisecond
	ms := func(n int) time.Duration { return time.Duration(n) * time.Millisecond }
	rows := func(pairs ...any) []benchRow {
		var out []benchRow
		for i := 0; i < len(pairs); i += 2 {
			out = append(out, benchRow{tool: pairs[i].(string), p50: pairs[i+1].([]time.Duration)[0], p95: pairs[i+1].([]time.Duration)[1]})
		}
		return out
	}
	at := func(p50, p95 time.Duration) []time.Duration { return []time.Duration{p50, p95} }

	tests := []struct {
		name      string
		rows      []benchRow
		medianP50 time.Duration
		wantOver  []string
		wantFloor time.Duration
	}{
		{
			name: "quiet host: the absolute budget decides, exactly as before",
			// The real baseline: every tool p50 1-6 ms, slowest p95 23 ms.
			rows:      rows("search_all", at(ms(12), ms(23)), "agenda_get", at(ms(4), ms(9)), "asset_create", at(ms(3), ms(6))),
			medianP50: ms(4),
			wantOver:  nil,
			wantFloor: budget,
		},
		{
			name:      "quiet host, a tool really regressed: caught by the absolute budget",
			rows:      rows("search_all", at(ms(300), ms(600)), "agenda_get", at(ms(4), ms(9)), "asset_create", at(ms(3), ms(6))),
			medianP50: ms(4),
			wantOver:  []string{"search_all"},
			wantFloor: budget,
		},
		{
			// The #4713 false red: host load ~35, every tool's p50 up, one
			// random tool's p95 past 100 ms, every list_* tool still fine.
			name:      "contended host: the floor follows the host, so a spike is not a failure",
			rows:      rows("search_all", at(ms(45), ms(180)), "list_get", at(ms(38), ms(88)), "asset_create", at(ms(40), ms(95))),
			medianP50: ms(40),
			wantOver:  nil,
			wantFloor: ms(400),
		},
		{
			// Same contention, but one tool is 4x its peers: the median of
			// everyone else's p50 does not move, so it is still over.
			name:      "contended host, one genuinely slow tool: still caught",
			rows:      rows("search_all", at(ms(180), ms(700)), "list_get", at(ms(38), ms(88)), "asset_create", at(ms(40), ms(95))),
			medianP50: ms(40),
			wantOver:  []string{"search_all"},
			wantFloor: ms(400),
		},
		{
			// p50s well under budget but one p95 just past 100 ms with a
			// 1 ms median: nothing about the host explains it, so the
			// absolute budget still decides.
			name:      "tiny median: the floor never falls below the budget",
			rows:      rows("search_all", at(ms(20), ms(130)), "agenda_get", at(ms(1), ms(2)), "asset_create", at(ms(1), ms(2))),
			medianP50: ms(1),
			wantOver:  []string{"search_all"},
			wantFloor: budget,
		},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			got := newBenchPass(tt.rows, tt.medianP50, budget)
			if got.floor != tt.wantFloor {
				t.Errorf("floor = %v, want %v", got.floor, tt.wantFloor)
			}
			if !slices.Equal(got.over, tt.wantOver) {
				t.Errorf("over = %v, want %v", got.over, tt.wantOver)
			}
		})
	}
}
