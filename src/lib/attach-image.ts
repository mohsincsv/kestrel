// The image pipeline for attachments: longest side at most 2000 px, and a
// file a provider accepts (PNG, JPEG, GIF or WebP) whose base64 stays under 4.5 MiB. An image already within both limits
// is kept byte for byte; otherwise it is redrawn as PNG, then as JPEG on white at falling qualities, then smaller.

const MAX_SIDE = 2000;
const MAX_BASE64 = 4.5 * 1024 * 1024;
const SENDABLE = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);
const IMAGE_EXT = /\.(png|jpe?g|gif|webp|svg|bmp|tiff?|heic|heif|avif)$/i;

export const looksLikeImage = (file: File) => file.type.startsWith("image/") || IMAGE_EXT.test(file.name);

const base64Size = (bytes: number) => Math.ceil(bytes / 3) * 4;

function toBlob(canvas: HTMLCanvasElement, type: string, quality?: number): Promise<Blob | null> {
  return new Promise((done) => canvas.toBlob(done, type, quality));
}

function rename(name: string, ext: string): string {
  return `${name.replace(/\.[^./]+$/, "") || "image"}.${ext}`;
}

/** The image as it should be uploaded, or null when the browser cannot decode it (it is then attached as a plain file). */
export async function prepareImage(file: File): Promise<{ blob: Blob; name: string; resized: boolean } | null> {
  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(file);
  } catch {
    return null;
  }
  const scale = Math.min(1, MAX_SIDE / Math.max(bitmap.width, bitmap.height));
  if (scale === 1 && SENDABLE.has(file.type) && base64Size(file.size) <= MAX_BASE64) {
    bitmap.close();
    return { blob: file, name: file.name, resized: false };
  }
  let width = Math.max(1, Math.round(bitmap.width * scale));
  let height = Math.max(1, Math.round(bitmap.height * scale));
  const canvas = document.createElement("canvas");
  const draw = (white: boolean) => {
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d")!;
    if (white) {
      ctx.fillStyle = "#fff";
      ctx.fillRect(0, 0, width, height);
    } else ctx.clearRect(0, 0, width, height);
    ctx.drawImage(bitmap, 0, 0, width, height);
  };
  try {
    for (let attempt = 0; attempt < 8; attempt++) {
      draw(false);
      const png = await toBlob(canvas, "image/png");
      if (png && base64Size(png.size) <= MAX_BASE64) return { blob: png, name: rename(file.name, "png"), resized: true };
      draw(true);
      for (const quality of [0.8, 0.65, 0.5, 0.35]) {
        const jpeg = await toBlob(canvas, "image/jpeg", quality);
        if (jpeg && base64Size(jpeg.size) <= MAX_BASE64) return { blob: jpeg, name: rename(file.name, "jpg"), resized: true };
      }
      width = Math.max(1, Math.round(width * 0.75));
      height = Math.max(1, Math.round(height * 0.75));
    }
    return null;
  } finally {
    bitmap.close();
  }
}
