# RHELM benchmark

[RHELM](https://arxiv.org/abs/2605.31086) (Microsoft) tests long-term memory. Each of ten fictional people has about a year of conversations, emails and documents. The benchmark asks 1,305 questions about them. A question has a date, and only history before that date may be used.

## Result

Two full runs, 2,610 graded answers, no API errors. Recompute every Engram number with `bun run benchmark:score`.

| | FC | TP | AG | HL | MI | EX | MX | **All** |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| **Engram, GPT-4.1-mini** | 48.6 | 40.3 | 40.9 | 9.4 | 0.8 | 43.6 | 44.5 | **36.4** |
| RAG k=50, GPT-4.1-mini | 54.6 | 39.5 | 38.0 | 11.2 | 1.5 | 38.6 | 22.4 | 32.6 |
| Full context, GPT-4.1-mini | 49.3 | 27.0 | 33.9 | 2.0 | 1.5 | 43.4 | 0.3 | 33.9 |
| MemU, GPT-4.1-mini | 54.6 | 36.2 | 35.4 | 10.2 | 3.1 | 36.5 | 36.7 | 33.6 |
| RAG k=20, Claude Opus 4.5 | 50.2 | 30.8 | 31.8 | 60.9 | 41.5 | 33.7 | 21.0 | 38.1 |
| Full context, Claude Opus 4.6 | 68.1 | 64.3 | 56.8 | 71.1 | 67.7 | 74.7 | 77.6 | 69.1 |
| Full context, GPT-5.5 | 76.8 | 73.0 | 56.8 | 75.6 | 29.2 | 81.5 | 86.7 | 73.3 |

FC fact · TP temporal · AG aggregation · HL hallucination · MI misleading · EX external document · MX mixed. The last column is the mean over all questions, as in the paper. Baseline rows are the published "with external data" numbers; I did not rerun them. The last two rows are from the [RHELM repository](https://github.com/microsoft/RHELM), the others from the paper.

- Run 1: 35.9%. Run 2: 36.8%. The verdict changed on 235 of 1,305 questions between the runs.
- 95% bootstrap interval over questions: 34.0–38.6%.

## What the result does and does not show

- With the same reader model, Engram is a little above RAG and full context. The interval almost touches the 33.9% baseline, so this is weak evidence of a lead, not proof.
- The setups differ. Engram's reader may use up to six turns of tool calls for each question; the RAG baseline gets one fixed set of passages, and the RHELM authors ran the full-context models with ten questions in each batch to save cost. The paper's memory systems ran in the paper's own harness, and I have no valid run of the current engine with a GPT-4o-class reader.
- Most of the gain is in mixed questions, which need several sources (44.5 against 22.4 for RAG). RAG is better on single facts.
- **This is a development score.** I analyzed failures on all ten characters across engine versions 2 to 9. RHELM has no held-out split, and I did not make one. Three versions ran on all ten characters: version 6 scored 32.0% and version 7 scored 33.9% (one pass each), and version 9, reported here, scored 36.4% (two passes, one commit, no question left out). The reported version is the last and best one.
- The reader model matters more than the memory: simple RAG with Claude Opus 4.5 scores 38.1, and frontier models that read the full history score about twice as high as Engram with the small reader.
- Engram answers trick questions badly, as do the baselines above that use the same reader.

## Method

1. `rhelm-ingest.ts` converts a character's history to Engram events: conversations, emails and document sections. Nothing is summarized or dropped here; `rhelm-audit.ts` checks that.
2. `rhelm-narrate.ts` runs the normal Engram pipeline with the local model. This is the same code that runs on real data.
3. `rhelm-rebuild-index.ts` builds the search index.
4. `rhelm-eval.ts` gives the reader model the Engram CLI and at most 6 turns for each question. Reads at or after the question date are blocked. RHELM's judge prompt then grades the answer.

Pinned models: reader `gpt-4.1-mini-2025-04-14`, judge `gpt-4o-2024-11-20`. Each run folder in [`rhelm/results`](rhelm/results) has every question id, reference answer, Engram answer and verdict (`results.jsonl`), and the hashes of the database, questions, prompt and code (`run-meta.json`).

The published code is a later version than the measured code (private commit `553fcc0e`). A new run can give a different score.

## Reproduce

This takes days of local model time and an OpenAI API key for the reader and the judge.

```bash
# RHELM data: https://huggingface.co/datasets/microsoft/RHELM
export RHELM_DATA=~/.engram-rag-pilot/rhelm/data    # conversations/, emails/, QA_final/, …
export RHELM_CHAR=Martin_Keller ENGRAM_TZ=UTC ENGRAM_ORCHESTRATOR=1

bun benchmark/rhelm/rhelm-genconfig.ts
bun benchmark/rhelm/rhelm-ingest.ts
bun benchmark/rhelm/rhelm-audit.ts
bun benchmark/rhelm/rhelm-narrate.ts
RHELM_SRC=~/.engram-rag-pilot/rhelm-$RHELM_CHAR.db \
RHELM_DB=~/.engram-rag-pilot/rhelm-$RHELM_CHAR-ce.db bun benchmark/rhelm/rhelm-rebuild-index.ts
RHELM_DB=~/.engram-rag-pilot/rhelm-$RHELM_CHAR-ce.db RHELM_READER_MODEL=gpt-4.1-mini-2025-04-14 \
  bun benchmark/rhelm/rhelm-eval.ts
```

I have not rerun this full sequence from a fresh clone.

## Attribution

RHELM is by Microsoft: dataset [microsoft/RHELM](https://huggingface.co/datasets/microsoft/RHELM), licensed [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/). The question ids and reference answers in `rhelm/results`, and the character histories quoted in the demo recordings, come from it. They were modified: converted to Engram events, summarized by a model, and combined with Engram's answers. Microsoft does not endorse this project.
