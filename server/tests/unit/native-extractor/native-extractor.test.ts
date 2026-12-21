import { extractBcbpFromText, parseBcbp, resolveJulianDate } from '../../../src/native-extractor/bcbp';
import { runCli } from '../../../src/native-extractor/cli';
import { extract12306Trains, extractCnFlights, extractCnHotels } from '../../../src/native-extractor/cn-travel';
import { extractBookings } from '../../../src/native-extractor/extract';
import { extractIcsReservations } from '../../../src/native-extractor/ics';
import { extractHtmlReservations } from '../../../src/native-extractor/jsonld';
import { stripHtmlLinear } from '../../../src/native-extractor/types';
import { mapReservations } from '../../../src/nest/booking-import/kitinerary-mapper';

import archiver from 'archiver';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';

async function buildPkpassZip(passJson: Record<string, unknown> | string): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const archive = archiver('zip', { zlib: { level: 1 } });
    const stream = new PassThrough();
    const chunks: Buffer[] = [];
    stream.on('data', (chunk: Buffer) => chunks.push(chunk));
    stream.on('end', () => resolve(Buffer.concat(chunks)));
    archive.on('error', reject);
    archive.pipe(stream);
    archive.append(typeof passJson === 'string' ? passJson : JSON.stringify(passJson), { name: 'pass.json' });
    void archive.finalize();
  });
}

/** Synthesize a valid single-page PDF holding plain ASCII text lines. */
function buildMinimalPdf(lines: string[]): Buffer {
  const esc = (s: string) => s.replace(/[\\()]/g, (c) => `\\${c}`);
  const content = ['BT', '/F1 10 Tf', '12 TL', '20 780 Td', ...lines.map((l) => `(${esc(l)}) '`), 'ET'].join('\n');
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>',
    `<< /Length ${Buffer.byteLength(content, 'latin1')} >>\nstream\n${content}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>',
  ];
  let body = '%PDF-1.4\n';
  const offsets: number[] = [];
  objects.forEach((o, i) => {
    offsets.push(Buffer.byteLength(body, 'latin1'));
    body += `${i + 1} 0 obj\n${o}\nendobj\n`;
  });
  const xref = Buffer.byteLength(body, 'latin1');
  const rows = offsets.map((n) => `${String(n).padStart(10, '0')} 00000 n \n`).join('');
  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${rows}`;
  body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(body, 'latin1');
}

describe('native-extractor JSON-LD & Microdata', () => {
  it('extracts FlightReservation and LodgingReservation from JSON-LD @graph without duplicating nodes', () => {
    const html = `
      <html><head>
      <script type="application/ld+json">
      {
        "@context": "https://schema.org",
        "@graph": [
          {
            "@type": "http://schema.org/FlightReservation",
            "reservationNumber": "ABC123",
            "reservationStatus": "https://schema.org/ReservationConfirmed",
            "airplaneSeat": "12A",
            "totalPrice": 1850,
            "priceCurrency": "CNY",
            "reservationFor": {
              "@type": "Flight",
              "flightNumber": "NH948",
              "airline": { "name": "ANA", "iataCode": "NH" },
              "departureAirport": { "iataCode": "TFU" },
              "arrivalAirport": { "iataCode": "NRT" },
              "departureTime": "2026-05-01T09:10:00+08:00",
              "arrivalTime": "2026-05-01T15:00:00+09:00"
            }
          },
          {
            "@type": "LodgingReservation",
            "reservationId": "HTL-9981",
            "checkinDate": "2026-05-01",
            "checkoutDate": "2026-05-04",
            "reservationFor": {
              "@type": "Hotel",
              "name": "Park Hotel Tokyo",
              "address": { "streetAddress": "1-7-1 Higashi Shimbashi", "addressLocality": "Tokyo" }
            }
          }
        ]
      }
      </script>
      </head><body>Confirmation</body></html>
    `;

    const extracted = extractHtmlReservations(html);
    expect(extracted).toHaveLength(2);
    expect(extracted[0]['@type']).toBe('FlightReservation');
    expect(extracted[1]['@type']).toBe('LodgingReservation');
    expect(extracted[1].checkinTime).toBe('2026-05-01');
    expect(extracted[1].reservationNumber).toBe('HTL-9981');

    const mapped = mapReservations(extracted, 'trip.html');
    expect(mapped.warnings).toEqual([]);
    expect(mapped.items).toHaveLength(2);
    expect(mapped.items[0]).toMatchObject({
      type: 'flight',
      confirmation_number: 'ABC123',
      needs_review: false,
    });
    expect(mapped.items[1]).toMatchObject({
      type: 'hotel',
      title: 'Park Hotel Tokyo',
      confirmation_number: 'HTL-9981',
    });
  });

  it('extracts Microdata FlightReservation including non-void <time datetime> without turning dates into arrays', () => {
    const html = `
      <div itemscope itemtype="http://schema.org/FlightReservation">
        <span itemprop="reservationNumber">XYZ789</span>
        <div itemprop="reservationFor" itemscope itemtype="http://schema.org/Flight">
          <meta itemprop="flightNumber" content="CA1406" />
          <div itemprop="airline" itemscope itemtype="http://schema.org/Airline">
            <meta itemprop="iataCode" content="CA" />
          </div>
          <div itemprop="departureAirport" itemscope itemtype="http://schema.org/Airport">
            <meta itemprop="iataCode" content="CTU" />
          </div>
          <div itemprop="arrivalAirport" itemscope itemtype="http://schema.org/Airport">
            <meta itemprop="iataCode" content="PEK" />
          </div>
          <time itemprop="departureTime" datetime="2026-06-10T08:30:00">June 10, 08:30</time>
          <time itemprop="arrivalTime" datetime="2026-06-10T11:20:00">June 10, 11:20</time>
        </div>
      </div>
    `;

    const extracted = extractHtmlReservations(html);
    expect(extracted).toHaveLength(1);
    const rf = extracted[0].reservationFor as Record<string, unknown>;
    expect(rf.departureTime).toBe('2026-06-10T08:30:00');
    expect(rf.arrivalTime).toBe('2026-06-10T11:20:00');

    const mapped = mapReservations(extracted, 'microdata.html');
    expect(mapped.items[0]).toMatchObject({
      type: 'flight',
      confirmation_number: 'XYZ789',
      reservation_time: '2026-06-10T08:30:00',
      reservation_end_time: '2026-06-10T11:20:00',
      needs_review: false,
    });
  });

  it('drops <script> and <style> contents in stripHtmlLinear', () => {
    const cleaned = stripHtmlLinear('<html><style>.a{color:red}</style><script>var x=1;</script><p>Hello</p></html>');
    expect(cleaned).not.toContain('color:red');
    expect(cleaned).not.toContain('var x=1');
    expect(cleaned).toContain('Hello');
  });
});

describe('native-extractor IATA BCBP & Apple Wallet .pkpass', () => {
  it('parses single-leg and multi-leg (M2) IATA BCBP strings and resolves Julian day', () => {
    const single = 'M1HU/SHAOQING         EXYZ123 CTUPEKCA 1406 121Y014A0025 100';
    const items = parseBcbp(single, new Date('2026-04-20T00:00:00Z'));
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      '@type': 'FlightReservation',
      reservationNumber: 'XYZ123',
      airplaneSeat: '14A',
      class: 'Economy',
      reservationFor: {
        flightNumber: 'CA1406',
        airline: { iataCode: 'CA' },
        departureAirport: { iataCode: 'CTU' },
        arrivalAirport: { iataCode: 'PEK' },
        departureTime: '2026-05-01',
      },
    });
    expect(resolveJulianDate(1, new Date('2026-12-20T00:00:00Z'))).toBe('2027-01-01');

    // M2 two-leg BCBP embedded inside plain text
    const leg1 = 'M2HU/SHAOQING         EPNR222 TFUPVGCA 0401 121C003A0010 100';
    const leg2 = 'PNR222 PVGNRTNH 0920 121C004D0011 100';
    const multi = extractBcbpFromText(`Boarding Pass:\n${leg1}${leg2}\nHave a nice flight`, new Date('2026-04-20Z'));
    expect(multi).toHaveLength(2);
    expect(multi[0].reservationFor).toMatchObject({ flightNumber: 'CA401' });
    expect(multi[1].reservationFor).toMatchObject({ flightNumber: 'NH920' });
  });

  it('extracts flight boarding pass .pkpass with fractional ISO relevantDate and overnight arrival rollover', async () => {
    const zip = await buildPkpassZip({
      organizationName: 'Air China',
      relevantDate: '2026-05-01T23:30:00.000Z',
      barcodes: [
        {
          format: 'PKBarcodeFormatAztec',
          message: 'M1HU/SHAOQING         EPNR987 TFUHNDCA 0421 121J002A0012 100',
        },
      ],
      boardingPass: {
        transitType: 'PKTransitTypeAir',
        secondaryFields: [{ key: 'arrival', label: 'Arrival', value: '04:20' }],
      },
    });

    const extracted = await extractBookings(zip, 'boarding.pkpass');
    expect(extracted).toHaveLength(1);
    const rf = extracted[0].reservationFor as Record<string, unknown>;
    expect(rf.departureTime).toBe('2026-05-01T23:30:00.000Z');
    expect(rf.arrivalTime).toBe('2026-05-02T04:20:00');
  });

  it('extracts non-BCBP train, bus, boat, eventTicket, and generic hotel .pkpass files', async () => {
    const trainZip = await buildPkpassZip({
      serialNumber: 'TR-100',
      relevantDate: '2026-06-01T08:00:00+02:00',
      boardingPass: {
        transitType: 'PKTransitTypeTrain',
        primaryFields: [
          { key: 'origin', value: 'Zurich HB' },
          { key: 'dest', value: 'Milan Centrale' },
        ],
        secondaryFields: [
          { key: 'train', label: 'Train', value: 'EC313' },
          { key: 'seat', label: 'Seat', value: '62' },
          { key: 'platform', label: 'Platform', value: '7' },
        ],
      },
    });
    const train = await extractBookings(trainZip, 'train.pkpass');
    expect(train[0]).toMatchObject({ '@type': 'TrainReservation', seat: '62', platform: '7' });

    const busZip = await buildPkpassZip({
      relevantDate: '2026-06-02T10:00:00+02:00',
      boardingPass: {
        transitType: 'PKTransitTypeBus',
        primaryFields: [
          { key: 'o', value: 'Airport' },
          { key: 'd', value: 'Downtown' },
        ],
        secondaryFields: [{ key: 'bus', label: 'Bus', value: 'FB10' }],
      },
    });
    expect((await extractBookings(busZip, 'bus.pkpass'))[0]['@type']).toBe('BusReservation');

    const boatZip = await buildPkpassZip({
      organizationName: 'Star Ferry',
      relevantDate: '2026-06-03T14:00:00+08:00',
      boardingPass: {
        transitType: 'PKTransitTypeBoat',
        primaryFields: [
          { key: 'o', value: 'Central Pier' },
          { key: 'd', value: 'Tsim Sha Tsui' },
        ],
      },
    });
    expect((await extractBookings(boatZip, 'ferry.pkpass'))[0]['@type']).toBe('BoatReservation');

    const eventZip = await buildPkpassZip({
      organizationName: 'Ghibli Museum',
      serialNumber: 'GHB-5544',
      relevantDate: '2026-05-02T10:00:00+09:00',
      locations: [{ latitude: 35.6962, longitude: 139.5704 }],
      eventTicket: {
        primaryFields: [{ key: 'event', value: 'Ghibli Museum Entry' }],
        secondaryFields: [{ key: 'venue', label: 'Venue', value: 'Mitaka Forest' }],
      },
    });
    expect((await extractBookings(eventZip, 'museum.pkpass'))[0]).toMatchObject({
      '@type': 'EventReservation',
      reservationNumber: 'GHB-5544',
    });

    const hotelZip = await buildPkpassZip({
      organizationName: 'Hoshinoya Kyoto',
      serialNumber: 'HOSH-99',
      generic: {
        primaryFields: [{ key: 'name', value: 'Hoshinoya Kyoto' }],
        secondaryFields: [
          { key: 'checkin', label: 'Check-in', value: '2026-07-01' },
          { key: 'checkout', label: 'Check-out', value: '2026-07-03' },
        ],
      },
    });
    expect((await extractBookings(hotelZip, 'hotel.pkpass'))[0]).toMatchObject({
      '@type': 'LodgingReservation',
      checkinTime: '2026-07-01',
      checkoutTime: '2026-07-03',
    });
  });

  it('rejects corrupt ZIP archives and oversized pass.json payloads safely without throwing', async () => {
    const corrupt = Buffer.from('PK\x03\x04not-a-valid-zip-archive');
    expect(await extractBookings(corrupt, 'corrupt.pkpass')).toEqual([]);

    const oversizedPayload = `{"padding":"${'a'.repeat(2_200_000)}"}`;
    const bombZip = await buildPkpassZip(oversizedPayload);
    expect(await extractBookings(bombZip, 'oversized.pkpass')).toEqual([]);
  });
});

describe('native-extractor RFC 5545 .ics and .eml attachments', () => {
  it('ignores nested VALARM fields, avoids misclassifying "Hotel K11" as a train, and parses all ICS categories', () => {
    const ics = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'BEGIN:VEVENT',
      'SUMMARY:Hotel K11 Artus',
      'DTSTART;VALUE=DATE:20260502',
      'DTEND;VALUE=DATE:20260505',
      'LOCATION:18 Salisbury Rd, Hong Kong',
      'DESCRIPTION:Booking Reference: K11-998',
      'BEGIN:VALARM',
      'ACTION:DISPLAY',
      'SUMMARY:Reminder Alarm',
      'DESCRIPTION:Wake up reminder',
      'END:VALARM',
      'END:VEVENT',
      'BEGIN:VEVENT',
      'SUMMARY:ICE 702 Munich -> Berlin',
      'DTSTART;TZID=Europe/Berlin:20260506T090000',
      'DTEND;TZID=Europe/Berlin:20260506T130000',
      'END:VEVENT',
      'BEGIN:VEVENT',
      'SUMMARY:Sixt Car Rental Pickup',
      'DTSTART:20260507T100000Z',
      'DTEND:20260510T100000Z',
      'LOCATION:Munich Airport',
      'END:VEVENT',
      'BEGIN:VEVENT',
      'SUMMARY:Dinner at Sukiyabashi Jiro Restaurant',
      'DTSTART:20260508T190000Z',
      'LOCATION:Ginza, Tokyo',
      'END:VEVENT',
      'END:VCALENDAR',
    ].join('\r\n');

    const extracted = extractIcsReservations(ics);
    expect(extracted).toHaveLength(4);
    expect(extracted[0]).toMatchObject({
      '@type': 'LodgingReservation',
      reservationNumber: 'K11-998',
      reservationFor: { name: 'Hotel K11 Artus' },
    });
    expect(extracted[1]).toMatchObject({ '@type': 'TrainReservation', reservationFor: { trainNumber: 'ICE702' } });
    expect(extracted[2]['@type']).toBe('RentalCarReservation');
    expect(extracted[3]['@type']).toBe('FoodEstablishmentReservation');
  });

  it('survives a corrupt PDF attachment inside .eml and still extracts valid sibling attachments and forwarded mail', async () => {
    const ics = [
      'BEGIN:VCALENDAR',
      'BEGIN:VEVENT',
      'SUMMARY:Hotel Mitsui Kyoto',
      'DTSTART;VALUE=DATE:20261001',
      'DTEND;VALUE=DATE:20261004',
      'DESCRIPTION:Confirmation: MK-2026',
      'END:VEVENT',
      'END:VCALENDAR',
    ].join('\r\n');

    const eml = [
      'From: booking@example.com',
      'To: traveler@example.com',
      'Subject: =?UTF-8?B?5Lqs6YO96YWS5bqX56Gu6K6k?=',
      'MIME-Version: 1.0',
      'Content-Type: multipart/mixed; boundary="BOUND"',
      '',
      '--BOUND',
      'Content-Type: text/plain; charset=utf-8',
      'Content-Transfer-Encoding: quoted-printable',
      '',
      'Please see attached =E2=9C=85',
      '--BOUND',
      'Content-Type: application/pdf; name="broken.pdf"',
      'Content-Disposition: attachment; filename="broken.pdf"',
      'Content-Transfer-Encoding: base64',
      '',
      Buffer.from('%PDF-1.4\ncorrupted-bytes-only', 'latin1').toString('base64'),
      '--BOUND',
      'Content-Type: text/calendar; name="stay.ics"',
      'Content-Disposition: attachment; filename="stay.ics"',
      'Content-Transfer-Encoding: base64',
      '',
      Buffer.from(ics, 'utf8').toString('base64'),
      '--BOUND--',
    ].join('\r\n');

    const extracted = await extractBookings(Buffer.from(eml, 'utf8'), 'kyoto.eml');
    expect(extracted).toHaveLength(1);
    expect(extracted[0]).toMatchObject({
      '@type': 'LodgingReservation',
      reservationNumber: 'MK-2026',
    });
  });

  it('omits unclassified plain meeting .ics attachments inside .eml so AI fallback can still inspect the email', async () => {
    const meetingIcs = [
      'BEGIN:VCALENDAR',
      'BEGIN:VEVENT',
      'SUMMARY:Weekly sync with team',
      'DTSTART:20260501T090000Z',
      'END:VEVENT',
      'END:VCALENDAR',
    ].join('\r\n');

    const eml = [
      'From: user@example.com',
      'Subject: Sync',
      'MIME-Version: 1.0',
      'Content-Type: multipart/mixed; boundary="M"',
      '',
      '--M',
      'Content-Type: text/calendar; name="invite.ics"',
      'Content-Disposition: attachment; filename="invite.ics"',
      'Content-Transfer-Encoding: base64',
      '',
      Buffer.from(meetingIcs, 'utf8').toString('base64'),
      '--M--',
    ].join('\r\n');

    expect(await extractBookings(Buffer.from(eml, 'utf8'), 'sync.eml')).toEqual([]);
  });
});

describe('native-extractor PDF & Chinese travel confirmations', () => {
  it('extracts flight bookings and BCBP from PDF text layers and degrades cleanly on corrupt PDFs', async () => {
    const flightPdf = buildMinimalPdf([
      'Air China Electronic Ticket',
      'Flight: CA1406',
      'Date: 2026-05-01',
      'Route: TFU -> PEK',
      'Time: 08:30 - 11:20',
      'PNR: PDF777',
    ]);
    const fromFlightPdf = await extractBookings(flightPdf, 'itinerary.pdf');
    expect(fromFlightPdf).toHaveLength(1);
    expect(fromFlightPdf[0]).toMatchObject({
      '@type': 'FlightReservation',
      reservationNumber: 'PDF777',
      reservationFor: {
        flightNumber: 'CA1406',
        departureAirport: { iataCode: 'TFU' },
        arrivalAirport: { iataCode: 'PEK' },
        departureTime: '2026-05-01T08:30:00',
        arrivalTime: '2026-05-01T11:20:00',
      },
    });

    // 20-char non-padded passenger name survives PDF space normalization intact
    const bcbpPdf = buildMinimalPdf(['M1SMITH/JONATHANJAMES EPDF888 TFUPEKCA 1406 121Y015C0009 100']);
    const fromBcbpPdf = await extractBookings(bcbpPdf, 'boarding-pass.pdf');
    expect(fromBcbpPdf).toHaveLength(1);
    expect(fromBcbpPdf[0]).toMatchObject({
      '@type': 'FlightReservation',
      reservationNumber: 'PDF888',
      airplaneSeat: '15C',
    });

    expect(await extractBookings(Buffer.from('%PDF-1.4\n<<<broken>>>'), 'bad.pdf')).toEqual([]);
  });

  it('extracts 12306 train confirmation with labeled stations prioritized and overnight arrival rollover', () => {
    const text = `
      中国铁路12306购票成功通知（1-3日内可开具发票）
      订单号：EA88219930
      车次：D902
      日期：2026年05月01日
      出发站：北京西站
      到达站：成都东站
      发车时间：22:10
      到达时间：07:45
      05车03A号 二等座 检票口：A12
      票价：￥1,280.50元
    `;
    const extracted = extract12306Trains(text);
    expect(extracted).toHaveLength(1);
    const mapped = mapReservations(extracted, '12306.txt');
    expect(mapped.items[0]).toMatchObject({
      type: 'train',
      title: 'D902 (北京西站 → 成都东站)',
      confirmation_number: 'EA88219930',
      reservation_time: '2026-05-01T22:10:00',
      reservation_end_time: '2026-05-02T07:45:00',
    });
    expect(mapped.items[0].metadata).toMatchObject({
      price: 1280.5,
      priceCurrency: 'CNY',
    });
  });

  it('extracts Chinese flight with comma-formatted price and explicit next-day arrival date', () => {
    const text = `
      携程机票出票成功通知
      订单号：CT2026050188
      航班号：3U8881
      出行日期：2026-05-01
      出发机场：成都天府国际机场T2
      起飞时间：2026-05-01 23:20
      到达机场：东京成田国际机场T1
      到达时间：2026-05-02 05:10
      舱位：经济舱  总价：￥2,460
    `;
    const extracted = extractCnFlights(text);
    expect(extracted).toHaveLength(1);
    const mapped = mapReservations(extracted, 'ctrip-flight.txt');
    expect(mapped.items[0]).toMatchObject({
      type: 'flight',
      confirmation_number: 'CT2026050188',
      reservation_time: '2026-05-01T23:20:00',
      reservation_end_time: '2026-05-02T05:10:00',
      needs_review: false,
    });
    expect(mapped.items[0].metadata).toMatchObject({ price: 2460, priceCurrency: 'CNY' });
    expect(mapped.items[0].endpoints?.map((e) => e.code)).toEqual(['TFU', 'NRT']);
  });

  it('extracts Chinese hotel confirmation with comma-formatted total', () => {
    const text = `
      酒店预订确认单
      订单号：HTL20260501
      酒店名称：成都博舍酒店
      入住日期：2026-05-01
      离店日期：2026-05-03
      酒店地址：成都市锦江区笔帖式街81号
      联系电话：+86 28 6636 9999
      总价：￥3,200
    `;
    const extracted = extractCnHotels(text);
    expect(extracted).toHaveLength(1);
    const mapped = mapReservations(extracted, 'hotel.txt');
    expect(mapped.items[0]).toMatchObject({
      type: 'hotel',
      title: '成都博舍酒店',
      confirmation_number: 'HTL20260501',
      location: '成都市锦江区笔帖式街81号',
    });
    expect(mapped.items[0].metadata).toMatchObject({ price: 3200, priceCurrency: 'CNY' });
  });

  it('returns empty array for unrelated plain text so TREK falls back to AI parsing cleanly', async () => {
    const extracted = await extractBookings(Buffer.from('Random travel packing notes without bookings'), 'notes.txt');
    expect(extracted).toEqual([]);
  });
});

describe('native-extractor CLI contract', () => {
  it('answers --version and extracts a file to JSON stdout', async () => {
    const out: string[] = [];
    const spy = vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: string) => {
      out.push(chunk);
      return true;
    }) as typeof process.stdout.write);

    const dir = mkdtempSync(join(tmpdir(), 'trek-native-cli-'));
    try {
      expect(await runCli(['--version'])).toBe(0);
      expect(out.join('')).toMatch(/^trek-native-extractor \d+\.\d+\.\d+/);

      out.length = 0;
      const file = join(dir, 'train.txt');
      writeFileSync(file, '订单号：EA12345678\n2026-05-01 G1次 北京南站 — 上海虹桥站 09:00开 13:28到\n');
      expect(await runCli([file])).toBe(0);
      const parsed = JSON.parse(out.join('')) as Array<{ '@type': string; reservationNumber: string }>;
      expect(parsed).toHaveLength(1);
      expect(parsed[0]).toMatchObject({ '@type': 'TrainReservation', reservationNumber: 'EA12345678' });
    } finally {
      spy.mockRestore();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
