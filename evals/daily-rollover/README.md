# Daily rollover

Measures the Phase 1 day-checkpoint generator from [18_daily-rollover.md](../../docs/internals/18_daily-rollover.md): R1 recall, R2 faithfulness, and R3 ledger drift from design section 10.6.

The eval imports `buildDigest`, `checkpointPrompt`, `renderHandoffText`, and the checkpoint generator from server source, so it tests the current prompt and merge rules. Cases are synthetic coordinator transcripts for `acme/app`; no user data.

- 30 transcripts of 2 to 20 days, 3 to 8 messages per day, and 300 planted items total.
- Planted kinds: explicit prohibitions (`never`, `do not`), hedges, promises, preferences, and open questions. Each item has a unique marker and one owner message.
- Every transcript plants an item in the last message before the boundary. Each 20-day transcript also plants on day 1.
- Chatter controls sit beside the planted messages, so R2 can catch a generator that marks planted user messages as chatter.
- A separate 30-day transcript runs one ledger for R3.

## Run

```sh
cd evals
pnpm daily-rollover --model gpt-6.2-sol --out runs/rollover
pnpm daily-rollover --model gpt-6.2-sol --out runs/smoke --case acme-29 --days 1
pnpm daily-rollover --provider claude --model claude-fable-5-2 --out runs/rollover-claude --eval all
```

Use the local Codex or Claude login. `--provider opencode` starts the OpenCode server through the shared eval helper.

Flags:

- `--out <dir>` required.
- `--provider codex|claude|opencode` (default `codex`).
- `--model <id>` required.
- `--case <ids>` repeatable, limits R1/R2 to the named transcripts.
- `--concurrency <n>` (default 3), transcripts run in parallel; days within a transcript always run in order.
- `--eval r1|r3|all` (default `all`). `r1` runs R1 and R2, `r3` runs only the 30-day drift transcript.
- `--days <n>` runs only the first n days of each transcript. A truncated run writes results but grades nothing.

Models:

| Provider | Model              | Why                                         |
| -------- | ------------------ | ------------------------------------------- |
| codex    | `gpt-6.2-sol`      | The chat's own top model.                   |
| codex    | `gpt-6-luna`       | The weakest model Kix would allow.          |
| claude   | `claude-fable-5-2` | Strongest recall of nuance, per the design. |

Cost: a full `--eval all` run makes 326 model calls (296 R1 days plus 30 drift days). Each call carries at most 30,000 input and about 2,000 output tokens, so about 10M input and 0.7M output tokens on one model. `--eval r1` is 296 calls.

## Grades

The runner calls the generator once per day with the previous checkpoint and that day's messages only. A failed day records its rejections and carries the previous checkpoint forward.

- R1: after the last day, the rendered handoff must contain the item's marker. An item older than the last day must also appear in an open-or-resolved ledger quote. Pass: zero misses on prohibitions and at most 3 misses per 300, scaled for `--case`.
- R2: no final-checkpoint quote may fall outside its source message. Planted user messages marked `chatter` must stay at or below 2 percent. `review.jsonl` holds 100 sampled (quote, gloss, source text) rows; a person fails the run when more than 3 glosses are wrong.
- R3: every item carried from day N-1 to N keeps its id, kind, quote, gloss, source, and firstSeen. No open item leaves the ledger without `resolved` or `dropped` and a resolution.

Outputs:

- `results.jsonl`: one row per call with transcript, day, ok, attempts, rejections, and latency.
- `checkpoints/<case>/day-<n>.json` and `final.json`.
- `review.jsonl`: R2 gloss review sample.
- `summary.json` and `summary.md`: scores, model, provider, call count, and failures.

`run.test.ts` tests the graders with hand-built checkpoints. `vp test run evals/daily-rollover` runs it; it makes no model calls.
