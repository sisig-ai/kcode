#!/usr/bin/env node

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { Command, Flag } from "effect/cli";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import sharp from "sharp";

import {
  BRAND_ASSET_PATHS,
  BRAND_CHANNEL_COLORS,
  BRAND_CHANNELS,
  DEVELOPMENT_PUBLIC_ICON_OVERRIDES,
  PRODUCTION_PUBLIC_ICON_OVERRIDES,
  WHITE_MARK_COLORS,
  buildBrandStaticVectorTexts,
  buildDesktopIconComposerProjectTexts,
  composeAndroidMarkSvg,
  composeBrandIconSvg,
  composeBrandMacosShadowSvg,
  frameBrandSvg,
  parseBrandMarkPaths,
  parseBrandPathData,
  parseBrandSvgInner,
  renderBrandTileSvg,
  type MarkPaths,
  type WebAssetBrand,
} from "./lib/brand-assets.ts";
import {
  attempt,
  attemptSync,
  collectStreamAsString,
  encodePngIcns,
  encodePngIco,
  fail,
  FAVICON_ICON_SIZES,
  ICNS_PNG_RENDITIONS,
  MACOS_SHADOW_BLUR_SIGMA,
  WINDOWS_ICON_SIZES,
  type IconExportFailureError,
  type PngIcnsImage,
  type PngIconImage,
} from "./lib/icon-export.ts";

const RETIRED_MARK_FRAGMENTS = [
  ["M24 32H32V40H24", "Z"].join(""),
  ["M24,32H32V40H24", "Z"].join(""),
];

export class IconExportAssetsStaleError extends Schema.TaggedError<IconExportAssetsStaleError>()(
  "IconExportAssetsStaleError",
  {
    paths: Schema.Array(Schema.String),
  },
) {
  override get message(): string {
    return `Generated icon assets are stale:\n${this.paths.map((path) => `- ${path}`).join("\n")}`;
  }
}

export class IconExportRetiredMarkError extends Schema.TaggedError<IconExportRetiredMarkError>()(
  "IconExportRetiredMarkError",
  {
    paths: Schema.Array(Schema.String),
  },
) {
  override get message(): string {
    return `Tracked files still contain the retired mark path:\n${this.paths.map((path) => `- ${path}`).join("\n")}`;
  }
}

const RepositoryRoot = Effect.service(Path.Path).pipe(
  Effect.flatMap((path) => path.fromFileUrl(new URL("..", import.meta.url))),
  Effect.mapError(fail("resolve-repository-root", new URL("..", import.meta.url).pathname)),
);

const readSourceText = Effect.fn("iconExport.readSourceText")(function* (
  repositoryRoot: string,
  relativePath: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  return yield* fs
    .readFileString(path.join(repositoryRoot, relativePath))
    .pipe(Effect.mapError(fail("read-file", relativePath)));
});

const readAndParseSource = <A>(
  repositoryRoot: string,
  relativePath: string,
  parse: (svg: string) => A,
) =>
  readSourceText(repositoryRoot, relativePath).pipe(
    Effect.flatMap((svg) => attemptSync("parse-source", relativePath, () => parse(svg))),
  );

const readBrandSources = Effect.fn("iconExport.readBrandSources")(function* (
  repositoryRoot: string,
) {
  const mark = yield* readAndParseSource(
    repositoryRoot,
    "assets/brand/mark.svg",
    parseBrandMarkPaths,
  );
  const markSmall = yield* readAndParseSource(
    repositoryRoot,
    "assets/brand/mark-small.svg",
    parseBrandMarkPaths,
  );
  const markMonoPath = yield* readAndParseSource(
    repositoryRoot,
    "assets/brand/mark-mono.svg",
    parseBrandPathData,
  );
  const squirclePath = yield* readAndParseSource(
    repositoryRoot,
    "assets/brand/squircle.svg",
    parseBrandPathData,
  );

  const tiles = {} as Record<WebAssetBrand, { readonly svg: string; readonly inner: string }>;
  for (const key of ["development", "nightly", "production"] as const) {
    const svg = yield* readSourceText(repositoryRoot, BRAND_CHANNELS[key].tilePath);
    const inner = yield* attemptSync("parse-source", BRAND_CHANNELS[key].tilePath, () =>
      parseBrandSvgInner(svg),
    );
    tiles[key] = { svg, inner };
  }

  return {
    mark,
    markSmall,
    markMonoPath,
    squirclePath,
    tiles,
    socialCard: yield* readSourceText(repositoryRoot, "assets/brand/social-card.svg"),
    boxStable: yield* readSourceText(repositoryRoot, "assets/brand/box-stable.svg"),
    boxNightly: yield* readSourceText(repositoryRoot, "assets/brand/box-nightly.svg"),
  };
});

const renderPng = (target: string, svg: string, flattenBackground?: string) =>
  attempt("render-png", target, () => {
    const pipeline = sharp(Buffer.from(svg));
    return (
      flattenBackground === undefined
        ? pipeline
        : pipeline.flatten({ background: flattenBackground }).removeAlpha()
    )
      .png()
      .toBuffer();
  });

const renderMacosPng = Effect.fn("iconExport.renderMacosPng")(function* (input: {
  readonly size: number;
  readonly squirclePath: string;
  readonly tileInner: string;
  readonly mark: MarkPaths;
  readonly markSmall: MarkPaths;
  readonly colors: (typeof BRAND_CHANNEL_COLORS)[WebAssetBrand];
}) {
  const body = yield* renderPng(
    `macos-${input.size}-body`,
    composeBrandIconSvg({ ...input, shape: "macos" }),
  );
  const shadowSvg = composeBrandMacosShadowSvg(input.size, input.squirclePath);
  const blurSigma = Math.max(0.3, (MACOS_SHADOW_BLUR_SIGMA * input.size) / 1024);
  const shadow = yield* attempt("render-macos-shadow", `macos-${input.size}`, () =>
    sharp(Buffer.from(shadowSvg)).blur(blurSigma).png().toBuffer(),
  );
  return yield* attempt("compose-macos", `macos-${input.size}`, () =>
    sharp(shadow)
      .composite([{ input: body }])
      .png()
      .toBuffer(),
  );
});

const encodeIco = (target: string, images: ReadonlyArray<PngIconImage>) =>
  attemptSync("encode-ico", target, () => encodePngIco(images));

const renderOpaqueWebp = (target: string, svg: string, quality: number, background: string) =>
  attempt("render-webp", target, () =>
    sharp(Buffer.from(svg)).flatten({ background }).removeAlpha().webp({ quality }).toBuffer(),
  );

const encodeLosslessWebp = (target: string, input: Buffer) =>
  attempt("encode-webp", target, () => sharp(input).webp({ lossless: true }).toBuffer());

const memoizeBySize = (render: (size: number) => Effect.Effect<Buffer, IconExportFailureError>) => {
  const cache = new Map<number, Buffer>();
  return (size: number) => {
    const cached = cache.get(size);
    if (cached) return Effect.succeed(cached);
    return render(size).pipe(
      Effect.tap((contents) =>
        Effect.sync(() => {
          cache.set(size, contents);
        }),
      ),
    );
  };
};

const requireGenerated = Effect.fn("iconExport.requireGenerated")(function* (
  generated: ReadonlyMap<string, Buffer>,
  relativePath: string,
) {
  const contents = generated.get(relativePath);
  if (!contents) {
    return yield* Effect.die(new Error(`Missing generated asset: ${relativePath}`));
  }
  return contents;
});

const buildGeneratedAssets = Effect.fn("iconExport.buildGeneratedAssets")(function* (
  repositoryRoot: string,
) {
  const sources = yield* readBrandSources(repositoryRoot);
  const generated = new Map<string, Buffer>();

  for (const key of ["development", "nightly", "production"] as const) {
    const channel = BRAND_CHANNELS[key];
    const base = {
      squirclePath: sources.squirclePath,
      tileInner: sources.tiles[key].inner,
      mark: sources.mark,
      markSmall: sources.markSmall,
      colors: BRAND_CHANNEL_COLORS[key],
    };
    const squircle = memoizeBySize((size) =>
      renderPng(
        `${key}-squircle-${size}`,
        composeBrandIconSvg({ ...base, shape: "squircle", size }),
      ),
    );
    const macos = memoizeBySize((size) => renderMacosPng({ ...base, size }));

    generated.set(
      channel.outputs.ios,
      yield* renderPng(
        `${key}-ios-1024`,
        composeBrandIconSvg({ ...base, shape: "square", size: 1024 }),
        channel.flattenBackground,
      ),
    );
    generated.set(
      channel.outputs.universal,
      yield* renderPng(
        `${key}-universal-1024`,
        composeBrandIconSvg({ ...base, shape: "squircle", size: 1024 }),
      ),
    );
    generated.set(channel.outputs.macos, yield* macos(1024));

    const icnsImages: PngIcnsImage[] = [];
    for (const rendition of ICNS_PNG_RENDITIONS) {
      icnsImages.push({ type: rendition.type, contents: yield* macos(rendition.size) });
    }
    generated.set(
      channel.outputs.macosIcns,
      yield* attemptSync("encode-icns", channel.outputs.macosIcns, () => encodePngIcns(icnsImages)),
    );

    generated.set(channel.outputs.appleTouch, yield* squircle(180));
    generated.set(channel.outputs.webIcon192, yield* squircle(192));
    generated.set(channel.outputs.webIcon512, yield* squircle(512));
    generated.set(
      channel.outputs.webMaskableIcon512,
      yield* renderPng(
        `${key}-maskable-512`,
        composeBrandIconSvg({ ...base, shape: "square", size: 512 }),
        channel.flattenBackground,
      ),
    );
    generated.set(channel.outputs.favicon16, yield* squircle(16));
    generated.set(channel.outputs.favicon32, yield* squircle(32));

    const faviconImages: Array<PngIconImage> = [];
    for (const size of FAVICON_ICON_SIZES) {
      faviconImages.push({ size, contents: yield* squircle(size) });
    }
    generated.set(
      channel.outputs.faviconIco,
      yield* encodeIco(channel.outputs.faviconIco, faviconImages),
    );

    const windowsImages: Array<PngIconImage> = [];
    for (const size of WINDOWS_ICON_SIZES) {
      windowsImages.push({ size, contents: yield* squircle(size) });
    }
    generated.set(
      channel.outputs.windowsIco,
      yield* encodeIco(channel.outputs.windowsIco, windowsImages),
    );
  }

  for (const override of [
    ...DEVELOPMENT_PUBLIC_ICON_OVERRIDES,
    ...PRODUCTION_PUBLIC_ICON_OVERRIDES,
  ]) {
    generated.set(
      override.targetRelativePath,
      yield* requireGenerated(generated, override.sourceRelativePath),
    );
  }

  generated.set(
    "apps/marketing/src/assets/icon.webp",
    yield* encodeLosslessWebp(
      "apps/marketing/src/assets/icon.webp",
      yield* requireGenerated(generated, BRAND_ASSET_PATHS.productionLinuxIconPng),
    ),
  );
  generated.set(
    "apps/marketing/src/assets/icon-nightly.webp",
    yield* encodeLosslessWebp(
      "apps/marketing/src/assets/icon-nightly.webp",
      yield* requireGenerated(generated, BRAND_ASSET_PATHS.nightlyLinuxIconPng),
    ),
  );
  generated.set(
    "apps/marketing/src/assets/social-card.webp",
    yield* renderOpaqueWebp(
      "apps/marketing/src/assets/social-card.webp",
      frameBrandSvg(sources.socialCard, 2400, 1260, "0 0 1280 672"),
      92,
      "#060911",
    ),
  );
  generated.set(
    "assets/brand/social-card.png",
    yield* renderPng(
      "assets/brand/social-card.png",
      frameBrandSvg(sources.socialCard, 1280, 640, "0 16 1280 640"),
      "#060911",
    ),
  );

  const marketingBoxArt = [
    ["kcode-stable", sources.boxStable],
    ["kcode-nightly-clouds", sources.boxNightly],
  ] as const;
  const boxSizes = [
    ["", 960, 1200],
    ["-640", 640, 800],
    ["-320", 320, 400],
  ] as const;
  for (const [name, source] of marketingBoxArt) {
    for (const [suffix, width, height] of boxSizes) {
      const target = `apps/marketing/public/95/kcode-concepts/${name}${suffix}.webp`;
      generated.set(
        target,
        yield* renderOpaqueWebp(
          target,
          frameBrandSvg(source, width, height, "0 0 960 1200"),
          92,
          "#03050A",
        ),
      );
    }
  }

  const androidForegroundProd = yield* renderPng(
    "android-foreground-production",
    composeAndroidMarkSvg(432, 3, sources.mark, BRAND_CHANNEL_COLORS.production),
  );
  generated.set("apps/mobile/assets/android-icon-foreground.png", androidForegroundProd);
  generated.set(
    "apps/mobile-nitro/android/app/src/main/res/drawable-nodpi/ic_launcher_foreground.png",
    androidForegroundProd,
  );
  for (const key of ["development", "nightly"] as const) {
    const suffix = key === "development" ? "dev" : "nightly";
    generated.set(
      `apps/mobile/assets/android-icon-foreground-${suffix}.png`,
      yield* renderPng(
        `android-foreground-${suffix}`,
        composeAndroidMarkSvg(432, 3, sources.mark, BRAND_CHANNEL_COLORS[key]),
      ),
    );
    generated.set(
      `apps/mobile/assets/android-icon-background-${suffix}.png`,
      yield* renderPng(
        `android-background-${suffix}`,
        renderBrandTileSvg(sources.tiles[key].inner, 432),
        BRAND_CHANNELS[key].flattenBackground,
      ),
    );
  }
  generated.set(
    "apps/mobile/assets/android-icon-mark.png",
    yield* renderPng(
      "android-icon-mark",
      composeAndroidMarkSvg(432, 3, sources.mark, WHITE_MARK_COLORS),
    ),
  );
  generated.set(
    "apps/mobile/assets/android-notification-icon.png",
    yield* renderPng(
      "android-notification",
      composeAndroidMarkSvg(96, 1.25, sources.mark, WHITE_MARK_COLORS),
    ),
  );

  for (const [relativePath, text] of [
    ...buildBrandStaticVectorTexts(sources),
    ...buildDesktopIconComposerProjectTexts(),
  ]) {
    generated.set(relativePath, Buffer.from(text.endsWith("\n") ? text : `${text}\n`));
  }

  return generated;
});

const listTrackedFiles = Effect.fn("iconExport.listTrackedFiles")(function* (
  repositoryRoot: string,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const child = yield* spawner
    .spawn(ChildProcess.make("git", ["ls-files", "-z"], { cwd: repositoryRoot }))
    .pipe(Effect.mapError(fail("spawn-git", "ls-files")));
  const [stdout, stderr, exitCode] = yield* Effect.all(
    [
      collectStreamAsString(child.stdout).pipe(Effect.mapError(fail("read-git-output", "stdout"))),
      collectStreamAsString(child.stderr).pipe(Effect.mapError(fail("read-git-output", "stderr"))),
      child.exitCode.pipe(Effect.map(Number), Effect.mapError(fail("wait-git", "ls-files"))),
    ],
    { concurrency: "unbounded" },
  );
  if (exitCode !== 0) {
    return yield* fail(
      "list-tracked-files",
      "git ls-files",
    )(new Error(`git ls-files failed with exit code ${exitCode}: ${stderr.trim()}`));
  }
  return stdout;
});

const findRetiredMarkFiles = Effect.fn("iconExport.findRetiredMarkFiles")(function* (
  repositoryRoot: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const trackedFiles = yield* listTrackedFiles(repositoryRoot);
  const fragments = RETIRED_MARK_FRAGMENTS.map((fragment) => Buffer.from(fragment));
  const retired: string[] = [];
  for (const relativePath of trackedFiles.split("\0").filter((file) => file.length > 0)) {
    if (relativePath.startsWith(".repos/")) continue;
    const targetPath = path.join(repositoryRoot, relativePath);
    const info = yield* fs.stat(targetPath).pipe(
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.undefined,
      ),
      Effect.mapError(fail("stat-file", relativePath)),
    );
    if (info?.type !== "File") continue;
    const contents = yield* fs
      .readFile(targetPath)
      .pipe(Effect.mapError(fail("read-file", relativePath)));
    if (contents.includes(0)) continue;
    const buffer = Buffer.from(contents);
    if (fragments.some((fragment) => buffer.includes(fragment))) retired.push(relativePath);
  }
  return retired;
});

const isCurrent = Effect.fn("iconExport.isCurrent")(function* (
  repositoryRoot: string,
  relativePath: string,
  expected: Buffer,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const targetPath = path.join(repositoryRoot, relativePath);
  const exists = yield* fs
    .exists(targetPath)
    .pipe(Effect.mapError(fail("check-path", relativePath)));
  if (!exists) return false;
  const actual = yield* fs
    .readFile(targetPath)
    .pipe(Effect.mapError(fail("read-file", relativePath)));
  return Buffer.from(actual).equals(expected);
});

const writeOutput = Effect.fn("iconExport.writeOutput")(function* (
  repositoryRoot: string,
  relativePath: string,
  contents: Buffer,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const targetPath = path.join(repositoryRoot, relativePath);
  yield* fs
    .makeDirectory(path.dirname(targetPath), { recursive: true })
    .pipe(Effect.mapError(fail("make-directory", path.dirname(relativePath))));
  yield* fs.writeFile(targetPath, contents).pipe(Effect.mapError(fail("write-file", relativePath)));
});

export const exportBrandIcons = Effect.fn("exportBrandIcons")(function* (checkOnly: boolean) {
  const repositoryRoot = yield* RepositoryRoot;
  const generated = yield* buildGeneratedAssets(repositoryRoot);

  if (checkOnly) {
    const stale = yield* Effect.filter(
      [...generated.entries()],
      ([relativePath, contents]) =>
        isCurrent(repositoryRoot, relativePath, contents).pipe(Effect.map((current) => !current)),
      { concurrency: "unbounded" },
    );
    if (stale.length > 0) {
      return yield* new IconExportAssetsStaleError({
        paths: stale.map(([relativePath]) => relativePath),
      });
    }
    const retired = yield* findRetiredMarkFiles(repositoryRoot);
    if (retired.length > 0) {
      return yield* new IconExportRetiredMarkError({ paths: retired });
    }
    yield* Console.log(`All ${generated.size} generated brand assets are current.`);
    return;
  }

  for (const [relativePath, contents] of generated) {
    yield* writeOutput(repositoryRoot, relativePath, contents);
  }
  yield* Console.log(`Updated ${generated.size} generated brand assets.`);
});

export const exportBrandIconsCommand = Command.make(
  "export-brand-icons",
  {
    check: Flag.Boolean("check").pipe(
      Flag.withDescription("Verify generated brand assets without modifying files."),
      Flag.withDefault(false),
    ),
  },
  ({ check }) => exportBrandIcons(check).pipe(Effect.scoped),
).pipe(
  Command.withDescription(
    "Export development, nightly, and production brand assets from the brand SVG sources.",
  ),
);

if (import.meta.main) {
  Command.run(exportBrandIconsCommand, { version: "0.0.0" }).pipe(
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
