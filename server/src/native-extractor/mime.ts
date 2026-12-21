/**
 * Self-contained MIME / `.eml` reader for the native booking extractor.
 *
 * Extracts decoded HTML parts, plain-text parts, subject/date headers, and
 * booking-relevant attachments (`.pkpass`, `.ics`, `.pdf`, `.html`) so the
 * extractor can process both email bodies and embedded tickets in one pass.
 */

const MAX_MIME_DEPTH = 10;
const MAX_ATTACHMENTS = 12;
const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;

const MAIL_ENVELOPE_HEADERS = [
  'from',
  'to',
  'subject',
  'date',
  'message-id',
  'received',
  'mime-version',
  'return-path',
  'delivered-to',
];

interface ExtractedAttachment {
  fileName: string;
  mimeType: string;
  data: Buffer;
}

export interface ParsedMimeEmail {
  subject: string;
  date: string | null;
  htmlParts: string[];
  textParts: string[];
  attachments: ExtractedAttachment[];
}

interface ContentTypeInfo {
  type: string;
  params: Record<string, string>;
}

interface RawPart {
  headers: Map<string, string>;
  body: string;
}

export function parseMimeEmail(buffer: Buffer): ParsedMimeEmail | null {
  const raw = buffer.toString('latin1').replace(/^\u00ef\u00bb\u00bf/, '');
  const root = splitPart(raw);
  if (!/^[!-9;-~]+:/.test(raw) || !MAIL_ENVELOPE_HEADERS.some((h) => root.headers.has(h))) {
    return null;
  }

  const out: ParsedMimeEmail = {
    subject: decodeEncodedWords(root.headers.get('subject') ?? ''),
    date: root.headers.get('date') ?? null,
    htmlParts: [],
    textParts: [],
    attachments: [],
  };

  walkPart(root, out, 0);
  return out;
}

function splitPart(raw: string): RawPart {
  const sep = /\r?\n\r?\n/.exec(raw);
  const headerBlock = sep ? raw.slice(0, sep.index) : raw;
  const body = sep ? raw.slice(sep.index + sep[0].length) : '';
  return { headers: parseHeaders(headerBlock), body };
}

function parseHeaders(block: string): Map<string, string> {
  const headers = new Map<string, string>();
  let current = '';
  const flush = () => {
    const idx = current.indexOf(':');
    if (idx > 0) {
      const name = current.slice(0, idx).trim().toLowerCase();
      if (!headers.has(name)) headers.set(name, current.slice(idx + 1).trim());
    }
    current = '';
  };
  for (const line of block.split(/\r?\n/)) {
    if (/^[ \t]/.test(line) && current) {
      current += ' ' + line.trim();
    } else {
      flush();
      current = line;
    }
  }
  flush();
  return headers;
}

function parseContentType(headerValue: string | undefined): ContentTypeInfo {
  const params: Record<string, string> = {};
  if (!headerValue) return { type: '', params };
  const semi = headerValue.indexOf(';');
  const type = (semi < 0 ? headerValue : headerValue.slice(0, semi)).trim().toLowerCase();
  const re = /;\s*([\w*-]+)\s*=\s*(?:"([^"]*)"|([^;]*))/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(headerValue)) !== null) {
    params[match[1].toLowerCase()] = (match[2] ?? match[3] ?? '').trim();
  }
  return { type, params };
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function splitMultipart(body: string, boundary: string): string[] {
  const re = new RegExp(`(?:\\r?\\n|^)--${escapeRegExp(boundary)}(--)?[ \\t]*(?=\\r?\\n|$)`, 'g');
  const parts: string[] = [];
  let start = -1;
  let match: RegExpExecArray | null;
  while ((match = re.exec(body)) !== null) {
    if (start >= 0) parts.push(body.slice(start, match.index).replace(/^\r?\n/, ''));
    if (match[1]) break;
    start = re.lastIndex;
  }
  return parts;
}

function decodeBase64(payload: string): Buffer {
  return Buffer.from(payload.replace(/[^A-Za-z0-9+/=]/g, ''), 'base64');
}

function decodeQuotedPrintable(payload: string): Buffer {
  const joined = payload.replace(/=\r?\n/g, '');
  const out = Buffer.allocUnsafe(joined.length);
  let len = 0;
  for (let i = 0; i < joined.length; i++) {
    const hex = joined[i] === '=' ? joined.slice(i + 1, i + 3) : '';
    if (/^[0-9a-fA-F]{2}$/.test(hex)) {
      out[len++] = Number.parseInt(hex, 16);
      i += 2;
    } else {
      out[len++] = (joined.codePointAt(i) ?? 0) & 0xff;
    }
  }
  return out.subarray(0, len);
}

function decodeBodyBytes(part: RawPart): Buffer {
  const cte = (part.headers.get('content-transfer-encoding') ?? '').trim().toLowerCase();
  if (cte === 'base64') return decodeBase64(part.body);
  if (cte === 'quoted-printable') return decodeQuotedPrintable(part.body);
  return Buffer.from(part.body, 'latin1');
}

function decodeCharset(bytes: Buffer, charset: string | undefined): string {
  const label = (charset ?? '')
    .trim()
    .toLowerCase()
    .replace(/^["']|["']$/g, '');
  if (!label || label === 'utf-8' || label === 'utf8' || label === 'us-ascii' || label === 'ascii') {
    return bytes.toString('utf8');
  }
  try {
    return new TextDecoder(label).decode(bytes);
  } catch {
    return bytes.toString('utf8');
  }
}

function decodeEncodedWords(value: string): string {
  return value
    .replace(/=\?([^?]+)\?([BbQq])\?([^?]*)\?=/g, (whole, charset: string, enc: string, payload: string) => {
      const bytes =
        enc.toUpperCase() === 'B' ? decodeBase64(payload) : decodeQuotedPrintable(payload.replaceAll('_', ' '));
      return decodeCharset(bytes, charset) || whole;
    })
    .replace(/\s+/g, ' ')
    .trim();
}

function partFileName(headers: Map<string, string>, ct: ContentTypeInfo): string {
  const disp = parseContentType(headers.get('content-disposition'));
  const raw = disp.params.filename ?? ct.params.name ?? '';
  const decoded = decodeEncodedWords(raw);
  return (decoded.split(/[\\/]/).pop() ?? '').trim();
}

const EXTRACTABLE_MIME = new Set([
  'application/pdf',
  'application/vnd.apple.pkpass',
  'text/calendar',
  'application/ics',
]);

const EXTRACTABLE_EXT = new Set(['.pdf', '.pkpass', '.ics', '.html', '.htm']);

function shouldKeepAttachment(ct: ContentTypeInfo, fileName: string, isDispAttachment: boolean): boolean {
  if (EXTRACTABLE_MIME.has(ct.type)) return true;
  const dot = fileName.lastIndexOf('.');
  const ext = dot >= 0 ? fileName.slice(dot).toLowerCase() : '';
  if (EXTRACTABLE_EXT.has(ext)) return isDispAttachment || ext !== '.html';
  return false;
}

function walkPart(part: RawPart, out: ParsedMimeEmail, depth: number): void {
  if (depth > MAX_MIME_DEPTH) return;
  const ct = parseContentType(part.headers.get('content-type'));
  const type = ct.type || 'text/plain';

  if (type.startsWith('multipart/')) {
    const boundary = ct.params.boundary;
    if (!boundary) return;
    for (const chunk of splitMultipart(part.body, boundary)) {
      walkPart(splitPart(chunk), out, depth + 1);
    }
    return;
  }

  if (type === 'message/rfc822') {
    walkPart(splitPart(decodeBodyBytes(part).toString('latin1')), out, depth + 1);
    return;
  }

  const disp = parseContentType(part.headers.get('content-disposition'));
  const isDispAttachment = disp.type === 'attachment';
  const fileName = partFileName(part.headers, ct);

  if (shouldKeepAttachment(ct, fileName, isDispAttachment)) {
    if (out.attachments.length < MAX_ATTACHMENTS && part.body.length <= MAX_ATTACHMENT_BYTES * 2) {
      const data = decodeBodyBytes(part);
      if (data.length > 0 && data.length <= MAX_ATTACHMENT_BYTES) {
        const fallbackExt =
          type === 'application/pdf'
            ? '.pdf'
            : type === 'application/vnd.apple.pkpass'
              ? '.pkpass'
              : type === 'text/calendar' || type === 'application/ics'
                ? '.ics'
                : '.bin';
        out.attachments.push({
          fileName: fileName || `attachment-${out.attachments.length + 1}${fallbackExt}`,
          mimeType: type,
          data,
        });
      }
    }
    return;
  }

  if (isDispAttachment) return;

  if (type === 'text/html') {
    out.htmlParts.push(decodeCharset(decodeBodyBytes(part), ct.params.charset).replace(/\r\n?/g, '\n'));
  } else if (type === 'text/plain') {
    out.textParts.push(decodeCharset(decodeBodyBytes(part), ct.params.charset).replace(/\r\n?/g, '\n'));
  }
}
