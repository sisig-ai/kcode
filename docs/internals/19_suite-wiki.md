# Suite wiki

The wiki compiles a scope's sources into linked pages: Suite memory, Suite Artifacts, done Kanban cards, and finished member reports for a Suite, and project memory and project Artifacts for a project. [WikiEngine.ts](../../apps/server/src/wiki/WikiEngine.ts) runs the pipeline behind a scope adapter, [SuiteWiki.ts](../../apps/server/src/wiki/SuiteWiki.ts) and [ProjectWiki.ts](../../apps/server/src/wiki/ProjectWiki.ts) wire Suites and projects, [WikiStore.ts](../../apps/server/src/wiki/WikiStore.ts) owns the tables, [prompts.ts](../../apps/server/src/wiki/prompts.ts) holds the model-facing text, and [plan.ts](../../apps/server/src/wiki/plan.ts) verifies a plan before it can apply. Each scope's wiki is off by default.

A scope can opt in to a `daily` schedule. The daily pass runs each scheduled Suite and project once per local day, on the first scheduler tick after a server start (the last pass date is kept in memory, not persisted) and on the first tick in each later local day, even when daily rollover is off. The per-scope daily uniqueness stops a second daily run that day. It uses the unattended limits and stops at the reviewable plan unless the scope opted in to auto-apply (see [Review gates apply](#review-gates-apply)). It starts no run and spends no model calls when no source changed and every pending claim is already covered by a still-reviewable plan (or no claim is pending). With auto-apply on, it also skips claims you undid or rejected and claims on a slug the newest planned run already attempted. A new or changed source, or pending work with no reviewable plan, starts a run.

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

A page applies only through a person or through a scope's opt-in auto-apply. Apply and reject work per page. Reject leaves the page's claims pending, so a later run can propose them again. Agents read the pages that passed this gate, through the tools below.

Auto-apply is a second mode of the daily schedule, and only a `daily` run uses it; a user-triggered run always stops at review. It is stored as the schedule value `daily-apply` in the existing schedule columns, so it needed no migration, and an older server reads that value as off. On the wire the schedule stays `off` or `daily` with a separate optional `autoApply` flag, because an older client would fail to decode a third schedule literal inside the Suite row.

After a daily run stores its plan, the engine re-reads the scope and runs the same fenced apply as a manual approval, restricted to clean plans. Code decides what is clean, never the model (`autoHoldReason` in [plan.ts](../../apps/server/src/wiki/plan.ts)). A held plan stays `pending` in the same run, so a run with held pages stays `planned` while its clean pages are already applied.

Two hold rules exist because the plan checks alone are not enough for an unattended apply:

- **Owner claims.** The removal table in [contradictions.ts](../../apps/server/src/wiki/contradictions.ts) only runs for `replace_section`, and it lets a newer owner claim replace an older one. An unattended run is stricter: it holds a plan that moves, supersedes or leaves unused an owner claim, and any plan that would put a non-owner claim on the same page as an owner claim. A page built only from owner claims applies. This rule reads current state, so it holds again however the model words the edit next time. It cannot see a contradiction between a page and an owner claim that page does not cite.
- **Claims a person owns.** Every run weaves every pending claim again. A hold decided per plan would therefore be lost the next time a source changes. So the hold is per claim: a claim in a plan that was undone or rejected, or in a plan still pending in another run, is applied only by a person. Without this an undo would revert itself on the next daily run, because undo returns the claims to `pending`. A held plan that goes stale keeps its hold for the same reason.

Both rules count a plan's unused claims as well as the ones it cites. Applying a plan drops its unused claims and undo returns them to `pending`, so a rule that read only cited claims let a later weave drop a held claim or bring back an undone page by citing a sibling claim.

The daily skip rule differs with auto-apply on: a `planned` run with held pages must not block claims that were never woven, so the pass skips only when every pending claim was undone or rejected, sits in a plan a person can still review, or belongs to a slug the newest `planned` run already attempted. The last group stops a weave that failed from being retried every day while that run waits for review, which matches what review-first mode spends. A claim left in a stale held plan of a run that is no longer `planned` is in none of these groups, so the next pass plans it again and holds it.

Undo covers one ingest run: every page it applied, or none. It refuses when any of those pages has a newer revision than the one the run wrote. It also accepts a `planned` run that has applied pages, which is how an auto-applied run with held pages is reverted; the run then stays `planned` with its held pages.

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
