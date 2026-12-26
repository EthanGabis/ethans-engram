# engram Claude Code Plugin

Injects a ~1500-token briefing of the user's recent activity at the start of every session and again after Claude Code compacts the conversation. The briefing includes last week's summary, current week narrative, today's timeline of events, prior agent notes, hot subjects, and instructions for querying more via the `engram` CLI. It is one `SessionStart` hook with the matcher `startup|clear|compact`.

## Install

```bash
# Inside Claude Code:
/plugin marketplace add https://github.com/EthanGabis/ethans-engram.git
/plugin install engram@engram
```

## Manual install

If you prefer not to use the plugin system, run `engram install-hook` instead. This command auto-detects Claude Code and merges equivalent hook settings into `~/.claude/settings.json`.

## Requirements

- `engram` CLI must be on `PATH` (run `which engram` to verify)
- Ingestion daemon should be running (`engram daemon`) for fresh data

## Troubleshooting

**Hook not firing or empty output:**
Run `engram snapshot --hook-json` standalone — it should print `{"context": "..."}`. If it errors, fix `engram` first before debugging the plugin.

**Stale or missing context:**
Run `engram status` to verify the daemon is ingesting. Check that `~/.engram/engram.db` exists.

**No database found:**
`~/.engram/engram.db` must exist. Run `engram daemon` at least once to initialize it.

## Uninstall

```bash
/plugin uninstall engram@engram
```
