// PLT-028/029. Image bytes from people or providers are hostile: the type comes from the signature and
// the dimensions from the header. Nothing is decoded.

/** Output tokens reserved for one generated image (medium quality, at most 1536x1024). */
export const IMAGE_OUTPUT_TOKEN_BOUND = 10_000;
export const IMAGE_SIZES = ["1024x1024", "1536x1024", "1024x1536"] as const;
export const IMAGE_FORMATS = ["png", "jpeg", "webp"] as const;
export const IMAGE_MAX_BYTES = 5 * 1024 * 1024;
export const IMAGE_MAX_EDGE = 4096;

export interface ImageInfo { mime: "image/png" | "image/jpeg" | "image/webp"; width: number; height: number }

/** PNG, JPEG or WebP with readable dimensions within the limits; undefined for anything else. */
export function inspectImage(bytes: Buffer): ImageInfo | undefined {
  const found = header(bytes);
  return found && bytes.length <= IMAGE_MAX_BYTES && found.width > 0 && found.height > 0 &&
    found.width <= IMAGE_MAX_EDGE && found.height <= IMAGE_MAX_EDGE ? found : undefined;
}

function header(b: Buffer): ImageInfo | undefined {
  if (b.length >= 24 && b.subarray(0, 8).toString("hex") === "89504e470d0a1a0a" && b.toString("latin1", 12, 16) === "IHDR") {
    return { mime: "image/png", width: b.readUInt32BE(16), height: b.readUInt32BE(20) };
  }
  if (b.length >= 30 && b.toString("latin1", 0, 4) === "RIFF" && b.toString("latin1", 8, 12) === "WEBP") {
    const chunk = b.toString("latin1", 12, 16);
    if (chunk === "VP8X") return { mime: "image/webp", width: b.readUIntLE(24, 3) + 1, height: b.readUIntLE(27, 3) + 1 };
    if (chunk === "VP8 ") return { mime: "image/webp", width: b.readUInt16LE(26) & 0x3fff, height: b.readUInt16LE(28) & 0x3fff };
    if (chunk === "VP8L") {
      const bits = b.readUInt32LE(21);
      return { mime: "image/webp", width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 };
    }
    return undefined;
  }
  if (b.length >= 4 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) {
    // Walk the segments up to the first start-of-frame.
    for (let at = 2; at + 9 < b.length && b[at] === 0xff;) {
      const marker = b[at + 1]!;
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        return { mime: "image/jpeg", width: b.readUInt16BE(at + 7), height: b.readUInt16BE(at + 5) };
      }
      at += marker === 0xff ? 1 : 2 + b.readUInt16BE(at + 2);
    }
  }
  return undefined;
}
