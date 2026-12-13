# gpui spike license audit

Repeatable license gate for every sibling crate under `experiments/gpui-spike/`.
Built-in Python 3 standard library only; no new dependencies, no server.
The audit never modifies a crate: it only reads `Cargo.lock` files and runs,
per sibling manifest:

```sh
cargo +1.100.0 metadata --locked --format-version 1
cargo +1.100.0 tree --locked --target aarch64-apple-darwin -e normal --prefix none --format '{p}'
cargo +1.100.0 tree --locked --target aarch64-apple-darwin -e normal,build --prefix none --format '{p}'
```

## Run

```sh
python3 experiments/gpui-spike/audit/audit.py
python3 experiments/gpui-spike/audit/audit.py --self-test
python3 experiments/gpui-spike/audit/audit.py --strict-full   # full lock also gates
```

Default discovery is `experiments/gpui-spike/*/Cargo.lock` (sorted). Options:
`--lock PATH` (repeatable, overrides discovery), `--spike-root DIR`,
`--target TRIPLE` (default `aarch64-apple-darwin`, passed to `cargo tree`).

## What it checks

- **Lock totals.** Per lock: `Cargo.lock` package count vs `cargo metadata`
  package count vs resolve node count, plus package-set comparison
  (name@version). Any mismatch, tree spec with no metadata package, or a
  normal tree that is not a subset of the normal,build tree is unresolved
  and fails the gate.
- **Full lock vs active closure (cargo tree, no cfg evaluator).**
  Full = every package in the lock. Runtime = the `tree -e normal` set for
  the target. Active (the gate) = the `tree -e normal,build` set. Dev-only
  packages are in neither tree.
- **Licenses.** SPDX expressions are parsed and evaluated (`OR`/`AND`,
  parentheses, `WITH` exceptions, and the crates.io `/` OR alias), so
  `MIT/Apache-2.0`, `(MIT OR Apache-2.0) AND Unicode-3.0`, and
  `Apache-2.0 WITH LLVM-exception OR Apache-2.0 OR MIT` all evaluate
  correctly. A package passes only if the whole expression can be satisfied
  from the allowlist below.
- **GPL tracking.** Any license text containing `GPL` (GPL/LGPL/AGPL in any
  branch, even when a permissive `OR` branch is electable) is listed in its
  own section with its dependency path, separate from hard failures.
- **Restricted sources.** Git sources, non-crates.io registries, and the
  `zed` app crate fail closed. Published crates.io `gpui*` / `zed-*`
  helper crates (Apache-2.0 / MIT-or-Apache-2.0) are not restricted by name.
- **Path packages.** Allowed only when the manifest lives under the spike
  root in `composer/`, `rpc/`, or `apple/` (covers `apple/font-kit` and
  `apple/backend`) **and** the license passes the allowlist. External
  paths (anything else, inside or outside the spike) fail closed.
- **Paths.** Every problem and tracked item prints the shortest dependency
  path (root → … → package) in the cargo resolve graph restricted to the
  relevant set (active tree for active items, full graph otherwise).

## Authorized MPL-2.0 exceptions (exact, tracked, fail closed otherwise)

| package            | mode          | condition detected via `cargo tree --target aarch64-apple-darwin` |
| ------------------ | ------------- | ----------------------------------------------------------------- |
| `cbindgen 0.28.0`  | build-only    | in `-e normal,build`, absent from `-e normal`                     |
| `option-ext 0.2.0` | inactive-only | absent from both trees                                            |
| `dwrote 0.11.5`    | inactive-only | absent from both trees                                            |

License must be exactly `MPL-2.0`. Any other MPL-mentioning package —
different name or version, an electable `MPL-2.0 OR …` branch, or one of
these three in the wrong tree set (e.g. in the runtime `normal` tree) —
is a problem and fails closed. Authorized instances print in the
"authorized MPL-2.0 exceptions (tracked)" section with their tree evidence
and dependency path.

## Allowlist (fail closed beyond this)

`0BSD`, `Apache-2.0` (incl. `WITH LLVM-exception`), `BSD-1-Clause`,
`BSD-2-Clause`, `BSD-3-Clause`, `CC0-1.0`, `ISC`, `MIT`, `MIT-0`, `NCSA`,
`Unicode-3.0`, `Unlicense`, `Zlib`.

The requested families are Apache-2.0, MIT, BSD, ISC, Zlib, and Unicode-3.0.
`0BSD`, `CC0-1.0`, `MIT-0`, `NCSA`, and `Unlicense` are added as individually
verified permissive transitives observed in the gpui closure (public-domain
or permissive terms). Everything else — GPL/LGPL/AGPL required (not merely
electable), MPL-2.0 outside the table above, EPL, CDDL, EUPL,
`LicenseRef-*`, missing/`NOASSERTION` licenses, `license_file`-only
packages — fails until individually verified and added here.

## Verdict and exit codes

- `0` PASS — active `normal,build` tree clean and totals resolved.
- `1` FAIL — active-tree problems, unresolved totals, any sibling lock
  that `cargo metadata/tree --locked` cannot read (stale lock), or (with
  `--strict-full`) full-lock-only problems. Remaining locks are still
  audited so one stale sibling does not hide the others.
- `2` no lock could be audited at all (no locks found).

The gate is the active `aarch64-apple-darwin` normal+build tree: a
copyleft crate that only enters the lock for other platforms is reported
under "full-lock-only problems" but does not fail the mac gate unless
`--strict-full` is passed. Nothing is hidden either way; both sections
always print with dependency paths.

## Ignored artifacts

`experiments/gpui-spike/.gitignore` covers `target/`, `.DS_Store`, and
built `.app` bundles inside the spike.
