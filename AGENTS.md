# Engram: notes for coding agents

- Runtime is Bun. `bun install`, `bun run typecheck`, `bun test`. The tests need no model server and no home directory state.
- To *use* Engram as a memory, read [SKILL.md](SKILL.md) (`engram skill`). To *install* it for a person, read [ONBOARDING.md](ONBOARDING.md) (`engram` with no arguments).
- After an edit to `ONBOARDING.md`, run `bun scripts/sync-onboarding.ts`. A test fails if the two copies differ.
- Never point a test or a script at `~/.engram/engram.db`. Set `ENGRAM_DB` to a temporary file.
- Narration is serial within each level on purpose. Read the header of `src/orchestrator/drain.ts` before you change it.
- A new source needs one folder in `src/connectors` and one line in `src/grouper/atom-rules.ts`.
