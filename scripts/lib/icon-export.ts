import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

export class IconExportFailureError extends Schema.TaggedError<IconExportFailureError>()(
  "IconExportFailureError",
  {
    operation: Schema.String,
    target: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Icon export ${this.operation} failed for ${this.target}.`;
  }
}

export const fail =
  (operation: string, target: string) =>
  (cause: unknown): IconExportFailureError =>
    new IconExportFailureError({ operation, target, cause });

export const attempt = <A>(operation: string, target: string, run: () => Promise<A>) =>
  Effect.tryPromise({ try: run, catch: fail(operation, target) });

export const attemptSync = <A>(operation: string, target: string, run: () => A) =>
  Effect.try({ try: run, catch: fail(operation, target) });

export const collectStreamAsString = <E>(stream: Stream.Stream<Uint8Array, E>) =>
  stream.pipe(
    Stream.decodeText(),
    Stream.runFold(
      () => "",
      (acc, chunk) => acc + chunk,
    ),
  );

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

export const WINDOWS_ICON_SIZES = [16, 24, 32, 48, 64, 128, 256] as const;

export const FAVICON_ICON_SIZES = [16, 32, 48] as const;

export const MACOS_SHADOW_BLUR_SIGMA = 14;

export const ICNS_PNG_RENDITIONS = [
  { type: "icp4", size: 16 },
  { type: "icp5", size: 32 },
  { type: "ic07", size: 128 },
  { type: "ic08", size: 256 },
  { type: "ic09", size: 512 },
  { type: "ic10", size: 1024 },
  { type: "ic11", size: 32 },
  { type: "ic12", size: 64 },
  { type: "ic13", size: 256 },
  { type: "ic14", size: 512 },
] as const;

export interface PngIconImage {
  readonly size: number;
  readonly contents: Buffer;
}

export interface PngIcnsImage {
  readonly type: string;
  readonly contents: Buffer;
}

export function readPngDimensions(contents: Buffer): {
  readonly width: number;
  readonly height: number;
} {
  if (
    contents.length < 24 ||
    !contents.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE) ||
    contents.toString("ascii", 12, 16) !== "IHDR"
  ) {
    throw new Error("Invalid PNG icon data.");
  }

  return {
    width: contents.readUInt32BE(16),
    height: contents.readUInt32BE(20),
  };
}

export function encodePngIco(images: ReadonlyArray<PngIconImage>): Buffer {
  if (images.length === 0) {
    throw new Error("An ICO file requires at least one PNG rendition.");
  }

  const seenSizes = new Set<number>();
  for (const image of images) {
    if (!Number.isInteger(image.size) || image.size < 1 || image.size > 256) {
      throw new Error(`ICO rendition size must be an integer from 1 to 256, got ${image.size}.`);
    }
    if (seenSizes.has(image.size)) {
      throw new Error(`ICO rendition size ${image.size} was provided more than once.`);
    }
    if (image.contents.length === 0) {
      throw new Error(`ICO rendition ${image.size}x${image.size} is empty.`);
    }
    seenSizes.add(image.size);
  }

  const headerSize = 6;
  const directoryEntrySize = 16;
  const directorySize = directoryEntrySize * images.length;
  const header = Buffer.alloc(headerSize + directorySize);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(images.length, 4);

  let imageOffset = header.length;
  images.forEach((image, index) => {
    const entryOffset = headerSize + index * directoryEntrySize;
    const encodedSize = image.size === 256 ? 0 : image.size;
    header.writeUInt8(encodedSize, entryOffset);
    header.writeUInt8(encodedSize, entryOffset + 1);
    header.writeUInt8(0, entryOffset + 2);
    header.writeUInt8(0, entryOffset + 3);
    header.writeUInt16LE(1, entryOffset + 4);
    header.writeUInt16LE(32, entryOffset + 6);
    header.writeUInt32LE(image.contents.length, entryOffset + 8);
    header.writeUInt32LE(imageOffset, entryOffset + 12);
    imageOffset += image.contents.length;
  });

  return Buffer.concat([header, ...images.map((image) => image.contents)]);
}

export function encodePngIcns(images: ReadonlyArray<PngIcnsImage>): Buffer {
  if (images.length === 0) {
    throw new Error("An ICNS file requires at least one PNG rendition.");
  }

  const seenTypes = new Set<string>();
  for (const image of images) {
    if (!/^[a-z0-9]{4}$/u.test(image.type)) {
      throw new Error(
        `ICNS rendition type must be four lowercase ASCII characters, got '${image.type}'.`,
      );
    }
    if (seenTypes.has(image.type)) {
      throw new Error(`ICNS rendition type '${image.type}' was provided more than once.`);
    }
    if (image.contents.length === 0) {
      throw new Error(`ICNS rendition '${image.type}' is empty.`);
    }
    seenTypes.add(image.type);
  }

  const entryHeaderSize = 8;
  const payloadSize = images.reduce(
    (total, image) => total + entryHeaderSize + image.contents.length,
    0,
  );
  const header = Buffer.alloc(entryHeaderSize);
  header.write("icns", 0, "ascii");
  header.writeUInt32BE(entryHeaderSize + payloadSize, 4);

  const entries = images.map((image) => {
    const entryHeader = Buffer.alloc(entryHeaderSize);
    entryHeader.write(image.type, 0, "ascii");
    entryHeader.writeUInt32BE(entryHeaderSize + image.contents.length, 4);
    return Buffer.concat([entryHeader, image.contents]);
  });

  return Buffer.concat([header, ...entries]);
}
