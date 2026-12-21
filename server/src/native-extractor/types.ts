/**
 * Schema.org JSON-LD reservation types emitted by the native booking extractor.
 *
 * Intentionally structurally identical to `KiReservation` in
 * `src/nest/booking-import/kitinerary.types.ts` so the CLI speaks the exact
 * contract `KitineraryExtractorService` and `kitinerary-mapper.ts` expect,
 * without importing anything from `src/nest/`.
 */

interface KiDateTime {
  '@type': 'QDateTime';
  '@value': string;
  timezone?: string;
}

export type KiDateTimeish = string | KiDateTime | null | undefined;

export interface KiGeo {
  '@type'?: string;
  latitude?: number;
  longitude?: number;
}

export interface KiReservation {
  '@type': string;
  trekTypeGuessed?: boolean;
  reservationNumber?: string;
  checkinTime?: KiDateTimeish;
  checkoutTime?: KiDateTimeish;
  pickupTime?: KiDateTimeish;
  dropoffTime?: KiDateTimeish;
  startTime?: KiDateTimeish;
  endTime?: KiDateTimeish;
  reservationFor?: Record<string, unknown>;
  pickupLocation?: Record<string, unknown>;
  dropoffLocation?: Record<string, unknown>;
  seat?: string;
  class?: string;
  platform?: string;
  price?: number | string;
  priceCurrency?: string;
  reservationStatus?: string;
  [key: string]: unknown;
}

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

/** Strip HTML tags in a single linear pass (no backtracking regexes). */
export function stripHtmlLinear(html: string): string {
  let out = '';
  let inTag = false;
  for (let i = 0; i < html.length; i++) {
    const ch = html[i];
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
