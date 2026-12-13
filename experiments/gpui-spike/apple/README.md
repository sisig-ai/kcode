# apple: patched zed-font-kit 0.3.0 for macOS gpui

preparation only. stock gpui, gpui_platform, and gpui_platform_apple are
retained unchanged, including the stock (mpl-2.0) cbindgen build dependency.
no backend, header, or probe adapter is provided here.

## prepare

on a fresh machine the crate is not in the cargo cache yet. fetch it first:

```sh
cargo +1.100.0 info zed-font-kit@0.3.0
```

then prepare:

```sh
sh experiments/gpui-spike/apple/prepare.sh
```

the command is idempotent. a re-run replaces
`experiments/gpui-spike/apple/font-kit/` only when it is already a prepared
copy from this script. an unrecognized pre-existing `font-kit/` is left
untouched and the command fails; remove or move it yourself, then re-run.
the command fails on any mismatch.

1. finds `zed-font-kit-0.3.0.crate` in the cargo cache
   (`$CARGO_HOME/registry/cache/*/zed-font-kit-0.3.0.crate`).
2. verifies sha256
   `45d338313a83b800bcf8a90080799024d0dcab5785127b2f2c28e5863c908c74`,
   the crates.io index checksum for `zed-font-kit 0.3.0`.
3. extracts the published crate unchanged (original `MIT OR Apache-2.0`
   license files retained) into a temporary staging directory, patches it
   there, and only then installs it as `font-kit/`. only the staging
   directory is cleaned up.
4. applies `patches/zed-font-kit.patch`.

`font-kit/` is ignored by `apple/.gitignore`. upstream registry files are
never modified.

## the patch

one patch, two files. see `patches/zed-font-kit.patch`.

- `Cargo.toml`: adds `target_os = "macos"` to the exclusion list of the
  `dirs` dependency target. `dirs` is dropped for macOS only.
  `dirs 6 -> dirs-sys -> option-ext (mpl-2.0)` otherwise becomes active on
  macOS through `zed-font-kit`'s fs source. every other target keeps the
  stock edge, and the windows-only `dwrote` edge stays stock and inactive
  on macOS.
- `src/sources/fs.rs`: the macOS branch of `default_font_directories()`
  uses `std::env::home_dir()` in place of `dirs::home_dir()`. the
  `use dirs;` import is narrowed to the non-macOS branch that still uses
  `dirs`. no other source changes.

## use

add to the consuming crate's `Cargo.toml` (adjust the relative path):

```toml
[patch.crates-io]
zed-font-kit = { path = "../apple/font-kit" }
```

stock `gpui_platform_apple 0.3.0` asks for `zed-font-kit = "=0.3.0"`, so the
patch replaces it with this local copy. no gpui or platform pin changes.

note: `cargo` reports a patched path crate as a path package in metadata.
the sibling license audit distinguishes workspace members from outside path
packages, so a consumer that wants a clean audit should include
`apple/font-kit` as a workspace member, or the audit owner should allowlist
this one apache/mit path crate explicitly. nothing is hidden either way:
on macOS the `dirs`/`option-ext` and `dwrote` edges are inactive; they
remain visible for other targets in the full lock.

## verify

```sh
sh experiments/gpui-spike/apple/prepare.sh
CARGO_PROFILE_DEV_DEBUG=0 cargo +1.100.0 build --lib \
  --manifest-path experiments/gpui-spike/apple/font-kit/Cargo.toml
cargo +1.100.0 tree --target aarch64-apple-darwin \
  --manifest-path experiments/gpui-spike/apple/font-kit/Cargo.toml -e normal
```

the macOS tree must contain no `dirs`, `dirs-sys`, `option-ext`, or
`dwrote`.

run the sibling audit on a consuming crate's lock after adding the patch
above, not on `font-kit/Cargo.lock` (the crate's own dev and optional
dependencies pollute that lock). the audit gate is the active
`aarch64-apple-darwin` closure; inactive `dwrote` and `dirs`/`option-ext`
entries for other targets are reported as authorized inactive-only
exceptions, not hidden.
