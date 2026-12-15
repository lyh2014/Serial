/**
 * Terminal escape sequences in received text. Firmware loggers (Zephyr, newlib printf
 * with color, Linux consoles) mark lines with "ESC[1;31m" for a bold red error, for
 * example. These helpers turn such a line into plain text plus styled spans, so the
 * terminal can show the colors the device asked for.
 */

/** How a piece of text should be drawn. An absent property means "as the line is drawn". */
export interface TextStyle {
  color?: string;
  bold?: boolean;
  dim?: boolean;
  italic?: boolean;
  underline?: boolean;
}

/** One run of text drawn the same way. */
export interface TextSpan {
  text: string;
  style?: TextStyle;
}

/** A search hit inside one entry, with its position in the overall match list. */
export interface LineMatch {
  start: number;
  end: number;
  index: number;
}

/** The smallest pieces a line is cut into by style changes and search hits. */
export interface TextPiece {
  text: string;
  style?: TextStyle;
  /** Index of the search hit covering this piece, or null when it is not a hit. */
  match: number | null;
}

// The usual 16 terminal colors, chosen to stay readable on the app's dark background.
const NORMAL = ['#8B949E', '#FF7B72', '#7EE787', '#E3B341', '#79C0FF', '#D2A8FF', '#56D4DD', '#E6EDF5'];
const BRIGHT = ['#8B949E', '#FFA198', '#AFF5B4', '#F2CC60', '#A5D6FF', '#DDB0FF', '#7CE8F5', '#FFFFFF'];

const rgb = (r: number, g: number, b: number) => `rgb(${r}, ${g}, ${b})`;

/** Color n of the 256-color palette. */
function color256(n: number): string {
  const i = Math.max(0, Math.min(255, Math.round(n)));
  if (i < 16) return (i < 8 ? NORMAL : BRIGHT)[i % 8];
  if (i < 232) {
    const steps = [0, 95, 135, 175, 215, 255];
    return rgb(steps[Math.floor((i - 16) / 36)], steps[Math.floor(((i - 16) % 36) / 6)], steps[(i - 16) % 6]);
  }
  const gray = 8 + (i - 232) * 10;
  return rgb(gray, gray, gray);
}

function isBackground(code: number): boolean {
  return (code >= 40 && code <= 47) || (code >= 100 && code <= 107);
}

/** Applies one "ESC[...m" sequence to a style. Returns undefined for "draw as usual". */
function applySgr(style: TextStyle | undefined, params: string): TextStyle | undefined {
  const codes = params.length === 0 ? [0] : params.split(/[;:]/).map((part) => (part === '' ? 0 : Number(part)));
  let next: TextStyle = style ? { ...style } : {};

  for (let i = 0; i < codes.length; i++) {
    const code = codes[i];
    if (!Number.isFinite(code)) continue;
    if (code === 0) {
      next = {};
    } else if (code === 1) {
      next.bold = true;
    } else if (code === 2) {
      next.dim = true;
    } else if (code === 3) {
      next.italic = true;
    } else if (code === 4) {
      next.underline = true;
    } else if (code === 22) {
      delete next.bold;
      delete next.dim;
    } else if (code === 23) {
      delete next.italic;
    } else if (code === 24) {
      delete next.underline;
    } else if (code === 39) {
      delete next.color;
    } else if (code >= 30 && code <= 37) {
      next.color = NORMAL[code - 30];
    } else if (code >= 90 && code <= 97) {
      next.color = BRIGHT[code - 90];
    } else if (code === 38 || code === 48) {
      // Extended color: 38;5;n or 38;2;r;g;b. Only text colors are drawn.
      if (codes[i + 1] === 5) {
        if (code === 38) next.color = color256(codes[i + 2]);
        i += 2;
      } else if (codes[i + 1] === 2) {
        if (code === 38) next.color = rgb(codes[i + 2], codes[i + 3], codes[i + 4]);
        i += 4;
      }
    } else if (!isBackground(code)) {
      // Anything else (blink, frame, reverse...) has no effect here.
    }
  }
  return Object.keys(next).length > 0 ? next : undefined;
}

// Escape sequences and control characters, in the order they must be tried.
const TOKEN = /\x1b\[([0-9;:]*)m|\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)?|\x1b[^[\]]|\x1b\[?[0-9;:]*$|[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g;

/**
 * Splits text that may contain terminal escape sequences into styled spans. Color and
 * emphasis codes become styles; every other escape sequence and control character is
 * dropped. Tab and line breaks are kept.
 */
export function parseAnsiText(text: string): TextSpan[] {
  const spans: TextSpan[] = [];
  let style: TextStyle | undefined;
  let cursor = 0;

  TOKEN.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = TOKEN.exec(text)) !== null) {
    if (match.index > cursor) {
      spans.push({ text: text.slice(cursor, match.index), style });
    }
    cursor = match.index + match[0].length;
    if (match[1] !== undefined) {
      style = applySgr(style, match[1]);
    }
  }
  if (cursor < text.length) {
    spans.push({ text: text.slice(cursor), style });
  }
  return spans;
}

/** True when at least one span asks for a color or emphasis. */
export function hasStyling(spans: TextSpan[]): boolean {
  return spans.some((span) => span.style !== undefined);
}

/** Cuts styled spans further at search hits, so each piece can be drawn on its own. */
export function layoutLine(spans: TextSpan[], matches: LineMatch[] = []): TextPiece[] {
  const pieces: TextPiece[] = [];
  let offset = 0;

  for (const span of spans) {
    const spanStart = offset;
    const spanEnd = offset + span.text.length;
    const cuts = new Set<number>([spanStart, spanEnd]);
    const hits: LineMatch[] = [];

    for (const hit of matches) {
      if (hit.end <= spanStart) continue;
      if (hit.start >= spanEnd) break;
      hits.push(hit);
      if (hit.start > spanStart) cuts.add(hit.start);
      if (hit.end < spanEnd) cuts.add(hit.end);
    }

    const points = Array.from(cuts).sort((a, b) => a - b);
    for (let i = 0; i < points.length - 1; i++) {
      const start = points[i];
      const end = points[i + 1];
      const hit = hits.find((h) => h.start <= start && h.end >= end);
      pieces.push({
        text: span.text.slice(start - spanStart, end - spanStart),
        style: span.style,
        match: hit ? hit.index : null,
      });
    }
    offset = spanEnd;
  }
  return pieces;
}
