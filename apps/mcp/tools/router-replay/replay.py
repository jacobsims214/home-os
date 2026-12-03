#!/usr/bin/env python3
"""Route one family intent against a real tools/list, and report the tool chosen.

Why this exists (#5997): a tool description is the only thing an agent sees
before it picks a tool, so a description defect can only be proven by asking a
model to choose. `go test` cannot see a model's choice; this can.

It is not a unit test and it is not part of CI: it needs a model and it is a
sample, not an assertion. Use it before and after a description change, with
the same model and the same intent, and record both answers.

  # 1. dump the tools/list the server actually serves
  cd apps/mcp
  TOOL_LIST_OUT=/tmp/tools.json go test ./cmd/mcp -run TestDumpToolList -count=1

  # 2. ask a model which tool it would call (local ollama by default)
  python3 tools/router-replay/replay.py --tools /tmp/tools.json \
      --intent 'make me a list I can hand Jacob'

  # another model / endpoint
  python3 tools/router-replay/replay.py --tools /tmp/tools.json \
      --intent 'make me a list I can hand Jacob' --model qwen2.5:7b-instruct

The prompt carries each tool's name and description (not its full input
schema): the description is what this ticket changed, so the replay varies
exactly one thing. `--schema` includes the input schemas too, for judging a
param description.

Exit codes: 0 when the model answered with a registered tool name; 2 when the
answer named no tool (a refusal or prose) — the report says which.
"""

import argparse
import json
import os
import re
import sys
import urllib.request

DEFAULT_ENDPOINT = os.environ.get("OLLAMA_ENDPOINT", "http://localhost:11434")


def load_tools(path, with_schema, only=None):
    with open(path) as f:
        tools = json.load(f)
    if only:
        wanted = {n.strip() for n in only.split(",") if n.strip()}
        missing = wanted - {t["name"] for t in tools}
        if missing:
            raise SystemExit(f"--only names tools that are not in {path}: {sorted(missing)}")
        tools = [t for t in tools if t["name"] in wanted]
    out = []
    for t in tools:
        line = f"- {t['name']}: {t.get('description', '')}"
        if with_schema:
            props = (t.get("inputSchema") or {}).get("properties") or {}
            params = ", ".join(sorted(props))
            if params:
                line += f" (params: {params})"
        out.append(line)
    return out, {t["name"] for t in tools}


def build_prompt(tools, intent, persona):
    return f"""{persona}

You have these Home OS tools. Each line is a tool name and what it is for:

{chr(10).join(tools)}

The family member says: "{intent}"

Which ONE tool do you call? Reply with the tool name only, nothing else."""


def ask(endpoint, model, prompt, temperature):
    body = json.dumps({
        "model": model,
        "prompt": prompt,
        "stream": False,
        "options": {"temperature": temperature, "num_predict": 40},
    }).encode()
    req = urllib.request.Request(
        endpoint.rstrip("/") + "/api/generate",
        data=body,
        headers={"Content-Type": "application/json"},
    )
    with urllib.request.urlopen(req, timeout=300) as resp:
        return json.load(resp).get("response", "")


def pick(answer, names):
    """The tool name in a model's answer, or None.

    A small model sometimes wraps the name in prose or backticks. The name it
    meant is the last registered tool name in the text; an answer with none is
    not a choice, and is reported as such rather than guessed.
    """
    found = [m.group(0) for m in re.finditer(r"[a-z]+(?:_[a-z]+)+", answer)
             if m.group(0) in names]
    return found[-1] if found else None


def main():
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--tools", required=True, help="tools/list JSON from TestDumpToolList")
    ap.add_argument("--intent", required=True, help="what the family member says, verbatim")
    ap.add_argument("--model", default="qwen2.5:0.5b-instruct")
    ap.add_argument("--endpoint", default=DEFAULT_ENDPOINT)
    ap.add_argument("--persona", default="You are the family's assistant in Home OS.")
    ap.add_argument("--schema", action="store_true", help="include input schemas in the prompt")
    ap.add_argument("--only", default="",
                    help="comma-separated tool names to offer the model; the cheap form of the replay "
                         "when the box is too loaded to process all 95")
    ap.add_argument("--temperature", type=float, default=0.0)
    ap.add_argument("--runs", type=int, default=1)
    args = ap.parse_args()

    tools, names = load_tools(args.tools, args.schema, args.only)
    prompt = build_prompt(tools, args.intent, args.persona)
    picks = []
    for i in range(args.runs):
        answer = ask(args.endpoint, args.model, prompt, args.temperature)
        choice = pick(answer, names)
        picks.append(choice)
        print(f"run {i + 1}: {choice or '(no tool named)'}")
        print(f"  raw: {' '.join(answer.split())[:300]}")
    counted = {}
    for p in picks:
        counted[p] = counted.get(p, 0) + 1
    print("picked:", json.dumps({str(k): v for k, v in counted.items()}))
    return 0 if any(picks) else 2


if __name__ == "__main__":
    sys.exit(main())
