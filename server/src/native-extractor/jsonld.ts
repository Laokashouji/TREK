/**
 * Schema.org JSON-LD and Microdata extractor for HTML emails and booking pages.
 *
 * Covers the vast majority of international airline, hotel, train, car-rental,
 * restaurant and event confirmation emails (Booking.com, Expedia, Airbnb,
 * Lufthansa, United, ANA, Trip.com, OpenTable, etc.) with zero network calls.
 */
import {
  decodeBasicHtmlEntities,
  isRecord,
  normalizeReservationType,
  stripSchemaOrigin,
  type KiReservation,
} from './types';

/** Extract all `<script type="application/ld+json">` blocks in a single linear scan. */
function findJsonLdBlocks(html: string): string[] {
  const lower = html.toLowerCase();
  const blocks: string[] = [];
  let cursor = 0;

  while (cursor < lower.length) {
    const open = lower.indexOf('<script', cursor);
    if (open === -1) break;
    const tagEnd = lower.indexOf('>', open);
    if (tagEnd === -1) break;
    const close = lower.indexOf('</script', tagEnd + 1);
    if (close === -1) break;

    const openTag = lower.slice(open, tagEnd + 1);
    if (openTag.includes('ld+json')) {
      blocks.push(html.slice(tagEnd + 1, close));
    }
    cursor = close + 9;
  }

  return blocks;
}

function parseJsonLdPayload(raw: string): unknown {
  let cleaned = raw.trim();
  if (cleaned.startsWith('<!--')) cleaned = cleaned.slice(4);
  if (cleaned.endsWith('-->')) cleaned = cleaned.slice(0, -3);
  if (cleaned.startsWith('<![CDATA[')) cleaned = cleaned.slice(9);
  if (cleaned.endsWith(']]>')) cleaned = cleaned.slice(0, -3);
  cleaned = cleaned.trim();
  if (!cleaned) return null;

  try {
    return JSON.parse(cleaned);
  } catch {
    // Email templates occasionally leave a trailing comma before `}` or `]`.
    try {
      return JSON.parse(cleaned.replace(/,\s*([}\]])/g, '$1'));
    } catch {
      return null;
    }
  }
}

function normalizeNode(node: Record<string, unknown>, type: string): KiReservation {
  const out: KiReservation = { ...node, '@type': type };

  // Schema.org uses both checkinDate/checkinTime and checkoutDate/checkoutTime.
  if (out.checkinTime == null && typeof node.checkinDate === 'string') {
    out.checkinTime = node.checkinDate;
  }
  if (out.checkoutTime == null && typeof node.checkoutDate === 'string') {
    out.checkoutTime = node.checkoutDate;
  }

  // Some providers put reservationId instead of reservationNumber.
  if (out.reservationNumber == null && typeof node.reservationId === 'string') {
    out.reservationNumber = node.reservationId;
  }

  // Normalize nested reservationFor @type if it carries a full schema.org URL.
  if (isRecord(out.reservationFor) && typeof out.reservationFor['@type'] === 'string') {
    out.reservationFor = {
      ...out.reservationFor,
      '@type': stripSchemaOrigin(out.reservationFor['@type']),
    };
  }

  // Total price aliases used by airlines/OTAs.
  if (out.price == null && (typeof node.totalPrice === 'number' || typeof node.totalPrice === 'string')) {
    out.price = node.totalPrice;
  }

  return out;
}

function collectReservations(value: unknown, out: KiReservation[], depth = 0): void {
  if (depth > 16 || value == null) return;
  if (Array.isArray(value)) {
    for (const item of value) collectReservations(item, out, depth + 1);
    return;
  }
  if (!isRecord(value)) return;

  const type = normalizeReservationType(value['@type']);
  if (type) {
    out.push(normalizeNode(value, type));
    return;
  }

  if (Array.isArray(value['@graph'])) {
    collectReservations(value['@graph'], out, depth + 1);
  }
  for (const [key, child] of Object.entries(value)) {
    if (key === '@graph') continue;
    if (isRecord(child) || Array.isArray(child)) {
      collectReservations(child, out, depth + 1);
    }
  }
}

export function extractJsonLdReservations(html: string): KiReservation[] {
  const results: KiReservation[] = [];
  for (const block of findJsonLdBlocks(html)) {
    const parsed = parseJsonLdPayload(block);
    if (parsed != null) collectReservations(parsed, results);
  }
  return results;
}

/** Parse HTML attributes from an opening tag body (linear scan). */
function parseTagAttributes(tagBody: string): Map<string, string> {
  const attrs = new Map<string, string>();
  let i = 0;
  // Skip tag name
  while (i < tagBody.length && !/\s/.test(tagBody[i])) i++;

  while (i < tagBody.length) {
    while (i < tagBody.length && /[\s/]/.test(tagBody[i])) i++;
    if (i >= tagBody.length) break;

    const nameStart = i;
    while (i < tagBody.length && !/[\s=/>]/.test(tagBody[i])) i++;
    const name = tagBody.slice(nameStart, i).toLowerCase();
    if (!name) {
      i++;
      continue;
    }

    while (i < tagBody.length && /\s/.test(tagBody[i])) i++;
    if (tagBody[i] !== '=') {
      attrs.set(name, '');
      continue;
    }
    i++; // '='
    while (i < tagBody.length && /\s/.test(tagBody[i])) i++;

    let value: string;
    const quote = tagBody[i];
    if (quote === '"' || quote === "'") {
      i++;
      const valStart = i;
      const endQuote = tagBody.indexOf(quote, i);
      if (endQuote === -1) {
        value = tagBody.slice(valStart);
        i = tagBody.length;
      } else {
        value = tagBody.slice(valStart, endQuote);
        i = endQuote + 1;
      }
    } else {
      const valStart = i;
      while (i < tagBody.length && !/[\s>]/.test(tagBody[i])) i++;
      value = tagBody.slice(valStart, i);
    }

    attrs.set(name, decodeBasicHtmlEntities(value.trim()));
  }
  return attrs;
}

const VOID_TAGS = new Set([
  'area',
  'base',
  'br',
  'col',
  'embed',
  'hr',
  'img',
  'input',
  'link',
  'meta',
  'param',
  'source',
  'track',
  'wbr',
]);

interface MicrodataFrame {
  tagName: string;
  object: Record<string, unknown> | null;
  propName: string | null;
  parentObject: Record<string, unknown> | null;
  textParts: string[];
}

function assignProp(target: Record<string, unknown>, key: string, value: unknown): void {
  if (value === '' || value == null) return;
  if (target[key] === undefined) {
    target[key] = value;
  } else if (Array.isArray(target[key])) {
    (target[key] as unknown[]).push(value);
  } else {
    target[key] = [target[key], value];
  }
}

/**
 * Extract Schema.org Microdata reservations (`itemscope` + `itemtype="https://schema.org/..."`).
 * Many airline & hotel confirmation emails still emit `<div itemscope itemtype="...">` with
 * `<meta itemprop="..." content="...">` children.
 */
function extractMicrodataReservations(html: string): KiReservation[] {
  if (!html.toLowerCase().includes('itemscope')) return [];

  const stack: MicrodataFrame[] = [];
  const rootObjects: Record<string, unknown>[] = [];
  let cursor = 0;

  const currentObject = (): Record<string, unknown> | null => {
    for (let j = stack.length - 1; j >= 0; j--) {
      if (stack[j].object) return stack[j].object;
    }
    return null;
  };

  while (cursor < html.length) {
    const lt = html.indexOf('<', cursor);
    if (lt === -1) {
      const tail = html.slice(cursor);
      for (const frame of stack) if (frame.propName && !frame.object) frame.textParts.push(tail);
      break;
    }

    if (lt > cursor) {
      const chunk = html.slice(cursor, lt);
      for (const frame of stack) if (frame.propName && !frame.object) frame.textParts.push(chunk);
    }

    // Skip HTML comments
    if (html.startsWith('<!--', lt)) {
      const commentEnd = html.indexOf('-->', lt + 4);
      cursor = commentEnd === -1 ? html.length : commentEnd + 3;
      continue;
    }

    const gt = html.indexOf('>', lt + 1);
    if (gt === -1) break;
    const rawTag = html.slice(lt + 1, gt).trim();
    cursor = gt + 1;

    if (!rawTag || rawTag.startsWith('!')) continue;

    if (rawTag.startsWith('/')) {
      const closeName = rawTag.slice(1).trim().toLowerCase();
      for (let j = stack.length - 1; j >= 0; j--) {
        if (stack[j].tagName === closeName) {
          const popped = stack.splice(j);
          for (let k = popped.length - 1; k >= 0; k--) {
            const frame = popped[k];
            if (frame.propName && !frame.object && frame.parentObject) {
              const text = decodeBasicHtmlEntities(frame.textParts.join('')).replace(/\s+/g, ' ').trim();
              if (text) assignProp(frame.parentObject, frame.propName, text);
            }
          }
          break;
        }
      }
      continue;
    }

    const selfClosing = rawTag.endsWith('/');
    const tagBody = selfClosing ? rawTag.slice(0, -1).trim() : rawTag;
    const spaceIdx = tagBody.search(/\s/);
    const tagName = (spaceIdx === -1 ? tagBody : tagBody.slice(0, spaceIdx)).toLowerCase();
    const attrs = parseTagAttributes(tagBody);

    const hasScope = attrs.has('itemscope');
    const propName = attrs.get('itemprop')?.split(/\s+/)[0] || null;
    const parentObj = currentObject();

    let createdObj: Record<string, unknown> | null = null;
    let captureTextProp: string | null = null;
    if (hasScope) {
      createdObj = {};
      const itemType = attrs.get('itemtype');
      if (itemType) createdObj['@type'] = stripSchemaOrigin(itemType.split(/\s+/)[0]);
      if (propName && parentObj) {
        assignProp(parentObj, propName, createdObj);
      } else {
        rootObjects.push(createdObj);
      }
    } else if (propName && parentObj) {
      const directVal =
        tagName === 'meta'
          ? attrs.get('content')
          : tagName === 'link' || tagName === 'a'
            ? attrs.get('href')
            : tagName === 'time'
              ? attrs.get('datetime')
              : tagName === 'img'
                ? attrs.get('src')
                : undefined;
      if (directVal) {
        assignProp(parentObj, propName, directVal);
        if (selfClosing || VOID_TAGS.has(tagName)) continue;
      } else {
        captureTextProp = propName;
      }
    }

    if (!selfClosing && !VOID_TAGS.has(tagName)) {
      stack.push({
        tagName,
        object: createdObj,
        propName: captureTextProp,
        parentObject: parentObj,
        textParts: [],
      });
    }
  }

  const results: KiReservation[] = [];
  for (const obj of rootObjects) {
    collectReservations(obj, results);
  }
  return results;
}

/** Extract reservations from either JSON-LD blocks or Microdata in an HTML document. */
export function extractHtmlReservations(html: string): KiReservation[] {
  const jsonLd = extractJsonLdReservations(html);
  if (jsonLd.length > 0) return jsonLd;
  return extractMicrodataReservations(html);
}
