export const BRAND_ASSET_PATHS = {
  developmentIconComposerProject: "assets/dev/app-icon.icon",
  developmentIosIconPng: "assets/dev/blueprint-ios-1024.png",
  developmentUniversalIconPng: "assets/dev/blueprint-universal-1024.png",

  productionIconComposerProject: "assets/prod/app-icon.icon",
  productionIosIconPng: "assets/prod/black-ios-1024.png",
  productionMacIconPng: "assets/prod/black-macos-1024.png",
  productionMacIconIcns: "assets/prod/black-macos.icns",
  productionLinuxIconPng: "assets/prod/black-universal-1024.png",
  productionWindowsIconIco: "assets/prod/kcode-black-windows.ico",
  productionWebFaviconIco: "assets/prod/kcode-black-web-favicon.ico",
  productionWebFavicon16Png: "assets/prod/kcode-black-web-favicon-16x16.png",
  productionWebFavicon32Png: "assets/prod/kcode-black-web-favicon-32x32.png",
  productionWebAppleTouchIconPng: "assets/prod/kcode-black-web-apple-touch-180.png",
  productionWebIcon192Png: "assets/prod/kcode-black-web-icon-192x192.png",
  productionWebIcon512Png: "assets/prod/kcode-black-web-icon-512x512.png",
  productionWebMaskableIcon512Png: "assets/prod/kcode-black-web-icon-maskable-512x512.png",

  nightlyIconComposerProject: "assets/nightly/app-icon.icon",
  nightlyIosIconPng: "assets/nightly/nightly-ios-1024.png",
  nightlyMacIconPng: "assets/nightly/nightly-macos-1024.png",
  nightlyMacIconIcns: "assets/nightly/nightly-macos.icns",
  nightlyLinuxIconPng: "assets/nightly/nightly-universal-1024.png",
  nightlyWindowsIconIco: "assets/nightly/nightly-windows.ico",
  nightlyWebFaviconIco: "assets/nightly/nightly-web-favicon.ico",
  nightlyWebFavicon16Png: "assets/nightly/nightly-web-favicon-16x16.png",
  nightlyWebFavicon32Png: "assets/nightly/nightly-web-favicon-32x32.png",
  nightlyWebAppleTouchIconPng: "assets/nightly/nightly-web-apple-touch-180.png",
  nightlyWebIcon192Png: "assets/nightly/nightly-web-icon-192x192.png",
  nightlyWebIcon512Png: "assets/nightly/nightly-web-icon-512x512.png",
  nightlyWebMaskableIcon512Png: "assets/nightly/nightly-web-icon-maskable-512x512.png",

  developmentDesktopIconPng: "assets/dev/blueprint-macos-1024.png",
  developmentMacIconIcns: "assets/dev/blueprint-macos.icns",
  developmentWindowsIconIco: "assets/dev/blueprint-windows.ico",
  developmentWebFaviconIco: "assets/dev/blueprint-web-favicon.ico",
  developmentWebFavicon16Png: "assets/dev/blueprint-web-favicon-16x16.png",
  developmentWebFavicon32Png: "assets/dev/blueprint-web-favicon-32x32.png",
  developmentWebAppleTouchIconPng: "assets/dev/blueprint-web-apple-touch-180.png",
  developmentWebIcon192Png: "assets/dev/blueprint-web-icon-192x192.png",
  developmentWebIcon512Png: "assets/dev/blueprint-web-icon-512x512.png",
  developmentWebMaskableIcon512Png: "assets/dev/blueprint-web-icon-maskable-512x512.png",
} as const;

export type WebAssetBrand = "development" | "nightly" | "production";

export const WEB_ASSET_CHANNELS = ["latest", "nightly"] as const;

export type WebAssetChannel = (typeof WEB_ASSET_CHANNELS)[number];

export function resolveWebAssetBrandForChannel(channel: WebAssetChannel): WebAssetBrand {
  return channel === "nightly" ? "nightly" : "production";
}

export interface IconOverride {
  readonly sourceRelativePath: string;
  readonly targetRelativePath: string;
}

const WEB_ICON_TARGET_FILENAMES = {
  faviconIco: "favicon.ico",
  favicon16Png: "favicon-16x16.png",
  favicon32Png: "favicon-32x32.png",
  appleTouchIconPng: "apple-touch-icon.png",
  icon192Png: "icon-192x192.png",
  icon512Png: "icon-512x512.png",
  maskableIcon512Png: "icon-maskable-512x512.png",
} as const;

const WEB_ICON_SOURCE_PATHS_BY_BRAND = {
  development: {
    faviconIco: BRAND_ASSET_PATHS.developmentWebFaviconIco,
    favicon16Png: BRAND_ASSET_PATHS.developmentWebFavicon16Png,
    favicon32Png: BRAND_ASSET_PATHS.developmentWebFavicon32Png,
    appleTouchIconPng: BRAND_ASSET_PATHS.developmentWebAppleTouchIconPng,
    icon192Png: BRAND_ASSET_PATHS.developmentWebIcon192Png,
    icon512Png: BRAND_ASSET_PATHS.developmentWebIcon512Png,
    maskableIcon512Png: BRAND_ASSET_PATHS.developmentWebMaskableIcon512Png,
  },
  nightly: {
    faviconIco: BRAND_ASSET_PATHS.nightlyWebFaviconIco,
    favicon16Png: BRAND_ASSET_PATHS.nightlyWebFavicon16Png,
    favicon32Png: BRAND_ASSET_PATHS.nightlyWebFavicon32Png,
    appleTouchIconPng: BRAND_ASSET_PATHS.nightlyWebAppleTouchIconPng,
    icon192Png: BRAND_ASSET_PATHS.nightlyWebIcon192Png,
    icon512Png: BRAND_ASSET_PATHS.nightlyWebIcon512Png,
    maskableIcon512Png: BRAND_ASSET_PATHS.nightlyWebMaskableIcon512Png,
  },
  production: {
    faviconIco: BRAND_ASSET_PATHS.productionWebFaviconIco,
    favicon16Png: BRAND_ASSET_PATHS.productionWebFavicon16Png,
    favicon32Png: BRAND_ASSET_PATHS.productionWebFavicon32Png,
    appleTouchIconPng: BRAND_ASSET_PATHS.productionWebAppleTouchIconPng,
    icon192Png: BRAND_ASSET_PATHS.productionWebIcon192Png,
    icon512Png: BRAND_ASSET_PATHS.productionWebIcon512Png,
    maskableIcon512Png: BRAND_ASSET_PATHS.productionWebMaskableIcon512Png,
  },
} as const satisfies Record<WebAssetBrand, Record<keyof typeof WEB_ICON_TARGET_FILENAMES, string>>;

export function resolveWebIconOverrides(
  brand: WebAssetBrand,
  targetDirectory: string,
): ReadonlyArray<IconOverride> {
  const sourcePaths = WEB_ICON_SOURCE_PATHS_BY_BRAND[brand];
  return [
    {
      sourceRelativePath: sourcePaths.faviconIco,
      targetRelativePath: `${targetDirectory}/${WEB_ICON_TARGET_FILENAMES.faviconIco}`,
    },
    {
      sourceRelativePath: sourcePaths.favicon16Png,
      targetRelativePath: `${targetDirectory}/${WEB_ICON_TARGET_FILENAMES.favicon16Png}`,
    },
    {
      sourceRelativePath: sourcePaths.favicon32Png,
      targetRelativePath: `${targetDirectory}/${WEB_ICON_TARGET_FILENAMES.favicon32Png}`,
    },
    {
      sourceRelativePath: sourcePaths.appleTouchIconPng,
      targetRelativePath: `${targetDirectory}/${WEB_ICON_TARGET_FILENAMES.appleTouchIconPng}`,
    },
    {
      sourceRelativePath: sourcePaths.icon192Png,
      targetRelativePath: `${targetDirectory}/${WEB_ICON_TARGET_FILENAMES.icon192Png}`,
    },
    {
      sourceRelativePath: sourcePaths.icon512Png,
      targetRelativePath: `${targetDirectory}/${WEB_ICON_TARGET_FILENAMES.icon512Png}`,
    },
    {
      sourceRelativePath: sourcePaths.maskableIcon512Png,
      targetRelativePath: `${targetDirectory}/${WEB_ICON_TARGET_FILENAMES.maskableIcon512Png}`,
    },
  ];
}

export const DEVELOPMENT_ICON_OVERRIDES = resolveWebIconOverrides("development", "dist/client");

export const DEVELOPMENT_PUBLIC_ICON_OVERRIDES = resolveWebIconOverrides(
  "development",
  "apps/web/public",
);

export const PRODUCTION_PUBLIC_ICON_OVERRIDES = [
  {
    sourceRelativePath: BRAND_ASSET_PATHS.productionWebFaviconIco,
    targetRelativePath: "apps/docs/public/favicon.ico",
  },
  {
    sourceRelativePath: BRAND_ASSET_PATHS.productionWebAppleTouchIconPng,
    targetRelativePath: "apps/docs/public/apple-touch-icon.png",
  },
  {
    sourceRelativePath: BRAND_ASSET_PATHS.productionWebFaviconIco,
    targetRelativePath: "apps/marketing/public/favicon.ico",
  },
  {
    sourceRelativePath: BRAND_ASSET_PATHS.productionWebAppleTouchIconPng,
    targetRelativePath: "apps/marketing/public/apple-touch-icon.png",
  },
  {
    sourceRelativePath: BRAND_ASSET_PATHS.productionWebFavicon16Png,
    targetRelativePath: "apps/marketing/public/favicon-16x16.png",
  },
  {
    sourceRelativePath: BRAND_ASSET_PATHS.productionWebFavicon32Png,
    targetRelativePath: "apps/marketing/public/favicon-32x32.png",
  },
] as const satisfies ReadonlyArray<IconOverride>;

export interface BrandChannelOutputs {
  readonly ios: string;
  readonly universal: string;
  readonly macos: string;
  readonly macosIcns: string;
  readonly appleTouch: string;
  readonly webIcon192: string;
  readonly webIcon512: string;
  readonly webMaskableIcon512: string;
  readonly favicon16: string;
  readonly favicon32: string;
  readonly faviconIco: string;
  readonly windowsIco: string;
}

export interface BrandChannelConfig {
  readonly tilePath: string;
  readonly flattenBackground: string;
  readonly outputs: BrandChannelOutputs;
}

export const BRAND_CHANNELS = {
  development: {
    tilePath: "assets/brand/tile-dev.svg",
    flattenBackground: "#1F4CE0",
    outputs: {
      ios: BRAND_ASSET_PATHS.developmentIosIconPng,
      universal: BRAND_ASSET_PATHS.developmentUniversalIconPng,
      macos: BRAND_ASSET_PATHS.developmentDesktopIconPng,
      macosIcns: BRAND_ASSET_PATHS.developmentMacIconIcns,
      appleTouch: BRAND_ASSET_PATHS.developmentWebAppleTouchIconPng,
      webIcon192: BRAND_ASSET_PATHS.developmentWebIcon192Png,
      webIcon512: BRAND_ASSET_PATHS.developmentWebIcon512Png,
      webMaskableIcon512: BRAND_ASSET_PATHS.developmentWebMaskableIcon512Png,
      favicon16: BRAND_ASSET_PATHS.developmentWebFavicon16Png,
      favicon32: BRAND_ASSET_PATHS.developmentWebFavicon32Png,
      faviconIco: BRAND_ASSET_PATHS.developmentWebFaviconIco,
      windowsIco: BRAND_ASSET_PATHS.developmentWindowsIconIco,
    },
  },
  nightly: {
    tilePath: "assets/brand/tile-nightly.svg",
    flattenBackground: "#110D30",
    outputs: {
      ios: BRAND_ASSET_PATHS.nightlyIosIconPng,
      universal: BRAND_ASSET_PATHS.nightlyLinuxIconPng,
      macos: BRAND_ASSET_PATHS.nightlyMacIconPng,
      macosIcns: BRAND_ASSET_PATHS.nightlyMacIconIcns,
      appleTouch: BRAND_ASSET_PATHS.nightlyWebAppleTouchIconPng,
      webIcon192: BRAND_ASSET_PATHS.nightlyWebIcon192Png,
      webIcon512: BRAND_ASSET_PATHS.nightlyWebIcon512Png,
      webMaskableIcon512: BRAND_ASSET_PATHS.nightlyWebMaskableIcon512Png,
      favicon16: BRAND_ASSET_PATHS.nightlyWebFavicon16Png,
      favicon32: BRAND_ASSET_PATHS.nightlyWebFavicon32Png,
      faviconIco: BRAND_ASSET_PATHS.nightlyWebFaviconIco,
      windowsIco: BRAND_ASSET_PATHS.nightlyWindowsIconIco,
    },
  },
  production: {
    tilePath: "assets/brand/tile-prod.svg",
    flattenBackground: "#060911",
    outputs: {
      ios: BRAND_ASSET_PATHS.productionIosIconPng,
      universal: BRAND_ASSET_PATHS.productionLinuxIconPng,
      macos: BRAND_ASSET_PATHS.productionMacIconPng,
      macosIcns: BRAND_ASSET_PATHS.productionMacIconIcns,
      appleTouch: BRAND_ASSET_PATHS.productionWebAppleTouchIconPng,
      webIcon192: BRAND_ASSET_PATHS.productionWebIcon192Png,
      webIcon512: BRAND_ASSET_PATHS.productionWebIcon512Png,
      webMaskableIcon512: BRAND_ASSET_PATHS.productionWebMaskableIcon512Png,
      favicon16: BRAND_ASSET_PATHS.productionWebFavicon16Png,
      favicon32: BRAND_ASSET_PATHS.productionWebFavicon32Png,
      faviconIco: BRAND_ASSET_PATHS.productionWebFaviconIco,
      windowsIco: BRAND_ASSET_PATHS.productionWindowsIconIco,
    },
  },
} as const satisfies Record<WebAssetBrand, BrandChannelConfig>;

export interface MarkPaths {
  readonly bar: string;
  readonly top: string;
  readonly base: string;
}

export interface ChannelColors {
  readonly bar: string;
  readonly top: string;
  readonly base: string;
}

export const BRAND_CHANNEL_COLORS = {
  development: { bar: "#FFFFFF", top: "#FFFFFF", base: "#7FE9F2" },
  nightly: { bar: "#ECEBFF", top: "#B9ADFF", base: "#7F69FF" },
  production: { bar: "#EEF4FF", top: "#8DB4FF", base: "#3D6BFF" },
} as const satisfies Record<WebAssetBrand, ChannelColors>;

export const WHITE_MARK_COLORS = {
  bar: "#FFFFFF",
  top: "#FFFFFF",
  base: "#FFFFFF",
} as const satisfies ChannelColors;

const MARK_TRANSFORM = "translate(33.625 28) scale(1.125)";
const SMALL_MARK_TRANSFORM = "scale(8)";
const SQUIRCLE_BODY_SCALE = 824 / 128;
const MACOS_BODY_OFFSET = 100;
const MACOS_SHADOW_OFFSET_Y = 12;
const MACOS_SHADOW_OPACITY = 0.3;

const edgeGradient =
  '<linearGradient id="edge" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#FFFFFF" stop-opacity="0.22"/><stop offset="0.5" stop-color="#FFFFFF" stop-opacity="0.04"/><stop offset="1" stop-color="#FFFFFF" stop-opacity="0.08"/></linearGradient>';

export function parseBrandMarkPaths(svg: string): MarkPaths {
  const paths = new Map<string, string>();
  for (const match of svg.matchAll(/<path\b[^>]*>/gu)) {
    const tag = match[0];
    const id = /\bid="([^"]+)"/u.exec(tag)?.[1];
    const d = /\bd="([^"]+)"/u.exec(tag)?.[1];
    if (id !== undefined && d !== undefined) paths.set(id, d);
  }
  const bar = paths.get("bar");
  const top = paths.get("top");
  const base = paths.get("base");
  if (!bar || !top || !base) {
    throw new Error("Expected mark path ids bar, top, and base.");
  }
  return { bar, top, base };
}

export function parseBrandPathData(svg: string): string {
  const d = /<path\b[^>]*\bd="([^"]+)"/u.exec(svg)?.[1];
  if (!d) throw new Error("Expected a path with a d attribute.");
  return d;
}

export function parseBrandSvgInner(svg: string): string {
  const start = svg.indexOf(">") + 1;
  const end = svg.lastIndexOf("</svg>");
  if (start <= 0 || end < start) throw new Error("Expected an svg root element.");
  return svg.slice(start, end).trim();
}

export function brandMarkElements(paths: MarkPaths, colors: ChannelColors): string {
  return [
    `<path id="bar" d="${paths.bar}" fill="${colors.bar}"/>`,
    `<path id="top" d="${paths.top}" fill="${colors.top}"/>`,
    `<path id="base" d="${paths.base}" fill="${colors.base}"/>`,
  ].join("\n");
}

export type BrandCompositionShape = "square" | "squircle" | "macos";

export interface BrandComposeInput {
  readonly shape: BrandCompositionShape;
  readonly size: number;
  readonly squirclePath: string;
  readonly tileInner: string;
  readonly mark: MarkPaths;
  readonly markSmall: MarkPaths;
  readonly colors: ChannelColors;
  readonly edgeLine?: boolean;
}

const svgDocument = (width: number, height: number, viewBox: string, body: string): string =>
  `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="${viewBox}">${body}</svg>`;

const setSvgFrame = (svg: string, width: number, height: number, viewBox: string): string =>
  svg.replace(
    /<svg\b[^>]*>/u,
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="${viewBox}">`,
  );

const usesSmallMark = (size: number): boolean => size === 16 || size === 32 || size === 48;

const markGroup = (paths: MarkPaths, colors: ChannelColors, small: boolean): string =>
  `<g transform="${small ? SMALL_MARK_TRANSFORM : MARK_TRANSFORM}">${brandMarkElements(paths, colors)}</g>`;

function squircleDefs(squirclePath: string, edgeLine: boolean): string {
  return `<defs><clipPath id="squircle"><path d="${squirclePath}"/></clipPath>${edgeLine ? edgeGradient : ""}</defs>`;
}

export function composeBrandIconSvg(input: BrandComposeInput): string {
  const small = usesSmallMark(input.size);
  const edgeLine = input.edgeLine ?? (input.shape !== "square" && input.size >= 64);
  const mark = markGroup(small ? input.markSmall : input.mark, input.colors, small);
  const edge = edgeLine
    ? `\n<path d="${input.squirclePath}" fill="none" stroke="url(#edge)" stroke-width="1"/>`
    : "";
  const inner = `${input.tileInner}\n${mark}${edge}`;
  if (input.shape === "square") {
    return svgDocument(input.size, input.size, "0 0 128 128", inner);
  }
  const defs = squircleDefs(input.squirclePath, edgeLine);
  if (input.shape === "squircle") {
    return svgDocument(
      input.size,
      input.size,
      "0 0 128 128",
      `${defs}<g clip-path="url(#squircle)">${inner}</g>`,
    );
  }
  return svgDocument(
    input.size,
    input.size,
    "0 0 1024 1024",
    `${defs}<g transform="translate(${MACOS_BODY_OFFSET} ${MACOS_BODY_OFFSET}) scale(${SQUIRCLE_BODY_SCALE})"><g clip-path="url(#squircle)">${inner}</g></g>`,
  );
}

export function composeBrandMacosShadowSvg(size: number, squirclePath: string): string {
  return svgDocument(
    size,
    size,
    "0 0 1024 1024",
    `<g transform="translate(${MACOS_BODY_OFFSET} ${MACOS_BODY_OFFSET + MACOS_SHADOW_OFFSET_Y}) scale(${SQUIRCLE_BODY_SCALE})"><path d="${squirclePath}" fill="#000000" fill-opacity="${MACOS_SHADOW_OPACITY}"/></g>`,
  );
}

export function composeAndroidMarkSvg(
  size: number,
  scale: number,
  paths: MarkPaths,
  colors: ChannelColors,
): string {
  const width = 54 * scale;
  const height = 64 * scale;
  const x = (size - width) / 2;
  const y = (size - height) / 2;
  return svgDocument(
    size,
    size,
    `0 0 ${size} ${size}`,
    `<g transform="translate(${x} ${y}) scale(${scale})">${brandMarkElements(paths, colors)}</g>`,
  );
}

export function frameBrandSvg(svg: string, width: number, height: number, viewBox: string): string {
  return setSvgFrame(svg, width, height, viewBox);
}

export function frameTileAsBackgroundSvg(tileSvg: string): string {
  return setSvgFrame(tileSvg, 128, 128, "0 0 128 128");
}

export function renderBrandTileSvg(tileInner: string, size: number): string {
  return svgDocument(size, size, "0 0 128 128", tileInner);
}

export interface BrandStaticVectorSources {
  readonly mark: MarkPaths;
  readonly markMonoPath: string;
  readonly squirclePath: string;
  readonly tiles: Record<WebAssetBrand, { readonly svg: string; readonly inner: string }>;
}

export function buildBrandStaticVectorTexts(
  sources: BrandStaticVectorSources,
): Map<string, string> {
  const outputs = new Map<string, string>();
  const buildTextSvg = (colors: ChannelColors): string =>
    svgDocument(
      128,
      128,
      "0 0 128 128",
      `<g transform="${MARK_TRANSFORM}">${brandMarkElements(sources.mark, colors)}</g>`,
    );

  const productionTextSvg = buildTextSvg(BRAND_CHANNEL_COLORS.production);
  outputs.set(
    `${BRAND_ASSET_PATHS.productionIconComposerProject}/Assets/text.svg`,
    productionTextSvg,
  );
  outputs.set(
    `${BRAND_ASSET_PATHS.developmentIconComposerProject}/Assets/text.svg`,
    buildTextSvg(BRAND_CHANNEL_COLORS.development),
  );
  outputs.set(
    `${BRAND_ASSET_PATHS.nightlyIconComposerProject}/Assets/text.svg`,
    buildTextSvg(BRAND_CHANNEL_COLORS.nightly),
  );
  outputs.set("apps/mobile-nitro/ios/ReactNitro/AppIcon.icon/Assets/text.svg", productionTextSvg);

  outputs.set(
    `${BRAND_ASSET_PATHS.developmentIconComposerProject}/Assets/background.svg`,
    frameTileAsBackgroundSvg(sources.tiles.development.svg),
  );
  outputs.set(
    `${BRAND_ASSET_PATHS.nightlyIconComposerProject}/Assets/background.svg`,
    frameTileAsBackgroundSvg(sources.tiles.nightly.svg),
  );

  outputs.set(
    "assets/prod/logo.svg",
    composeBrandIconSvg({
      shape: "squircle",
      size: 128,
      squirclePath: sources.squirclePath,
      tileInner: sources.tiles.production.inner,
      mark: sources.mark,
      markSmall: sources.mark,
      colors: BRAND_CHANNEL_COLORS.production,
      edgeLine: false,
    }),
  );

  const mono = sources.markMonoPath;
  outputs.set(
    "apps/docs/public/logo.svg",
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 54 64" fill="currentColor"><path d="${mono}"/></svg>`,
  );
  const widgetMarkSvg = `<svg width="54" height="64" viewBox="0 0 54 64" fill="none" xmlns="http://www.w3.org/2000/svg">\n<path d="${mono}" fill="black"/>\n</svg>`;
  outputs.set("apps/mobile/assets/widget/KCodeMark.svg", widgetMarkSvg);
  outputs.set(
    "apps/mobile-nitro/ios/ReactNitroWidgets/Assets.xcassets/KCodeMark.imageset/KCodeMark.svg",
    widgetMarkSvg,
  );
  outputs.set(
    "apps/mobile-nitro/ios/ReactNitro/Assets.xcassets/KCodeWordmark.imageset/wordmark.svg",
    `<svg xmlns="http://www.w3.org/2000/svg" width="54" height="64" viewBox="0 0 54 64"><path fill="#000" d="${mono}"/></svg>`,
  );

  const agentActivityMarkXml = `<!-- The KCode mark, full bleed, so it renders as large as other apps' status bar icons. -->
<vector xmlns:android="http://schemas.android.com/apk/res/android"
    android:width="24dp"
    android:height="24dp"
    android:viewportWidth="64"
    android:viewportHeight="64">
    <group android:translateX="5">
        <path
            android:fillColor="#FFFFFFFF"
            android:pathData="${mono}" />
    </group>
</vector>`;
  outputs.set(
    "apps/mobile/modules/kcode-agent-notifications/android/src/main/res/drawable/agent_activity_mark.xml",
    agentActivityMarkXml,
  );
  outputs.set(
    "apps/mobile-nitro/android/app/src/main/res/drawable/agent_activity_mark.xml",
    agentActivityMarkXml,
  );
  outputs.set(
    "apps/mobile-nitro/android/app/src/main/res/drawable/ic_kcode_wordmark.xml",
    `<vector xmlns:android="http://schemas.android.com/apk/res/android"
    android:width="12.656dp"
    android:height="15dp"
    android:viewportWidth="54"
    android:viewportHeight="64">
    <path
        android:fillColor="#FFFFFFFF"
        android:pathData="${mono}" />
</vector>`,
  );

  return outputs;
}

interface DesktopIconComposerChannel {
  readonly fill: Readonly<Record<string, string>>;
  readonly glass: boolean;
  readonly shadowOpacity: number;
  readonly translucency: { readonly enabled: boolean; readonly value: number };
  readonly background?: {
    readonly hidden?: boolean;
    readonly translation: readonly [number, number];
  };
}

const DESKTOP_ICON_COMPOSER_CHANNELS: Record<WebAssetBrand, DesktopIconComposerChannel> = {
  production: {
    fill: { solid: "display-p3:0.02353,0.03529,0.06667,1.00000" },
    glass: false,
    shadowOpacity: 0.5,
    translucency: { enabled: false, value: 0.5 },
  },
  development: {
    fill: { solid: "display-p3:0.00000,0.00000,0.00000,1.00000" },
    glass: true,
    shadowOpacity: 0.6,
    translucency: { enabled: true, value: 0.2 },
    background: { translation: [0, 0] },
  },
  nightly: {
    fill: { "automatic-gradient": "display-p3:0.00000,0.00000,0.00000,1.00000" },
    glass: true,
    shadowOpacity: 0.6,
    translucency: { enabled: true, value: 0.2 },
    background: { hidden: false, translation: [0, -2.171875] },
  },
};

function buildDesktopIconComposerProject(brand: WebAssetBrand) {
  const channel = DESKTOP_ICON_COMPOSER_CHANNELS[brand];
  const layer = (
    imageName: string,
    name: string,
    scale: number,
    translation: readonly [number, number],
    hidden?: boolean,
  ) => ({
    ...(channel.glass ? { glass: true } : {}),
    ...(hidden === undefined ? {} : { hidden }),
    "image-name": imageName,
    name,
    position: { scale, "translation-in-points": translation },
  });
  const layers = [
    layer("text.svg", "Text", 8, [0, 0]),
    ...(channel.background
      ? [
          layer(
            "background.svg",
            "Background",
            8.1,
            channel.background.translation,
            channel.background.hidden,
          ),
        ]
      : []),
  ];
  return {
    fill: channel.fill,
    groups: [
      {
        layers,
        shadow: { kind: "neutral", opacity: channel.shadowOpacity },
        translucency: channel.translucency,
      },
    ],
    "supported-platforms": { circles: ["watchOS"], squares: "shared" },
  };
}

function formatIconComposerProject(project: unknown): string {
  return JSON.stringify(project, null, 2).replace(
    /\[\n((?:\s+(?:"(?:[^"\\]|\\.)*"|-?\d+(?:\.\d+)?),?\n)+)\s*\]/gu,
    (_, body: string) =>
      `[${body
        .split(",\n")
        .map((item) => item.trim())
        .join(", ")}]`,
  );
}

export function buildDesktopIconComposerProjectTexts(): Map<string, string> {
  return new Map(
    (["development", "nightly", "production"] as const).map((brand) => [
      `${BRAND_ASSET_PATHS[`${brand}IconComposerProject`]}/icon.json`,
      `${formatIconComposerProject(buildDesktopIconComposerProject(brand))}\n`,
    ]),
  );
}
