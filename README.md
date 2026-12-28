# Ethan's Engram

**Long-term memory for AI agents, built on your own machine.**

[![Launch film: a year of memory becomes a galaxy of moments, days and weeks](docs/images/film-preview.webp)](https://ethangabis.com/film/engram.mp4)

**[Watch the launch film](https://ethangabis.com/film/engram.mp4)** (1:46, with sound), or [download it in 4K](https://github.com/EthanGabis/ethans-engram/releases/tag/launch-film).

**What it is.** An agent forgets everything when a session ends. Engram reads your AI coding sessions, git commits, email and calendar, and a local model writes them up as a journal of moments, days and weeks. An agent asks for a heat map of a topic, opens the hot days, and quotes the original record. Then it writes a note that links the memories it used, so the next agent starts from there.

**What is hard.** A year of one person's data is too much to give an agent in every session. Engram has to decide where one moment ends and the next begins, rewrite only what changed when an old email arrives late, and find the right day without letting long, generic days win every search. It does the first two with rules and a dynamic program, not a model, so they can be tested.

**The result.** In July 2026, Engram scored above every published system that used the same reader model on Microsoft's RHELM memory benchmark: **36.4%**, against 33.9% for the full history in context, 33.6% for MemU, 32.6% for RAG, 28.9% for Mem0 and 17.3% for MemGPT. The test is hard, so read the score only next to the others. The lead was small, and it is a development score. Newer systems have since reported higher scores. [The limits are below](#benchmark), every graded answer is in this repo, and the [paper](paper/) has the details.

![The replay demo: an agent answers a question from a year of memory and builds a dashboard](docs/images/demo-dashboard.jpg)

**See it in your browser:** the [replay demo](https://ethangabis.com/demo/) and the [memory monitor](https://ethangabis.com/monitor/), both with fictional data.

## Try it in one minute

You need [Bun](https://bun.sh) 1.3 or later. No model, no account, no API key.

```bash
git clone https://github.com/EthanGabis/ethans-engram.git
cd ethans-engram
bun install
bun run demo               # replays 14 recorded agent runs at http://localhost:4600
bun run benchmark:score    # recomputes the benchmark table from the raw result rows
bun test                   # about 1,700 tests; no model server needed
```

The demo uses ten fictional people from Microsoft's [RHELM](https://arxiv.org/abs/2605.31086) dataset, with about a year of history each. See [demo/README.md](demo/README.md).

## How it works

```mermaid
flowchart LR
  S["Claude Code · OpenClaw<br/>git · Gmail · Calendar"] --> E[("raw events<br/>SQLite")]
  E -->|"cut by rules"| T["memory tree<br/>atoms → clusters<br/>→ days → weeks"]
  L["local model<br/>Ollama"] -.->|"writes the summaries"| T
  T -->|"briefing · heat map<br/>original records"| G["your AI agent"]
  G -->|"notes that link memories"| T
```

**1. Events become atoms.** A small rule table cuts each source into units that make sense on their own: a stretch of one chat, an email thread burst, one commit. Rules, not a model, decide the boundaries, so they are testable ([`atom-rules.ts`](src/grouper/atom-rules.ts)).

**2. Atoms become a tree.** A day with 200 atoms is too long to read. A dynamic program groups them into nested clusters of at most 11 children. It places boundaries at real pauses in activity and minimizes the number of clusters, because each one costs a model call. No model is involved ([`tree-clustering.ts`](src/orchestrator/tree-clustering.ts)).

**3. A local model writes each level, bottom-up.** Atoms first, then clusters, days and weeks. Output is validated before it is stored. Phone numbers in international format are removed before the model sees the text; Engram does not look for passwords or keys. When an old event arrives late, only its ancestors are rewritten ([`state-machine.ts`](src/orchestrator/state-machine.ts), [`drain.ts`](src/orchestrator/drain.ts)).

**4. Search returns places, not snippets.** `find` combines embedding similarity with word matches. Each node's score is calibrated against its own background similarity, so a long, generic day does not win every query. Heat moves up the tree, and the agent sees which day or week to open ([`heatfind/`](src/heatfind)).

**5. The reader is told what to trust.** Summaries are for navigation. The verbatim records at the bottom are marked `▣`, and the agent protocol says to answer from those.

This is what an agent sees (a RHELM character, shortened):

```console
$ engram 1.11.2024
you are here:  W.1.11.2024  ›  [1.11.2024]

A morning spent navigating housing logistics. Martin contacted Anja about his apartment
search, then reached out to Lukas Weber for advice after hitting setbacks. …

the tree  (▸ cluster · = atom · headline per node):
1.11.2024.1     · 09:00 Martin emailed Anja regarding updates on his apartment search.
   ▣ 09:00 (morning) — [email SENT by Martin Keller to Anja Keller] …
1.11.2024.2     · 09:05 Martin Keller emailed Lukas Weber regarding setbacks in his apartment hunt …
```

## How an agent uses it

**It starts with a briefing.** The Claude Code plugin runs at the start of each session and after a compaction. It gives the agent the latest day of memory before the first question ([`plugins/claude-code`](plugins/claude-code)).

**It asks for a heat map.** `engram map` shows one topic across the whole memory: the hot months, the hot weeks with their headlines, and the last word on the topic. Heat moves up the tree, so one strong moment makes its day and its week hot ([`map.ts`](src/heatfind/map.ts)).

```console
$ engram map "Lukas rides"
2023 Dec ▁  2024 Jan ▃  Feb ▅  Mar ▃  Apr ▂  May ▄  Jun ▄  Jul ▄  Aug ▃  Sep ▁  Oct ▁  Nov ▁

W.4.2.2024  ▅  2.2  A week of sensor firmware debugging and Amber Lens adaptation notes …
    10.2.2024      A quiet day defined by a canceled board game night and subsequent follow-ups.
    · 10.2.2024.9.7  20:07 (evening) — [user] Martin Keller said: "By 21:00, Lukas had already left …
W.11.2.2024  ▃  1.2  A planning week centered on the 'Black Forest Spring Tour' with Lukas.
…
LATEST on this — the memory's last words (statuses live here, not in old plans):
  13.8.2024.2.10     16:22 (afternoon) — [user] Martin Keller said: "I’ll need a reminder to message …
```

**It reads the original words.** The agent opens a hot address down to the `▣` record. It then checks the last word on the topic, because a plan from March is not the result in May.

**It writes back.** A note that names two or more addresses connects those memories. It appears at each of them, and `find` returns it too ([`notes.ts`](src/db/notes.ts)). If it is linked to a day, its exact words also go into that day's summary the next time the day is written.

```console
$ engram note "Lukas left game night early on 10 February after a training ride; a week later
  he was still quieter than usual" 10.2.2024.9.7 17.2.2024.1.8
✓ noted — linked to 10.2.2024.9.7, 17.2.2024.1.8

$ engram 17.2.2024.1.8
📝 notes here:
   • Lukas left game night early on 10 February after a training ride; a week later he …  (connects 2)
```

**The next agent starts from the note.** The [agent guide](SKILL.md) tells each agent to leave at least one note after it answers. Dates make the tree, and these links add a graph on top of it. The agents choose the links; Engram does not create them on its own.

![Heat moves from a moment up to its day and week, and a note links two moments](paper/figures/heat.svg)

The benchmark below did not test the map or the notes. Its reader could open addresses and use `find`, but it could not use `map` or write notes. Its search index held the text of the records too; the daemon indexes only the summaries.

## Benchmark

RHELM asks 1,305 questions about ten simulated lives. I ran the full set twice, with `gpt-4.1-mini` as the reader and RHELM's own judge.

The absolute score depends mostly on the reader model, so compare systems that use the same one:

| System, all with GPT-4.1-mini | Accuracy |
|---|---:|
| **Engram** | **36.4%** (95% CI 34.0–38.6) |
| Full history in context | 33.9% |
| MemU | 33.6% |
| RAG, k=50 | 32.6% |
| Mem0 | 28.9% |
| MemGPT | 17.3% |

Stronger readers change the picture: RAG with Claude Opus 4.5 scores 38.1%, and GPT-5.5 with the full history in context scores 73.3%.

All baselines are published numbers that I did not rerun. They are from the [RHELM paper](https://arxiv.org/abs/2605.31086), except the GPT-5.5 score, which is from the [RHELM repository](https://github.com/microsoft/RHELM). Read the result with these limits:

- **The comparison is from July 2026.** Since then, [MemSteer](https://arxiv.org/abs/2610.39276) (October 2026) reported 38.6–42.8% with the same reader, and [Alexein](https://github.com/Alexein-AI/alexein-benchmarks) (December 2026) reported 49.3% for its own system.
- **The lead is small.** The low end of the interval is almost equal to the best same-reader baseline.
- **There was no held-out set.** I studied failures on these same ten characters while I improved the engine. Treat this as a development score.
- **A frontier model with the full history in context is far better** when the history fits. Engram is for histories that do not fit, or that should not be sent in full.
- **Engram's reader gets more steps.** It may use up to six turns of tool calls for each question. The RAG baseline gets one fixed set of passages, and the full-context baselines answered questions in batches of ten.
- **It is weak on trick questions**: 9.4% on hallucination and 0.8% on misleading premises.

Every graded answer is in this repo. Method, breakdown by question type, and steps to reproduce: [benchmark/README.md](benchmark/README.md). Design and analysis: [paper/](paper/).

## Use it on your own data

Needs macOS and a machine that can hold a 23 GB model.

```bash
ollama pull qwen3.6:35b-a3b-q4_K_M    # writes the summaries, 23 GB
ollama pull qwen3-embedding:4b        # search, 2.5 GB
bash scripts/install.sh
engram                                # prints the setup guide for your agent
```

Setup is written for an agent to run: open Claude Code, tell it to run `engram`, and it asks you which sources to connect. Then:

```bash
engram today                    # today's memory
engram 29.5.2026 30k            # one day, expanded to a 30k-token budget
engram find "apartment"         # where a topic appears
engram map "apartment"          # heat map of one topic across the whole memory
engram last "apartment"         # the newest records on a topic
engram note "…" 29.5.2026.2 4.5.2026.1   # write back and connect two memories
engram serve                    # local 3D monitor at http://127.0.0.1:4747
```

![The local monitor: one day of invented data, with its two sessions and the records inside them](docs/images/monitor.jpg)

### Privacy

- Your events, summaries and vectors stay in one SQLite file, `~/.engram/engram.db`. Ollama does all model work on your machine.
- What an agent reads from Engram goes to that agent's model provider, like everything else in its context.
- `engram serve` listens on loopback and refuses requests from other websites. The monitor page loads three.js and one 3D model from public CDNs. The versions are pinned and the browser checks their hashes. No memory data is sent there.

## Repository map

| Path | Contents |
|---|---|
| `src/connectors` | one folder per source: connect, fetch, normalize, render |
| `src/grouper`, `src/orchestrator` | atoms, clustering, state machine, narration queue |
| `src/narrate` | prompts, model calls, output validation |
| `src/heatfind` | search and the heat map |
| `src/db/notes.ts`, `src/render/note-view.ts` | agent notes and the links between memories |
| `src/cli`, `src/verbs`, `src/render` | commands, shared handlers, agent-facing text |
| `demo` | the replay site |
| `benchmark` | RHELM harness, raw results, scoring |
| `engram-monitor` | the local web monitor |
| `paper` | the paper, its source and analysis |
| `plugins` | Claude Code plugin, OpenClaw hook |

## Status

I built Engram and ran it on my own data from April to August 2026. It is a finished project, not a supported product. The installer supports macOS only.

This repo is a clean snapshot. The original history (597 commits) stays private because it contains my own messages. I built Engram with heavy use of AI coding agents; the design, the experiments and the decisions are mine.

## Credits

RHELM data: Microsoft, [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/); details in [benchmark/README.md](benchmark/README.md). Demo background: [webgl-fluid-enhanced](https://github.com/michaelbrusegard/WebGL-Fluid-Enhanced) by Michael Brusegard, MIT. Monitor 3D models: [engram-monitor/CREDITS.md](engram-monitor/CREDITS.md).

## License

© 2026 Ethan Gabis. The source is public under the [PolyForm Noncommercial License 1.0.0](LICENSE): you may use, change and share it for noncommercial purposes. Commercial use needs my permission. Parts by other authors keep the licenses named above.
