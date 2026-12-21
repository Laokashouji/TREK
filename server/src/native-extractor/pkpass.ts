/**
 * Apple Wallet `.pkpass` extractor (ZIP archive containing `pass.json`).
 *
 * Uses `unzipper` (already a production dependency of `@trek/server`) with a
 * strict uncompressed size cap on `pass.json` to guard against zip bombs.
 */
import { parseBcbp } from './bcbp';
import { addDaysIso, isRecord, type KiReservation } from './types';

import unzipper from 'unzipper';

const MAX_PASS_JSON_BYTES = 2 * 1024 * 1024;

interface PassField {
  key?: string;
  label?: string;
  value?: string | number;
}

interface PassStyle {
  transitType?: string;
  headerFields?: PassField[];
  primaryFields?: PassField[];
  secondaryFields?: PassField[];
  auxiliaryFields?: PassField[];
  backFields?: PassField[];
}

interface PassBarcode {
  message?: string;
  format?: string;
}

interface PassLocation {
  latitude?: number;
  longitude?: number;
  relevantText?: string;
}

interface PassJson {
  description?: string;
  organizationName?: string;
  serialNumber?: string;
  relevantDate?: string;
  expirationDate?: string;
  locations?: PassLocation[];
  barcode?: PassBarcode;
  barcodes?: PassBarcode[];
  boardingPass?: PassStyle;
  eventTicket?: PassStyle;
  generic?: PassStyle;
}

export function isZipBuffer(buffer: Buffer): boolean {
  return buffer.length >= 4 && buffer[0] === 0x50 && buffer[1] === 0x4b && buffer[2] === 0x03 && buffer[3] === 0x04;
}

function collectFields(style: PassStyle | undefined): PassField[] {
  if (!style) return [];
  return [
    ...(style.headerFields ?? []),
    ...(style.primaryFields ?? []),
    ...(style.secondaryFields ?? []),
    ...(style.auxiliaryFields ?? []),
    ...(style.backFields ?? []),
  ];
}

function findFieldValue(fields: PassField[], pattern: RegExp): string | undefined {
  for (const f of fields) {
    const key = (f.key ?? '').toLowerCase();
    const label = (f.label ?? '').toLowerCase();
    if (pattern.test(key) || pattern.test(label)) {
      const val = f.value != null ? String(f.value).trim() : '';
      if (val) return val;
    }
  }
  return undefined;
}

function primaryGeo(pass: PassJson): { latitude: number; longitude: number } | undefined {
  const loc = pass.locations?.[0];
  if (loc && typeof loc.latitude === 'number' && typeof loc.longitude === 'number') {
    return { latitude: loc.latitude, longitude: loc.longitude };
  }
  return undefined;
}

function normalizeIsoDateTime(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  if (/^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d{1,6})?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/.test(trimmed)) {
    return trimmed.replace(' ', 'T');
  }
  return undefined;
}

function extractTimeHm(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const match = /(?:^|[^\d])([01]?\d|2[0-3]):([0-5]\d)(?!\d)/.exec(value);
  return match ? `${match[1].padStart(2, '0')}:${match[2]}` : undefined;
}

function combineDateAndTime(dateIso: string | undefined, timeHm: string | undefined): string | undefined {
  if (!dateIso) return undefined;
  if (dateIso.includes('T')) return dateIso;
  return timeHm ? `${dateIso.slice(0, 10)}T${timeHm}:00` : dateIso;
}

function extractBoardingPass(pass: PassJson, style: PassStyle): KiReservation[] {
  const fields = collectFields(style);
  const relevantIso = normalizeIsoDateTime(pass.relevantDate);
  const referenceDate = relevantIso ? new Date(relevantIso) : new Date();

  const barcodes: PassBarcode[] = [...(pass.barcodes ?? []), ...(pass.barcode ? [pass.barcode] : [])];
  for (const bc of barcodes) {
    if (!bc.message) continue;
    const bcbpItems = parseBcbp(bc.message, Number.isNaN(referenceDate.getTime()) ? new Date() : referenceDate);
    if (bcbpItems.length > 0) {
      const depTimeField = findFieldValue(fields, /depart|dep_time|departure|起飞/);
      const arrTimeField = findFieldValue(fields, /arriv|arr_time|arrival|到达/);
      const seatField = findFieldValue(fields, /seat|座位/);

      return bcbpItems.map((item, idx) => {
        const rf = isRecord(item.reservationFor) ? { ...item.reservationFor } : {};
        if (idx === 0) {
          if (relevantIso) {
            rf.departureTime = relevantIso;
          } else if (typeof rf.departureTime === 'string') {
            const hm = extractTimeHm(depTimeField);
            if (hm) rf.departureTime = combineDateAndTime(rf.departureTime, hm);
          }
          const arrIso = normalizeIsoDateTime(arrTimeField);
          if (arrIso) {
            rf.arrivalTime = arrIso;
          } else if (typeof rf.departureTime === 'string') {
            const arrHm = extractTimeHm(arrTimeField);
            if (arrHm) {
              const depDate = rf.departureTime.slice(0, 10);
              const depHm = extractTimeHm(rf.departureTime);
              const arrDate = depHm && arrHm < depHm ? addDaysIso(depDate, 1) : depDate;
              rf.arrivalTime = `${arrDate}T${arrHm}:00`;
            }
          }
          if (pass.organizationName && isRecord(rf.airline) && !rf.airline.name) {
            rf.airline = { ...rf.airline, name: pass.organizationName };
          }
        }
        return {
          ...item,
          ...(seatField && !item.airplaneSeat ? { airplaneSeat: seatField } : {}),
          reservationFor: rf,
        };
      });
    }
  }

  // Fallback when pass has no IATA BCBP barcode: map primary/header/secondary fields by transitType.
  const primary = style.primaryFields ?? [];
  const originName = primary[0]?.label || (primary[0]?.value != null ? String(primary[0].value) : undefined);
  const originCode = primary[0]?.value != null ? String(primary[0].value).trim() : undefined;
  const destName = primary[1]?.label || (primary[1]?.value != null ? String(primary[1].value) : undefined);
  const destCode = primary[1]?.value != null ? String(primary[1].value).trim() : undefined;

  const confirmation =
    findFieldValue(fields, /confirm|booking|pnr|order|reference|订单|确认/) ?? pass.serialNumber ?? undefined;
  const seat = findFieldValue(fields, /seat|座位/);
  const platform = findFieldValue(fields, /platform|track|gate|站台|检票/);
  const departureTime = normalizeIsoDateTime(findFieldValue(fields, /depart|dep_time|departure|出发/)) ?? relevantIso;
  const arrivalTime = normalizeIsoDateTime(findFieldValue(fields, /arriv|arr_time|arrival|到达/));

  switch (style.transitType) {
    case 'PKTransitTypeAir': {
      const flightNumber = findFieldValue(fields, /flight|航班/);
      if (!originCode && !destCode && !flightNumber) return [];
      return [
        {
          '@type': 'FlightReservation',
          ...(confirmation ? { reservationNumber: confirmation } : {}),
          ...(seat ? { airplaneSeat: seat } : {}),
          reservationFor: {
            '@type': 'Flight',
            ...(flightNumber ? { flightNumber } : {}),
            ...(pass.organizationName ? { airline: { name: pass.organizationName } } : {}),
            departureAirport: {
              ...(originCode && /^[A-Z]{3}$/.test(originCode) ? { iataCode: originCode } : {}),
              ...(originName ? { name: originName } : {}),
            },
            arrivalAirport: {
              ...(destCode && /^[A-Z]{3}$/.test(destCode) ? { iataCode: destCode } : {}),
              ...(destName ? { name: destName } : {}),
            },
            ...(departureTime ? { departureTime } : {}),
            ...(arrivalTime ? { arrivalTime } : {}),
          },
        },
      ];
    }
    case 'PKTransitTypeTrain': {
      const trainNumber = findFieldValue(fields, /train|车次/);
      if (!originCode && !destCode && !trainNumber) return [];
      return [
        {
          '@type': 'TrainReservation',
          ...(confirmation ? { reservationNumber: confirmation } : {}),
          ...(seat ? { seat } : {}),
          ...(platform ? { platform } : {}),
          reservationFor: {
            '@type': 'TrainTrip',
            ...(trainNumber ? { trainNumber } : {}),
            ...(originCode ? { departureStation: { name: originCode } } : {}),
            ...(destCode ? { arrivalStation: { name: destCode } } : {}),
            ...(departureTime ? { departureTime } : {}),
            ...(arrivalTime ? { arrivalTime } : {}),
          },
        },
      ];
    }
    case 'PKTransitTypeBus': {
      const busNumber = findFieldValue(fields, /bus|route|line|班次/);
      if (!originCode && !destCode && !busNumber) return [];
      return [
        {
          '@type': 'BusReservation',
          ...(confirmation ? { reservationNumber: confirmation } : {}),
          ...(seat ? { seat } : {}),
          reservationFor: {
            '@type': 'BusTrip',
            ...(busNumber ? { busNumber } : {}),
            ...(originCode ? { departureBusStop: { name: originCode } } : {}),
            ...(destCode ? { arrivalBusStop: { name: destCode } } : {}),
            ...(departureTime ? { departureTime } : {}),
            ...(arrivalTime ? { arrivalTime } : {}),
          },
        },
      ];
    }
    case 'PKTransitTypeBoat': {
      if (!originCode && !destCode) return [];
      return [
        {
          '@type': 'BoatReservation',
          ...(confirmation ? { reservationNumber: confirmation } : {}),
          reservationFor: {
            '@type': 'BoatTrip',
            ...(pass.organizationName ? { name: pass.organizationName } : {}),
            ...(originCode ? { departureBoatTerminal: { name: originCode } } : {}),
            ...(destCode ? { arrivalBoatTerminal: { name: destCode } } : {}),
            ...(departureTime ? { departureTime } : {}),
            ...(arrivalTime ? { arrivalTime } : {}),
          },
        },
      ];
    }
    default:
      return [];
  }
}

function extractEventTicket(pass: PassJson, style: PassStyle): KiReservation[] {
  const fields = collectFields(style);
  const name =
    (style.primaryFields?.[0]?.value != null ? String(style.primaryFields[0].value).trim() : '') ||
    pass.description?.trim() ||
    '';
  if (!name) return [];

  const venueName = findFieldValue(fields, /venue|location|place|stadium|museum|场馆|地点/) ?? pass.organizationName;
  const address = findFieldValue(fields, /address|地址/);
  const seat = findFieldValue(fields, /seat|section|row|座位/);
  const confirmation = findFieldValue(fields, /confirm|booking|order|ticket|订单|票号/) ?? pass.serialNumber;
  const startDate = normalizeIsoDateTime(pass.relevantDate);
  const geo = primaryGeo(pass);

  return [
    {
      '@type': 'EventReservation',
      ...(confirmation ? { reservationNumber: confirmation } : {}),
      ...(seat ? { seat } : {}),
      reservationFor: {
        '@type': 'Event',
        name,
        ...(startDate ? { startDate } : {}),
        ...(venueName || address || geo
          ? {
              location: {
                '@type': 'Place',
                ...(venueName ? { name: venueName } : {}),
                ...(address ? { address } : {}),
                ...(geo ? { geo } : {}),
              },
            }
          : {}),
      },
    },
  ];
}

function extractGenericPass(pass: PassJson, style: PassStyle): KiReservation[] {
  const fields = collectFields(style);
  const checkIn = normalizeIsoDateTime(findFieldValue(fields, /check.?in|checkin|入住/));
  const checkOut = normalizeIsoDateTime(findFieldValue(fields, /check.?out|checkout|离店|退房/));
  if (!checkIn && !checkOut) return [];

  const hotelName =
    (style.primaryFields?.[0]?.value != null ? String(style.primaryFields[0].value).trim() : '') ||
    pass.organizationName ||
    pass.description;
  if (!hotelName) return [];

  const address = findFieldValue(fields, /address|location|地址/);
  const confirmation = findFieldValue(fields, /confirm|booking|reservation|订单|确认/) ?? pass.serialNumber;
  const geo = primaryGeo(pass);

  return [
    {
      '@type': 'LodgingReservation',
      ...(confirmation ? { reservationNumber: confirmation } : {}),
      ...(checkIn ? { checkinTime: checkIn } : {}),
      ...(checkOut ? { checkoutTime: checkOut } : {}),
      reservationFor: {
        '@type': 'LodgingBusiness',
        name: hotelName,
        ...(address ? { address } : {}),
        ...(geo ? { geo } : {}),
      },
    },
  ];
}

/**
 * Stream a ZIP entry with a strict inflated byte cap so a zip bomb with a
 * forged header size cannot exhaust memory before the limit fires.
 */
async function readBoundedEntry(entry: unzipper.File, maxBytes: number): Promise<Buffer | null> {
  return new Promise((resolve) => {
    const stream = entry.stream();
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    const finish = (value: Buffer | null) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };

    stream.on('data', (chunk: Buffer) => {
      total += chunk.length;
      if (total > maxBytes) {
        stream.destroy();
        finish(null);
        return;
      }
      chunks.push(chunk);
    });
    stream.on('end', () => finish(Buffer.concat(chunks)));
    stream.on('error', () => finish(null));
  });
}

/** Parse an Apple Wallet `.pkpass` buffer into `KiReservation[]`. */
export async function extractPkpassReservations(buffer: Buffer): Promise<KiReservation[]> {
  if (!isZipBuffer(buffer)) return [];

  let directory: unzipper.CentralDirectory;
  try {
    directory = await unzipper.Open.buffer(buffer);
  } catch {
    return [];
  }

  const passEntry = directory.files.find((f) => f.path === 'pass.json' || f.path.endsWith('/pass.json'));
  if (!passEntry) return [];

  const content = await readBoundedEntry(passEntry, MAX_PASS_JSON_BYTES);
  if (!content) return [];

  let parsed: unknown;
  try {
    parsed = JSON.parse(content.toString('utf8'));
  } catch {
    return [];
  }
  if (!isRecord(parsed)) return [];
  const pass = parsed as unknown as PassJson;

  if (pass.boardingPass) return extractBoardingPass(pass, pass.boardingPass);
  if (pass.eventTicket) return extractEventTicket(pass, pass.eventTicket);
  if (pass.generic) return extractGenericPass(pass, pass.generic);
  return [];
}
