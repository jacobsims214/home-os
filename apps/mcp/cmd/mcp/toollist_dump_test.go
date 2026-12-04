package main

// #5997: a tool-description defect cannot be caught by a test alone, because
// what a model picks is what its prompt (tools/list) says. This file dumps
// the exact tools/list the server serves to a file, so a router replay can
// be run against it before and after a description change:
//
//	TOOL_LIST_OUT=/tmp/tools.json go test ./cmd/mcp -run TestDumpToolList -count=1
//
// The replay itself is apps/mcp/tools/router-replay/replay.py. It is opt-in
// (no env var, no file), so a plain `go test ./...` writes nothing.

import (
	"context"
	"encoding/json"
	"os"
	"testing"
)

// TestDumpToolList writes tools/list (as JSON-RPC serves it) to the file in
// TOOL_LIST_OUT. It skips when the variable is unset.
func TestDumpToolList(t *testing.T) {
	path := os.Getenv("TOOL_LIST_OUT")
	if path == "" {
		t.Skip("TOOL_LIST_OUT is unset: nothing to dump")
	}
	srv := newRegisteredServer(t)
	raw := rpc(t, context.Background(), srv, "tools/list", map[string]any{})
	var resp struct {
		Result struct {
			Tools []json.RawMessage `json:"tools"`
		} `json:"result"`
	}
	if err := json.Unmarshal(raw, &resp); err != nil {
		t.Fatalf("decode tools/list: %v", err)
	}
	if len(resp.Result.Tools) == 0 {
		t.Fatal("tools/list returned no tools")
	}
	out, err := json.MarshalIndent(resp.Result.Tools, "", " ")
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, out, 0o644); err != nil {
		t.Fatal(err)
	}
	t.Logf("wrote %d tools to %s (%d bytes)", len(resp.Result.Tools), path, len(out))
}
