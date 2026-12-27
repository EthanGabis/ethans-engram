# Replay demo

`bun run demo`, then open http://localhost:4600.

The page replays 14 real agent runs over the memories of ten fictional [RHELM](https://arxiv.org/abs/2605.31086) characters. You see each `engram` command, what came back, the answer, and in some runs a dashboard that the agent built.

- **Recorded, not live.** The runs are from July and August 2026. The page makes no model calls, so you cannot type your own question.
- **Selected, not edited.** I chose runs that ended cleanly. The text of the answers is unchanged, mistakes included. Empty events and session ids were removed. Five runs also show notes from the program that ran the agent, for example when it asked the agent to correct an answer.
- **Cost and token counts are from the recording.** They are the model API cost and an estimate of the memory text (characters / 4) for that one run. They are not a benchmark.
- **Faster than real time.** A long run is compressed to 24 seconds. The page shows the real duration.
- **The date is a cutoff.** The agent could read only memory from before the "as of" date.

The character histories are from Microsoft's RHELM dataset, [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/), modified. The background is [webgl-fluid-enhanced](https://github.com/michaelbrusegard/WebGL-Fluid-Enhanced) 0.8.0 by Michael Brusegard, MIT.

## Publish it

The folder is a static site with relative paths, so it works from any subfolder. [`pages-workflow.yml.example`](pages-workflow.yml.example) is a GitHub Pages workflow. To use it, copy it to `.github/workflows/pages.yml` and select "GitHub Actions" as the source in the Pages settings of the repository.
