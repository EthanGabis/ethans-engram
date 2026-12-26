# Paper

- `engram.pdf`: the paper
- `engram.md`: its source. `./build.sh` renders it with pandoc and Chrome.
- `analysis/analysis.ts`: recomputes the numbers that `bun run benchmark:score` does not print. Run `bun paper/analysis/analysis.ts` from the repository root.
- `analysis/hallucination-sample.csv`: the 50 failed answers that were coded by an AI assistant for Section 4.3.
