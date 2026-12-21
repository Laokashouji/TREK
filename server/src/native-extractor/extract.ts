/**
 * Top-level orchestrator for the cross-platform / macOS native booking extractor.
 *
 * Inspects file magic bytes and extension, runs the appropriate offline parsers
 * (JSON-LD, Microdata, Apple Wallet `.pkpass`, IATA BCBP, RFC 5545 `.ics`,
 * MIME `.eml` + attachments, PDF text + Chinese 12306/flight/hotel rules), and
 * returns deduplicated Schema.org `KiReservation[]` nodes.
 */
import { extractBcbpFromText } from './bcbp';
import { extractCnTravelFromText } from './cn-travel';
import { extractIcsReservations } from './ics';
import { extractHtmlReservations, extractJsonLdReservations } from './jsonld';
import { parseMimeEmail } from './mime';
import { extractPkpassReservations, isZipBuffer } from './pkpass';
import { isRecord, normalizeReservationType, stripHtmlLinear, type KiReservation } from './types';

import { extname } from 'node:path';
import { PDFParse } from 'pdf-parse';

function isPdfBuffer(buffer: Buffer): boolean {
  return buffer.subarray(0, 1024).includes('%PDF-');
}

function isIcsBuffer(buffer: Buffer): boolean {
  return /BEGIN:VCALENDAR/i.test(buffer.subarray(0, 1024).toString('utf8'));
}

async function readPdfText(buffer: Buffer): Promise<string> {
  const parser = new PDFParse({ data: new Uint8Array(buffer) });
  try {
    const res = await parser.getText({ cellSeparator: ' ' });
    // Preserve intra-line spaces so fixed-width IATA BCBP strings remain intact.
    return (res.text ?? '').replace(/\r\n?/g, '\n').trim();
  } catch {
    // Corrupt, truncated or encrypted PDFs degrade cleanly to empty so sibling attachments / AI fallback still run.
    return '';
  } finally {
    await parser.destroy?.().catch(() => {});
  }
}

function extractFromPlainText(text: string, referenceDate?: Date): KiReservation[] {
  const bcbp = extractBcbpFromText(text, referenceDate);
  if (bcbp.length > 0) return bcbp;
  return extractCnTravelFromText(text);
}

function reservationFingerprint(r: KiReservation): string {
  const rf = isRecord(r.reservationFor) ? r.reservationFor : {};
  const id = rf.flightNumber ?? rf.trainNumber ?? rf.busNumber ?? rf.name ?? '';
  const time = r.checkinTime ?? r.startTime ?? r.pickupTime ?? rf.departureTime ?? rf.startDate ?? '';
  const timeStr = typeof time === 'string' ? time : isRecord(time) ? String(time['@value'] ?? '') : '';
  return `${r['@type']}|${r.reservationNumber ?? ''}|${String(id)}|${timeStr}`;
}

function deduplicate(items: KiReservation[]): KiReservation[] {
  const seen = new Set<string>();
  const out: KiReservation[] = [];
  for (const item of items) {
    const fp = reservationFingerprint(item);
    if (!seen.has(fp)) {
      seen.add(fp);
      out.push(item);
    }
  }
  return out;
}

function tryRawJsonReservations(raw: string): KiReservation[] {
  const trimmed = raw.trim();
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return [];
  try {
    const parsed: unknown = JSON.parse(trimmed);
    const list = Array.isArray(parsed) ? parsed : [parsed];
    const out: KiReservation[] = [];
    for (const item of list) {
      if (!isRecord(item)) continue;
      const type = normalizeReservationType(item['@type']);
      if (type) out.push({ ...item, '@type': type });
    }
    return out;
  } catch {
    return [];
  }
}

/** Extract Schema.org booking reservations from any supported file buffer. */
export async function extractBookings(buffer: Buffer, fileName: string, depth = 0): Promise<KiReservation[]> {
  if (depth > 3 || buffer.length === 0) return [];
  const ext = extname(fileName).toLowerCase();

  // 1. Apple Wallet `.pkpass` (ZIP container with pass.json)
  if (ext === '.pkpass' || isZipBuffer(buffer)) {
    return deduplicate(await extractPkpassReservations(buffer));
  }

  // 2. iCalendar `.ics`
  if (ext === '.ics' || isIcsBuffer(buffer)) {
    return deduplicate(extractIcsReservations(buffer.toString('utf8'), { includeGenericEvents: depth === 0 }));
  }

  // 3. PDF document
  if (ext === '.pdf' || isPdfBuffer(buffer)) {
    const text = await readPdfText(buffer);
    if (!text) return [];
    return deduplicate(extractFromPlainText(text));
  }

  // 4. Email `.eml` (MIME multipart + embedded attachments)
  if (ext === '.eml') {
    const mail = parseMimeEmail(buffer);
    if (mail) {
      const found: KiReservation[] = [];
      const refDate = mail.date ? new Date(mail.date) : undefined;
      const validRefDate = refDate && !Number.isNaN(refDate.getTime()) ? refDate : undefined;

      for (const html of mail.htmlParts) {
        found.push(...extractHtmlReservations(html));
      }
      const attachmentResults = await Promise.allSettled(
        mail.attachments.map((att) => extractBookings(att.data, att.fileName, depth + 1)),
      );
      for (const settled of attachmentResults) {
        if (settled.status === 'fulfilled') found.push(...settled.value);
      }
      if (found.length === 0) {
        const plainParts = [mail.subject, ...mail.textParts, ...mail.htmlParts.map((h) => stripHtmlLinear(h))].filter(
          Boolean,
        );
        found.push(...extractFromPlainText(plainParts.join('\n'), validRefDate));
      }
      return deduplicate(found);
    }
  }

  // 5. HTML / plain text / raw JSON-LD
  const utf8 = buffer.toString('utf8');
  if (ext === '.json' || ext === '.jsonld') {
    return deduplicate(tryRawJsonReservations(utf8));
  }
  if (
    ext === '.html' ||
    ext === '.htm' ||
    utf8.includes('<html') ||
    utf8.includes('ld+json') ||
    utf8.includes('itemscope')
  ) {
    const fromHtml = extractHtmlReservations(utf8);
    if (fromHtml.length > 0) return deduplicate(fromHtml);
    return deduplicate(extractFromPlainText(stripHtmlLinear(utf8)));
  }

  const fromJson = tryRawJsonReservations(utf8);
  if (fromJson.length > 0) return deduplicate(fromJson);
  const fromEmbeddedJsonLd = extractJsonLdReservations(utf8);
  if (fromEmbeddedJsonLd.length > 0) return deduplicate(fromEmbeddedJsonLd);
  return deduplicate(extractFromPlainText(utf8));
}
