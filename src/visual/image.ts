import type { Point, ProcessedImage, Rect, VisualCaptureRequest, VisualProbe } from "../phase5/types.js";

const MAX_INPUT_BASE64 = 32 * 1024 * 1024;
const MAX_RAW_PIXELS = 20_000_000;
const MAX_RAW_EDGE = 32_768;
const MAX_OUTPUT_BASE64 = 650 * 1024;
const MAX_MASKS = 4_096;
const MAX_ENCODE_ATTEMPTS = 12;

class VisualImageError extends Error {
  public constructor(public readonly code: string, message: string) {
    super(message);
    this.name = "VisualImageError";
  }
}

function validRect(value: Rect): boolean {
  return value !== null && typeof value === "object" &&
    [value.x, value.y, value.width, value.height, value.x + value.width, value.y + value.height].every(Number.isFinite) &&
    value.width > 0 && value.height > 0;
}

function intersect(left: Rect, right: Rect): Rect | null {
  const x = Math.max(left.x, right.x);
  const y = Math.max(left.y, right.y);
  const endX = Math.min(left.x + left.width, right.x + right.width);
  const endY = Math.min(left.y + left.height, right.y + right.height);
  return endX > x && endY > y ? { x, y, width: endX - x, height: endY - y } : null;
}

function intersects(left: Rect, right: Rect, padding = 0): boolean {
  return left.x < right.x + right.width + padding && left.x + left.width > right.x - padding &&
    left.y < right.y + right.height + padding && left.y + left.height > right.y - padding;
}

function validateProbe(probe: VisualProbe): void {
  if (!probe || typeof probe !== "object" || !validRect(probe.viewport) ||
    probe.viewport.x !== 0 || probe.viewport.y !== 0 ||
    !Number.isSafeInteger(probe.viewport.width) || !Number.isSafeInteger(probe.viewport.height) ||
    !Number.isFinite(probe.scrollX) || !Number.isFinite(probe.scrollY) ||
    !Number.isFinite(probe.devicePixelRatio) || probe.devicePixelRatio <= 0 ||
    !Array.isArray(probe.masks) || probe.masks.length > MAX_MASKS || !probe.masks.every(validRect) ||
    !Array.isArray(probe.surfaces) || probe.surfaces.length > 80 ||
    !probe.surfaces.every((surface) => surface && validRect(surface.rect) &&
      typeof surface.ref === "string" && /^[A-Za-z0-9_-]{1,32}$/.test(surface.ref))) {
    throw new VisualImageError("VISUAL_INVALID_PROBE", "The visual probe is invalid.");
  }
  if (probe.truncated !== false) {
    throw new VisualImageError("VISUAL_SCAN_INCOMPLETE", "The visual scan is incomplete.");
  }
  // VisualPageProbe rejects nonzero visual-viewport offsets before issuing this
  // contract. A worker cannot recover those offsets from screenshot pixels.
  if (!Number.isFinite(probe.visualScale) || Math.abs(probe.visualScale - 1) > 0.000001) {
    throw new VisualImageError("VISUAL_UNSUPPORTED_VIEWPORT", "The visual viewport is unsupported.");
  }
}

interface ImageOptions {
  crop: Rect;
  maxWidth: number;
  quality: number;
  annotate: boolean;
  masks: Rect[];
}

function imageOptions(probe: VisualProbe, options: VisualCaptureRequest): ImageOptions {
  if (!options || typeof options !== "object" ||
    !["non_semantic_surface", "ambiguous_layout", "verification"].includes(options.reason)) {
    throw new VisualImageError("VISUAL_INVALID_OPTIONS", "The visual capture options are invalid.");
  }
  const maxWidth = options.maxWidth === undefined ? 1_600 : options.maxWidth;
  const quality = options.quality === undefined ? 75 : options.quality;
  if (!Number.isInteger(maxWidth) || maxWidth < 320 || maxWidth > 2_048 ||
    !Number.isInteger(quality) || quality < 40 || quality > 90 ||
    (options.annotate !== undefined && typeof options.annotate !== "boolean") ||
    (options.masks !== undefined && (!Array.isArray(options.masks) ||
      options.masks.length + probe.masks.length > MAX_MASKS || !options.masks.every(validRect)))) {
    throw new VisualImageError("VISUAL_INVALID_OPTIONS", "The visual capture options are invalid.");
  }
  const requestedCrop = options.crop === undefined ? probe.viewport : options.crop;
  if (!validRect(requestedCrop)) {
    throw new VisualImageError("VISUAL_INVALID_CROP", "The visual crop is invalid.");
  }
  const crop = intersect(requestedCrop, probe.viewport);
  if (!crop) throw new VisualImageError("VISUAL_INVALID_CROP", "The visual crop is outside the viewport.");
  const masks: Rect[] = [];
  for (const mask of [...probe.masks, ...(options.masks ?? [])]) {
    const clipped = intersect(mask, probe.viewport);
    if (clipped) masks.push(clipped);
  }
  return { crop, maxWidth, quality, annotate: options.annotate === true, masks };
}

function pngBytes(base64: string): Uint8Array<ArrayBuffer> {
  if (typeof base64 !== "string" || base64.length === 0) {
    throw new VisualImageError("VISUAL_INVALID_IMAGE", "The screenshot is invalid.");
  }
  if (base64.length > MAX_INPUT_BASE64) {
    throw new VisualImageError("VISUAL_IMAGE_TOO_LARGE", "The screenshot exceeds the image limit.");
  }
  if (base64.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(base64)) {
    throw new VisualImageError("VISUAL_INVALID_IMAGE", "The screenshot is invalid.");
  }
  let binary: string;
  try {
    binary = atob(base64);
  } catch {
    throw new VisualImageError("VISUAL_INVALID_IMAGE", "The screenshot is invalid.");
  }
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

function validateDimensions(width: number, height: number, probe: VisualProbe): void {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1 ||
    width > MAX_RAW_EDGE || height > MAX_RAW_EDGE || width * height > MAX_RAW_PIXELS) {
    throw new VisualImageError("VISUAL_IMAGE_TOO_LARGE", "The screenshot exceeds the pixel limit.");
  }
  const expectedWidth = probe.viewport.width * probe.devicePixelRatio;
  const expectedHeight = probe.viewport.height * probe.devicePixelRatio;
  if (!Number.isFinite(expectedWidth) || !Number.isFinite(expectedHeight) ||
    expectedWidth < 1 || expectedHeight < 1 ||
    Math.abs(width - expectedWidth) > 2 || Math.abs(height - expectedHeight) > 2) {
    throw new VisualImageError("VISUAL_DIMENSION_MISMATCH", "The screenshot does not match the viewport.");
  }
}

function pngSize(bytes: Uint8Array, probe: VisualProbe): { width: number; height: number } {
  const signature = [137, 80, 78, 71, 13, 10, 26, 10];
  if (bytes.length < 33 || !signature.every((byte, index) => bytes[index] === byte) ||
    bytes[12] !== 73 || bytes[13] !== 72 || bytes[14] !== 68 || bytes[15] !== 82) {
    throw new VisualImageError("VISUAL_INVALID_IMAGE", "The screenshot is not a supported PNG.");
  }
  const header = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (header.getUint32(8) !== 13) {
    throw new VisualImageError("VISUAL_INVALID_IMAGE", "The screenshot is not a supported PNG.");
  }
  const width = header.getUint32(16);
  const height = header.getUint32(20);
  // Check the PNG IHDR before decoding, so oversized compressed images never
  // reach the bitmap allocator. Check the decoded bitmap again afterwards.
  validateDimensions(width, height, probe);
  return { width, height };
}

function context2d(canvas: OffscreenCanvas): OffscreenCanvasRenderingContext2D {
  const context = canvas.getContext("2d", { alpha: false });
  if (!context) throw new VisualImageError("VISUAL_IMAGE_UNAVAILABLE", "Image processing is unavailable.");
  return context;
}

function redact(
  context: OffscreenCanvasRenderingContext2D,
  masks: Rect[],
  scaleX: number,
  scaleY: number,
  width: number,
  height: number,
): Rect[] {
  context.globalAlpha = 1;
  context.globalCompositeOperation = "source-over";
  context.fillStyle = "#000000";
  const applied: Rect[] = [];
  for (const mask of masks) {
    // Expand to whole source pixels with an extra guard band. Only the already
    // blackened source canvas may subsequently be resampled or JPEG-encoded.
    const left = Math.max(0, Math.floor(mask.x * scaleX) - 2);
    const top = Math.max(0, Math.floor(mask.y * scaleY) - 2);
    const right = Math.min(width, Math.ceil((mask.x + mask.width) * scaleX) + 2);
    const bottom = Math.min(height, Math.ceil((mask.y + mask.height) * scaleY) + 2);
    context.fillRect(left, top, right - left, bottom - top);
    applied.push({ x: left / scaleX, y: top / scaleY, width: (right - left) / scaleX, height: (bottom - top) / scaleY });
  }
  return applied;
}

function annotate(
  context: OffscreenCanvasRenderingContext2D,
  probe: VisualProbe,
  crop: Rect,
  masks: Rect[],
  width: number,
  height: number,
): void {
  const scaleX = width / crop.width;
  const scaleY = height / crop.height;
  const toImage = (rect: Rect): Rect => ({
    x: (rect.x - crop.x) * scaleX,
    y: (rect.y - crop.y) * scaleY,
    width: rect.width * scaleX,
    height: rect.height * scaleY,
  });
  const imageMasks = masks.map(toImage);
  context.save();
  try {
    context.font = "12px sans-serif";
    context.textBaseline = "top";
    context.textAlign = "left";
    context.lineWidth = 2;
    context.strokeStyle = "#00d7ff";
    for (const surface of probe.surfaces) {
      const clipped = intersect(surface.rect, crop);
      if (!clipped) continue;
      const box = toImage(clipped);
      // Skip the whole annotation when its box intersects any mask. This avoids
      // the overlapping-hole pitfalls of an even-odd clipping path, including
      // at antialiased label and stroke edges. No tags or page text are drawn.
      if (box.width < 24 || box.height < 20 || imageMasks.some((mask) => intersects(box, mask, 3))) continue;
      const labelWidth = Math.ceil(context.measureText(surface.ref).width) + 8;
      if (labelWidth > box.width - 4) continue;
      context.strokeRect(box.x + 1, box.y + 1, box.width - 2, box.height - 2);
      context.fillStyle = "#000000";
      context.fillRect(box.x + 2, box.y + 2, labelWidth, 16);
      context.fillStyle = "#00d7ff";
      context.fillText(surface.ref, box.x + 6, box.y + 4);
    }
  } finally {
    context.restore();
  }
}

async function jpegBase64(blob: Blob): Promise<string> {
  if (4 * Math.ceil(blob.size / 3) > MAX_OUTPUT_BASE64) {
    throw new VisualImageError("VISUAL_IMAGE_BUDGET", "The processed image exceeds the output limit.");
  }
  const bytes = new Uint8Array(await blob.arrayBuffer());
  const parts: string[] = [];
  for (let index = 0; index < bytes.length; index += 0x8000) {
    parts.push(String.fromCharCode(...bytes.subarray(index, index + 0x8000)));
  }
  const result = btoa(parts.join(""));
  if (result.length > MAX_OUTPUT_BASE64) {
    throw new VisualImageError("VISUAL_IMAGE_BUDGET", "The processed image exceeds the output limit.");
  }
  return result;
}

/** Worker-only image pipeline. It consumes bytes, never URLs or DOM resources. */
export async function processScreenshot(
  base64Png: string,
  probe: VisualProbe,
  options: VisualCaptureRequest,
): Promise<ProcessedImage> {
  let bitmap: ImageBitmap | null = null;
  let source: OffscreenCanvas | null = null;
  let output: OffscreenCanvas | null = null;
  try {
    validateProbe(probe);
    // Keep geometry fixed across decode/encode awaits, even if a caller reuses
    // and later modifies its original probe object.
    probe = {
      ...probe,
      viewport: { ...probe.viewport },
      masks: probe.masks.map((mask) => ({ ...mask })),
      surfaces: probe.surfaces.map((surface) => ({ ...surface, rect: { ...surface.rect } })),
    };
    const settings = imageOptions(probe, options);
    if (typeof createImageBitmap !== "function" || typeof OffscreenCanvas !== "function") {
      throw new VisualImageError("VISUAL_IMAGE_UNAVAILABLE", "Image processing is unavailable.");
    }
    const bytes = pngBytes(base64Png);
    const size = pngSize(bytes, probe);
    try {
      bitmap = await createImageBitmap(new Blob([bytes], { type: "image/png" }));
    } catch {
      throw new VisualImageError("VISUAL_INVALID_IMAGE", "The screenshot could not be decoded.");
    }
    validateDimensions(bitmap.width, bitmap.height, probe);
    if (bitmap.width !== size.width || bitmap.height !== size.height) {
      throw new VisualImageError("VISUAL_DIMENSION_MISMATCH", "The screenshot dimensions are inconsistent.");
    }
    const sourceScaleX = size.width / probe.viewport.width;
    const sourceScaleY = size.height / probe.viewport.height;
    source = new OffscreenCanvas(size.width, size.height);
    const sourceContext = context2d(source);
    sourceContext.drawImage(bitmap, 0, 0);
    const masks = redact(sourceContext, settings.masks, sourceScaleX, sourceScaleY, size.width, size.height);
    bitmap.close();
    bitmap = null;

    const crop = settings.crop;
    const sourceWidth = crop.width * sourceScaleX;
    const sourceHeight = crop.height * sourceScaleY;
    if (!Number.isFinite(sourceWidth) || !Number.isFinite(sourceHeight) || sourceWidth < 1 || sourceHeight < 1) {
      throw new VisualImageError("VISUAL_INVALID_CROP", "The visual crop is smaller than a source pixel.");
    }
    const initialScale = Math.min(1, settings.maxWidth / sourceWidth);
    let width = Math.max(1, Math.floor(sourceWidth * initialScale));
    let height = Math.max(1, Math.floor(sourceHeight * initialScale));
    let quality = settings.quality;
    output = new OffscreenCanvas(width, height);
    for (let attempt = 0; attempt < MAX_ENCODE_ATTEMPTS; attempt += 1) {
      output.width = width;
      output.height = height;
      const context = context2d(output);
      context.imageSmoothingEnabled = true;
      context.imageSmoothingQuality = "high";
      context.drawImage(source, crop.x * sourceScaleX, crop.y * sourceScaleY, sourceWidth, sourceHeight, 0, 0, width, height);
      if (settings.annotate) annotate(context, probe, crop, masks, width, height);
      const blob = await output.convertToBlob({ type: "image/jpeg", quality: quality / 100 });
      if (blob.type !== "image/jpeg" || blob.size === 0) {
        throw new VisualImageError("VISUAL_IMAGE_UNAVAILABLE", "JPEG encoding is unavailable.");
      }
      if (4 * Math.ceil(blob.size / 3) <= MAX_OUTPUT_BASE64) {
        return {
          data: await jpegBase64(blob),
          mimeType: "image/jpeg",
          width,
          height,
          crop: { ...crop },
          scaleX: width / crop.width,
          scaleY: height / crop.height,
          redactedRegions: masks.filter((mask) => intersects(mask, crop)).length,
        };
      }
      if (quality > 40) {
        quality = Math.max(40, quality - 15);
      } else {
        const smallerWidth = Math.max(1, Math.floor(width * 0.75));
        const smallerHeight = Math.max(1, Math.floor(height * 0.75));
        if (smallerWidth === width && smallerHeight === height) break;
        width = smallerWidth;
        height = smallerHeight;
      }
    }
    throw new VisualImageError("VISUAL_IMAGE_BUDGET", "The processed image exceeds the output limit.");
  } catch (error) {
    if (error instanceof VisualImageError) throw error;
    throw new VisualImageError("VISUAL_IMAGE_PROCESSING_FAILED", "Image processing failed.");
  } finally {
    bitmap?.close();
    // Resetting dimensions releases the backing stores, including the unredacted
    // source on a failure before masking. No screenshot is persisted to disk.
    if (source) { source.width = 0; source.height = 0; }
    if (output) { output.width = 0; output.height = 0; }
  }
}

/** Map output-raster coordinates back to layout-viewport CSS coordinates. */
export function imagePixelToViewport(
  point: Point,
  image: Pick<ProcessedImage, "width" | "height" | "crop" | "scaleX" | "scaleY">,
): Point {
  if (!image || !Number.isInteger(image.width) || image.width <= 0 ||
    !Number.isInteger(image.height) || image.height <= 0 || !validRect(image.crop) ||
    image.crop.x < 0 || image.crop.y < 0 ||
    !Number.isFinite(image.scaleX) || !Number.isFinite(image.scaleY) || image.scaleX <= 0 || image.scaleY <= 0 ||
    Math.abs(image.scaleX * image.crop.width - image.width) > 0.000001 ||
    Math.abs(image.scaleY * image.crop.height - image.height) > 0.000001) {
    throw new VisualImageError("VISUAL_INVALID_MAPPING", "The image mapping is invalid.");
  }
  if (!point || !Number.isFinite(point.x) || !Number.isFinite(point.y) ||
    point.x < 0 || point.y < 0 || point.x >= image.width || point.y >= image.height) {
    throw new VisualImageError("VISUAL_INVALID_POINT", "The point is outside the image.");
  }
  const x = image.crop.x + point.x / image.scaleX;
  const y = image.crop.y + point.y / image.scaleY;
  if (!Number.isFinite(x) || !Number.isFinite(y) ||
    x < image.crop.x || y < image.crop.y || x >= image.crop.x + image.crop.width || y >= image.crop.y + image.crop.height) {
    throw new VisualImageError("VISUAL_INVALID_POINT", "The point is outside the image crop.");
  }
  return { x, y };
}
