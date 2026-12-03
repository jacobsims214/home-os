# #5997 — list vs note, before/after evidence

Defect: asked "make me a list I can hand Jacob", an agent called `note_create` and the
family found nothing on the Lists page.

Cause (established before this ticket: do not re-diagnose): `list_create`'s description
stated only the template mechanics and never what a list is *for*, and only `note_create`
pointed at its sibling — `list_create` never pointed back.

## The one thing that changed

Two of the 95 descriptions in `tools/list`. Verified by diffing two dumps of the real
server (see "Reproduce" below): same 95 tool names, exactly 2 descriptions differ.

| tool | before (merge base `c7756aa`) | after (`amp-5997`) |
|---|---|---|
| `list_create` | `Start a list, optionally copied from a template ("Beach trip" from the packing template) and with first items.` | `Start a shared checklist the family opens and ticks items off: grocery, chores, packing, shopping, optionally from a template. Returns the list and its items. For free text use note_create.` |
| `note_create` | `Save a note for the family, optionally about a person, house, car, etc. For checklists (grocery, chores, packing) use list_create instead.` | `Save a free-text note for the family: a fact, a quote, a record, optionally about a person, house or car. For a checklist with items to tick off use list_create.` |

The pairing is now symmetric: each names its own job, then hands the adjacent case to the
other in one clause. Both are 189 and 161 characters, inside the catalog's 200.

## What is proven by test (runs in CI)

`apps/mcp/cmd/mcp/list_note_routing_test.go` pins the pair against the *registered* tools,
read through the same `ListTools()` that builds `tools/list` — not against the constants,
so a description that is edited but not wired up still fails:

- `TestListCreateDescribesItsJob` — fits 200 chars; says list/checklist/tick/items;
  points at `note_create`; does not open with the old template mechanics.
- `TestNoteCreatePointsAtLists` — fits 200 chars; says free text; points at `list_create`;
  no longer carries the old one-sided clause.
- `TestListAndNoteDescriptionsPointAtEachOther` — both directions in one assertion, plus
  that `note_create` does not promise ticking off, which it cannot do.

The existing description guards still pass unchanged: `TestEveryToolAnnotated`,
`TestToolTextNamesOnlyRegisteredTools`, `TestHintsInventNoWriteValues`,
`TestPromptsNameOnlyRegisteredTools`.

## What is NOT proven here: the agent replay

The ticket asks for a replay of the intent against the built server, with the tool the
model now chooses and the before behaviour recorded. **The before behaviour is recorded
from the ticket itself**: the agent called `note_create`, which is how the defect was
found (nothing appeared on the Lists page).

The *after* replay could not be run on this machine, and this is the honest record rather
than a claimed result. `apps/mcp/tools/router-replay/replay.py` is written and works, but
the box was at load average ~40–93 on 12 cores for the whole session and the local ollama
could not serve a model. Measured on the smallest model available (`smollm2:135m`), for a
5-token answer:

```
load_duration       407.8 s
prompt_eval_duration 325.5 s    (38 prompt tokens)
eval_duration       447.9 s    (3 tokens -> 0.01 tok/s)
```

A replay asks for up to 40 tokens over a ~95-line tool list, so it needs on the order of
an hour for one sample, and `qwen2.5:0.5b-instruct` never loaded at all (a 3-minute probe
returned nothing). Two samples (before and after) were not reachable inside the ticket's
time box. No result is invented here.

To close it on a machine with a usable model:

```sh
cd apps/mcp

# after (this branch)
TOOL_LIST_OUT=/tmp/tools-after.json go test ./cmd/mcp -run TestDumpToolList -count=1
python3 tools/router-replay/replay.py --tools /tmp/tools-after.json \
    --intent 'make me a list I can hand Jacob' --runs 5 \
    --model qwen2.5:7b-instruct

# before (merge base)
git stash && git checkout c7756aa -- internal/lists/tools.go internal/note/tools.go
TOOL_LIST_OUT=/tmp/tools-before.json go test ./cmd/mcp -run TestDumpToolList -count=1
python3 tools/router-replay/replay.py --tools /tmp/tools-before.json \
    --intent 'make me a list I can hand Jacob' --runs 5 \
    --model qwen2.5:7b-instruct
git checkout HEAD -- internal/lists/tools.go internal/note/tools.go
```

Expected after the change: `list_create`. Expected before: `note_create` — the reported
defect. The replay is a sample, not an assertion, which is why the routing guards above
are the CI gate and the replay is evidence.

`--only list_create,note_create` narrows the offer to the two tools being compared when
the full list is too expensive to process; it is a weaker question (the model is not
choosing against the other 93) and is there for a loaded box, not as the default.

## Reproduce the blast-radius check

```sh
cd apps/mcp
TOOL_LIST_OUT=/tmp/tools-after.json go test ./cmd/mcp -run TestDumpToolList -count=1
git checkout c7756aa -- internal/lists/tools.go internal/note/tools.go
TOOL_LIST_OUT=/tmp/tools-before.json go test ./cmd/mcp -run TestDumpToolList -count=1
git checkout HEAD -- internal/lists/tools.go internal/note/tools.go
python3 - <<'EOF'
import json
b={t["name"]:t.get("description","") for t in json.load(open("/tmp/tools-before.json"))}
a={t["name"]:t.get("description","") for t in json.load(open("/tmp/tools-after.json"))}
print("tools", len(b), len(a), "same names", set(b)==set(a))
print("changed", sorted(n for n in a if b.get(n)!=a.get(n)))
EOF
```

Observed: `tools 95 95 same names True` / `changed ['list_create', 'note_create']`.
