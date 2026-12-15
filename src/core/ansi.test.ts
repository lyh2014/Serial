import test from 'node:test';
import assert from 'node:assert/strict';
import { hasStyling, layoutLine, parseAnsiText } from './ansi';

const plain = (spans: { text: string }[]) => spans.map((s) => s.text).join('');

test('plain text is one unstyled span', () => {
  const spans = parseAnsiText('[inf] app: pkt_gap=0\r\n\t中文');
  assert.deepEqual(spans, [{ text: '[inf] app: pkt_gap=0\r\n\t中文', style: undefined }]);
  assert.equal(hasStyling(spans), false);
});

test('a log line that ends with a color reset loses the codes and keeps its text', () => {
  const spans = parseAnsiText('[00:00:01.234] <inf> app: pkt_gap=0\x1b[0m\n');
  assert.equal(plain(spans), '[00:00:01.234] <inf> app: pkt_gap=0\n');
  assert.equal(hasStyling(spans), false);
});

test('a bold red error line becomes bold and red, and the reset ends it', () => {
  const spans = parseAnsiText('\x1b[1;31m<err> timeout\x1b[0m ok\n');
  assert.equal(plain(spans), '<err> timeout ok\n');
  assert.deepEqual(spans.map((s) => s.style), [{ color: '#FF7B72', bold: true }, undefined]);
});

test('colors outside the 16 basics: bright, 256-color and truecolor', () => {
  assert.equal(parseAnsiText('\x1b[93mwarn')[0].style?.color, '#F2CC60');
  assert.equal(parseAnsiText('\x1b[38;5;196mx')[0].style?.color, 'rgb(255, 0, 0)');
  assert.equal(parseAnsiText('\x1b[38;5;244mx')[0].style?.color, 'rgb(128, 128, 128)');
  assert.equal(parseAnsiText('\x1b[38;2;12;34;56mx')[0].style?.color, 'rgb(12, 34, 56)');
  assert.equal(parseAnsiText('\x1b[38:2:12:34:56mx')[0].style?.color, 'rgb(12, 34, 56)');
});

test('emphasis, its cancellation, and returning to the default color', () => {
  assert.deepEqual(parseAnsiText('\x1b[3;4mx')[0].style, { italic: true, underline: true });
  assert.deepEqual(parseAnsiText('\x1b[1;2mx')[0].style, { bold: true, dim: true });
  assert.equal(parseAnsiText('\x1b[1;2;22;3;23;24mx')[0].style, undefined);
  assert.equal(parseAnsiText('\x1b[31m\x1b[39mx')[0].style, undefined);
});

test('background colors and unknown codes are ignored without losing the text color', () => {
  assert.deepEqual(parseAnsiText('\x1b[41;5;31;7mx')[0].style, { color: '#FF7B72' });
  assert.deepEqual(parseAnsiText('\x1b[48;5;196;32mx')[0].style, { color: '#7EE787' });
});

test('cursor codes, window titles and stray control characters are dropped', () => {
  const spans = parseAnsiText('a\x1b[2Kb\x1b]0;title\x07c\x00d\x1b[3Ae\x1bMf\x7fg');
  assert.equal(plain(spans), 'abcdefg');
});

test('a color code cut off at the end does not lose text', () => {
  const spans = parseAnsiText('ready \x1b[');
  assert.deepEqual(spans, [{ text: 'ready ', style: undefined }]);
});

test('layoutLine leaves an unstyled line whole', () => {
  assert.deepEqual(layoutLine([{ text: 'hello world' }]), [{ text: 'hello world', style: undefined, match: null }]);
});

test('layoutLine cuts at style changes and around search hits', () => {
  const spans = parseAnsiText('say \x1b[31mred\x1b[0m and red');
  const pieces = layoutLine(spans, [
    { start: 4, end: 7, index: 0 },
    { start: 12, end: 15, index: 1 },
  ]);
  assert.deepEqual(
    pieces.map((p) => `${p.match ?? '-'}:${p.text}${p.style ? '*' : ''}`),
    ['-:say ', '0:red*', '-: and ', '1:red']
  );
});

test('layoutLine splits a search hit that crosses style changes', () => {
  const pieces = layoutLine([{ text: 'ab' }, { text: 'cd', style: { bold: true } }, { text: 'ef' }], [
    { start: 1, end: 5, index: 0 },
  ]);
  assert.deepEqual(
    pieces.map((p) => `${p.text}${p.style ? '*' : ''}`),
    ['a', 'b', 'cd*', 'e', 'f']
  );
  assert.deepEqual(
    pieces.map((p) => p.match),
    [null, 0, 0, 0, null]
  );
});

test('layoutLine keeps every character, in order', () => {
  const spans = parseAnsiText('\x1b[1;31merror:\x1b[0m code 12\x1b[33m!\x1b[0m');
  const pieces = layoutLine(spans, [{ start: 3, end: 8, index: 0 }, { start: 14, end: 16, index: 1 }]);
  assert.equal(pieces.map((p) => p.text).join(''), 'error: code 12!');
  assert.equal(plain(spans), 'error: code 12!');
});
