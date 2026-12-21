/**
 * Rule-based local booking extractors for Chinese travel confirmations
 * (12306 rail tickets, domestic/international flight itineraries from Ctrip /
 * Fliggy / Qunar / Umetrip / airlines, and Chinese hotel confirmations).
 *
 * Intentionally high-precision: only emits a reservation when the core fields
 * (number + route + date, or hotel name + check-in/out dates) are clearly
 * present, leaving ambiguous/unstructured documents to TREK's LLM fallback.
 */
import type { KiReservation } from './types';

/** Common Chinese airport names mapped to IATA codes so TREK resolves coordinates & timezones locally. */
const CN_AIRPORT_TO_IATA: ReadonlyArray<[string, string]> = [
  ['成都天府', 'TFU'],
  ['天府国际', 'TFU'],
  ['成都双流', 'CTU'],
  ['双流国际', 'CTU'],
  ['北京首都', 'PEK'],
  ['首都国际', 'PEK'],
  ['北京大兴', 'PKX'],
  ['大兴国际', 'PKX'],
  ['上海浦东', 'PVG'],
  ['浦东国际', 'PVG'],
  ['上海虹桥', 'SHA'],
  ['虹桥国际', 'SHA'],
  ['广州白云', 'CAN'],
  ['白云国际', 'CAN'],
  ['深圳宝安', 'SZX'],
  ['宝安国际', 'SZX'],
  ['杭州萧山', 'HGH'],
  ['萧山国际', 'HGH'],
  ['重庆江北', 'CKG'],
  ['江北国际', 'CKG'],
  ['西安咸阳', 'XIY'],
  ['咸阳国际', 'XIY'],
  ['南京禄口', 'NKG'],
  ['武汉天河', 'WUH'],
  ['长沙黄花', 'CSX'],
  ['昆明长水', 'KMG'],
  ['厦门高崎', 'XMN'],
  ['青岛胶东', 'TAO'],
  ['郑州新郑', 'CGO'],
  ['天津滨海', 'TSN'],
  ['沈阳桃仙', 'SHE'],
  ['大连周水子', 'DLC'],
  ['哈尔滨太平', 'HRB'],
  ['三亚凤凰', 'SYX'],
  ['海口美兰', 'HAK'],
  ['乌鲁木齐地窝堡', 'URC'],
  ['贵阳龙洞堡', 'KWE'],
  ['拉萨贡嘎', 'LXA'],
  ['香港国际', 'HKG'],
  ['澳门国际', 'MFM'],
  ['台北桃园', 'TPE'],
  ['台北松山', 'TSA'],
  ['东京羽田', 'HND'],
  ['东京成田', 'NRT'],
  ['大阪关西', 'KIX'],
  ['首尔仁川', 'ICN'],
  ['首尔金浦', 'GMP'],
  ['新加坡樟宜', 'SIN'],
  ['曼谷素万那普', 'BKK'],
];

const CN_AIRLINE_BY_IATA: Record<string, string> = {
  CA: '中国国际航空',
  MU: '中国东方航空',
  CZ: '中国南方航空',
  HU: '海南航空',
  '3U': '四川航空',
  ZH: '深圳航空',
  MF: '厦门航空',
  SC: '山东航空',
  FM: '上海航空',
  HO: '吉祥航空',
  '9C': '春秋航空',
  GS: '天津航空',
  EU: '成都航空',
  CX: '国泰航空',
  NH: '全日空',
  JL: '日本航空',
  SQ: '新加坡航空',
};

function pad2(value: string): string {
  return value.padStart(2, '0');
}

function parseDateIso(raw: string): string | null {
  const cn = /(\d{4})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*日?/.exec(raw);
  if (cn) return `${cn[1]}-${pad2(cn[2])}-${pad2(cn[3])}`;
  const iso = /(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/.exec(raw);
  if (iso) return `${iso[1]}-${pad2(iso[2])}-${pad2(iso[3])}`;
  return null;
}

function parsePrice(text: string): { price: number; priceCurrency: string } | null {
  const cny =
    /(?:票价|总价|实付|订单金额|房费|金额|合计)?\s*(?:￥|¥|RMB|CNY)\s*(\d+(?:\.\d{1,2})?)/i.exec(text) ??
    /(?:票价|总价|实付|订单金额|合计)\s*[:：]?\s*(\d+(?:\.\d{1,2})?)\s*元/.exec(text);
  if (cny) {
    const val = Number(cny[1]);
    if (Number.isFinite(val) && val > 0) return { price: val, priceCurrency: 'CNY' };
  }
  const fx = /(?:总价|合计|Total)\s*[:：]?\s*(USD|EUR|JPY|GBP|HKD|SGD|KRW)\s*(\d+(?:\.\d{1,2})?)/i.exec(text);
  if (fx) {
    const val = Number(fx[2]);
    if (Number.isFinite(val) && val > 0) return { price: val, priceCurrency: fx[1].toUpperCase() };
  }
  return null;
}

function normalizeStationName(raw: string): string {
  const cleaned = raw
    .trim()
    .replace(/[（(][^）)]*[）)]/g, '')
    .trim();
  if (!cleaned) return '';
  return cleaned.endsWith('站') ? cleaned : `${cleaned}站`;
}

function resolveCnAirportIata(name: string): string | undefined {
  const explicit = /\b([A-Z]{3})\b/.exec(name);
  if (explicit) return explicit[1];
  for (const [label, iata] of CN_AIRPORT_TO_IATA) {
    if (name.includes(label)) return iata;
  }
  return undefined;
}

/** Extract China Railway 12306 train confirmation (email / e-ticket PDF / SMS / TXT). */
export function extract12306Trains(text: string): KiReservation[] {
  const trainMatch =
    /(?:^|[\s,，:：([【])([GDCZTKSY]\d{1,4})\s*次/i.exec(text) ??
    /(?:车次|列车)\s*[:：]?\s*([GDCZTKSY]\d{1,4})\b/i.exec(text);
  if (!trainMatch) return [];

  const trainNumber = trainMatch[1].toUpperCase();
  const dateIso = parseDateIso(text);
  if (!dateIso) return [];

  // Route patterns: "北京南站 — 上海虹桥站", "成都东 -> 重庆北", "成都东站开往重庆北站", "北京南-上海虹桥"
  const routeMatch = /([\u4e00-\u9fa5]{2,8}站?)\s*(?:—|–|->|→|至|开往|-)\s*([\u4e00-\u9fa5]{2,8}站?)/.exec(text);
  const depStation = routeMatch?.[1] ?? /(?:出发站|始发站|上车站)\s*[:：]\s*([\u4e00-\u9fa5]{2,8}站?)/.exec(text)?.[1];
  const arrStation = routeMatch?.[2] ?? /(?:到达站|终到站|下车站)\s*[:：]\s*([\u4e00-\u9fa5]{2,8}站?)/.exec(text)?.[1];
  if (!depStation || !arrStation) return [];

  const depTimeMatch =
    /(\d{1,2}:\d{2})\s*(?:开|出发|发车)/.exec(text) ??
    /(?:出发时间|发车时间)\s*[:：]\s*(?:\d{4}[-年/.]\d{1,2}[-月/.]\d{1,2}日?\s*)?(\d{1,2}:\d{2})/.exec(text);
  const arrTimeMatch =
    /(\d{1,2}:\d{2})\s*(?:到|到达)/.exec(text) ??
    /(?:到达时间)\s*[:：]\s*(?:\d{4}[-年/.]\d{1,2}[-月/.]\d{1,2}日?\s*)?(\d{1,2}:\d{2})/.exec(text);

  let depHm = depTimeMatch?.[1];
  let arrHm = arrTimeMatch?.[1];
  if (!depHm) {
    const span = /(\d{1,2}:\d{2})\s*(?:-|—|–|~|至|→|->)\s*(\d{1,2}:\d{2})/.exec(text);
    if (span) {
      depHm = span[1];
      arrHm = arrHm ?? span[2];
    }
  }

  const departureTime = depHm ? `${dateIso}T${depHm.padStart(5, '0')}:00` : dateIso;
  const arrivalTime = arrHm ? `${dateIso}T${arrHm.padStart(5, '0')}:00` : undefined;

  const orderMatch =
    /(?:订单号|电子客票号|取票号)\s*[:：]\s*([A-Z0-9]{6,20})/i.exec(text) ?? /\b(E[A-Z]\d{8})\b/.exec(text);
  const seatMatch = /(\d{1,2}车(?:厢)?\s*\d{1,3}[A-F上下中]?号?(?:座|铺)?)/.exec(text);
  const classMatch = /(商务座|特等座|一等座|二等座|优选一等座|高级软卧|软卧|硬卧|动卧|软座|硬座|无座)/.exec(text);
  const gateMatch = /检票口\s*[:：]?\s*([A-Z0-9\u4e00-\u9fa5-]{1,12})/i.exec(text);
  const price = parsePrice(text);
  const cancelled = /退票成功|已退票|已取消/.test(text);

  return [
    {
      '@type': 'TrainReservation',
      ...(orderMatch ? { reservationNumber: orderMatch[1] } : {}),
      ...(seatMatch ? { seat: seatMatch[1].replace(/\s+/g, '') } : {}),
      ...(classMatch ? { class: classMatch[1] } : {}),
      ...(gateMatch ? { platform: gateMatch[1] } : {}),
      ...(price ? price : {}),
      ...(cancelled ? { reservationStatus: 'ReservationCancelled' } : { reservationStatus: 'ReservationConfirmed' }),
      reservationFor: {
        '@type': 'TrainTrip',
        trainNumber,
        departureStation: { '@type': 'TrainStation', name: normalizeStationName(depStation) },
        arrivalStation: { '@type': 'TrainStation', name: normalizeStationName(arrStation) },
        departureTime: { '@type': 'QDateTime', '@value': departureTime, timezone: 'Asia/Shanghai' },
        ...(arrivalTime
          ? { arrivalTime: { '@type': 'QDateTime', '@value': arrivalTime, timezone: 'Asia/Shanghai' } }
          : {}),
      },
    },
  ];
}

/** Extract Chinese airline / OTA (携程/飞猪/去哪儿/航旅纵横) flight booking text. */
export function extractCnFlights(text: string): KiReservation[] {
  const flightMatch =
    /(?:航班号|航班)\s*[:：]?\s*([A-Z0-9]{2}\d{3,4})\b/.exec(text) ??
    /(?:^|[\s,，(（【])((?:CA|MU|CZ|HU|3U|ZH|MF|SC|FM|HO|9C|GS|EU|CX|NH|JL|SQ)\d{3,4})\b/.exec(text);
  if (!flightMatch) return [];

  const flightNumber = flightMatch[1].toUpperCase();
  const carrier = flightNumber.slice(0, 2);
  const dateIso = parseDateIso(text);
  if (!dateIso) return [];

  // Look for explicit IATA route like "TFU → HND" or "CTU - PEK" or Chinese airport names.
  let depIata: string | undefined;
  let arrIata: string | undefined;
  let depName: string | undefined;
  let arrName: string | undefined;

  const iataRoute = /\b([A-Z]{3})\s*(?:->|→|—|–|-|至)\s*([A-Z]{3})\b/.exec(text);
  if (iataRoute) {
    depIata = iataRoute[1];
    arrIata = iataRoute[2];
  } else {
    const depLine = /(?:出发机场|起飞机场|出发地|出发)\s*[:：]\s*([^\n，,]{2,24})/.exec(text)?.[1]?.trim();
    const arrLine = /(?:到达机场|降落机场|目的地|到达)\s*[:：]\s*([^\n，,]{2,24})/.exec(text)?.[1]?.trim();
    if (depLine && arrLine) {
      depName = depLine;
      arrName = arrLine;
      depIata = resolveCnAirportIata(depLine);
      arrIata = resolveCnAirportIata(arrLine);
    } else {
      const airportHits: Array<{ idx: number; label: string; iata: string }> = [];
      for (const [label, iata] of CN_AIRPORT_TO_IATA) {
        const idx = text.indexOf(label);
        if (idx >= 0) airportHits.push({ idx, label, iata });
      }
      airportHits.sort((a, b) => a.idx - b.idx);
      const unique: Array<{ label: string; iata: string }> = [];
      for (const hit of airportHits) {
        if (!unique.some((u) => u.iata === hit.iata)) unique.push({ label: hit.label, iata: hit.iata });
      }
      if (unique.length >= 2) {
        depName = unique[0].label;
        depIata = unique[0].iata;
        arrName = unique[1].label;
        arrIata = unique[1].iata;
      }
    }
  }

  if (!depIata && !depName) return [];
  if (!arrIata && !arrName) return [];

  const depHm =
    /(?:起飞时间|出发时间)\s*[:：]\s*(?:\d{4}[-年/.]\d{1,2}[-月/.]\d{1,2}日?\s*)?(\d{1,2}:\d{2})/.exec(text)?.[1] ??
    /(\d{1,2}:\d{2})\s*(?:起飞|出发)/.exec(text)?.[1];
  const arrHm =
    /(?:到达时间|降落时间)\s*[:：]\s*(?:\d{4}[-年/.]\d{1,2}[-月/.]\d{1,2}日?\s*)?(\d{1,2}:\d{2})/.exec(text)?.[1] ??
    /(\d{1,2}:\d{2})\s*(?:到达|降落)/.exec(text)?.[1];

  const timeSpan = !depHm && !arrHm ? /(\d{1,2}:\d{2})\s*(?:-|—|–|~|至|→|->)\s*(\d{1,2}:\d{2})/.exec(text) : null;
  const finalDepHm = depHm ?? timeSpan?.[1];
  const finalArrHm = arrHm ?? timeSpan?.[2];

  const departureTime = finalDepHm ? `${dateIso}T${finalDepHm.padStart(5, '0')}:00` : dateIso;
  const arrivalTime = finalArrHm ? `${dateIso}T${finalArrHm.padStart(5, '0')}:00` : undefined;

  const pnrMatch = /(?:PNR|预订编号|订座记录|票号|电子客票号|订单号)\s*[:：]\s*([A-Z0-9-]{6,22})/i.exec(text);
  const cabinMatch = /(头等舱|公务舱|商务舱|超级经济舱|明珠经济舱|经济舱)/.exec(text);
  const seatMatch = /(?:座位号?|座位)\s*[:：]?\s*(\d{1,2}[A-K])\b/i.exec(text);
  const price = parsePrice(text);
  const cancelled = /退票成功|航班取消|已取消/.test(text);

  return [
    {
      '@type': 'FlightReservation',
      ...(pnrMatch ? { reservationNumber: pnrMatch[1] } : {}),
      ...(seatMatch ? { airplaneSeat: seatMatch[1].toUpperCase() } : {}),
      ...(cabinMatch ? { class: cabinMatch[1] } : {}),
      ...(price ? price : {}),
      ...(cancelled ? { reservationStatus: 'ReservationCancelled' } : { reservationStatus: 'ReservationConfirmed' }),
      reservationFor: {
        '@type': 'Flight',
        flightNumber,
        airline: {
          '@type': 'Airline',
          iataCode: carrier,
          ...(CN_AIRLINE_BY_IATA[carrier] ? { name: CN_AIRLINE_BY_IATA[carrier] } : {}),
        },
        departureAirport: {
          '@type': 'Airport',
          ...(depIata ? { iataCode: depIata } : {}),
          ...(depName ? { name: depName } : {}),
        },
        arrivalAirport: {
          '@type': 'Airport',
          ...(arrIata ? { iataCode: arrIata } : {}),
          ...(arrName ? { name: arrName } : {}),
        },
        departureTime,
        ...(arrivalTime ? { arrivalTime } : {}),
      },
    },
  ];
}

/** Extract Chinese hotel booking confirmations (携程/飞猪/美团/华住/酒店集团确认单). */
export function extractCnHotels(text: string): KiReservation[] {
  const hotelNameMatch = /(?:酒店名称|入住酒店|预订酒店|民宿名称)\s*[:：]\s*([^\n]{2,60})/.exec(text);
  if (!hotelNameMatch) return [];

  const hotelName = hotelNameMatch[1].trim();
  const checkInRaw = /(?:入住日期|入住时间|Check-?in)\s*[:：]\s*([^\n]{6,30})/i.exec(text)?.[1];
  const checkOutRaw = /(?:离店日期|退房日期|离店时间|Check-?out)\s*[:：]\s*([^\n]{6,30})/i.exec(text)?.[1];

  let checkIn = checkInRaw ? parseDateIso(checkInRaw) : null;
  let checkOut = checkOutRaw ? parseDateIso(checkOutRaw) : null;

  if (!checkIn || !checkOut) {
    const range =
      /(\d{4}[-年/.]\d{1,2}[-月/.]\d{1,2}日?)\s*(?:至|到|-|—|~)\s*(\d{4}[-年/.]\d{1,2}[-月/.]\d{1,2}日?)/.exec(text);
    if (range) {
      checkIn = checkIn ?? parseDateIso(range[1]);
      checkOut = checkOut ?? parseDateIso(range[2]);
    }
  }
  if (!checkIn) return [];

  const address = /(?:酒店地址|民宿地址|地址)\s*[:：]\s*([^\n]{4,100})/.exec(text)?.[1]?.trim();
  const phone = /(?:酒店电话|联系电话|前台电话|电话)\s*[:：]\s*([+\d()\s-]{7,24})/.exec(text)?.[1]?.trim();
  const orderMatch = /(?:确认号|订单号|预订号)\s*[:：]\s*([A-Z0-9-]{5,24})/i.exec(text);
  const price = parsePrice(text);
  const cancelled = /订单已取消|已取消预订/.test(text);

  return [
    {
      '@type': 'LodgingReservation',
      ...(orderMatch ? { reservationNumber: orderMatch[1] } : {}),
      checkinTime: checkIn,
      ...(checkOut ? { checkoutTime: checkOut } : {}),
      ...(price ? price : {}),
      ...(cancelled ? { reservationStatus: 'ReservationCancelled' } : { reservationStatus: 'ReservationConfirmed' }),
      reservationFor: {
        '@type': 'LodgingBusiness',
        name: hotelName,
        ...(address ? { address } : {}),
        ...(phone ? { telephone: phone } : {}),
      },
    },
  ];
}

/** Run all high-precision Chinese travel text rules and combine unique matches. */
export function extractCnTravelFromText(text: string): KiReservation[] {
  return [...extract12306Trains(text), ...extractCnFlights(text), ...extractCnHotels(text)];
}
