/**
 * MIME / `.eml` walker for the native booking extractor.
 *
 * Reuses the low-level RFC 5322 / MIME decoders from `nest/llm-parse/mime-email`
 * (zero duplicated MIME decoding logic) while collecting both HTML/text body
 * parts and booking-relevant attachments (`.pkpass`, `.ics`, `.pdf`, `.html`).
 */
import {
  decodeEncodedWords,
  decodePartText,
  decodeToBuffer,
  isAttachment,
  looksLikeMail,
  MAX_DEPTH,
  parseContentType,
  splitMessage,
  splitParts,
  type ContentType,
  type Headers,
  type MessagePart,
} from '../nest/llm-parse/mime-email';

const MAX_ATTACHMENTS = 12;
const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;

const EXTRACTABLE_MIME = new Set([
  'application/pdf',
  'application/vnd.apple.pkpass',
  'text/calendar',
  'application/ics',
]);

const EXTRACTABLE_EXT = new Set(['.pdf', '.pkpass', '.ics', '.html', '.htm']);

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

export function parseMimeEmail(buffer: Buffer): ParsedMimeEmail | null {
  const raw = buffer.toString('latin1').replace(/^\u00ef\u00bb\u00bf/, '');
  const root = splitMessage(raw);
  if (!looksLikeMail(raw, root.headers)) return null;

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

function partFileName(headers: Headers, ct: ContentType): string {
  const disp = parseContentType(headers.get('content-disposition'));
  const raw = disp.params.filename ?? ct.params.name ?? '';
  const decoded = decodeEncodedWords(raw);
  return (decoded.split(/[\\/]/).pop() ?? '').trim();
}

function shouldKeepAttachment(ct: ContentType, fileName: string, isDispAttachment: boolean): boolean {
  if (EXTRACTABLE_MIME.has(ct.type)) return true;
  const dot = fileName.lastIndexOf('.');
  const ext = dot >= 0 ? fileName.slice(dot).toLowerCase() : '';
  if (EXTRACTABLE_EXT.has(ext)) return isDispAttachment || ext !== '.html';
  return false;
}

function walkPart(part: MessagePart, out: ParsedMimeEmail, depth: number): void {
  if (depth > MAX_DEPTH) return;
  const ct = parseContentType(part.headers.get('content-type'));
  const type = ct.type || 'text/plain';

  if (type.startsWith('multipart/')) {
    const boundary = ct.params.boundary;
    if (!boundary) return;
    for (const chunk of splitParts(part.body, boundary)) {
      walkPart(splitMessage(chunk), out, depth + 1);
    }
    return;
  }

  if (type === 'message/rfc822') {
    walkPart(splitMessage(decodeToBuffer(part).toString('latin1')), out, depth + 1);
    return;
  }

  const isDispAttachment = isAttachment(part.headers);
  const fileName = partFileName(part.headers, ct);

  if (shouldKeepAttachment(ct, fileName, isDispAttachment)) {
    if (out.attachments.length < MAX_ATTACHMENTS && part.body.length <= MAX_ATTACHMENT_BYTES * 2) {
      const data = decodeToBuffer(part);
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
    out.htmlParts.push(decodePartText(part, ct));
  } else if (type === 'text/plain') {
    out.textParts.push(decodePartText(part, ct));
  }
}
