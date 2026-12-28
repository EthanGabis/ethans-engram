---
title: "Engram: A Local, Time-Structured Memory for AI Agents"
author: Ethan Gabis
date: December 2026
lang: en
---

::: abstract
**Abstract.** An AI agent starts each session with no knowledge of what its user did before. I present Engram, a memory that runs on the user's own machine. It ingests AI coding sessions, git commits, email and calendar entries, and a local language model writes them up as a journal with four levels: atoms, clusters, days and weeks. Code, not the model, decides where each unit begins and ends, and the original records stay reachable below every summary. Each node has an address derived from its date, so an agent can read by time as well as by search. A heat map shows where a topic is strong, and agents write notes that link memories for the agents that come after them. On RHELM, a public benchmark of 1,305 questions about ten simulated lives, an agent with Engram and a small reader model answers 36.4% correctly (95% interval 34.0–38.6). Published baselines with the same reader score between 17.3% and 33.9%. The lead over the best of them is small, comes mostly from questions that need several sources, and was measured on characters I had studied during development. Engram is weak on questions with a false premise, and frontier models that read the whole history score about twice as high. I describe the design, report the results with their limits, and analyze the failures.
:::

# 1. Introduction

Language model agents can reason, call tools and hold a long context, but they usually forget everything when a session ends. Two remedies are common. Retrieval-augmented generation (RAG) stores text fragments and fetches the ones most similar to a question [Lewis et al., 2020]. A user profile keeps a short list of facts that the assistant reads at the start of a session. Fragments keep detail but carry little information about sequence or context. A profile gives context but drops most of the detail.

Many questions about a person's history fall between the two. *What did I leave unfinished last week? When did the plan change, and why?* To answer them, an agent has to find the right period, understand what was going on, and then read the exact record.

Engram organizes memory for that kind of reading. It writes a journal of the user's activity with several levels of detail and keeps the source records underneath. An agent can open a week, choose a day, choose a moment, and quote the original message. Four design choices define the system:

1. **Time and activity give the structure.** Pauses in activity, not topic similarity, decide which events belong together. A dynamic program computes this, without a model.
2. **Summaries guide, records answer.** The model writes short summaries. Code assembles everything below them from the source events, and the agent is told to answer from the records.
3. **Compression happens once, locally, when data arrives.** The model that writes the journal runs on the user's machine. A stronger remote model can then read a small part of the result.
4. **Agents write back.** An agent can leave a note that links the memories it used. Later agents see the note at each linked place.

This paper makes three contributions: a description of a complete, working system (Section 3), an evaluation on a public benchmark with per-question results released (Section 4), and an analysis of where the system fails and what the evidence does not show (Sections 4.3 and 5).

# 2. Related work

**Retrieval.** RAG [Lewis et al., 2020] retrieves passages by similarity and gives them to a generator. GraphRAG [Edge et al., 2024] adds a graph of entities with community summaries, to answer questions about a whole corpus. Engram has a graph too, but it does not extract entities: its links are notes that agents write (Section 3.6). RAPTOR [Sarthi et al., 2024] is closer to Engram: it clusters text chunks by embedding, summarizes each cluster, and repeats this to build a tree. Engram also builds a tree of summaries, but it groups by time, so that a node corresponds to a period that a person can name.

**Agent memory.** MemGPT [Packer et al., 2023] lets a model move information between its context and external storage. Generative Agents [Park et al., 2023] record a stream of observations and derive reflections from it. Mem0 [Chhikara et al., 2025] extracts facts from conversations and updates them. MemTree [Rezazadeh et al., 2024] maintains a tree of summaries that grows as new information arrives and places each item by semantic similarity. Engram shares the goals of these systems. It differs in three ways: it covers several sources and not only conversations, it takes its structure from time, and it keeps the verbatim record as the bottom level.

**Long context.** If a history fits in the context window, a model can simply read all of it. Models can use the middle of a long context poorly [Liu et al., 2024], but recent frontier models are strong at this task: on RHELM they are far better than every memory system tested, including Engram (Section 4.2).

**Evaluation.** LoCoMo [Maharana et al., 2024] and LongMemEval [Wu et al., 2025] test memory over long conversations. RHELM [Zhang et al., 2026] adds emails and documents that change along with a simulated life. I use RHELM because it is closest to the mix of sources that Engram was built for.

**Cognitive science.** The name comes from the *engram*, the physical trace that an experience leaves in the brain [Josselyn and Tonegawa, 2020]. Three ideas inspired the design. People divide continuous experience into events [Zacks et al., 2007]. Autobiographical memory has levels, from life periods down to specific details [Conway and Pleydell-Pearce, 2000]. One theory holds that the hippocampus stores an index to a memory and not its content [Teyler and DiScenna, 1986]. These are analogies. Engram does not model the brain, and the analogies are not evidence that it works.

# 3. System

Engram is a TypeScript program with one SQLite database. A daemon collects events and updates the journal, and agents use a command-line tool. This section describes the published code. The benchmark ran on an earlier version (Section 4.1). Figure 1 gives an overview.

## 3.1 Events and atoms

Each source has a connector that converts its data to one event format: time, source, type, payload and the people or objects involved. Events go into an append-only table. Ingestion is idempotent, so a source can be read again without duplicates. All summaries are derived and can be rebuilt from this table. Only the linking notes of agents (Section 3.6) are stored apart from it.

An *atom* is the smallest unit with a summary: a short run of related events from one source. A small rule table defines atoms. For example, an email atom is a burst within one thread that ends after 15 minutes of silence. An atom from a coding session ends after 15 minutes, at a new user prompt, or at ten events. Each commit is its own atom.

## 3.2 Clusters

Days and weeks are fixed calendar units. Between the atoms and the day, Engram computes nested clusters that depend on how busy the day was. A cluster can have at most 11 children, because a small model has to summarize them in one call.

For a day's ordered atoms, a dynamic program looks for the tree with the lowest total cost. A cluster with $k$ children and a largest internal gap of $g$ seconds costs

$$100 + 5\max(0,\,10-k) + 10^4\max(0,\,5-k) + 30\max\!\left(0,\,\ln\tfrac{g}{600}\right)$$

and a split at a gap of $h$ seconds at depth $d$ earns a reward of $\ln(\min(h, 3600))/(d+1)^2$, with $d$ capped at 4. The first term makes each cluster expensive, because each one needs a model call. The next two discourage small clusters. The last discourages clusters that span a long pause. The day itself is free, since it always exists.

![**Figure 1.** From sources to agent. Solid arrows show data. Dashed arrows show where the local model writes text. The blue arrow on the right shows the notes that agents write back. Code decides all boundaries.](figures/pipeline.svg)

The search considers the 16 largest gaps in each range as possible boundaries. If that gives no valid tree, it adds evenly spaced positions. The result is therefore the best tree among these candidates, not among all possible trees. I chose the constants by inspecting my own data. They are not learned, and I have no ablation that shows their effect on answers.

## 3.3 Summaries

A local model, `qwen3.6:35b-a3b` with 4-bit quantization, writes the summaries from the bottom up. An atom gets one line, a cluster gets one sentence for each thread of activity, and a day or week gets a short paragraph. A cluster is summarized from the summaries of its children, and the same holds for days and weeks.

The body of an atom is not generated. Code renders it directly from the source events. The list of children under a cluster, day or week is also built by code, so a child stays reachable even if the summary above it does not mention it. The model's output must match a fixed format. For atoms, a cited event number must exist. Invalid output is retried a limited number of times. These checks catch malformed output. They do not prove that a summary is true.

When an event arrives late, Engram writes only the affected part of the tree again. New events can change the clusters of the current day, so some summaries are written more than once. Phone numbers in international format are replaced before the model sees the text, and so are 4- to 8-digit numbers in the previews of emails from automated senders. Engram does not search for passwords, keys or other secrets.

## 3.4 Reading

Every node has an address made from its date: `29.5.2026` is a day, `29.5.2026.2` is its second child, and `W.29.5.2026` is the week that contains it. A read returns the node's summary and the tree below it. The agent sets a token budget. Engram spends the budget from the top down: first more nodes, the higher levels and the newest first, then full summaries instead of headlines, then the verbatim records. With a small budget the agent sees headlines, and with a larger one it sees records. The records are marked `▣`, and the usage guide tells the agent to take quotes, counts and results from them and not from the summaries.

An agent does not have to know that the memory exists. A Claude Code plugin runs when a session starts, and again after the context is compacted. It adds a short briefing with the main commands and the tree of the current day, or of the nearest day that has a summary.

## 3.5 Search and the heat map

Search returns places in the tree. Engram embeds each summary with a local model, `qwen3-embedding:4b`, and stores the vectors in the same SQLite file. A full build of the index can also embed the text of the records. The benchmark used such a build. The daemon in the published code embeds only the summaries of new nodes, so a detail that a summary leaves out can be found by its words but not by its meaning.

Raw similarity favors general text: a long, varied day is a little similar to every question. Engram corrects for this. For each node it keeps the distribution of its similarity to the other summaries in memory, without those from the same day. The score of a query is the share of that distribution that is at least as similar. A low share means that the match is unusual *for this node*. Only the 128 highest similarities, the mean and the spread are stored for each node, so the index grows in proportion to the memory.

With similarities to $n$ other summaries, of which $b$ are at least as high as the query's, the share is $p = (1+b)/(n+1)$. Engram shows it as *heat*, $-\log_{10} p$, so a share of one in a hundred has heat 2. A node takes the highest heat among itself and everything below it. One strong moment therefore makes its day and its week hot, and an agent can follow the heat down from the week to the record (Figure 2). Each search row also says whether something below it is hotter than the node itself.

There are two views of the same heat. `find` lists the hottest places. `map` shows one topic over the whole memory: a strip of months, then the hot weeks in time order with their headlines and their hottest record, then the newest records on the topic. The agent can add a date to zoom into one month, week or day. The newest records are there because the strongest match is often an early plan, and a later record can show that the plan changed. A third command, `last`, returns only those newest records.

Two word-based methods add exact phrase matches and a small number of keyword matches. If the best semantic score is not at least ten times lower than the median for that query, and no words match, search reports that it found nothing.

## 3.6 Notes and the loop

Reading alone leaves the memory as it was. An agent that has worked out how two events relate can write a note and name their addresses. The note is stored with links to those places. When a linked place is read again, the note is shown there, and a search for its words returns it as well. A note without an address is linked to the place that the agent read last. A note on a cluster is linked to the day of that cluster, because clusters can change.

A note costs no model call. The local model never rewrites it, because the agent that wrote it is usually the stronger model. If a note is linked to a day, code adds its exact words to the summary of that day the next time the day is written.

These links add a graph to the tree. The tree says when things happened. The links say which things belong together, although they happened apart. The agent chooses every link, so the graph is only as good as the notes that agents write.

![**Figure 2.** Heat for the topic "Lukas rides" in the memory of a simulated RHELM person. Darker is hotter, and empty weeks have no data. The heat of one moment (2.2 on 10 February) becomes the heat of its day and its week. Clusters are left out. The note at the bottom links two moments and appears at both.](figures/heat.svg)

There is a second kind of note, with a type: for example a decision, a correction, or an alias that says that two names are the same person. A typed note is an event in the log. It becomes an atom of the day on which it was written, and it does not link places.

The usage guide asks an agent that has answered from memory to leave at least one note before it stops. This closes a loop: an agent reads, answers and writes, and the next agent starts from what the last one understood. The guide asks for this, but Engram does not enforce it. I have not measured whether notes improve later answers.

## 3.7 Privacy

Events, summaries and vectors stay on the user's machine, and the writing and embedding models run there. The text that an agent reads from Engram goes to that agent's model provider. Engram therefore reduces what leaves the machine, but it does not remove the exposure. Its text can also contain hostile instructions, for example in an email. The agent has to treat memory as data.

# 4. Evaluation on RHELM

## 4.1 Method

RHELM has ten simulated people. Each has a history of conversations, emails and documents, between 500,000 and one million tokens long. The benchmark asks 1,305 questions of seven types. Two of the types are traps. In *hallucination* questions, the event in the question did not happen as described. In *misleading* questions, the user asks for help with a plan that conflicts with their situation, such as a concert with standing room only when they have a chronic back injury, and the system should object.

I converted each history to Engram events without summarizing or dropping anything, and ran the normal pipeline. A reader model, `gpt-4.1-mini-2025-04-14`, then received each question with Engram's standard usage guide and could make up to six turns of tool calls. The reader could only read: it could open addresses and use the older read commands, mainly `find`, but it could not use `map` or `last`, or write notes. The search index held the text of the records as well as the summaries (Section 3.5). Reads were cut off at the question's date, and each tool result at 40,000 characters. The reader ran with the API's default sampling, without a fixed seed, which is one reason for two runs. RHELM's own prompt graded the answers with `gpt-4o-2024-11-20`. The RHELM authors report that their model-based grading agreed with human graders on 98.3% of 175 samples.

I ran the full set twice, in July 2026, for 2,610 graded answers with no API errors. The interval comes from resampling questions. The baselines are published numbers that I did not rerun.

## 4.2 Results

| System | Reader | FC | TP | AG | EX | MX | HL | MI | **All** |
|:---|:---|---:|---:|---:|---:|---:|---:|---:|---:|
| **Engram** | GPT-4.1-mini | 48.6 | 40.3 | 40.9 | 43.6 | 44.5 | 9.4 | 0.8 | **36.4** |
| Full context | GPT-4.1-mini | 49.3 | 27.0 | 33.9 | 43.4 | 0.3 | 2.0 | 1.5 | 33.9 |
| MemU | GPT-4.1-mini | 54.6 | 36.2 | 35.4 | 36.5 | 36.7 | 10.2 | 3.1 | 33.6 |
| RAG, k = 50 | GPT-4.1-mini | 54.6 | 39.5 | 38.0 | 38.6 | 22.4 | 11.2 | 1.5 | 32.6 |
| Mem0 | GPT-4.1-mini | 46.4 | 29.2 | 27.1 | 31.3 | 35.7 | 10.2 | 3.1 | 28.9 |
| MemGPT | GPT-4.1-mini | 27.5 | 14.6 | 28.7 | 18.9 | 17.1 | 1.5 | 1.5 | 17.3 |
| RAG, k = 20 | Claude Opus 4.5 | 50.2 | 30.8 | 31.8 | 33.7 | 21.0 | 60.9 | 41.5 | 38.1 |
| Full context | Claude Opus 4.6 | 68.1 | 64.3 | 56.8 | 74.7 | 77.6 | 71.1 | 67.7 | 69.1 |
| Full context | GPT-5.5 | 76.8 | 73.0 | 56.8 | 81.5 | 86.7 | 75.6 | 29.2 | 73.3 |

: **Table 1.** Accuracy (%) on RHELM with external data. FC fact, TP temporal, AG aggregation, EX external document, MX mixed sources, HL hallucination, MI misleading. "All" is the mean over questions. Baselines are from Zhang et al. [2026]; the last two rows are from the project's repository [Microsoft, 2026].

Engram answered 949 of 2,610 questions correctly: 36.4%, with a 95% interval of 34.0–38.6. The two runs scored 35.9% and 36.8%. The verdict changed between runs on 235 of the 1,305 questions, so single answers are much less stable than the total.

**The lead is small.** With the same reader, the best baseline scores 33.9%, just below the interval. The questions are not independent, because each character supplies many of them. If I resample the ten characters instead of the questions, the interval widens to 32.5–39.9 and includes that baseline.

**The gain is uneven.** The largest advantage over RAG is on questions that combine sources (44.5 against 22.4). MemU, which also builds a hierarchy, is the closest system there at 36.7. RAG and MemU are better on single facts (54.6 against 48.6). Figure 3 shows the pattern.

**The reader matters a great deal.** Simple RAG with Claude Opus 4.5 scores 38.1, above Engram with the small reader. Frontier models that read the full history score 69.1 and 73.3. I cannot say how much of that gap Engram would close with a stronger reader. My only attempt with this version, using GPT-4o on one character, lost 58 of 158 questions to rate limits, including every hallucination question, so I do not count it as a result.

## 4.3 Where it fails

**Trap questions.** Hallucination and misleading questions are 20% of the benchmark, and Engram answers 7.3% of them. On the other five types it answers 43.7%. This split describes the errors. It is not an alternative score, since a useful memory must handle false premises too.

To see what goes wrong, an AI assistant coded a random sample of 50 failed hallucination answers in a single pass. In 23, the answer accepted the false premise, for example by describing what a person said at a meeting that person did not attend. In 16, the reader said that it found no record of the detail but did not correct the premise. In 11, it corrected a part or gave a mixed answer. Some answers in the last group look acceptable, so the strict judge explains a part of the failures. The codes are a rough guide and were not checked by a second coder.

On misleading questions, Engram got one of 130 answers right. The typical failure is to write the email or plan that the user asked for. The benchmark places the fact that should stop the reader in the history, but the question does not mention it, so a reader that only looks up the question's topic can miss it. Stronger readers do much better on both types with simple retrieval (Table 1), which points to the reader as a main cause. The small reader fails on them with every memory system in the table.

![**Figure 3.** Accuracy by question type for the three systems with the same reader model. Values are in Table 1. RAG and full context have the same score (1.5) on misleading questions, so their marks overlap.](figures/rhelm.svg)

**Ordinary questions.** Even without traps, more than half of the answers are wrong. The benchmark records do not separate the causes: a search that missed the record, a summary that hid it, or a reader that stopped too early. I do not have a measured breakdown.

# 5. Limitations

**This is a development score.** I analyzed failures on all ten RHELM characters while I improved the engine, and RHELM has no held-out set. The character I used most during development also has the highest score, 45.6%. The other nine average 35.1%. That pattern is what overfitting would produce, although characters also differ in difficulty.

**The reported version is the last and best of several.** The harness logs show versions 2 to 9 in about ten hours on 4 July 2026, each tested on some or all of the same characters. Three versions ran on all ten characters with the same reader: version 6 scored 32.0% (one pass), version 7 scored 33.9% (one pass) and version 9, the reported one, scored 36.4% (two passes). Version 9 was not a selection of the best runs: both passes used one commit, and each contains every question. But I kept the changes that helped on these questions, so 36.4% is probably optimistic for new people. Version 7 scored the same as the best baseline.

**The comparison is not controlled.** Engram's reader gets up to six turns of tool calls. The RAG baseline gets a fixed number of retrieved passages, and the full-context baseline gets the history as one input, with ten questions in each batch to save cost [Microsoft, 2026]. That may lower its score. All baselines ran in the RHELM authors' setup, and I did not rerun any of them. The RHELM paper does not name its judge model. The benchmark's code defaults to GPT-4o, which I used, but the version may differ.

**There are no ablations.** I did not measure the separate effect of time-based clusters, summaries, calibrated search or the usage guide. The results show how the whole system performs. They do not show that the time-based tree is the reason.

**The map and the notes are not evaluated.** The benchmark reader could not use them (Section 4.1). Each question also started without any knowledge of the others, so the runs say nothing about a memory that improves as agents write to it.

**The published code differs from the measured code.** Development continued after the benchmark runs. The search index differs too: in daily use it holds only summaries, and in the benchmark it also held the text of the records. I have not measured how much this changes the score. The repository contains the raw answers and verdicts, but a new run could give a different score, and I have not repeated the full sequence from a fresh copy.

**Other runs are not reported.** I also ran other versions on some of the RHELM characters, and earlier engines on other question-answering benchmarks. I do not report those scores.

**No cost saving is claimed.** Early tests of model cost, with older versions of Engram on public email, gave inconsistent results and never graded the answers, so I do not report a saving.

**Summary quality is not measured.** A summary can omit or misstate something. The record below it stays correct, but an agent that reads only the summary will not notice.

**The evidence is narrow.** RHELM is simulated and in English. I used Engram on my own data for several months, but I did not run a user study. The system needs a machine that can run a 23 GB model.

# 6. Conclusion

Engram shows that a complete personal memory can run on one machine: a local model can turn a stream of events into a journal with levels, and an agent can navigate it by date down to the original record. With a small reader model, this scored slightly above the systems published by July 2026 that use the same reader on a hard public benchmark, mostly because of questions that combine sources. The evidence for that lead is weak, for the reasons in Section 5.

Four experiments would say more. The first is a test on people that were not used in development. The second is a run with a stronger reader, to separate the limits of the memory from the limits of the model. The third is an ablation that replaces time-based clusters with similarity-based ones under the same reader and budget. The fourth lets agents write notes over many sessions and measures whether later answers improve. A system that checks the premise of a question against memory before it answers would address the largest single weakness.

# Availability

The code, the benchmark harness and every graded RHELM answer are in the repository that contains this paper. `bun run benchmark:score` recomputes the RHELM scores in Section 4.2. `bun paper/analysis/analysis.ts` recomputes the remaining numbers from data files in `paper/analysis`. The incomplete GPT-4o run is not published.

AI coding agents were used heavily to write the software, and an AI assistant helped to write and check this paper. The author is responsible for its content. RHELM is by Microsoft and is licensed under CC BY 4.0. Microsoft does not endorse this work.

# References

::: references
Chhikara, P., Khant, D., Aryan, S., Singh, T., and Yadav, D. (2025). Mem0: Building production-ready AI agents with scalable long-term memory. [arXiv:2504.19413](https://arxiv.org/abs/2504.19413).

Conway, M. A., and Pleydell-Pearce, C. W. (2000). The construction of autobiographical memories in the self-memory system. *Psychological Review*, 107(2), 261–288. [doi:10.1037/0033-295X.107.2.261](https://doi.org/10.1037/0033-295X.107.2.261)

Edge, D., Trinh, H., Cheng, N., Bradley, J., Chao, A., Mody, A., Truitt, S., Metropolitansky, D., Ness, R. O., and Larson, J. (2024). From local to global: A Graph RAG approach to query-focused summarization. [arXiv:2404.16130](https://arxiv.org/abs/2404.16130).

Josselyn, S. A., and Tonegawa, S. (2020). Memory engrams: Recalling the past and imagining the future. *Science*, 367(6473). [doi:10.1126/science.aaw4325](https://doi.org/10.1126/science.aaw4325)

Lewis, P., Perez, E., Piktus, A., Petroni, F., Karpukhin, V., Goyal, N., Küttler, H., Lewis, M., Yih, W., Rocktäschel, T., Riedel, S., and Kiela, D. (2020). Retrieval-augmented generation for knowledge-intensive NLP tasks. In *NeurIPS 2020*. [arXiv:2005.11401](https://arxiv.org/abs/2005.11401).

Liu, N. F., Lin, K., Hewitt, J., Paranjape, A., Bevilacqua, M., Petroni, F., and Liang, P. (2024). Lost in the middle: How language models use long contexts. *Transactions of the Association for Computational Linguistics*, 12, 157–173. [doi:10.1162/tacl_a_00638](https://doi.org/10.1162/tacl_a_00638)

Maharana, A., Lee, D.-H., Tulyakov, S., Bansal, M., Barbieri, F., and Fang, Y. (2024). Evaluating very long-term conversational memory of LLM agents. [arXiv:2402.17753](https://arxiv.org/abs/2402.17753).

Microsoft (2026). RHELM: data, code and leaderboard. [github.com/microsoft/RHELM](https://github.com/microsoft/RHELM). Accessed 26 December 2026.

Packer, C., Wooders, S., Lin, K., Fang, V., Patil, S. G., Stoica, I., and Gonzalez, J. E. (2023). MemGPT: Towards LLMs as operating systems. [arXiv:2310.08560](https://arxiv.org/abs/2310.08560).

Park, J. S., O'Brien, J. C., Cai, C. J., Morris, M. R., Liang, P., and Bernstein, M. S. (2023). Generative agents: Interactive simulacra of human behavior. In *UIST 2023*. [doi:10.1145/3586183.3606763](https://doi.org/10.1145/3586183.3606763)

Rezazadeh, A., Li, Z., Wei, W., and Bao, Y. (2024). From isolated conversations to hierarchical schemas: Dynamic tree memory representation for LLMs. [arXiv:2410.14052](https://arxiv.org/abs/2410.14052).

Sarthi, P., Abdullah, S., Tuli, A., Khanna, S., Goldie, A., and Manning, C. D. (2024). RAPTOR: Recursive abstractive processing for tree-organized retrieval. [arXiv:2401.18059](https://arxiv.org/abs/2401.18059).

Teyler, T. J., and DiScenna, P. (1986). The hippocampal memory indexing theory. *Behavioral Neuroscience*, 100(2), 147–154. [doi:10.1037/0735-7044.100.2.147](https://doi.org/10.1037/0735-7044.100.2.147)

Wu, D., Wang, H., Yu, W., Zhang, Y., Chang, K.-W., and Yu, D. (2025). LongMemEval: Benchmarking chat assistants on long-term interactive memory. In *ICLR 2025*. [arXiv:2410.10813](https://arxiv.org/abs/2410.10813).

Zacks, J. M., Speer, N. K., Swallow, K. M., Braver, T. S., and Reynolds, J. R. (2007). Event perception: A mind-brain perspective. *Psychological Bulletin*, 133(2), 273–293. [doi:10.1037/0033-2909.133.2.273](https://doi.org/10.1037/0033-2909.133.2.273)

Zhang, H., Tang, Z., Yu, X., Liu, X., Gong, Y., Huang, H., Lu, Y., Deng, W., Sun, F., Zhang, Q., and Yang, H. (2026). Beyond static dialogues: Benchmarking realistic, heterogeneous, and evolving long-term memory. [arXiv:2605.31086](https://arxiv.org/abs/2605.31086).
:::
