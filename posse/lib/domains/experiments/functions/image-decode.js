import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { IMAGE_TOOL_LIMITS as L } from '../../../catalog/experiment-skills.js';
import { detectImageFormat, readImageDimensions, decodePngToRgba, convertImageFileToPngExplicit, resolveExplicitImageConverters } from '../../../shared/tools/functions/toolkit/image-codec.js';
import { nativePngDecodable } from '../../../shared/tools/functions/toolkit/sprite-sheet.js';

// Cut a region out of a corpus image too large to decode whole. The converter reads the file and writes only
// the region; nothing but the region is ever held as pixels.
export async function cutSkillImageRegion(bytes, region, signal) {
  signal?.throwIfAborted();
  const format = detectImageFormat(bytes), dims = ['png', 'jpeg', 'webp'].includes(format) ? readImageDimensions(bytes, format) : null;
  if (!dims) throw Error('Unsupported image; use PNG, JPEG or WebP.');
  const [x, y, width, height] = region;
  if (!width || !height || x + width > dims.width || y + height > dims.height) throw Error(`Invalid region: the image is ${dims.width}x${dims.height} pixels; pass [x, y, width, height] inside it.`);
  if (width > L.maxSide || height > L.maxSide || width * height > L.inputPixels) throw Error(`Region too large: at most ${L.inputPixels} pixels and ${L.maxSide} a side.`);
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'posse-image-skill-'));
  try {
    const input = path.join(directory, `input.${format}`), output = path.join(directory, 'region.png');
    await fs.writeFile(input, bytes, { flag: 'wx', mode: 0o600 });
    const converted = await convertImageFileToPngExplicit(input, output, format, { converters: resolveExplicitImageConverters(), cwd: directory, transform: { region, maxSide: L.maxSide } });
    signal?.throwIfAborted();
    if (!converted.ok) throw Error(`The region could not be cut from the image: ${String(converted.error || 'conversion failed').slice(0, 200)}`);
    return await fs.readFile(output);
  } finally { await fs.rm(directory, { recursive: true, force: true }); }
}
// Whether an image can be decoded whole by decodeSkillImage.
export function skillImageDecodesWhole(bytes) {
  if (!Buffer.isBuffer(bytes) || bytes.length > L.inputBytes) return { ok: false, dims: null };
  const format = detectImageFormat(bytes), dims = readImageDimensions(bytes, format);
  return { ok: !!dims && dims.width <= L.maxSide && dims.height <= L.maxSide && dims.width * dims.height <= L.inputPixels, dims: dims || null };
}
export async function decodeSkillImage(bytes, signal) {
  signal?.throwIfAborted();
  if (!Buffer.isBuffer(bytes) || bytes.length > L.inputBytes) throw Error('Image input exceeds byte limit.');
  const format = detectImageFormat(bytes), dims = readImageDimensions(bytes, format);
  if (!['png', 'jpeg', 'webp'].includes(format) || !dims || dims.width > L.maxSide || dims.height > L.maxSide || dims.width * dims.height > L.inputPixels) throw Error('Unsupported or oversized image; use PNG, JPEG or WebP within image.tools limits.');
  if (format === 'png' && nativePngDecodable(bytes)) return { ...decodePngToRgba(bytes), decoder: 'native-png-v1' };
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'posse-image-skill-'));
  try {
    const input = path.join(directory, `input.${format}`), output = path.join(directory, 'output.png');
    await fs.writeFile(input, bytes, { flag: 'wx', mode: 0o600 });
    const converted = await convertImageFileToPngExplicit(input, output, format, { converters: resolveExplicitImageConverters(), cwd: directory, timeoutMs: 10000 });
    signal?.throwIfAborted();
    if (!converted.ok) throw Error('Image decoding unavailable. PNG works natively; JPEG/WebP need a supported local converter.');
    const info = await fs.stat(output);
    if (info.size > L.inputBytes * 3) throw Error('Decoded image exceeds byte limit.');
    const png = await fs.readFile(output), decodedDims = readImageDimensions(png, 'png');
    if (!decodedDims || decodedDims.width !== dims.width || decodedDims.height !== dims.height) throw Error('Decoder changed image dimensions.');
    return { ...decodePngToRgba(png), decoder: converted.converter };
  } finally { await fs.rm(directory, { recursive: true, force: true }); }
}
