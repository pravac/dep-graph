# Composio Tool Dependency Graph

A dependency graph over **1,300 Composio tools** ([Google Super](https://docs.composio.dev/toolkits/googlesuper) + [GitHub](https://docs.composio.dev/toolkits/github)) answering the question an agent has to ask before executing any tool: **what do I need first?**

An edge `A -> B` means *tool A produces a value that satisfies a required input of tool B*. Every required input is classified as either **producible** (some tool's output satisfies it) or **user-provided** (free text, queries, context only a human can supply).

```
GOOGLESUPER_LIST_THREADS ──thread_id──▶ GOOGLESUPER_REPLY_TO_THREAD
GITHUB_LIST_PULL_REQUESTS ──pull_number──▶ GITHUB_MERGE_A_PULL_REQUEST
```

Open `graph.html` for the interactive visualization (Cytoscape): gray edges are heuristic matches, orange edges are LLM-resolved semantic matches.

## How it works

Two-stage hybrid matching, cheap-and-deterministic first, model second:

**Stage 1 — heuristic (9ms for all 1,300 tools).** Normalize every required input and produced output field to a canonical form (`messageId` → `message_id`). Only *resource-qualified handles* (`thread_id`, `pull_number`, `commit_sha`) can form edges — bare names like `id`, `name`, `url` never do, since "the id *of what*?" is unanswerable without context. Producer and consumer must agree on the same resource key, and handles never cross toolkits: a Gmail `thread_id` is meaningless to GitHub's notification threads even though the names collide. Free-text-ish inputs (queries, bodies, titles) are classified user-provided outright.

**Stage 2 — LLM refinement (Haiku 4.5 via OpenRouter, temperature 0).** The ~330 handle-like inputs with no exact name match go to the model with a token-overlap shortlist of candidate producers, which either picks genuine satisfiers or marks the input user-provided. This catches what name-matching structurally can't: plural/singular mismatches (`messageIds` consumers ← `message_id` producers), renamed fields (210 `pull_number` edges), and adjudicating ambiguous cases to *no edge* rather than noise.

**Dedup + caching.** The unresolved inputs collapse heavily — 27 GitHub tools asking "who produces a `pull_number`?" is one question, not 27. Calls are deduplicated by (canonical param, type, toolkit, candidate shortlist, model) and verdicts persist to `.llm-cache.json`:

| | naive | deduped, cold | warm (cached) |
|---|---|---|---|
| LLM API calls | 331 | 60 | **0** |
| LLM stage time | ~60s | ~20s | **0.2s** |
| cost / run | ~$0.40 | ~$0.10 | **$0** |

The cache is committed, so a fresh clone builds the full graph with zero API calls.

## Results

| stat | value |
|---|---|
| tools | 1,300 (871 GitHub, 429 Google Super) |
| edges | 5,376 (5,015 heuristic + 361 LLM) |
| user-provided required inputs | 2,169 |
| root tools (no prerequisites) | ~970 |
| cross-toolkit false positives | 0 |

## Evaluation

- **Precision by construction**: generic bare names are blocklisted, resource keys must match, handles are toolkit-scoped.
- **Known-example checks**: the canonical case (`REPLY_TO_THREAD` needs a `thread_id`) resolves with 18 producers including `LIST_THREADS` / `FETCH_EMAILS`.
- **Spot-check finding, then fix**: name-based matching originally produced 222 cross-toolkit edges (4% of the graph — e.g. Gmail `thread_id` producers linked to GitHub notification-thread tools). Toolkit-scoping resource keys removed all 222; re-routing those inputs through the LLM with same-toolkit shortlists recovered 19 legitimate edges the name collision had been masking.

Known limitations: recall is bounded by schema quality (a producer that returns a thread object with a bare `id` field isn't credited with producing `thread_id`); Google Super is one toolkit internally (Gmail vs Drive collisions within it aren't namespace-blocked); and there's no hand-labeled eval set — precision/recall numbers are from spot checks, not a gold standard.

## Run it

Requires [bun](https://bun.sh).

```bash
bun install
bun run all        # build graph.json + graph.html (0 API calls — cache is committed)
open graph.html
```

To exercise the LLM stage live, put an OpenRouter key in `.env` (`OPENROUTER_API_KEY=...`) and delete `.llm-cache.json`. To re-fetch tool schemas from Composio, add `COMPOSIO_API_KEY` and run `bun run fetch` (the fetched JSON is committed, so this is optional).

## Layout

```
src/fetch.ts          fetch raw tool schemas from Composio
src/build-graph.ts    two-stage matcher -> graph.json
src/render.ts         graph.json -> graph.html (Cytoscape)
*_tools.json          committed tool schemas (reproducible builds)
.llm-cache.json       committed LLM verdict cache (free re-runs)
```
