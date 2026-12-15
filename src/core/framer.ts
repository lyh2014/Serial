import { ProtocolParserId } from '../types/serial';
import {
  decodeBinaryTelemetryFrame,
  decodeJustFloatStream,
  decodeModbusRtuFrame,
  DecodedProtocolResult,
} from './protocols';

/**
 * One thing the terminal shows as a line: a text line, a decoded binary frame, or an
 * undecodable binary chunk.
 */
export type RxUnit =
  | { kind: 'text'; bytes: Uint8Array }
  | { kind: 'binary'; bytes: Uint8Array; decoded: DecodedProtocolResult }
  | { kind: 'raw'; bytes: Uint8Array };

/** Longest frame the binary decoders accept: 4 header + 64 payload + 1 checksum. */
const MAX_BINARY_FRAME = 69;
/** A partial frame held longer than this is emitted as-is so a broken stream cannot stall. */
const MAX_PENDING = 8192;

const EMPTY = new Uint8Array(0);

/**
 * True when the bytes are text. Tab, CR and LF belong to text, and so do terminal escape
 * sequences such as ESC[0m: log lines from embedded firmware use them for colors. What is
 * left must be nearly free of other control bytes; a few stray ones are tolerated.
 */
export function isTextLike(bytes: Uint8Array): boolean {
  let control = 0;
  let plain = 0;
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i];
    if (b === 0x1b) {
      if (bytes[i + 1] === 0x5b) {
        // ESC [ ... runs up to a final byte in 0x40-0x7e.
        let end = i + 2;
        while (end < bytes.length && bytes[end] < 0x40) end++;
        if (end < bytes.length) {
          i = end;
          continue;
        }
        // The sequence is cut off at the end of the buffer.
        control += 1;
        break;
      }
      if (i + 1 < bytes.length && bytes[i + 1] !== 0x1b) {
        i += 1; // a two-byte escape such as ESC M
        continue;
      }
      control += 1;
      continue;
    }
    plain += 1;
    if ((b < 0x20 && b !== 0x09 && b !== 0x0a && b !== 0x0d) || b === 0x7f) control += 1;
  }
  return control * 10 <= plain;
}

function concat(a: Uint8Array, b: Uint8Array): Uint8Array {
  if (a.length === 0) return b;
  if (b.length === 0) return a;
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}

/** Splits after every LF. A trailing segment without LF is returned as the remainder. */
export function splitTextLines(buffer: Uint8Array): { lines: Uint8Array[]; remainder: Uint8Array } {
  const lines: Uint8Array[] = [];
  let start = 0;
  for (let i = 0; i < buffer.length; i++) {
    if (buffer[i] === 0x0a) {
      lines.push(buffer.slice(start, i + 1));
      start = i + 1;
    }
  }
  return { lines, remainder: buffer.slice(start) };
}

/**
 * Turns a stream of reads into display units. Real serial data arrives in arbitrary
 * chunks: a line may be split across two reads, or several frames may share one. Feed it
 * each read (or each idle-gap-delimited group of reads) and it returns what to display.
 * Whatever is incomplete is kept for the next push; the caller releases it with flush()
 * after a short wait, so a line that never completes is still shown.
 */
export class RxFrameAssembler {
  private pending: Uint8Array = EMPTY;

  constructor(private protocolId: ProtocolParserId) {}

  get hasPending(): boolean {
    return this.pending.length > 0;
  }

  setProtocol(protocolId: ProtocolParserId): void {
    this.protocolId = protocolId;
    this.clear();
  }

  /** Drops any partial line or frame that is still waiting. */
  clear(): void {
    this.pending = EMPTY;
  }

  /** Feeds one chunk and returns what can be displayed now. */
  push(chunk: Uint8Array): RxUnit[] {
    let buffer = concat(this.pending, chunk);
    this.pending = EMPTY;
    if (buffer.length === 0) return [];

    const protocol = this.protocolId;
    const tryJustFloat = protocol === 'justfloat' || protocol === 'auto';
    const tryAa55 = protocol === 'binary-aa55' || protocol === 'auto';

    if (protocol === 'modbus-rtu') {
      const decoded = decodeModbusRtuFrame(buffer);
      return [decoded ? { kind: 'binary' as const, bytes: buffer, decoded } : { kind: 'raw' as const, bytes: buffer }];
    }

    if (tryJustFloat) {
      const { frames, remainder } = decodeJustFloatStream(buffer);
      if (frames.length > 0) {
        this.pending = remainder;
        return frames.map(toBinaryUnit);
      }
    }
    if (tryAa55) {
      const { frames, remainder } = decodeBinaryTelemetryFrame(buffer);
      if (frames.length > 0) {
        this.pending = remainder;
        return frames.map(toBinaryUnit);
      }
    }

    if (isTextLike(buffer)) {
      const { lines, remainder } = splitTextLines(buffer);
      return [...lines.map((bytes) => ({ kind: 'text' as const, bytes })), ...this.hold(remainder)];
    }

    if (protocol === 'justfloat' || protocol === 'binary-aa55') {
      // A binary stream: an incomplete frame waits for the rest.
      return this.hold(buffer);
    }

    if (protocol !== 'auto') return [{ kind: 'raw', bytes: buffer }];

    // Unknown binary data: the end of the buffer may be the start of a frame, so it waits.
    // Bytes further back cannot belong to a frame and are shown right away.
    const cut = Math.max(0, buffer.length - MAX_BINARY_FRAME);
    const released: RxUnit[] = cut > 0 ? [{ kind: 'raw', bytes: buffer.subarray(0, cut) }] : [];
    return [...released, ...this.hold(buffer.slice(cut))];
  }

  /** Emits whatever is still waiting: a line or frame that did not complete in time. */
  flush(): RxUnit[] {
    const buffer = this.pending;
    this.pending = EMPTY;
    if (buffer.length === 0) return [];
    return [{ kind: isTextLike(buffer) ? 'text' : 'raw', bytes: buffer }];
  }

  /** Keeps bytes for the next push, unless they have grown so large that no frame can complete. */
  private hold(bytes: Uint8Array): RxUnit[] {
    if (bytes.length === 0) return [];
    if (bytes.length <= MAX_PENDING) {
      this.pending = bytes;
      return [];
    }
    return [{ kind: 'raw', bytes }];
  }
}

function toBinaryUnit(decoded: DecodedProtocolResult): RxUnit {
  return { kind: 'binary', bytes: decoded.rawBytes ?? new Uint8Array(0), decoded };
}
