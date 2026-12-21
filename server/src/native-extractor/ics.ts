/**
 * RFC 5545 iCalendar (`.ics`) booking extractor.
 *
 * Parses `VEVENT` blocks (including folded lines, `TZID` parameters, `GEO`,
 * `LOCATION`, `STATUS`, and confirmation numbers in `DESCRIPTION`) while
 * ignoring nested `VALARM` components, and maps travel events into Schema.org
 * `KiReservation` nodes.
 */
import type { KiDateTimeish, KiGeo, KiReservation } from './types';

interface IcsProp {
  name: string;
  params: Record<string, string>;
  value: string;
}

interface IcsEvent {
  summary?: string;
  description?: string;
  location?: string;
  url?: string;
  status?: string;
  geo?: KiGeo;
  dtstart?: IcsProp;
  dtend?: IcsProp;
}

export interface IcsExtractOptions {
  /** When false (used for email attachments), omit unclassified generic calendar meetings. */
  includeGenericEvents?: boolean;
}

function unfoldLines(raw: string): string[] {
  const normalized = raw.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const out: string[] = [];
  for (const line of normalized.split('\n')) {
    if ((line.startsWith(' ') || line.startsWith('\t')) && out.length > 0) {
      out[out.length - 1] += line.slice(1);
    } else {
      out.push(line);
    }
  }
  return out;
}

function unescapeIcsValue(value: string): string {
  return value.replace(/\\([nN,;\\])/g, (_m, ch: string) => {
    if (ch === 'n' || ch === 'N') return '\n';
    return ch;
  });
}

function parsePropLine(line: string): IcsProp | null {
  const colon = line.indexOf(':');
  if (colon <= 0) return null;
  const head = line.slice(0, colon);
  const value = unescapeIcsValue(line.slice(colon + 1));
  const parts = head.split(';');
  const name = parts[0].trim().toUpperCase();
  const params: Record<string, string> = {};
  for (let i = 1; i < parts.length; i++) {
    const eq = parts[i].indexOf('=');
    if (eq > 0) {
      const k = parts[i].slice(0, eq).trim().toUpperCase();
      const v = parts[i]
        .slice(eq + 1)
        .trim()
        .replace(/^"|"$/g, '');
      params[k] = v;
    }
  }
  return { name, params, value };
}

function parseIcsDate(prop: IcsProp | undefined): KiDateTimeish {
  if (!prop) return undefined;
  const raw = prop.value.trim();
  const dateOnly = /^(\d{4})(\d{2})(\d{2})$/.exec(raw);
  if (dateOnly) {
    return `${dateOnly[1]}-${dateOnly[2]}-${dateOnly[3]}`;
  }
  const dt = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z?)$/.exec(raw);
  if (!dt) return undefined;
  const iso = `${dt[1]}-${dt[2]}-${dt[3]}T${dt[4]}:${dt[5]}:${dt[6]}${dt[7]}`;
  const tz = prop.params.TZID;
  if (tz && !dt[7]) {
    return { '@type': 'QDateTime', '@value': iso, timezone: tz };
  }
  return iso;
}

function parseGeo(value: string): KiGeo | undefined {
  const parts = value.split(';');
  if (parts.length !== 2) return undefined;
  const lat = Number(parts[0]);
  const lng = Number(parts[1]);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return undefined;
  return { '@type': 'GeoCoordinates', latitude: lat, longitude: lng };
}

function extractConfirmation(text: string): string | undefined {
  const en =
    /(?:confirmation|booking|reservation|reference|pnr|order)(?:[ \t]+(?:number|code|no\.?|id|#))?[ \t]*[:#：][ \t]*([A-Z0-9-]{5,20})/i.exec(
      text,
    );
  if (en) return en[1].trim();
  const cn = /(?:订单号|确认号|取票号|票号)[ \t]*[:：][ \t]*([A-Z0-9-]{5,24})/i.exec(text);
  return cn ? cn[1].trim() : undefined;
}

function mapStatus(status: string | undefined): string | undefined {
  if (!status) return undefined;
  const upper = status.trim().toUpperCase();
  if (upper === 'CANCELLED') return 'ReservationCancelled';
  if (upper === 'CONFIRMED') return 'ReservationConfirmed';
  if (upper === 'TENTATIVE') return 'ReservationPending';
  return undefined;
}

function stripHotelPrefix(summary: string): string {
  const prefixes = [
    /^check-?in[ \t]+at[ \t]+/i,
    /^check-?in[ \t]*[:：-][ \t]*/i,
    /^stay[ \t]+at[ \t]+/i,
    /^hotel[ \t]*[:：-][ \t]*/i,
    /^入住[ \t]*[:：-]?[ \t]*/,
  ];
  let out = summary.trim();
  for (const re of prefixes) {
    out = out.replace(re, '');
  }
  return out.trim();
}

function mapIcsEvent(ev: IcsEvent, includeGenericEvents: boolean): KiReservation | null {
  const summary = ev.summary?.trim() ?? '';
  const description = ev.description?.trim() ?? '';
  const combined = `${summary}\n${description}`;
  if (!summary) return null;

  const startTime = parseIcsDate(ev.dtstart);
  const endTime = parseIcsDate(ev.dtend);
  const reservationNumber = extractConfirmation(combined);
  const reservationStatus = mapStatus(ev.status);

  // 1. Flight event (flight code + two IATA codes or explicit flight keywords)
  const flightMatch = /\b([A-Z]{2}|[A-Z]\d|\d[A-Z]) ?(\d{2,4})\b/.exec(summary);
  const iataPair = /\b([A-Z]{3})[ \t]*(?:->|→|-|–|to)[ \t]*([A-Z]{3})\b/.exec(combined);
  if (
    (flightMatch && (iataPair || /\b(?:flight|airlines?|airways?)\b|航班|飞往/i.test(combined))) ||
    (iataPair && /\bflight\b|航班/i.test(combined))
  ) {
    const carrier = flightMatch ? flightMatch[1] : undefined;
    const flightNum = flightMatch ? `${flightMatch[1]}${flightMatch[2]}` : undefined;
    return {
      '@type': 'FlightReservation',
      ...(reservationNumber ? { reservationNumber } : {}),
      ...(reservationStatus ? { reservationStatus } : {}),
      reservationFor: {
        '@type': 'Flight',
        ...(flightNum ? { flightNumber: flightNum } : {}),
        ...(carrier ? { airline: { iataCode: carrier } } : {}),
        ...(iataPair
          ? {
              departureAirport: { iataCode: iataPair[1] },
              arrivalAirport: { iataCode: iataPair[2] },
            }
          : {}),
        ...(startTime ? { departureTime: startTime } : {}),
        ...(endTime ? { arrivalTime: endTime } : {}),
      },
    };
  }

  // 2. Hotel / Lodging event (checked before loose train codes like "Hotel K11")
  if (/\b(?:hotel|check-?in|stay at|airbnb|hostel|resort|lodging|booking\.com)\b|酒店|民宿|入住|客栈/i.test(summary)) {
    const hotelName = stripHotelPrefix(summary);
    return {
      '@type': 'LodgingReservation',
      ...(reservationNumber ? { reservationNumber } : {}),
      ...(reservationStatus ? { reservationStatus } : {}),
      ...(startTime ? { checkinTime: startTime } : {}),
      ...(endTime ? { checkoutTime: endTime } : {}),
      reservationFor: {
        '@type': 'LodgingBusiness',
        name: hotelName || summary,
        ...(ev.location ? { address: ev.location } : {}),
        ...(ev.geo ? { geo: ev.geo } : {}),
        ...(ev.url ? { url: ev.url } : {}),
      },
    };
  }

  // 3. Rental car event
  if (/\b(?:car rental|rental car|car hire|hertz|avis|sixt|enterprise|budget)\b|租车|取车/i.test(summary)) {
    return {
      '@type': 'RentalCarReservation',
      ...(reservationNumber ? { reservationNumber } : {}),
      ...(reservationStatus ? { reservationStatus } : {}),
      ...(startTime ? { pickupTime: startTime } : {}),
      ...(endTime ? { dropoffTime: endTime } : {}),
      ...(ev.location ? { pickupLocation: { name: ev.location, ...(ev.geo ? { geo: ev.geo } : {}) } } : {}),
      reservationFor: {
        '@type': 'RentalCar',
        name: summary,
      },
    };
  }

  // 4. Restaurant reservation
  if (/\b(?:restaurant|dinner|lunch|opentable|resy|table for)\b|餐厅|订座|晚宴/i.test(summary)) {
    return {
      '@type': 'FoodEstablishmentReservation',
      ...(reservationNumber ? { reservationNumber } : {}),
      ...(reservationStatus ? { reservationStatus } : {}),
      ...(startTime ? { startTime } : {}),
      ...(endTime ? { endTime } : {}),
      reservationFor: {
        '@type': 'FoodEstablishment',
        name: summary,
        ...(ev.location ? { address: ev.location } : {}),
        ...(ev.geo ? { geo: ev.geo } : {}),
      },
    };
  }

  // 5. Train event (case-sensitive code or explicit rail keywords to avoid false positives)
  const trainMatch = /\b([GDCZTK]\d{1,4}|ICE ?\d{1,4}|TGV ?\d{1,4}|IC ?\d{1,4}|EC ?\d{1,4}|RJ ?\d{1,4})\b/.exec(
    summary,
  );
  if (trainMatch || /\b(?:train|rail|shinkansen|eurostar|amtrak)\b|高铁|动车|火车|列车/i.test(summary)) {
    const cleanedSummary = summary.replace(/^(?:train|高铁|动车|火车)[ \t]+/i, '');
    const route = /([^(\-→\n]{2,30})[ \t]*(?:->|→|–|-)[ \t]*([^(\-→\n]{2,30})/.exec(cleanedSummary);
    const fromName = route
      ? route[1].replace(/\b(?:[GDCZTK]\d{1,4}|ICE ?\d{1,4}|TGV ?\d{1,4})\b/, '').trim()
      : undefined;
    const toName = route ? route[2].trim() : undefined;
    return {
      '@type': 'TrainReservation',
      ...(reservationNumber ? { reservationNumber } : {}),
      ...(reservationStatus ? { reservationStatus } : {}),
      reservationFor: {
        '@type': 'TrainTrip',
        ...(trainMatch ? { trainNumber: trainMatch[1].replaceAll(' ', '') } : {}),
        ...(fromName ? { departureStation: { name: fromName } } : {}),
        ...(toName ? { arrivalStation: { name: toName } } : {}),
        ...(startTime ? { departureTime: startTime } : {}),
        ...(endTime ? { arrivalTime: endTime } : {}),
      },
    };
  }

  // 6. Generic event / attraction ticket (in emails, require ticket/booking signal so plain meeting invites don't block fallback)
  const looksLikeTicket =
    Boolean(reservationNumber) ||
    /\b(?:ticket|admission|museum|concert|show|tour|entry|pass)\b|门票|演出|展览|入场/i.test(combined);
  if (!includeGenericEvents && !looksLikeTicket) return null;

  return {
    '@type': 'EventReservation',
    ...(reservationNumber ? { reservationNumber } : {}),
    ...(reservationStatus ? { reservationStatus } : {}),
    reservationFor: {
      '@type': 'Event',
      name: summary,
      ...(startTime ? { startDate: startTime } : {}),
      ...(endTime ? { endDate: endTime } : {}),
      ...(ev.location || ev.geo
        ? {
            location: {
              '@type': 'Place',
              name: ev.location ?? summary,
              ...(ev.location ? { address: ev.location } : {}),
              ...(ev.geo ? { geo: ev.geo } : {}),
            },
          }
        : {}),
    },
  };
}

/** Parse RFC 5545 `.ics` content into `KiReservation[]`. */
export function extractIcsReservations(icsText: string, options: IcsExtractOptions = {}): KiReservation[] {
  if (!/BEGIN:VCALENDAR/i.test(icsText)) return [];
  const includeGenericEvents = options.includeGenericEvents ?? true;

  const events: IcsEvent[] = [];
  let current: IcsEvent | null = null;
  let alarmDepth = 0;

  for (const line of unfoldLines(icsText)) {
    const upper = line.trim().toUpperCase();
    if (upper === 'BEGIN:VEVENT') {
      current = {};
      alarmDepth = 0;
      continue;
    }
    if (upper === 'END:VEVENT') {
      if (current) events.push(current);
      current = null;
      alarmDepth = 0;
      continue;
    }
    if (!current) continue;

    // Nested VALARM blocks carry their own SUMMARY/DESCRIPTION; never let them overwrite VEVENT fields.
    if (upper === 'BEGIN:VALARM') {
      alarmDepth++;
      continue;
    }
    if (upper === 'END:VALARM') {
      if (alarmDepth > 0) alarmDepth--;
      continue;
    }
    if (alarmDepth > 0) continue;

    const prop = parsePropLine(line);
    if (!prop) continue;
    switch (prop.name) {
      case 'SUMMARY':
        current.summary = prop.value;
        break;
      case 'DESCRIPTION':
        current.description = prop.value;
        break;
      case 'LOCATION':
        current.location = prop.value;
        break;
      case 'URL':
        current.url = prop.value;
        break;
      case 'STATUS':
        current.status = prop.value;
        break;
      case 'GEO':
        current.geo = parseGeo(prop.value);
        break;
      case 'DTSTART':
        current.dtstart = prop;
        break;
      case 'DTEND':
        current.dtend = prop;
        break;
    }
  }

  const results: KiReservation[] = [];
  for (const ev of events) {
    const mapped = mapIcsEvent(ev, includeGenericEvents);
    if (mapped) results.push(mapped);
  }
  return results;
}
