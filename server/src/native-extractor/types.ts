/**
 * Shared Schema.org helpers for the native booking extractor.
 *
 * Re-exports the canonical `KiReservation` / `KiDateTimeish` / `KiGeo` types
 * from `kitinerary.types.ts` (public `.types.ts` surface) so there is a single
 * source of truth for the extractor contract.
 */
import type { KiDateTimeish, KiGeo, KiReservation } from '../nest/booking-import/kitinerary.types';

export type { KiDateTimeish, KiGeo, KiReservation };

/** Reservation `@type` values that TREK's `kitinerary-mapper.ts` maps. */
const SUPPORTED_RESERVATION_TYPES = new Set<string>([
  'FlightReservation',
  'TrainReservation',
  'BusReservation',
  'BoatReservation',
  'LodgingReservation',
  'FoodEstablishmentReservation',
  'RentalCarReservation',
  'EventReservation',
  'TouristAttractionVisit',
]);

/** Strip `http(s)://schema.org/` (or `schema:`) prefix from a JSON-LD / Microdata type token. */
export function stripSchemaOrigin(raw: string): string {
  const trimmed = raw.trim();
  const match = /^https?:\/\/(?:www\.)?schema\.org\/([A-Za-z0-9_]+)$/i.exec(trimmed);
  if (match) return match[1];
  if (trimmed.startsWith('schema:')) return trimmed.slice('schema:'.length);
  return trimmed;
}

/** Return the canonical supported reservation `@type`, or `null` when unsupported. */
export function normalizeReservationType(raw: unknown): string | null {
  if (typeof raw === 'string') {
    const clean = stripSchemaOrigin(raw);
    return SUPPORTED_RESERVATION_TYPES.has(clean) ? clean : null;
  }
  if (Array.isArray(raw)) {
    for (const item of raw) {
      const hit = normalizeReservationType(item);
      if (hit) return hit;
    }
  }
  return null;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Add `days` calendar days to an ISO `YYYY-MM-DD` date string (UTC-safe). */
export function addDaysIso(dateIso: string, days: number): string {
  const parts = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateIso);
  if (!parts) return dateIso;
  const dt = new Date(Date.UTC(Number(parts[1]), Number(parts[2]) - 1, Number(parts[3]) + days));
  return dt.toISOString().slice(0, 10);
}

/** Decode common HTML entities in text extracted from HTML/Microdata snippets. */
export function decodeBasicHtmlEntities(input: string): string {
  if (!input.includes('&')) return input;
  const named: Record<string, string> = {
    amp: '&',
    lt: '<',
    gt: '>',
    quot: '"',
    apos: "'",
    nbsp: ' ',
    ndash: '-',
    mdash: '-',
  };
  return input.replace(/&(#\d{1,7}|#[xX][0-9a-fA-F]{1,6}|[A-Za-z]{2,10});/g, (whole, ref: string) => {
    if (ref[0] === '#') {
      const hex = ref[1] === 'x' || ref[1] === 'X';
      const code = Number.parseInt(hex ? ref.slice(2) : ref.slice(1), hex ? 16 : 10);
      if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) return whole;
      return String.fromCodePoint(code);
    }
    return named[ref.toLowerCase()] ?? whole;
  });
}

function dropElementLinear(html: string, tagName: string): string {
  const lower = html.toLowerCase();
  const openToken = `<${tagName}`;
  const closeToken = `</${tagName}>`;
  let out = '';
  let cursor = 0;

  while (cursor < lower.length) {
    const start = lower.indexOf(openToken, cursor);
    if (start === -1) break;
    const nextChar = lower[start + openToken.length];
    if (nextChar && !/[\s/>]/.test(nextChar)) {
      out += html.slice(cursor, start + openToken.length);
      cursor = start + openToken.length;
      continue;
    }
    const end = lower.indexOf(closeToken, start + openToken.length);
    if (end === -1) break;
    out += `${html.slice(cursor, start)} `;
    cursor = end + closeToken.length;
  }

  return out + html.slice(cursor);
}

/** Drop `<script>`/`<style>` blocks and strip HTML tags in linear passes (no backtracking regexes). */
export function stripHtmlLinear(html: string): string {
  const withoutAssets = dropElementLinear(dropElementLinear(html, 'script'), 'style');
  let out = '';
  let inTag = false;
  for (let i = 0; i < withoutAssets.length; i++) {
    const ch = withoutAssets[i];
    if (ch === '<') {
      inTag = true;
      out += ' ';
    } else if (ch === '>') {
      inTag = false;
    } else if (!inTag) {
      out += ch;
    }
  }
  return decodeBasicHtmlEntities(out);
}
