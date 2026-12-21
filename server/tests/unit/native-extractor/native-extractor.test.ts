import { parseBcbp, resolveJulianDate } from '../../../src/native-extractor/bcbp';
import { runCli } from '../../../src/native-extractor/cli';
import { extract12306Trains, extractCnFlights, extractCnHotels } from '../../../src/native-extractor/cn-travel';
import { extractBookings } from '../../../src/native-extractor/extract';
import { extractIcsReservations } from '../../../src/native-extractor/ics';
import { extractHtmlReservations } from '../../../src/native-extractor/jsonld';
import { mapReservations } from '../../../src/nest/booking-import/kitinerary-mapper';

import archiver from 'archiver';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';

async function buildPkpassZip(passJson: Record<string, unknown>): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const archive = archiver('zip', { zlib: { level: 1 } });
    const stream = new PassThrough();
    const chunks: Buffer[] = [];
    stream.on('data', (chunk: Buffer) => chunks.push(chunk));
    stream.on('end', () => resolve(Buffer.concat(chunks)));
    archive.on('error', reject);
    archive.pipe(stream);
    archive.append(JSON.stringify(passJson), { name: 'pass.json' });
    void archive.finalize();
  });
}

describe('native-extractor JSON-LD & Microdata', () => {
  it('extracts FlightReservation and LodgingReservation from JSON-LD @graph and maps cleanly via kitinerary-mapper', () => {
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

  it('extracts Microdata FlightReservation blocks', () => {
    const html = `
      <div itemscope itemtype="http://schema.org/FlightReservation">
        <meta itemprop="reservationNumber" content="XYZ789" />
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
          <meta itemprop="departureTime" content="2026-06-10T08:30:00" />
          <meta itemprop="arrivalTime" content="2026-06-10T11:20:00" />
        </div>
      </div>
    `;

    const extracted = extractHtmlReservations(html);
    expect(extracted).toHaveLength(1);
    const mapped = mapReservations(extracted, 'microdata.html');
    expect(mapped.items[0]).toMatchObject({
      type: 'flight',
      confirmation_number: 'XYZ789',
      needs_review: false,
    });
  });
});

describe('native-extractor IATA BCBP & Apple Wallet .pkpass', () => {
  it('parses IATA Resolution 792 BCBP string and resolves Julian day', () => {
    // 60-char mandatory BCBP: M1 + 20-char name + E + 7-char PNR + 3+3 IATA + 3 carrier + 5 flight + 3 julian + 1 cabin + 4 seat + 5 seq + 1 status + 2 hex size
    const bcbp = 'M1HU/SHAOQING         EXYZ123 CTUPEKCA 1406 121Y014A0025 100';
    const items = parseBcbp(bcbp, new Date('2026-04-20T00:00:00Z'));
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
  });

  it('extracts flight boarding pass .pkpass using embedded BCBP + relevantDate', async () => {
    const zip = await buildPkpassZip({
      organizationName: 'Air China',
      relevantDate: '2026-05-01T09:15:00+08:00',
      barcodes: [
        {
          format: 'PKBarcodeFormatAztec',
          message: 'M1HU/SHAOQING         EPNR987 TFUHNDCA 0421 121J002A0012 100',
        },
      ],
      boardingPass: {
        transitType: 'PKTransitTypeAir',
        secondaryFields: [{ key: 'arrival', label: 'Arrival', value: '15:20' }],
      },
    });

    const extracted = await extractBookings(zip, 'boarding.pkpass');
    expect(extracted).toHaveLength(1);
    const mapped = mapReservations(extracted, 'boarding.pkpass');
    expect(mapped.items[0]).toMatchObject({
      type: 'flight',
      confirmation_number: 'PNR987',
      needs_review: false,
    });
    expect(mapped.items[0].metadata).toMatchObject({
      seat: '2A',
      class: 'Business',
    });
  });

  it('extracts eventTicket .pkpass', async () => {
    const zip = await buildPkpassZip({
      organizationName: 'Ghibli Museum',
      serialNumber: 'GHB-5544',
      relevantDate: '2026-05-02T10:00:00+09:00',
      locations: [{ latitude: 35.6962, longitude: 139.5704 }],
      eventTicket: {
        primaryFields: [{ key: 'event', value: 'Ghibli Museum Entry' }],
        secondaryFields: [{ key: 'venue', label: 'Venue', value: 'Mitaka Forest' }],
      },
    });

    const extracted = await extractBookings(zip, 'museum.pkpass');
    expect(extracted).toHaveLength(1);
    const mapped = mapReservations(extracted, 'museum.pkpass');
    expect(mapped.items[0]).toMatchObject({
      type: 'event',
      title: 'Ghibli Museum Entry',
      confirmation_number: 'GHB-5544',
    });
  });
});

describe('native-extractor RFC 5545 .ics and .eml attachments', () => {
  it('parses VEVENT flight and hotel entries from .ics', () => {
    const ics = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'BEGIN:VEVENT',
      'SUMMARY:Flight CA1406 CTU -> PEK',
      'DTSTART;TZID=Asia/Shanghai:20260501T083000',
      'DTEND;TZID=Asia/Shanghai:20260501T112000',
      'DESCRIPTION:Confirmation Number: PNR555',
      'STATUS:CONFIRMED',
      'END:VEVENT',
      'BEGIN:VEVENT',
      'SUMMARY:Check-in at Grand Hyatt Tokyo',
      'DTSTART;VALUE=DATE:20260502',
      'DTEND;VALUE=DATE:20260505',
      'LOCATION:6-10-3 Roppongi, Minato-ku, Tokyo',
      'GEO:35.6595;139.7290',
      'DESCRIPTION:Booking Reference: GH-77889',
      'END:VEVENT',
      'END:VCALENDAR',
    ].join('\r\n');

    const extracted = extractIcsReservations(ics);
    expect(extracted).toHaveLength(2);
    const mapped = mapReservations(extracted, 'itinerary.ics');
    expect(mapped.items[0]).toMatchObject({ type: 'flight', confirmation_number: 'PNR555' });
    expect(mapped.items[1]).toMatchObject({
      type: 'hotel',
      title: 'Grand Hyatt Tokyo',
      confirmation_number: 'GH-77889',
    });
  });

  it('extracts embedded .ics attachment from a multipart .eml message', async () => {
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
      'Subject: Your Kyoto reservation',
      'MIME-Version: 1.0',
      'Content-Type: multipart/mixed; boundary="BOUND"',
      '',
      '--BOUND',
      'Content-Type: text/plain; charset=utf-8',
      '',
      'Please see attached calendar invite.',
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
      checkinTime: '2026-10-01',
      checkoutTime: '2026-10-04',
    });
  });
});

describe('native-extractor Chinese travel confirmations (12306 / flights / hotels)', () => {
  it('extracts 12306 train confirmation email/text', () => {
    const text = `
      中国铁路12306购票成功通知
      订单号：EA88219930
      2026年05月01日 G87次 成都东站 — 北京西站
      08:00开 15:46到
      05车03A号 二等座 检票口：A12
      票价：￥778.5元
    `;
    const extracted = extract12306Trains(text);
    expect(extracted).toHaveLength(1);
    const mapped = mapReservations(extracted, '12306.txt');
    expect(mapped.items[0]).toMatchObject({
      type: 'train',
      title: 'G87 (成都东站 → 北京西站)',
      confirmation_number: 'EA88219930',
      reservation_time: '2026-05-01T08:00:00',
      reservation_end_time: '2026-05-01T15:46:00',
    });
    expect(mapped.items[0].metadata).toMatchObject({
      train_number: 'G87',
      seat: '05车03A号',
      class: '二等座',
      platform: 'A12',
      price: 778.5,
      priceCurrency: 'CNY',
    });
  });

  it('extracts Chinese airline/OTA flight confirmation and resolves IATA airport codes', () => {
    const text = `
      携程机票出票成功通知
      订单号：CT2026050188
      航班号：3U8881
      出行日期：2026-05-01
      出发机场：成都天府国际机场T2  起飞时间：09:20
      到达机场：东京成田国际机场T1  到达时间：15:10
      舱位：经济舱  总价：￥2460
    `;
    const extracted = extractCnFlights(text);
    expect(extracted).toHaveLength(1);
    const mapped = mapReservations(extracted, 'ctrip-flight.txt');
    expect(mapped.items[0]).toMatchObject({
      type: 'flight',
      confirmation_number: 'CT2026050188',
      needs_review: false,
    });
    expect(mapped.items[0].endpoints?.map((e) => e.code)).toEqual(['TFU', 'NRT']);
  });

  it('extracts Chinese hotel confirmation', () => {
    const text = `
      酒店预订确认单
      订单号：HTL20260501
      酒店名称：成都博舍酒店
      入住日期：2026-05-01
      离店日期：2026-05-03
      酒店地址：成都市锦江区笔帖式街81号
      联系电话：+86 28 6636 9999
      总价：￥3200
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
