---
name: update-from-upstream
description: Pull a new stable upstream T3 Code tag into this KCode fork with the rename-normalized merge, re-apply the fork's telemetry removal and KCode rebrand, renumber colliding migrations, and verify the result. Use whenever the user asks to update KCode, sync from upstream, or pull the latest T3 Code changes.
---

# Update KCode from upstream

KCode is a private fork of T3 Code (`upstream` remote: https://github.com/pingdotgg/t3code).
Upstream has no `stable` branch. A stable release is a tag `vX.Y.Z` with no
`-nightly` or `-preview` suffix.

The fork carries three systematic differences that must be re-applied after every
upstream merge:

1. **Zero telemetry**: all outbound telemetry is deleted (PostHog analytics,
   telemetry identity, OTLP export, relay tracing). See
   `docs/kcode/telemetry-removal.md` for the exact inventory.
2. **KCode rebrand**: every "T3 Code" naming becomes KCode, applied by
   `scripts/kcode-rebrand.mjs` (deterministic and idempotent).
3. **KCode visuals**: the KCode mark (one bar and two quarter-discs) lives in
   `assets/brand/*.svg`, the source of truth; the vector logo components and
   hand-written consumers mirror its geometry. Rasters and vectors regenerate
   from the brand SVGs with `vp run icons:export`, and `vp run icons:check`
   verifies that the generated assets match their sources.

Reasons, the migration rule, and owner decisions live in
`docs/kcode/upstream-sync.md`.

## Procedure

Run all steps from the repository root. Never commit a tree that still contains
upstream-only naming, telemetry, or conflict markers.

### 1. Fetch and build the renamed trees

```sh
git fetch upstream --tags
```

Pick `<previous-tag>` (the last merged stable tag) and `<new-tag>` (the new stable
tag). Use a temporary sibling worktree, next to the main worktree and never in
`/tmp`:

```sh
git worktree add --detach ../kcode-upstream-sync <previous-tag>
cd ../kcode-upstream-sync
mkdir -p scripts
git show main:scripts/kcode-rebrand.mjs > scripts/kcode-rebrand.mjs
node scripts/kcode-rebrand.mjs
rm scripts/kcode-rebrand.mjs
git add -A
git commit -m "renamed base: <previous-tag>"
BASE=$(git rev-parse HEAD)

git reset --hard <new-tag>
git clean -fdx
mkdir -p scripts
git show main:scripts/kcode-rebrand.mjs > scripts/kcode-rebrand.mjs
node scripts/kcode-rebrand.mjs
rm scripts/kcode-rebrand.mjs
git add -A
TREE=$(git write-tree)
TARGET=$(git commit-tree "$TREE" -p "$BASE" -p <new-tag> -m "renamed target: <new-tag>")
cd -
```

Always reset and clean the temporary worktree before switching tags: a dirty
checkout silently reuses the old tree.

Check the renamed target for real upstream download URLs:

```sh
git grep -n pingdotgg "$TARGET"
```

If upstream added a real `pingdotgg` URL that code downloads from, add it to
`PROTECT` in `scripts/kcode-rebrand.mjs` before building the renamed trees, then
repeat this step.

### 2. Merge into a sync branch

Predict the conflict list without touching the worktree:

```sh
git merge-tree --write-tree --merge-base="$BASE" main "$TARGET"
```

Create the sync branch and apply the rename-normalized merge:

```sh
git switch -c sync/upstream-<version> main
git merge -s ours "$BASE" --no-edit
git -c merge.conflictStyle=zdiff3 merge --no-commit "$TARGET"
```

### 3. Resolve conflicts and renumber migrations

Follow the conflict rules and owner decisions in `docs/kcode/upstream-sync.md`.

- Files KCode deleted on purpose (telemetry, deleted sidebar pieces) stay deleted.
- KCode's sidebar (project folders, Suites, Maestro) and header layouts win every
  sidebar and header conflict. Port upstream bug fixes into them.
- Renumber new upstream migrations that collide with KCode's ids to follow
  KCode's highest id, keeping upstream's relative order. Rename the files, their
  tests, the imports, the entries in `migrationEntries` in
  `apps/server/src/persistence/Migrations.ts`, and every test that names the id
  or passes it to `runMigrations`. The mapping and offset rule are in
  `docs/kcode/upstream-sync.md`.
- Regenerate `pnpm-lock.yaml` from the renamed target's lockfile, then refresh
  the workspace:

```sh
git checkout "$TARGET" -- pnpm-lock.yaml
vp i
```

- Regenerate the i18n catalogs instead of merging them by hand:

```sh
for app in apps/web apps/mobile apps/desktop; do (cd "$app" && vp run i18n:generate); done
vp run i18n:check
```

- Resolve catalog conflicts by union: for every catalog take KCode's file and add each key only upstream has; KCode's value wins when both have a key. Then regenerate.
- Fix compile errors in the merged source before regenerating. `gt generate` skips a source file it cannot parse and keeps stale keys; its output must not contain `Error parsing file`.
- A key is a hash of the English text, and upstream hashed some messages before the product rename. After regenerating, a new key that still holds English in a locale file can often be filled from the same English text under a different key in upstream's or KCode's older catalog.

### 4. Re-run the rebrand and check telemetry

```sh
node scripts/kcode-rebrand.mjs
```

The script only rewrites tracked files, renames t3-named paths (binaries
included), and prints a summary. It is idempotent: an already-rebranded tree
comes out unchanged. On the merged tree it must report rewrote 0 files and
renamed 0 paths. Investigate every `protected blob mentions t3` warning: it is
either a new identifier to add a rule for, or opaque blob material.

Upstream may have reintroduced telemetry. Grep the merge diff and act:

```sh
git diff upstream/main --stat -- apps/server/src/telemetry apps/server/src/observability packages/shared/src/observability.ts packages/shared/src/otelEnvironment.ts packages/shared/src/relayTracing.ts apps/desktop/src/app/DesktopObservability.ts apps/web/src/observability infra/relay
rg -i "posthog|axiom|otlp|otel_|telemetry|analytics" --type ts apps packages infra scripts -g '!*.test.ts' | rg -v "kcode-rebrand"
```

Anything that sends data off-device gets removed the same way
`docs/kcode/telemetry-removal.md` describes; purely local resource monitoring
stays. Delete any upstream tests that cover removed telemetry.

### 5. Verify

```sh
vp run check
vp run -r test
```

`vp run check` covers format, lint, type errors, and the Effect rules in one
command; pass paths to check only those paths. Tests are `vp run -r test` for all
packages, or `vp run test` in one package.

- Compare failures against the pre-update baseline. New failures caused by the
  merge must be fixed before proceeding.
- Files only KCode changed are byte-identical to `main`.
- Zero conflict markers must exist:

```sh
git grep -nE '^(<<<<<<<|>>>>>>>) '
```

- Running `node scripts/kcode-rebrand.mjs` on the merged tree rewrites and
  renames nothing.
- Start KCode against a copy of a real user database (never the live one) and
  confirm it upgrades with every existing migration name unchanged and the new
  ids applied. Start it against a fresh database and confirm migrations run from
  1 to the newest id.
- The full-tree naming audit must be clean:

```sh
git grep -inE "\bt3\b|T3[A-Za-z]|[a-z_]T3|_t3|t3code|t3tools|T3 Code|T3CODE" \
  -- ':!.repos' ':!LICENSE' ':!third-party-licenses.config.json' \
  ':!*UPSTREAM.md' ':!scripts/kcode-rebrand.mjs' ':!pnpm-lock.yaml' \
  ':!*.a' ':!*.so' ':!*.h' ':!*.woff2' ':!*.glb' ':!*.png' ':!*.mp3' ':!*.ttf' ':!*.wasm'
```

Allowed residue: `uint32`-style noise, `apps/server/src/provider/ModelManifest.ts`
upstream URL, vendored material under `.repos/`, `LICENSE` (upstream copyright),
and `third-party-licenses.config.json` / `UPSTREAM.md` provenance.

### 6. Regenerate brand assets, collapse, and commit

If upstream touched brand assets, keep the fork's mark on conflict (upstream
still draws the old glyph: `git grep 33.4509` must stay empty), then run:

```sh
vp run icons:export
vp run icons:check
```

`assets/brand/*.svg` is the source of truth for the mark. `vp run icons:export`
regenerates every raster and vector asset, including the macOS icons and the
Android launcher artwork; `vp run icons:check` fails if any generated file drifts
from its source.

Before the branch is shared, collapse the work into one merge commit whose
parents are `main` and the renamed target. History then shows one clean merge
and no commit with conflict markers:

```sh
git diff --quiet HEAD   # every change is committed; untracked files stay untouched
MERGED_TREE=$(git rev-parse 'HEAD^{tree}')
MERGE_COMMIT=$(git commit-tree "$MERGED_TREE" -p main -p "$TARGET" -m "merge upstream <new-tag> into kcode")
git reset --hard "$MERGE_COMMIT"
```

Remove the temporary worktree:

```sh
git worktree remove --force ../kcode-upstream-sync
```

### 7. Rebuild and redistribute

Rebuild whatever the user runs (desktop app, CLI archives) and redeploy the
komurin-2025 daemon if it tracks a built version. See
`docs/kcode/build-and-deploy.md`.

## Notes

- KCode state lives under `~/.kcode` (`KCODE_HOME`). Never run a server or a
  migration check against the live state; use a copy of the database.
- If upstream renames something this fork also renamed (path or identifier),
  keep the KCode name.
- The `upstream` remote is fetch-only (push disabled by design).
- Rebuild the iOS app with the recipe in `docs/kcode/build-and-deploy.md`
  (prebuild, `node scripts/kcode-fix-ios-pbxproj.mjs`, `pod install`,
  xcodebuild with `ARCHS=arm64` for the simulator).
