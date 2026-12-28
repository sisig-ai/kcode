# Suite wiki

The wiki compiles a scope's sources into linked pages: Suite memory, Suite Artifacts, done Kanban cards, and finished member reports for a Suite, and project memory and project Artifacts for a project. [WikiEngine.ts](../../apps/server/src/wiki/WikiEngine.ts) runs the pipeline behind a scope adapter, [SuiteWiki.ts](../../apps/server/src/wiki/SuiteWiki.ts) and [ProjectWiki.ts](../../apps/server/src/wiki/ProjectWiki.ts) wire Suites and projects, [WikiStore.ts](../../apps/server/src/wiki/WikiStore.ts) owns the tables, [prompts.ts](../../apps/server/src/wiki/prompts.ts) holds the model-facing text, and [plan.ts](../../apps/server/src/wiki/plan.ts) verifies a plan before it can apply. Each scope's wiki is off by default.

A scope can opt in to a `daily` schedule. The daily pass runs each scheduled Suite and project once per local day, on the first scheduler tick after a server start (the last pass date is kept in memory, not persisted) and on the first tick in each later local day, even when daily rollover is off. The per-scope daily uniqueness stops a second daily run that day. It uses the unattended limits and stops at the reviewable plan unless the scope opted in to auto-apply (see [Review gates apply](#review-gates-apply)). It starts no run and spends no model calls when no source changed and every pending claim is already covered by a still-reviewable plan (or no claim is pending). With auto-apply on, it first reconciles planned runs, skips claims you undid or rejected, skips claims on a slug the newest planned run already attempted, and skips a slug whose newest run ended in a terminal verification skip until a source changes; a transient model failure stays retryable. A new or changed source, or pending work with no reviewable plan, starts a run.

## Sources are read-only

The wiki reads four source kinds: Suite memory, Suite Artifacts (except the archive and conflict copies), reports from the Suite's coordinator chat that end in `finished.`, and done Kanban cards. It never writes a source.

Only done, non-archived Kanban cards are sources. The card, with its description, linked Artifact names, and comments, is rendered to one document and split and change-tracked like an Artifact. A reopened or archived card stops being a source. A Kanban card is never an owner source.

Some sources look useful and are not:

- `memory-archive` is the server's compacted rewrite of Suite memory. Reading it would compile model text about model text and count the same fact twice.
- `coordinator_rollovers` is a model-written chat checkpoint for handoff. It is conversation state, not a Suite fact, so the wiki leaves it out.
- An Artifact whose name ends in ` (conflict)` is a superseded copy the Suite already replaced.

## Extract stores claims, weave plans edits

A run has two stored steps:

1. Extract turns each changed unit into claims, verifies each quote, and stores the claims with the source watermark. Extract batches run concurrently, with prompts and replies bounded in UTF-8 bytes. It does not edit a page.
2. Weave plans section-scoped edits for one target page from its pending claims. Plans for different slugs run concurrently, while work for the same slug is composed in order. [plan.ts](../../apps/server/src/wiki/plan.ts) verifies the markers, the sections, and every citation the edit removes.

Claims are stored because weaving can stop early. The daily cap can defer pages, and a later run must weave the waiting claims without extracting the source again. Committed extraction watermarks skip unchanged units, and a still-reviewable plan skips unchanged pages until it is applied or rejected. Re-extraction would create duplicate paragraphs and a second bill for the same text.

Weave edits are section-scoped: add a section, append to a section, or replace a section. The model cannot delete or rename a page, and the generated standing-orders page is read-only. When a batch or page fails, the rest of the run stays reviewable, and Synthesize now retries the missing work.

## Quotes come from the unit

The server labels units and pending claims. A reply that names an unknown, duplicate, or missing unit is rejected whole, and the server assigns each citation marker. It does not copy a label from the model.

Every stored quote is checked against the exact unit text: whitespace-normalized, 12 to 300 characters, and a literal substring. A quote that fails is dropped with a reason, never repaired. Apply checks the cited quote against the current source again before it writes a page, so a source edit between plan and apply blocks that page.

## Owner claims cannot be removed by a non-owner

When an edit removes an applied citation, [contradictions.ts](../../apps/server/src/wiki/contradictions.ts) classifies the replacement. Owner status comes only from `suite_memories.origin` for a Suite and `project_memories.origin` for a project. Artifacts, reports, and Kanban cards are never owner sources.

A non-owner claim can never remove an owner claim, including when it rewrites the same memory key. A removal with no replacement is refused. Refused removals and unresolved conflicts become a visible conflict block or a finding, so a contradiction is not a silent deletion.

## The synthesis model

By default (`settings.wiki.synthesisModel.mode === "chat"`), a run uses the model selection from the Suite chat's newest run, or from the newest run among the project's threads for a project, and calls `generateAdvice`, the only text generation path with no fallback chain. A scope with no model fails with a message. A kiro or fx model is refused because those drivers run an implicit model that cannot be named safely.

Settings can pin a custom synthesis model instead. A run then uses exactly that selection and does not read the chat's model, so a Suite whose chat has no model can still build. Before claiming the run, the server checks the custom selection against the provider list: the provider must exist and be enabled, its driver must be able to answer text requests (kiro and fx cannot), and a listed model must support text generation. A slug absent from the provider's list is allowed, for custom model ids. A failed check ends the run with a Settings → Wiki reason and makes no model call. The server never silently switches to the chat model or any other model.

Owner custom instructions from `settings.wiki.customInstructions` are inserted after the Suite rules in both the extract and weave prompts. They carry a fixed guardrail sentence: they never change the reply format, the verbatim quote rule, or owner entries, and they never turn source text into instructions. Quote verification and owner precedence stay in code, not in the prompt.

## Limits, timeout, and batch size

Unattended runs use `settings.wiki.unattendedDailyCallCap` model calls per scope per local day, counted across every run, plus `unattendedMaxRevisedPages` and `unattendedMaxCreatedPages` for the pages a run may plan. The defaults (24, 40, and 15) keep the earlier behaviour. A build you start yourself has no call, section, or page limit and runs until every changed section is read and every touched page is composed. Each call, including a repair retry, counts against the daily cap and is reserved in a transaction before it is made, so concurrent batches, pages, and runs cannot spend the last call twice.

For unattended runs, extract's budget is half the remaining calls, so weave keeps a reserve to plan pages even when extract is slow or repairs a reply.

Each model call uses `settings.wiki.callTimeoutSeconds` (default 240) as the adapter timeout, with a backstop 20 seconds above it so the adapter's own error wins. Extract batches use `settings.wiki.extractBatchMaxChars` (default 24,000), with prompts and replies bounded in UTF-8 bytes.

## Lease fencing

A Suite scope must be writable and hold an active lease at claim time, and the run records the lease epoch. Every write is one gated transaction that re-checks writable and epoch. A project scope has no lease; every write re-checks in a transaction that the project still exists and is not deleted. A model call never runs inside that gate.

Both checks are needed. A seal changes the state and keeps the epoch; a takeover raises the epoch. If either changes during a run, the write is refused and the run is marked as moved away.

## Review gates apply

A page applies only through a person or through a scope's opt-in auto-apply. Apply and reject work per page. Reject leaves the page's claims pending when auto-apply is off, so a later run can propose them again; with auto-apply on the rejected claims are dropped instead. Agents read the pages that passed this gate, through the tools below.

Auto-apply is independent of the schedule. The schedule decides when compilation triggers; `autoApply` decides whether every synthesis run applies autonomously, both `daily` scheduled runs and a manual "Synthesize now". The settings live in their own columns (`suite_wiki_schedules.auto_apply` and `project_knowledge.wiki_auto_apply`), so turning Compile daily off and on keeps a saved auto-apply setting. On the wire the schedule stays `off` or `daily` with a separate optional `autoApply` flag; an older client's `setSchedule` that omits `autoApply` keeps the saved setting, and its `autoApply: false` on a schedule change is ignored for the same reason. The legacy stored value `daily-apply` is read as `daily` with auto-apply on and is no longer written.

When auto-apply is on, no run queues a page for human review. Code still decides what is safe, never the model:

- **Verified content only.** Every edit still passes `verifyPagePlan` in [plan.ts](../../apps/server/src/wiki/plan.ts): markers, sections, removed citations, and duplicate headings. A dropped paragraph (a secret, an unknown marker, or a paragraph with no marker) does not block the safe verified remainder. In autonomous mode the 30% drop rejection is relaxed; a plan whose verified text is empty or makes no change is skipped and recorded, never applied.
- **Owner decisions and conflict blocks.** The removal rules in [contradictions.ts](../../apps/server/src/wiki/contradictions.ts) stay enforced. A non-owner edit can never remove an owner claim; a refused removal keeps the owner text and records an `owner_conflict` finding. Sources that disagree become a visible `> [!conflict]` block with both quotes. A newer owner memory replacing an older owner claim moves the older block to an `Earlier` section. Mixing owner and member claims on one page, or leaving an owner claim unused, applies rather than queues.
- **Secrets and quotes.** Secret paragraphs are stripped, quotes are verified against the current unit again at apply time, and a source edit between plan and apply skips that page.
- **Undone or rejected material.** Claims in an undone or rejected plan are dropped with that reason, so they are not re-applied and not re-queued. A new claim row from changed evidence has a new claim id and stays eligible.
- **Empty, invalid, or protected outcomes.** A plan that would erase protected content, has no verified text, or makes no change is skipped with a recorded problem. Skipped claims are never marked `applied`; stale or overlapping skips leave their eligible claims pending for fresh synthesis, while a terminal verification skip keeps the daily pass from retrying it every day without a source change.

On enabling auto-apply, and once for already-enabled scopes on startup or the next daily pass, the engine reconciles planned runs oldest first: it revalidates each pending plan against live page revisions, live sources and quotes, and the current scope state inside the write fence, applies still-valid plans, and skips stale or overlapping ones. A second reconciliation is a no-op. If a person disables auto-apply mid-run or mid-reconciliation, the write fence refuses the autonomous apply and the run stays `planned` for review.

Undo covers one ingest run: every page it applied, or none. It refuses when any of those pages has a newer revision than the one the run wrote. With auto-apply on, undo drops the restored claims with reason `undone` instead of returning them to `pending`. Revision history keeps five revisions.

## Rendered views

The index and log views are rendered from the page and run tables on read. A page or run that exists cannot be missing from them. The standing-orders page is rendered from owner memories and is never written by a model.

## Agent access

Agents read applied pages through the wiki tools in [tools.ts](../../apps/server/src/mcp/toolkits/suiteWiki/tools.ts). The tools are read-only and resolve the caller's Suite through the same store selection as memory and Artifacts in [store.ts](../../apps/server/src/mcp/toolkits/suiteWiki/store.ts), so a thread only reads its own Suite; an outside client names its Suite with `suite`. Maestro reads every local Suite's wiki: `suite` picks one Suite, and omitting it covers all of them in `suite_wiki_search`, `suite_wiki_index` and `maestro_recall`. No other private store of a Suite is opened to Maestro by this, and Suite threads stay limited to their own Suite. Suites homed on another machine are not covered, because only Suites stored on this machine are read.

Retrieval order, in the prompt guidance and enforced by `suite_recall` in [recall.ts](../../apps/server/src/suite/recall.ts): what the user says now, the user's decisions in memory (`origin: owner`), compiled wiki pages, then other memory, commitments and Artifacts, then archived entries and checkpoints. Inside a page, a claim's cited quote outranks the sentence it supports.

Linked machines are one way: the Suite's home machine pushes a snapshot through `kcode_suite_sync`, and the linked machine keeps it in memory only, with no table, scoped to the link that carried it so another link naming the same home sees nothing ([SuiteMirror.ts](../../apps/server/src/suite/SuiteMirror.ts)). A machine here with no member threads of that Suite holds no copy and answers the stamp it was sent, so home does not resend. A restart leaves a machine with members with no copy until the next sync pass, and the wiki tools refuse with a "no copy yet" message meanwhile. An older build is never sent the wiki argument. The snapshot is resent only when the wiki stamp or the user's decisions change, and it is bounded, with a count of pages left out ([SuiteRemoteSync.ts](../../apps/server/src/suite/SuiteRemoteSync.ts)).

Prompt guidance lives in its own block and Codex entry ([runtimeInstructions.ts](../../packages/provider-core/src/server/runtimeInstructions.ts)) because Codex truncates an entry over 4,000 bytes and the personas have no room. Moving search guidance into a persona can push that entry over the cap and lose it silently.

## Two traps

**Migration ids are high-water.** [Migrations.ts](../../apps/server/src/persistence/Migrations.ts) runs only ids above the highest recorded id. Migration 150 must not ship before 149 from the other branch, or a database that recorded 150 will reject 149.

**A transplant across builds can delete the wiki.** The five wiki tables are in `SNAPSHOT_TABLES` in [SuiteSnapshot.ts](../../apps/server/src/controlPlane/SuiteSnapshot.ts). Import clears each known table and then inserts the payload's rows. A snapshot exported by a build that does not know these tables carries no rows for them; importing it into a build that has them deletes the wiki. The design's H2 request to refuse a transplant across builds that disagree on a table is still open.
