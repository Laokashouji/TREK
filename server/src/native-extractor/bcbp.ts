/**
 * IATA Resolution 792 Bar Coded Boarding Pass (BCBP) parser.
 *
 * Boarding passes in Apple Wallet `.pkpass` barcodes, airline PDFs and mobile
 * check-in confirmations carry a standardized fixed-width string starting with
 * `M<legs><20-char passenger name>...`. Parsing it offline yields exact airport
 * IATA codes, airline, flight number, Julian flight date, PNR, cabin and seat.
 */
import type { KiReservation } from './types';

const CABIN_CLASS: Record<string, string> = {
  F: 'First',
  A: 'First',
  P: 'First',
  J: 'Business',
  C: 'Business',
  D: 'Business',
  I: 'Business',
  Z: 'Business',
  W: 'Premium Economy',
  E: 'Premium Economy',
  Y: 'Economy',
  B: 'Economy',
  H: 'Economy',
  K: 'Economy',
  L: 'Economy',
  M: 'Economy',
  N: 'Economy',
  O: 'Economy',
  Q: 'Economy',
  S: 'Economy',
  T: 'Economy',
  U: 'Economy',
  V: 'Economy',
  X: 'Economy',
  G: 'Economy',
};

/** Resolve an IATA Julian day-of-year (1..366) to `YYYY-MM-DD` near `referenceDate`. */
export function resolveJulianDate(julianDay: number, referenceDate: Date = new Date()): string | null {
  if (!Number.isInteger(julianDay) || julianDay < 1 || julianDay > 366) return null;
  const refYear = referenceDate.getUTCFullYear();
  const candidates = [refYear - 1, refYear, refYear + 1].map((year) => {
    const d = new Date(Date.UTC(year, 0, julianDay));
    return { d, diffDays: (d.getTime() - referenceDate.getTime()) / 86_400_000 };
  });

  // Prefer dates within [-60, +305] days of referenceDate; otherwise pick closest.
  const inWindow = candidates.find((c) => c.diffDays >= -60 && c.diffDays <= 305);
  const picked =
    inWindow ??
    candidates.reduce((best, cur) => (Math.abs(cur.diffDays) < Math.abs(best.diffDays) ? cur : best), candidates[0]);

  return picked.d.toISOString().slice(0, 10);
}

function cleanFlightNumber(carrier: string, rawNumber: string): string {
  const num = rawNumber.trim().replace(/^0+(?=\d)/, '');
  if (!num) return '';
  return carrier ? `${carrier}${num}` : num;
}

function cleanSeat(rawSeat: string): string | undefined {
  const trimmed = rawSeat.trim();
  if (!trimmed || trimmed === 'INF' || /^0+$/.test(trimmed)) return undefined;
  return trimmed.replace(/^0+(?=\d)/, '');
}

/**
 * Parse one IATA BCBP string (`M1...`, `M2...`) into `FlightReservation` items.
 * Returns `[]` when `raw` does not match the BCBP mandatory field grammar.
 */
export function parseBcbp(raw: string, referenceDate?: Date): KiReservation[] {
  const text = raw.replace(/\r?\n/g, '').trim();
  if (text.length < 60 || text[0] !== 'M') return [];

  const legCount = Number.parseInt(text[1], 10);
  if (!Number.isInteger(legCount) || legCount < 1 || legCount > 9) return [];

  // Mandatory unique fields: format(1) + legs(1) + passenger(20) + eTicket(1) = 23 chars.
  // First repeated leg starts at offset 23 and is 37 chars wide (total 60).
  let offset = 23;
  const results: KiReservation[] = [];

  for (let leg = 0; leg < legCount; leg++) {
    if (offset + 37 > text.length) break;

    const pnr = text.slice(offset, offset + 7).trim();
    const fromIata = text.slice(offset + 7, offset + 10).trim();
    const toIata = text.slice(offset + 10, offset + 13).trim();
    const carrier = text.slice(offset + 13, offset + 16).trim();
    const flightRaw = text.slice(offset + 16, offset + 21).trim();
    const julianRaw = text.slice(offset + 21, offset + 24).trim();
    const compartment = text.slice(offset + 24, offset + 25).trim();
    const seatRaw = text.slice(offset + 25, offset + 29);
    // checkInSeq (5) + passengerStatus (1) = 6 chars at offset+29..35
    const varSizeHex = text.slice(offset + 35, offset + 37);

    if (!/^[A-Z]{3}$/.test(fromIata) || !/^[A-Z]{3}$/.test(toIata)) {
      return [];
    }
    if (!/^[A-Z0-9]{2,3}$/.test(carrier) || !/^\d{1,4}[A-Z]?$/.test(flightRaw)) {
      return [];
    }

    const julianDay = Number.parseInt(julianRaw, 10);
    const flightDate = resolveJulianDate(julianDay, referenceDate);
    const seat = cleanSeat(seatRaw);
    const cabin = CABIN_CLASS[compartment];

    const reservation: KiReservation = {
      '@type': 'FlightReservation',
      ...(pnr ? { reservationNumber: pnr } : {}),
      ...(seat ? { airplaneSeat: seat } : {}),
      ...(cabin ? { class: cabin } : {}),
      reservationFor: {
        '@type': 'Flight',
        flightNumber: cleanFlightNumber(carrier, flightRaw),
        airline: { '@type': 'Airline', iataCode: carrier },
        departureAirport: { '@type': 'Airport', iataCode: fromIata },
        arrivalAirport: { '@type': 'Airport', iataCode: toIata },
        ...(flightDate ? { departureTime: flightDate } : {}),
      },
    };
    results.push(reservation);

    const varSize = Number.parseInt(varSizeHex, 16);
    if (!Number.isFinite(varSize) || varSize < 0) break;
    offset += 37 + varSize;
  }

  return results;
}

/** Find and parse any embedded BCBP string (single- or multi-leg) inside plain text. */
export function extractBcbpFromText(text: string, referenceDate?: Date): KiReservation[] {
  const results: KiReservation[] = [];
  const headerRe = /M[1-9][A-Z /]{20}[E ][A-Z0-9 ]{7}[A-Z]{6}[A-Z0-9 ]{8}\d{3}[A-Z][0-9A-Z ]{10}[0-9A-F]{2}/g;
  let match: RegExpExecArray | null;
  while ((match = headerRe.exec(text)) !== null) {
    const lineEnd = text.indexOf('\n', match.index);
    const slice = (lineEnd === -1 ? text.slice(match.index) : text.slice(match.index, lineEnd)).replace(/\r$/, '');
    const parsed = parseBcbp(slice, referenceDate);
    if (parsed.length > 0) {
      results.push(...parsed);
      headerRe.lastIndex = lineEnd === -1 ? text.length : lineEnd;
    }
  }
  return results;
}
