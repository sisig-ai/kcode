# Upstream sync

KCode is a private fork of T3 Code (`upstream`, https://github.com/pingdotgg/t3code). Upstream has no `stable` branch. A stable release is a tag `vX.Y.Z` with no `-nightly` or `-preview` suffix. KCode last merged `v0.1.14`, `v0.1.16`, and `v0.1.17`.

The procedure lives in `.agents/skills/update-from-upstream/SKILL.md`. This page records the decisions behind it and the traps to check.

## Rename-normalized merge

A plain merge of an upstream tag conflicts in 966 files. KCode renamed thousands of identifiers and paths, and upstream keeps editing them. Applying `scripts/kcode-rebrand.mjs` to upstream first leaves 206 conflicted files. 34 of those are regenerated files: the i18n catalogs and `pnpm-lock.yaml`.

The skill builds two renamed trees in a temporary sibling worktree:

- Renamed base: the previously merged upstream tag with the rebrand applied. Its parent is that tag.
- Renamed target: the new upstream tag with the rebrand applied. Its parents are the renamed base and the new tag.

The sync branch merges the renamed base with `-s ours`. This records the old upstream as merged without changing a file. Then it merges the renamed target with `zdiff3` conflict output. Always reset and clean the temporary worktree before switching tags: a dirty checkout silently reuses the old tree.

Predict the conflict list without touching the worktree:

```sh
git merge-tree --write-tree --merge-base=<renamed base> main <renamed target>
```

Conflict rules:

- Files KCode deleted on purpose (telemetry, deleted sidebar pieces) stay deleted.
- Regenerate `pnpm-lock.yaml` from the renamed target's lockfile, then run `vp i`. Do not merge the lockfile by hand.
- Regenerate the i18n catalogs with `vp run i18n:generate` inside each of `apps/web`, `apps/mobile`, and `apps/desktop`, then check them with `vp run i18n:check` at the repo root. Resolve catalog conflicts by union: take KCode's file and add each key only upstream has, with KCode's value winning on shared keys, then regenerate. Fix compile errors in the merged source first because `gt generate` skips unparseable files and keeps stale keys (its output must not contain `Error parsing file`), and fill a new key that still holds English in a locale file from the same English text under a different key in upstream's or KCode's older catalog, since keys hash the English text and upstream hashed some messages before the product rename.
- Brand copy (README, marketing strings, app and package descriptions) keeps KCode's version: "Your Agentic Operating System". Upstream's tagline never replaces it.

Before the branch is shared, collapse the work into one merge commit whose parents are KCode's `main` and the renamed target. History then shows one clean merge and no commit with conflict markers.

## Migrations

KCode's own migrations are frozen once shipped. User databases record each migration id and name, and the server refuses to start when a recorded name differs. See `assertV2MigrationsCanRun` in `apps/server/src/persistence/Migrations.ts`.

When upstream adds a migration whose id collides with KCode's, renumber the upstream migration to follow KCode's highest id, keeping upstream's relative order. Rename the files, their tests, the imports, the entries in `migrationEntries`, and every test that names the id or passes it to `runMigrations`.

Mapping for the `v0.1.16` merge:

| Upstream id and name                | KCode id |
| ----------------------------------- | -------- |
| 131 WorkflowRunResultPreviews       | 154      |
| 132 DropCommandReceiptSequenceIndex | 155      |
| 133 StripStoredToolOutputImageBytes | 156      |
| 134 RefreshLinkLabelSearchText      | 157      |
| 135 ScheduledTaskGateScript         | 158      |

KCode ids 131 to 153 (131 Suites through 153 SemanticSearch) are unchanged. The next upstream migration (upstream id 136) becomes KCode id 159. The offset stays 23 until KCode adds its own migration. That migration takes the next free id and raises the offset by one.

Mapping for the `v0.1.17` merge (offset +24):

KCode's own `159_ProjectKnowledge` migration preceded the upstream batch and took id 159. Upstream's id 134 (`RefreshLinkLabelSearchText`) rowid performance update was ported to KCode id 157. Upstream ids 136 to 164 map to KCode ids 160 to 188 with the same names.

| Upstream id and name                 | KCode id |
| ------------------------------------ | -------- |
| 136 DropUnusedNodeAndTurnItemIndexes | 160      |
| 137 EffectClaimIndex                 | 161      |
| 138 ActiveShellIndexDelegatedFrom    | 162      |
| 139 TurnItemFoldPlanningIndexes      | 163      |
| 140 LimitRecoveryWakeIndex           | 164      |
| 141 PendingHandoffIndex              | 165      |
| 142 ThreadWorktreeLookupIndex        | 166      |
| 143 IssueThreadIndex                 | 167      |
| 144 ScheduledTaskSendMode            | 168      |
| 145 SubagentResultTransferIndex      | 169      |
| 146 EffectOutboxPruneIndex           | 170      |
| 147 WorkflowStepThreadIndex          | 171      |
| 148 HomeWidgets                      | 172      |
| 149 HomeWidgetInlineWorkOutput       | 173      |
| 150 ActiveThreadGroupIndex           | 174      |
| 151 WebhookTaskDueIndex              | 175      |
| 152 GuestShareLookupIndex            | 176      |
| 153 RunUpdatedEventIndex             | 177      |
| 154 WorkflowRunsByWorkflowIndex      | 178      |
| 155 WorkflowExpiryIndexes            | 179      |
| 156 WorkflowRunningStepIndex         | 180      |
| 157 FreshContextRunIndex             | 181      |
| 158 WorkflowRunsParentWaitIndex      | 182      |
| 159 LiveRunForkIndex                 | 183      |
| 160 ProjectSettledThreadsIndex       | 184      |
| 161 TimelineHistoryReadIndexes       | 185      |
| 162 LegacyCommandReceiptsIndex       | 186      |
| 163 ThreadMessageCjkSearch           | 187      |
| 164 ProviderThreadNativeIdIndex      | 188      |

## Rename script trap

`scripts/kcode-rebrand.mjs` once rewrote the real upstream release URLs under `https://github.com/pingdotgg/audio.cpp`. Read-aloud downloads its native libraries from there. That prefix is now in the script's `PROTECT` list. When upstream adds another real `pingdotgg` URL that code downloads from, add it to `PROTECT` before building the renamed trees. Check the renamed target:

```sh
git grep -n pingdotgg
```

## Owner decisions

Decisions made 2026-12-15 for `v0.1.16` that the next update must keep:

- Thread groups, group pinning, and drop-on-folder stay hidden. No Labs row and no group UI in KCode's sidebar. The upstream code may remain when nothing renders it.
- Thread pop-out windows are adopted behind their Labs setting.
- Voice input, local dictation cleanup, and read-aloud are adopted.
- The upstream mobile welcome flow with cloud sign-in and its artwork is not adopted. KCode stays pairing-first.
- `tool_batch` is in the Codex direct-only tool set with `delegate_task` and `kcode_thread_wait`.
- KCode's sidebar (project folders, Suites, Maestro) and header layouts win every sidebar and header conflict. Port upstream bug fixes into them.

## Verification

After every update:

- Files only KCode changed are byte-identical to `main`.
- Zero conflict markers: `git grep -nE '^(<<<<<<<|>>>>>>>) '` prints nothing.
- Running `node scripts/kcode-rebrand.mjs` on the merged tree rewrites and renames nothing.
- A copy of a real user database (never the live one) upgrades with every existing migration name unchanged and the new ids applied. A fresh database migrates from 1 to the newest id.
