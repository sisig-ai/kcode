# KCode telemetry removal inventory

KCode has **zero telemetry**: no code path collects or transmits usage,
diagnostic, or identifying data to any external service. This inventory records
what was removed from the upstream T3 Code source at fork time so future
upstream merges can re-check it (step 3 of the `/update-from-upstream` skill).

## Removed at fork time (commit "remove all telemetry")

### Server analytics (PostHog)

- `apps/server/src/telemetry/AnalyticsService.ts` + test — deleted. Was a
  PostHog client with a hardcoded project key (`T3CODE_POSTHOG_*`), buffering
  events and flushing to `https://us.i.posthog.com`.
- `apps/server/src/telemetry/Identify.ts` + test — deleted. Derived a stable
  telemetry identity by reading `~/.codex/auth.json` / `~/.claude.json`.
- All `AnalyticsService.record` call sites stripped: `ws.ts`
  (client.connected / thread.started / turn.requested), `ProviderService.ts`
  (12 `provider.*` events + flush + the turn-analytics state machine +
  `acquireUseRelease` wrap), `serverRuntimeStartup.ts` (server.boot.heartbeat).

### OTLP / OpenTelemetry export

- `apps/server/src/observability/Layers/Observability.ts` — OTLP export layer
  replaced with a local-only layer (console logger + local NDJSON tracer
  remain; see the fork's replacement file).
- `apps/server/src/serverLogger.ts` — OTLP branch removed.
- `packages/shared/src/otelEnvironment.ts` (+ test) — deleted; `T3CODE_OTLP_*`
  and `OTEL_*` handling gone.
- `packages/shared/src/observability.ts` — OTLP-export parts removed; local
  tracer primitives kept.
- `settings.observability` removed from `packages/contracts` and the shared
  settings parser and `server.getConfig` fields.
- Desktop: `apps/desktop/src/app/DesktopObservability.ts` stripped to local-only
  logging (the file stays: 14+ modules import its local logger factory); OTLP
  env allowlists and WSL forwarding entries removed.
- Web: `apps/web/src/observability/` deleted (browser trace pipe), plus the
  `/api/observability/v1/traces` proxy in `apps/server/src/http.ts`.
- Mobile: `apps/mobile/src/features/observability/` deleted; hardcoded
  `https://api.axiom.co/v1/traces` removed from `app.config.ts`.

### Cloud relay tracing (Axiom)

- `packages/shared/src/relayTracing.ts`, `apps/server/src/cloud/relayTracing.ts`,
  `apps/server/src/cloud/traceRelayRequest.ts` — deleted; every
  `withRelayClientTracing` wrapper (pass-through) unwrapped across server, CLI,
  web, mobile, and `packages/client-runtime`.
- Build-time Axiom token injection removed from `apps/server/vite.config.ts`
  and `apps/web/vite.config.ts`; `__KCODE_BUILD_*OTLP*` constants gone.
- `infra/relay/src/observability.ts` — Axiom datasets/tokens/trace export
  removed (relay keeps local logs only).
- `.github/workflows/deploy-relay.yml` (and release workflows) — Axiom token
  scraping steps removed.
- Docs: `docs/user/telemetry.md`, `docs/internals/product-analytics.md`,
  `docs/operations/relay-observability.md` deleted;
  `docs/operations/observability.md` rewritten as local-only.

## Deliberately kept (local-only, nothing leaves the machine)

- `apps/server/src/resourceTelemetry/**` and the Rust
  `native/resource-monitor` — local process CPU/RAM monitoring shown in the
  app's own Diagnostics UI.
- `apps/desktop/src/telemetry/DesktopTelemetryPublisher*` — the desktop↔server
  IPC channel for those local resource snapshots.
- Local NDJSON tracer, `TraceDiagnostics`, in-process `Metrics` /
  `RpcInstrumentation`, `ProcessDiagnostics` — local logs/metrics only.
- Desktop/CLI update checks — fetch version manifests only, report no usage
  data. (In this fork there is no update server; the flows fail gracefully and
  updates come from git via the `/update-from-upstream` skill.)
- `apps/server/src/provider/ModelManifest.ts` fetches the public upstream
  model-manifest JSON (sends nothing, no identifier); it keeps the fork's model
  catalogs fresh between code merges.

## Voice outbound origins (adopted at v0.1.16)

Voice input, local dictation cleanup, and read-aloud contact these origins only
after the user turns the matching feature on, and they send no analytics. Model
downloads and the read-aloud runtime are sha256-pinned where the code pins them.

- `https://github.com/pingdotgg/audio.cpp` releases for the read-aloud runtime,
  eSpeak data, and voice clips.
- `https://github.com/anomalyco/hex` releases for the local dictation cleanup model.
- `https://huggingface.co` for local synthesis voice models.
- `https://api.elevenlabs.io`, `https://api.x.ai`, `https://api.openai.com`, and
  `https://openrouter.ai` (including its sign-in endpoints) for hosted
  transcription and read-aloud with the user's own key.

## Re-applied at the v0.1.14 and v0.1.16 merges

Upstream 0.1.14 reintroduced telemetry and added new surfaces; upstream 0.1.15
and 0.1.16 brought back more around the earlier removals. Removed again:

- `apps/server/src/telemetry/**` (`AnalyticsService`, `Identify`,
  `ProviderUsageAnalytics`, `ProviderDimensions`, `FeatureUsage`,
  `DelegatedTaskAnalytics`) plus every call site (ws, startup heartbeat,
  provider turns including `ProviderTurnStartService`, MCP tools, feedback,
  guest shares, ChatGPT auth). `wireTransferBenchmark.integration.test.ts`
  mocks of `AnalyticsService` and `OtlpEndpointCheck` are gone too.
- OTLP everywhere: `apps/server/src/observability/{OtlpEndpointCheck,
  OtlpExportFailures,BrowserTraceCollector.test}.ts`, the
  `/api/observability/v1/traces` proxy, `server.observability` OTLP fields and
  the `checkOtlpEndpoint` RPC, `packages/shared/{otelEnvironment,observability}.ts`
  OTLP exports, `KCODE_OTLP_*` / `OTEL_*` env plumbing on server, CLI, desktop
  and mobile, the desktop Telemetry Export settings UI, and browser tracing.
  v0.1.16 re-added the browser side: `apps/web/src/observability/
  browserTraceExporter*`, `apps/web/src/state/browserTraceUpload.ts`, the
  `ChatView` trace-upload hold, OTLP fields in `server.test.ts` and
  `wireEfficiency.test.ts`, and `"observability"` in the sparse settings keys
  are removed again.
- Agent feedback delivery: reports are stored locally only (`FeedbackStore.deliver`
  never leaves the machine); no `agent.feedback` analytics event.
- Cloud relay tracing (`packages/shared/relayTracing.ts`,
  `apps/server/src/cloud/{relayTracing,traceRelayRequest}.ts`), the desktop
  relay-tracing IPC bridge, the web/mobile client tracers, and the relay's
  Axiom stack (`infra/relay/src/observability.ts`, `monitoring.ts`,
  `mobileTelemetry/**`). v0.1.16 re-added `withRelayClientTracing` in
  `HostEnrollment.ts` (unwrapped) and `infra/relay/src/databaseHealth.ts` +
  test, which read Hyperdrive analytics and had no caller (deleted).
- Mobile crash reporting (`expo-observe`) and connection traces.
- Build-cache telemetry (`infra/task-cache/src/{telemetry,telemetryAuth,
  observability}.ts` and its client reporters). The cache protocol itself stays;
  v0.1.16's `telemetry.test.ts` is deleted again.
- `packages/shared/telemetryId.ts` hashing for analytics is gone; the FCM
  push-dedupe hash moved to `packages/shared/userHash.ts` (`hashUserId`).
- Docs: `docs/user/telemetry.md`, `docs/internals/08_product-analytics.md`,
  `docs/operations/05_relay-observability.md`; `docs/operations/04_observability.md`
  rewritten local-only, marketing privacy copy updated.

## Re-applied at the v0.1.17 merge

Upstream `v0.1.17` reintroduced telemetry files and configuration. Removed again:

- Axiom deploy annotation, relay story, and `.github/workflows/deploy-relay.yml`
  `AXIOM_TOKEN` / `AXIOM_ORG_ID` references.
- `apps/server/src/feedback/FeedbackService.test.ts`,
  `apps/server/src/serverLogger.test.ts`,
  `apps/server/src/telemetry/ProviderUsageAnalytics.test.ts`, and the
  `TelemetryExportSettings*` settings UI.
- `AnalyticsService` wiring in `apps/server/src/guest/http.test.ts`.
- Mobile `expo-observe` crash reporting and the upstream welcome splash flow.

## Re-check after every upstream merge

```sh
rg -il "posthog|axiom|otlp|otel_|telemetry" apps packages infra scripts docs .github -g '!kcode-rebrand.mjs'
```

Anything new that exports data off-device is removed per this document before
the merge is committed.
