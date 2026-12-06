---
name: update-from-upstream
description: Pull new upstream T3 Code changes into this KCode fork, re-apply the fork's telemetry removal and KCode rebrand, and verify the result. Use whenever the user asks to update KCode, sync from upstream, or pull the latest T3 Code changes.
---

# Update KCode from upstream

KCode is a private fork of T3 Code (`upstream` remote: https://github.com/pingdotgg/t3code).
The fork carries three systematic differences that must be re-applied after every
upstream merge:

1. **Zero telemetry** — all outbound telemetry is deleted (PostHog analytics,
   telemetry identity, OTLP export, relay tracing). See
   `docs/kcode/telemetry-removal.md` for the exact inventory.
2. **KCode rebrand** — every "T3"/"T3 Code" naming becomes KCode, applied by
   `scripts/kcode-rebrand.mjs` (deterministic and idempotent).
3. **KCode visuals** — the blue/black pixel-K-and-cursor mark lives in the Icon Composer
   layers (`assets/*/app-icon.icon/Assets/text.svg`, mirrored by
   `assets/prod/logo.svg`) and the vector logo components; rasters are
   regenerated from them with the repo's icon exporters.

## Procedure

Run all steps from the repository root. Never commit a tree that still contains
upstream-only naming or telemetry.

### 1. Fetch and merge upstream

```sh
git fetch upstream
git merge upstream/main --no-edit
```

Resolve conflicts normally. When a conflict is between an upstream change and a
fork change, prefer upstream's logic and re-apply the fork transformation
afterwards (the rebrand script and telemetry checks are designed for exactly
that); prefer keeping fork deletions for any telemetry file upstream touched.

If the merge is large, consider doing it in a worktree first, but always finish
with the verification steps below before merging to the main branch.

### 2. Re-run the rebrand

```sh
node scripts/kcode-rebrand.mjs
```

The script only rewrites tracked files, renames t3-named paths (binaries
included), and prints a summary. It is idempotent: an already-rebranded tree
comes out unchanged. Investigate every `protected blob mentions t3` warning —
it is either a new identifier to add a rule for, or opaque blob material.

### 3. Check for new telemetry

Upstream may have reintroduced telemetry. Grep the merge diff and act:

```sh
git diff upstream/main --stat -- apps/server/src/telemetry apps/server/src/observability packages/shared/src/observability.ts packages/shared/src/otelEnvironment.ts packages/shared/src/relayTracing.ts apps/desktop/src/app/DesktopObservability.ts apps/web/src/observability infra/relay
rg -i "posthog|axiom|otlp|otel_|telemetry|analytics" --type ts apps packages infra scripts -g '!*.test.ts' | rg -v "kcode-rebrand"
```

Anything that sends data off-device gets removed the same way
`docs/kcode/telemetry-removal.md` describes; purely local resource monitoring
stays. Delete any upstream tests that cover removed telemetry.

### 4. Refresh workspace and format

```sh
vp i
vp fmt
```

### 5. Verify

```sh
vp run -r typecheck
vp lint
vp test            # full suite; server: vp run --filter kcode test
```

- Compare failures against the pre-update baseline. New failures caused by the
  merge must be fixed before proceeding.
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

### 6. Regenerate brand assets and commit

If upstream touched brand assets, keep the fork's mark on conflict (upstream
still draws the T3 glyph: `git grep 33.4509` must stay empty), then run:

```sh
vp run icons:export
vp run icons:export:android
```

`icons:export` does not touch the macOS PNGs; follow `assets/README.md` to
re-export them.

Then commit the merge with a message like `merge upstream <sha> into kcode`,
followed by the re-apply commits if they were separate.

### 7. Rebuild and redistribute

Rebuild whatever the user runs (desktop app, CLI archives) and redeploy the
komurin-2025 daemon if it tracks a built version — see `docs/kcode/build-and-deploy.md`.

## Notes

- Never run a KCode server or desktop build against `~/.t3`; KCode state lives
  under `~/.kcode` (`KCODE_HOME`).
- If upstream renames something this fork also renamed (path or identifier),
  keep the kcode name.
- The `upstream` remote is fetch-only (push disabled by design).
- Rebuild the iOS app with the recipe in `docs/kcode/build-and-deploy.md`
  (prebuild, `node scripts/kcode-fix-ios-pbxproj.mjs`, `pod install`,
  xcodebuild with `ARCHS=arm64` for the simulator).
