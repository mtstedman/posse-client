import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { CORPUS_INSPECTION_FORMATS, CORPUS_INSPECTION_DETAILS, CORPUS_INSPECTION_LIMITS as L } from '../../../catalog/experiment-inspection.js';
import { readCorpusResource, resourcePartAliases, validResourceBinding } from './corpus-inputs.js';
import { viewImageWithinScope } from '../../../shared/tools/functions/toolkit/view-image.js';
import { asMcpContentResult } from '../../../shared/tools/functions/mcp-content-result.js';
import { convertImageFileToPngExplicit, convertImageToJpeg, decodePngToRgba, encodeRgbaToPngAsync, detectImageFormat, readImageDimensions, resolveExplicitImageConverters } from '../../../shared/tools/functions/toolkit/image-codec.js';
import { VIEW_IMAGE_LIMITS as VIEW } from '../../../catalog/artifact.js';
import { AGENT_INPUT_IMAGES as INLINE } from '../../../catalog/agent.js';
import { drawAnnotations } from './relics.js';

const CONVERTIBLE = ['png', 'jpeg', 'webp'];
// [longest side or null for unchanged, JPEG quality], tried in order.
const INLINE_STEPS = [[null, 82], [null, 62], [1024, 62], [768, 55], [512, 50]];

export function corpusInspectionCases(evaluation, { offset = 0 }) {
  if (!Number.isInteger(offset) || offset < 0 || offset > evaluation.cases.length) throw new Error('Invalid corpus page.');
  const selected = evaluation.cases.slice(offset, offset + L.page);
  // Labels are written for people and often name the expected answer, so the
  // roles that write and review candidates see positions and aliases only.
  // The input is what the tested program itself receives for the case.
  const input = item => { const text = JSON.stringify(item.input ?? null); return text.length <= L.inputChars ? item.input ?? null : null; };
  return { columns: ['case_index', 'resources', 'input'], rows: selected.map((item, index) => [offset + index, Object.keys(item.resources), input(item)]),
  total: evaluation.cases.length, next_offset: offset + selected.length < evaluation.cases.length ? offset + selected.length : null };
}

// Select only from the frozen resource bindings. Never expose owner manifests,
// answer keys, arbitrary filesystem paths, or base64 as model text.
export async function inspectCorpusResource(evaluation, args, { signal, relics = [], viewImage = viewImageWithinScope, tempRoot = os.tmpdir(), convert = convertImageFileToPngExplicit, converters = null, toJpeg = convertImageToJpeg } = {}) {
  signal?.throwIfAborted();
  const { case_index: index, alias, format, offset = 0, region, detail } = args;
  if (!Number.isInteger(index) || index < 0 || index >= evaluation.cases.length || !CORPUS_INSPECTION_FORMATS.includes(format)
    || !Number.isInteger(offset) || offset < 0 || !/^[a-z][a-z0-9_]{0,63}$/.test(alias || '') || ((region !== undefined || detail !== undefined) && format !== 'image')) throw new Error('Invalid corpus inspection.');
  // An image carried as several files is shown as the one picture they make; text and hex show the named file.
  const item = evaluation.cases[index];
  const declaredParts = format === 'image' && !Object.hasOwn(item.resources, alias)
    && relics.find(relic => relic.resource === alias && relic.resource_parts?.length)?.resource_parts;
  const names = declaredParts || (format === 'image' ? resourcePartAliases(item.resources, alias) : [alias]);
  const bindings = names.map(name => Object.hasOwn(item.resources, name) && item.resources[name]);
  if (bindings.some(binding => !validResourceBinding(binding))) throw new Error('Unknown corpus resource alias.');
  const resources = bindings.map(binding => evaluation.resources[binding.resource_id]);
  if (resources.some((resource, part) => !resource || resource.manifest?.resource_id !== bindings[part].resource_id)) throw new Error('Missing corpus resource.');
  let bytes;
  try {
    const parts = [];
    for (const resource of resources) parts.push(await readCorpusResource(resource));
    bytes = parts.length === 1 ? parts[0] : Buffer.concat(parts);
  } catch { throw new Error('Corpus resource is unavailable or failed integrity checks.'); }
  signal?.throwIfAborted();
  if (offset > bytes.length || (format === 'image' && offset !== 0)) throw new Error('Invalid resource offset.');
  const result = { case_index: index, alias, bytes: bytes.length, ...(names.length > 1 ? { joined_parts: names } : {}) };
  if (format !== 'image') {
    const end = Math.min(bytes.length, offset + (format === 'hex' ? L.hexBytes : L.textBytes));
    return { result: { ...result, format, offset, content: bytes.subarray(offset, end).toString(format === 'hex' ? 'hex' : 'utf8'), next_offset: end < bytes.length ? end : null }, images: [] };
  }
  const shown = await previewImageBytes(bytes, { region, detail, signal, viewImage, tempRoot, convert, converters, toJpeg });
  return { result: { ...result, format, ...shown.described }, images: shown.images };
}

// Bounded pixels of an image for a role: cut to a region and shrunk by a
// converter when a region is asked for, shapes are to be drawn, or the image
// is beyond what the viewer decodes whole. annotate is { layers: [{ shapes }] }
// with shapes as closed point lists in source pixels.
export async function previewImageBytes(bytes, { region, detail = 'low', annotate = null, signal, viewImage = viewImageWithinScope, tempRoot = os.tmpdir(), convert = convertImageFileToPngExplicit, converters = null, toJpeg = convertImageToJpeg } = {}) {
  // A region, or an image beyond what the viewer decodes whole, is cut and
  // shrunk by a converter first; the viewer then sees only the small result.
  const kind = detectImageFormat(bytes), dims = CONVERTIBLE.includes(kind) ? readImageDimensions(bytes, kind) : null;
  if (region !== undefined && (!dims || !Array.isArray(region) || region.length !== 4 || region.some(value => !Number.isInteger(value) || value < 0)
    || !region[2] || !region[3] || region[0] + region[2] > dims.width || region[1] + region[3] > dims.height))
    throw new Error(dims ? `Invalid region: the image is ${dims.width}x${dims.height} pixels; pass [x, y, width, height] inside it.` : 'A region needs a PNG, JPEG or WebP image.');
  if (!CORPUS_INSPECTION_DETAILS.includes(detail)) throw new Error('detail is low or full.');
  const side = detail === 'full' ? VIEW.maxOutputSide : Math.min(VIEW.maxOutputSide, L.previewSide);
  const shown = dims && (region ? [region[2], region[3]] : [dims.width, dims.height]);
  const oversized = !!dims && Math.max(...shown) > side ||
    !!dims && (bytes.length > VIEW.maxInputBytes || dims.width > VIEW.maxInputSide || dims.height > VIEW.maxInputSide || dims.width * dims.height > VIEW.maxInputPixels);
  if (annotate && !dims) throw new Error('Shapes can only be drawn on a PNG, JPEG or WebP image.');
  if ((region || oversized || annotate) && (bytes.length > L.imageBytes || dims.width * dims.height > L.imagePixels))
    throw new Error(`Image is ${dims.width}x${dims.height} pixels and ${bytes.length} bytes; previews are limited to ${L.imagePixels} pixels and ${L.imageBytes} bytes.`);
  const directory = await fs.mkdtemp(path.join(tempRoot, 'posse-corpus-preview-'));
  try {
    let name = 'resource.image', reduced = null, drawn = null;
    await fs.writeFile(path.join(directory, name), bytes, { flag: 'wx', mode: 0o400 });
    if (region || oversized || annotate) {
      const converted = await convert(path.join(directory, name), path.join(directory, 'preview.png'), kind,
        { converters: converters ?? resolveExplicitImageConverters(), cwd: directory, transform: { ...(region ? { region } : {}), maxSide: side } });
      signal?.throwIfAborted();
      if (!converted.ok) throw new Error(`Image is ${dims.width}x${dims.height} pixels, too large to view whole, and could not be reduced: ${String(converted.error || 'conversion failed').split(directory).join('<temp>').slice(0, 300)}`);
      name = 'preview.png';
      if (annotate) {
        // Drawn here in plain pixels: nothing a program wrote reaches a converter.
        const picture = decodePngToRgba(await fs.readFile(path.join(directory, name))), area = region || [0, 0, dims.width, dims.height];
        drawn = drawAnnotations(picture.data, picture.width, picture.height, annotate.layers, area, area[2] / picture.width);
        await fs.writeFile(path.join(directory, name), await encodeRgbaToPngAsync(picture.width, picture.height, picture.data));
        signal?.throwIfAborted();
      }
      reduced = { source: { width: dims.width, height: dims.height }, region: region || [0, 0, dims.width, dims.height] };
    }
    const viewed = await viewImage({ path: name }, { cwd: directory });
    signal?.throwIfAborted();
    const content = asMcpContentResult(viewed);
    if (!content) throw new Error(`Resource cannot be previewed as an image${typeof viewed === 'string' ? `: ${viewed.replace(/^Error: (view_image refused: )?/, '').slice(0, 300)}` : ''}. Use text/hex for other formats.`);
    const images = content.content.filter(block => block.type === 'image').map(({ data, mimeType }) => ({ data, mimeType }));
    if (images.length !== 1) throw new Error('Image preview returned no pixels.');
    const preview = JSON.parse(content.text);
    let delivered = { width: preview.delivered?.width, height: preview.delivered?.height };
    // The agent receives the picture inline, which has a smaller byte limit
    // than the viewer. A photograph past it is sent as a JPEG, smaller if needed.
    if (images[0].data.length > INLINE.maxBase64Chars) {
      const source = path.join(directory, name), sourceKind = name === 'preview.png' ? 'png' : kind;
      const held = name === 'preview.png' ? readImageDimensions(await fs.readFile(source), 'png') : dims;
      let fitted = null;
      for (const [side, quality] of INLINE_STEPS) {
        let from = source;
        if (side && (!held || Math.max(held.width, held.height) > side)) {
          from = path.join(directory, `step-${side}.png`);
          const shrunk = CONVERTIBLE.includes(sourceKind) && await convert(source, from, sourceKind, { converters: converters ?? resolveExplicitImageConverters(), cwd: directory, transform: { maxSide: side } });
          if (!shrunk?.ok) continue;
        }
        const target = path.join(directory, `inline-${side || 'full'}-${quality}.jpg`);
        if (!toJpeg(null, from, target, { quality }).ok) continue;
        const data = (await fs.readFile(target)).toString('base64');
        signal?.throwIfAborted();
        if (data.length <= INLINE.maxBase64Chars) { fitted = { data, size: readImageDimensions(Buffer.from(data, 'base64'), 'jpeg') }; break; }
      }
      if (!fitted) throw new Error('Image preview could not be made small enough to show. Pass a smaller region.');
      images[0] = { data: fitted.data, mimeType: 'image/jpeg' };
      delivered = { width: fitted.size?.width ?? delivered.width, height: fitted.size?.height ?? delivered.height };
      if (!reduced) preview.delivered = { ...preview.delivered, ...delivered, mime_type: 'image/jpeg' };
    }
    // Source pixels per delivered pixel, so positions in the preview map back.
    if (reduced) Object.assign(reduced, { delivered,
      source_pixels_per_pixel: delivered.width ? reduced.region[2] / delivered.width : null,
      ...(delivered.width && reduced.region[2] / delivered.width > 1.01 ? { note: `Reduced ${(reduced.region[2] / delivered.width).toFixed(1)}x. For more detail pass a smaller region [x, y, width, height] in source pixels${detail === 'full' ? '' : ', or detail "full" at about four times the cost'}.` } : {}) });
    if (reduced && drawn !== null) reduced.shapes_drawn = drawn;
    return { described: reduced ? { view: reduced } : { preview }, images };
  } finally { await fs.rm(directory, { recursive: true, force: true }); }
}
