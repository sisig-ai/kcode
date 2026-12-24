# Brand assets

`assets/brand/` holds the source SVGs for the KCode brand:

- `mark.svg` (54x64) and `mark-small.svg` (16x16 grid for 16, 32, and 48 px tiles)
- `mark-mono.svg` (single-colour template mark)
- `squircle.svg` (128x128 mac/iOS shape)
- `tile-prod.svg`, `tile-dev.svg`, `tile-nightly.svg` (128x128 channel backgrounds)
- `lockup-dark.svg`, `lockup-light.svg` (horizontal lockups)
- `social-card.svg` (1280x672 social preview)
- `box-stable.svg`, `box-nightly.svg` (960x1200 marketing box art)

`brand-sheet.webp` is a preview of the whole identity. The generator does not write it.

Do not edit the generated PNG, ICNS, ICO, WebP, `icon.json`, or static SVG outputs by hand.

## Generating

Run `vp run icons:export` from the repository root to regenerate every tracked brand asset. Run `vp run icons:check` to render in memory and fail when a tracked output is stale. The check also fails when a tracked text file outside `.repos` still contains the retired pixel-mark path fragment.

The generator is `scripts/export-brand-icons.ts`. It uses Node and `sharp` only, with no system image tools. A second run with no source changes produces identical bytes.

Channel colours for the `bar`, `top`, and `base` mark paths:

| Channel     | bar       | top       | base      |
| ----------- | --------- | --------- | --------- |
| Production  | `#EEF4FF` | `#8DB4FF` | `#3D6BFF` |
| Development | `#FFFFFF` | `#FFFFFF` | `#7FE9F2` |
| Nightly     | `#ECEBFF` | `#B9ADFF` | `#7F69FF` |

## Outputs

Each channel (`prod`, `dev`, `nightly`) produces:

- iOS 1024 square `*-ios-1024.png`: full bleed, RGB with no alpha channel. The App Store rejects icons with alpha, so these files must stay colour type 2.
- Universal 1024 `*-universal-1024.png`: squircle with transparent corners.
- macOS `*-macos-1024.png` and `.icns` (16, 32, 64, 128, 256, 512, and 1024 px entries): squircle body at 824x824 with a soft shadow in the transparent margin.
- Windows `.ico` (16, 24, 32, 48, 64, 128, 256) and web icons, favicons, apple-touch icon, and maskable 512 square. Development web icons copy to `apps/web/public`; production favicon and apple-touch copies go to `apps/docs/public` and `apps/marketing/public`.
- `app-icon.icon/icon.json` and `app-icon.icon/Assets/text.svg` for every channel; dev and nightly also contain `Assets/background.svg`.

Other outputs:

- `assets/prod/logo.svg` and the mono marks in `apps/docs/public/logo.svg`, `apps/mobile/assets/widget/KCodeMark.svg`, and the Nitro asset catalogs.
- Android foreground, background, monochrome, and notification PNGs in `apps/mobile/assets/`, plus the Nitro launcher foreground and the three Android vector XMLs.
- `apps/marketing/src/assets/icon.webp`, `icon-nightly.webp`, and `social-card.webp`; the six box art WebPs in `apps/marketing/public/95/kcode-concepts/`; and `assets/brand/social-card.png` (1280x640).
- The three `app-icon.icon` projects are compiled by Xcode itself, which applies Apple's icon material, so the store icon does not come from these PNGs. `icons:export` generates each project's `icon.json` wiring alongside the SVG layers, and `icons:check` fails when either drifts. macOS desktop packaging uses the matching production (also Beta) or nightly Composer project when `actool` 26 or newer is available, and keeps the checked-in full-resolution `.icns` as the older-macOS fallback. For development, the launcher bundle uses the checked-in `assets/dev/blueprint-macos.icns`, while the runtime Dock icon uses the development PNG (`assets/dev/blueprint-macos-1024.png`).
- The desktop app has no tray icon today. `mark-mono.svg` is the template mark to use if one is added.
