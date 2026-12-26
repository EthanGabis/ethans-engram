---
name: engram-snapshot
description: "Inject Engram briefing + skill on agent bootstrap"
homepage: https://github.com/EthanGabis/ethans-engram
metadata:
  {
    "openclaw":
      {
        "emoji": "🧠",
        "events": ["agent:bootstrap"],
        "requires": { "bins": ["engram"] },
        "install": [{ "id": "workspace", "kind": "bundled" }]
      }
  }
---
# Engram Snapshot Hook

Injects two bootstrap files on agent session start:
- BOOTSTRAP.md — Engram's agent protocol (how to read/write memory)
- MEMORY.md — Rolling briefing of recent user activity (git, email, calendar, agent sessions)

Requires `engram` binary on PATH. Fail-silent if unavailable.
