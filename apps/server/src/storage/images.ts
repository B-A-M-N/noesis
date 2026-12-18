import { createHash } from "node:crypto";
import sharp from "sharp";

export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
export const MAX_IMAGE_DIM = 8192;
export const MAX_IMAGE_PIXELS = 32_000_000;
const MAX_CONCURRENT_DECODES = 4;

let activeDecodes = 0;
const decodeWaiters: Array<() => void> = [];

async function withDecodeSlot<T>(fn: () => Promise<T>): Promise<T> {
  if (activeDecodes >= MAX_CONCURRENT_DECODES) {
    await new Promise<void>((resolve) => decodeWaiters.push(resolve));
  }
  activeDecodes++;
  try {
    return await fn();
  } finally {
    activeDecodes--;
    const next = decodeWaiters.shift();
    if (next) next();
  }
}

function hasPngMetadataChunk(bytes: Uint8Array): boolean {
  let offset = 8;
  while (offset + 12 <= bytes.length) {
    const len = ((bytes[offset]! << 24) | (bytes[offset + 1]! << 16) | (bytes[offset + 2]! << 8) | bytes[offset + 3]!) >>> 0;
    const type = String.fromCharCode(bytes[offset + 4]!, bytes[offset + 5]!, bytes[offset + 6]!, bytes[offset + 7]!);
    if (type === "eXIf" || type === "tEXt" || type === "iTXt" || type === "zTXt" || type === "tIME") return true;
    if (type === "IEND") break;
    offset += 12 + len;
  }
  return false;
}

export interface DecodedImage {
  kind: "valid_image";
  mimeType: "image/png" | "image/jpeg";
  width: number;
  height: number;
  pixelHash: string;
  orientationApplied: boolean;
  hasMetadata: boolean;
  /** Upright, metadata-stripped PNG bytes (always valid for model/canvas/crop). */
  normalizedPng: Buffer;
  /** Original bytes if upright PNG/JPEG, or upright normalized bytes if EXIF rotated. */
  storedBytes: Uint8Array;
  storedMimeType: "image/png" | "image/jpeg";
}

export type ImageDecodeResult =
  | { kind: "not_image" }
  | { kind: "invalid_image"; message: string }
  | DecodedImage;

function hasPngMagic(bytes: Uint8Array): boolean {
  return (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  );
}

function hasJpegMagic(bytes: Uint8Array): boolean {
  return bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
}

/**
 * Authoritative server-side image decoder backed by sharp/libvips.
 * Enforces byte, dimension, pixel, and concurrency bounds; rejects truncated,
 * corrupt, animated, or unsupported claimed images; applies EXIF orientation
 * once to establish one upright RGBA pixel grid; strips metadata on derivatives.
 */
export async function decodeAndValidateImage(
  bytes: Uint8Array,
  mimeType: string | null,
  filename: string,
): Promise<ImageDecodeResult> {
  const isPng = hasPngMagic(bytes);
  const isJpeg = hasJpegMagic(bytes);
  const claimedImage =
    Boolean(mimeType && mimeType.toLowerCase().startsWith("image/")) ||
    /\.(png|jpe?g|gif|webp|bmp|ico|avif|tiff?)$/i.test(filename);

  if (!isPng && !isJpeg && !claimedImage) {
    return { kind: "not_image" };
  }
  if (bytes.length === 0) {
    return { kind: "invalid_image", message: "Empty image upload" };
  }
  if (bytes.length > MAX_IMAGE_BYTES) {
    return { kind: "invalid_image", message: `Image exceeds maximum size of ${MAX_IMAGE_BYTES} bytes` };
  }
  if (!isPng && !isJpeg) {
    return {
      kind: "invalid_image",
      message: `Unsupported or malformed image upload (${mimeType ?? filename}); only valid PNG and JPEG images are supported`,
    };
  }

  return withDecodeSlot(async () => {
    try {
      const inputBuf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      const instance = sharp(inputBuf, {
        limitInputPixels: MAX_IMAGE_PIXELS,
        failOn: "error",
        animated: false,
      });
      const meta = await instance.metadata();
      if (meta.format !== "png" && meta.format !== "jpeg") {
        return { kind: "invalid_image", message: `Unsupported image format: ${String(meta.format ?? "unknown")}` };
      }
      if ((meta.pages ?? 1) > 1) {
        return { kind: "invalid_image", message: "Animated or multi-page images are not supported" };
      }
      const rawW = meta.width ?? 0;
      const rawH = meta.height ?? 0;
      if (rawW <= 0 || rawH <= 0 || rawW > MAX_IMAGE_DIM || rawH > MAX_IMAGE_DIM || rawW * rawH > MAX_IMAGE_PIXELS) {
        return { kind: "invalid_image", message: `Image dimensions out of bounds (${rawW}x${rawH})` };
      }

      // Apply EXIF orientation once and fully decode all pixels to upright RGBA.
      const upright = sharp(inputBuf, {
        limitInputPixels: MAX_IMAGE_PIXELS,
        failOn: "error",
      }).rotate();

      const { data: rgba, info } = await upright.ensureAlpha().raw().toBuffer({ resolveWithObject: true });
      if (info.width <= 0 || info.height <= 0 || info.width > MAX_IMAGE_DIM || info.height > MAX_IMAGE_DIM) {
        return { kind: "invalid_image", message: `Decoded image dimensions out of bounds (${info.width}x${info.height})` };
      }

      const pixelHash = createHash("sha256").update(rgba).digest("hex");
      const orientationApplied = typeof meta.orientation === "number" && meta.orientation > 1;
      const detectedMime: "image/png" | "image/jpeg" = meta.format === "png" ? "image/png" : "image/jpeg";
      const hasMetadata =
        orientationApplied ||
        Boolean(meta.exif) ||
        Boolean(meta.xmp) ||
        Boolean(meta.iptc) ||
        Boolean(meta.comments && meta.comments.length > 0) ||
        (detectedMime === "image/png" && hasPngMetadataChunk(bytes));
      const normalizedPng = await sharp(rgba, {
        raw: { width: info.width, height: info.height, channels: 4 },
      })
        .png({ compressionLevel: 6 })
        .toBuffer();

      // Preserve upright original PNG bytes when no rotation was needed (keeps byte-identity);
      // for EXIF-rotated images, store the upright normalized PNG so all consumers share one grid.
      const storedBytes = orientationApplied ? new Uint8Array(normalizedPng) : bytes;
      const storedMimeType: "image/png" | "image/jpeg" = orientationApplied ? "image/png" : detectedMime;

      return {
        kind: "valid_image",
        mimeType: detectedMime,
        width: info.width,
        height: info.height,
        pixelHash,
        orientationApplied,
        hasMetadata,
        normalizedPng,
        storedBytes,
        storedMimeType,
      };
    } catch (err) {
      return {
        kind: "invalid_image",
        message: `Malformed or corrupt image: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  });
}

export interface PixelBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** Clamp a pixel bounding box strictly to [0, srcW] x [0, srcH]. */
export function clampPixelBox(box: PixelBox, srcW: number, srcH: number): PixelBox {
  const x = Math.max(0, Math.min(Math.floor(box.x), srcW - 1));
  const y = Math.max(0, Math.min(Math.floor(box.y), srcH - 1));
  const maxW = srcW - x;
  const maxH = srcH - y;
  const width = Math.max(1, Math.min(Math.ceil(box.width), maxW));
  const height = Math.max(1, Math.min(Math.ceil(box.height), maxH));
  return { x, y, width, height };
}

/**
 * Extract an exact integer-pixel crop from an upright source image.
 * When `maskPng` (source-sized single-channel or RGBA mask where >0 is selected)
 * is provided, pixels outside the irregular selection are cleared to transparent
 * so unrelated material outside the selection never leaks.
 */
export async function cropRegionPng(
  sourceBytes: Uint8Array,
  box: PixelBox,
  maskPng?: Uint8Array | null,
): Promise<{ png: Buffer; box: PixelBox; sourceWidth: number; sourceHeight: number }> {
  return withDecodeSlot(async () => {
    const src = sharp(Buffer.from(sourceBytes), { limitInputPixels: MAX_IMAGE_PIXELS, failOn: "error" }).rotate();
    const { data: srcRgba, info } = await src.ensureAlpha().raw().toBuffer({ resolveWithObject: true });
    const clamped = clampPixelBox(box, info.width, info.height);

    let croppedRgba: Buffer;
    if (maskPng && maskPng.byteLength > 0) {
      const { data: maskRaw, info: maskInfo } = await sharp(Buffer.from(maskPng), {
        limitInputPixels: MAX_IMAGE_PIXELS,
        failOn: "error",
      })
        .ensureAlpha()
        .raw()
        .toBuffer({ resolveWithObject: true });
      if (maskInfo.width !== info.width || maskInfo.height !== info.height) {
        throw new Error(`Mask dimensions (${maskInfo.width}x${maskInfo.height}) do not match source (${info.width}x${info.height})`);
      }
      croppedRgba = Buffer.alloc(clamped.width * clamped.height * 4);
      for (let row = 0; row < clamped.height; row++) {
        for (let col = 0; col < clamped.width; col++) {
          const sx = clamped.x + col;
          const sy = clamped.y + row;
          const si = (sy * info.width + sx) * 4;
          const di = (row * clamped.width + col) * 4;
          // Selected if red channel > 0 (internal mask convention: 0 = protected, >0 = selected).
          const selected = (maskRaw[si] ?? 0) > 0;
          if (selected) {
            croppedRgba[di] = srcRgba[si]!;
            croppedRgba[di + 1] = srcRgba[si + 1]!;
            croppedRgba[di + 2] = srcRgba[si + 2]!;
            croppedRgba[di + 3] = srcRgba[si + 3]!;
          } else {
            croppedRgba[di] = 0;
            croppedRgba[di + 1] = 0;
            croppedRgba[di + 2] = 0;
            croppedRgba[di + 3] = 0;
          }
        }
      }
    } else {
      croppedRgba = await sharp(srcRgba, { raw: { width: info.width, height: info.height, channels: 4 } })
        .extract({ left: clamped.x, top: clamped.y, width: clamped.width, height: clamped.height })
        .raw()
        .toBuffer();
    }

    const png = await sharp(croppedRgba, {
      raw: { width: clamped.width, height: clamped.height, channels: 4 },
    })
      .png({ compressionLevel: 6 })
      .toBuffer();

    return { png, box: clamped, sourceWidth: info.width, sourceHeight: info.height };
  });
}

/**
 * Union multiple source-sized single-channel/RGBA masks (0 = protected, >0 = selected)
 * into one binary grayscale mask PNG + bounding box + selected pixel count.
 */
export async function unionMasksPng(
  width: number,
  height: number,
  masks: Uint8Array[],
): Promise<{ maskPng: Buffer; bbox: PixelBox | null; selectedPixels: number }> {
  return withDecodeSlot(async () => {
    const out = Buffer.alloc(width * height);
    for (const m of masks) {
      const { data, info } = await sharp(Buffer.from(m), { limitInputPixels: MAX_IMAGE_PIXELS, failOn: "error" })
        .ensureAlpha()
        .raw()
        .toBuffer({ resolveWithObject: true });
      if (info.width !== width || info.height !== height) {
        throw new Error(`Mask size ${info.width}x${info.height} does not match ${width}x${height}`);
      }
      for (let p = 0; p < width * height; p++) {
        if ((data[p * 4] ?? 0) > 0) out[p] = 255;
      }
    }

    let minX = width;
    let minY = height;
    let maxX = -1;
    let maxY = -1;
    let selectedPixels = 0;
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        if (out[y * width + x]! > 0) {
          selectedPixels++;
          if (x < minX) minX = x;
          if (y < minY) minY = y;
          if (x > maxX) maxX = x;
          if (y > maxY) maxY = y;
        }
      }
    }

    const maskPng = await sharp(out, { raw: { width, height, channels: 1 } }).png().toBuffer();
    const bbox =
      selectedPixels > 0 ? { x: minX, y: minY, width: maxX - minX + 1, height: maxY - minY + 1 } : null;
    return { maskPng, bbox, selectedPixels };
  });
}

/**
 * Convert an internal single-channel/RGBA mask (0 = protected, >0 = editable)
 * to OpenAI Images' documented RGBA PNG alpha mask where alpha=0 is editable
 * and alpha=255 is protected.
 */
export async function toOpenAiAlphaMaskPng(internalMaskPng: Uint8Array): Promise<Buffer> {
  return withDecodeSlot(async () => {
    const { data, info } = await sharp(Buffer.from(internalMaskPng), {
      limitInputPixels: MAX_IMAGE_PIXELS,
      failOn: "error",
    })
      .ensureAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true });

    const out = Buffer.alloc(info.width * info.height * 4);
    for (let p = 0; p < info.width * info.height; p++) {
      const editable = (data[p * 4] ?? 0) > 0;
      out[p * 4] = 0;
      out[p * 4 + 1] = 0;
      out[p * 4 + 2] = 0;
      out[p * 4 + 3] = editable ? 0 : 255;
    }
    return sharp(out, { raw: { width: info.width, height: info.height, channels: 4 } }).png().toBuffer();
  });
}

/**
 * Create a source-sized internal mask PNG (0 = protected, 255 = selected) from a pixel box.
 */
export async function boxToMaskPng(width: number, height: number, box: PixelBox): Promise<Buffer> {
  const clamped = clampPixelBox(box, width, height);
  const buf = Buffer.alloc(width * height);
  for (let y = clamped.y; y < clamped.y + clamped.height; y++) {
    for (let x = clamped.x; x < clamped.x + clamped.width; x++) {
      buf[y * width + x] = 255;
    }
  }
  return sharp(buf, { raw: { width, height, channels: 1 } }).png().toBuffer();
}

export interface CompositeResult {
  candidatePng: Buffer;
  width: number;
  height: number;
  pixelHash: string;
  changedInsideMask: boolean;
  protectedPixelsVerified: boolean;
}

/**
 * Locally enforce regional edit preservation:
 * - Composites candidate pixels ONLY inside the authorized mask (mask > 0).
 * - Preserves all 4 RGBA channels of the immutable upright original outside the mask.
 * - Re-decodes the persisted lossless PNG and verifies RGBA equality outside the mask
 *   (catching alpha-only leaks as well as RGB changes).
 */
export async function compositeAndVerifyMaskedEdit(
  originalBytes: Uint8Array,
  candidateBytes: Uint8Array,
  internalMaskBytes: Uint8Array,
): Promise<CompositeResult> {
  return withDecodeSlot(async () => {
    const { data: origRgba, info: origInfo } = await sharp(Buffer.from(originalBytes), {
      limitInputPixels: MAX_IMAGE_PIXELS,
      failOn: "error",
    })
      .rotate()
      .ensureAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true });

    const { width, height } = origInfo;
    const { data: maskRgba, info: maskInfo } = await sharp(Buffer.from(internalMaskBytes), {
      limitInputPixels: MAX_IMAGE_PIXELS,
      failOn: "error",
    })
      .ensureAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true });
    if (maskInfo.width !== width || maskInfo.height !== height) {
      throw new Error(`Mask dimensions (${maskInfo.width}x${maskInfo.height}) do not match source (${width}x${height})`);
    }

    // Decode candidate and align to source dimensions if provider returned a different canvas size.
    let candSharp = sharp(Buffer.from(candidateBytes), {
      limitInputPixels: MAX_IMAGE_PIXELS,
      failOn: "error",
    }).rotate();
    const candMeta = await candSharp.metadata();
    if (candMeta.width !== width || candMeta.height !== height) {
      candSharp = candSharp.resize(width, height, { fit: "fill" });
    }
    const { data: candRgba } = await candSharp.ensureAlpha().raw().toBuffer({ resolveWithObject: true });

    const composed = Buffer.alloc(width * height * 4);
    let changedInsideMask = false;
    for (let p = 0; p < width * height; p++) {
      const i = p * 4;
      const editable = (maskRgba[i] ?? 0) > 0;
      if (editable) {
        composed[i] = candRgba[i]!;
        composed[i + 1] = candRgba[i + 1]!;
        composed[i + 2] = candRgba[i + 2]!;
        composed[i + 3] = candRgba[i + 3]!;
        if (
          composed[i] !== origRgba[i] ||
          composed[i + 1] !== origRgba[i + 1] ||
          composed[i + 2] !== origRgba[i + 2] ||
          composed[i + 3] !== origRgba[i + 3]
        ) {
          changedInsideMask = true;
        }
      } else {
        composed[i] = origRgba[i]!;
        composed[i + 1] = origRgba[i + 1]!;
        composed[i + 2] = origRgba[i + 2]!;
        composed[i + 3] = origRgba[i + 3]!;
      }
    }

    const candidatePng = await sharp(composed, { raw: { width, height, channels: 4 } })
      .png({ compressionLevel: 6 })
      .toBuffer();

    // Re-decode the lossless PNG and verify ALL 4 RGBA channels outside the mask.
    const { data: verifiedRgba } = await sharp(candidatePng, {
      limitInputPixels: MAX_IMAGE_PIXELS,
      failOn: "error",
    })
      .ensureAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true });

    const protectedPixelsVerified = verifyMaskPreservationRGBA(origRgba, verifiedRgba, maskRgba, width * height);
    if (!protectedPixelsVerified) {
      throw new Error("Masked edit verification failed: protected RGBA pixel mismatch after PNG encoding");
    }

    const pixelHash = createHash("sha256").update(verifiedRgba).digest("hex");
    return {
      candidatePng,
      width,
      height,
      pixelHash,
      changedInsideMask,
      protectedPixelsVerified,
    };
  });
}

/** Encode raw RGBA pixels into a lossless PNG buffer (useful for composites and tests). */
export async function encodeRgbaPng(rgba: Uint8Array, width: number, height: number): Promise<Buffer> {
  return sharp(Buffer.from(rgba), { raw: { width, height, channels: 4 } }).png().toBuffer();
}

/**
 * Verify all 4 RGBA channels (R, G, B, A) are byte-identical outside the mask (mask == 0).
 * Catches alpha-only modifications that an RGB-only check would miss.
 */
export function verifyMaskPreservationRGBA(
  originalRgba: Uint8Array,
  candidateRgba: Uint8Array,
  maskRgba: Uint8Array,
  pixelCount: number,
): boolean {
  for (let p = 0; p < pixelCount; p++) {
    const i = p * 4;
    const editable = (maskRgba[i] ?? 0) > 0;
    if (!editable) {
      if (
        originalRgba[i] !== candidateRgba[i] ||
        originalRgba[i + 1] !== candidateRgba[i + 1] ||
        originalRgba[i + 2] !== candidateRgba[i + 2] ||
        originalRgba[i + 3] !== candidateRgba[i + 3]
      ) {
        return false;
      }
    }
  }
  return true;
}
