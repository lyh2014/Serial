import test from 'node:test';
import assert from 'node:assert/strict';
import { isTextLike, RxFrameAssembler, splitTextLines } from './framer';
import { computeAdd8, computeCrc16Modbus } from './protocols';

const enc = (s: string) => new TextEncoder().encode(s);

function justFloatFrame(...values: number[]): Uint8Array {
  const buf = new Uint8Array(values.length * 4 + 4);
  const view = new DataView(buf.buffer);
  values.forEach((v, i) => view.setFloat32(i * 4, v));
  buf.set([0x00, 0x00, 0x80, 0x7f], values.length * 4);
  return buf;
}

function aa55Frame(payload: number[]): Uint8Array {
  const frame = new Uint8Array([0xaa, 0x55, 0x01, payload.length, ...payload, 0]);
  frame[frame.length - 1] = computeAdd8(frame.subarray(0, frame.length - 1));
  return frame;
}

test('isTextLike accepts tab/CR/LF, printable and UTF-8 bytes, rejects control bytes', () => {
  assert.equal(isTextLike(enc('temp=25.4\r\n\t')), true);
  assert.equal(isTextLike(enc('温度=25')), true);
  assert.equal(isTextLike(new Uint8Array([0x00])), false);
  assert.equal(isTextLike(new Uint8Array([0x1b, 0x5b])), false);
});

test('isTextLike accepts log lines that carry color codes', () => {
  // "[00:00:01.234] <inf> app: pkt_gap=0" + ESC[0m + LF, as a Zephyr logger sends it.
  const line = new Uint8Array([...enc('[00:00:01.234] <inf> app: pkt_gap=0'), 0x1b, 0x5b, 0x30, 0x6d, 0x0a]);
  assert.equal(isTextLike(line), true);
  assert.equal(isTextLike(new Uint8Array([...enc('\x1b[31mERROR\x1b[0m boot failed')])), true);
  // The escape sequence is cut at the end of the read.
  assert.equal(isTextLike(new Uint8Array([...enc('[inf] ready '), 0x1b, 0x5b])), true);
});

test('isTextLike still rejects binary data', () => {
  assert.equal(isTextLike(justFloatFrame(1.5, -2.25)), false);
  assert.equal(isTextLike(new Uint8Array([0x01, 0x03, 0x02, 0x00, 0x7b, 0x38, 0xd9])), false);
  assert.equal(isTextLike(new Uint8Array(64).fill(0x1b)), false);
});

test('a colored log line is shown as text, without the color codes', () => {
  const line = new Uint8Array([...enc('[00:00:01.234] <inf> app: pkt_gap=0'), 0x1b, 0x5b, 0x30, 0x6d, 0x0a]);
  const units = new RxFrameAssembler('auto').push(line);
  assert.equal(units.length, 1);
  assert.equal(units[0].kind, 'text');
  assert.deepEqual(units[0].bytes, line);
});

test('splitTextLines cuts after each LF and returns an unterminated tail as remainder', () => {
  const { lines, remainder } = splitTextLines(enc('a\r\nb\nc'));
  assert.deepEqual(lines.map((l) => new TextDecoder().decode(l)), ['a\r\n', 'b\n']);
  assert.equal(new TextDecoder().decode(remainder), 'c');
});

test('a line split by a read boundary is shown once, complete', () => {
  const fx = new RxFrameAssembler('auto');
  assert.deepEqual(fx.push(enc('[inf] temp=25.')), []);
  const units = fx.push(enc('4, hum=60\n'));
  assert.equal(units.length, 1);
  assert.equal(units[0].kind, 'text');
  assert.equal(new TextDecoder().decode(units[0].bytes), '[inf] temp=25.4, hum=60\n');
  assert.equal(fx.hasPending, false);
});

test('a line split across an idle gap is still shown as one line', () => {
  const fx = new RxFrameAssembler('auto');
  assert.deepEqual(fx.push(enc('[inf] temp=25.')), []);
  const units = fx.push(enc('4\n'));
  assert.equal(units.length, 1);
  assert.equal(new TextDecoder().decode(units[0].bytes), '[inf] temp=25.4\n');
});

test('several lines in one read become several units', () => {
  const units = new RxFrameAssembler('keyvalue').push(enc('a=1\nb=2\nc=3\n'));
  assert.equal(units.length, 3);
});

test('an unterminated line is released by flush', () => {
  const fx = new RxFrameAssembler('auto');
  assert.deepEqual(fx.push(enc('hello')), []);
  const units = fx.flush();
  assert.equal(units.length, 1);
  assert.equal(new TextDecoder().decode(units[0].bytes), 'hello');
});

test('a JustFloat frame split across reads is decoded once with its own bytes', () => {
  const frame = justFloatFrame(1.5, -2.25);
  const fx = new RxFrameAssembler('justfloat');
  assert.deepEqual(fx.push(frame.subarray(0, 9)), []);
  const units = fx.push(frame.subarray(9));
  assert.equal(units.length, 1);
  assert.equal(units[0].kind, 'binary');
  assert.deepEqual(units[0].bytes, frame);
});

test('a text line is shown as text even while a binary protocol is selected', () => {
  const units = new RxFrameAssembler('justfloat').push(enc('boot ok\n'));
  assert.equal(units.length, 1);
  assert.equal(units[0].kind, 'text');
  assert.equal(new TextDecoder().decode(units[0].bytes), 'boot ok\n');
});

test('an incomplete frame waits for its rest even across an idle gap', () => {
  const frame = justFloatFrame(1.5, -2.25);
  const fx = new RxFrameAssembler('justfloat');
  assert.deepEqual(fx.push(frame.subarray(0, 9)), []);
  const units = fx.push(frame.subarray(9));
  assert.equal(units.length, 1);
  assert.equal(units[0].kind, 'binary');
  assert.deepEqual(units[0].bytes, frame);
});

test('two JustFloat frames in one read produce two units and the tail is kept', () => {
  const buf = new Uint8Array([...justFloatFrame(1), ...justFloatFrame(2), 0x11, 0x22]);
  const units = new RxFrameAssembler('auto').push(buf);
  assert.equal(units.length, 2);
  assert.deepEqual(units[1].bytes, justFloatFrame(2));
});

test('AA55 frames are split into units and a frame cut by a read waits for its rest', () => {
  const frame = aa55Frame([0x01, 0x02, 0x03, 0x04]);
  const fx = new RxFrameAssembler('auto');
  assert.deepEqual(fx.push(frame.subarray(0, 6)), []);
  const units = fx.push(frame.subarray(6));
  assert.equal(units.length, 1);
  assert.deepEqual(units[0].bytes, frame);

  // Cut at an idle gap: the partial frame is not shown as noise, it also waits.
  const atGap = new RxFrameAssembler('auto');
  assert.deepEqual(atGap.push(frame.subarray(0, 6)), []);
  assert.equal(atGap.push(frame.subarray(6))[0].kind, 'binary');
});

test('Modbus mode keeps each idle-gap chunk whole', () => {
  const frame = new Uint8Array([0x01, 0x03, 0x02, 0x00, 0x7b, 0, 0]);
  const crc = computeCrc16Modbus(frame.subarray(0, 5));
  frame[5] = crc & 0xff;
  frame[6] = crc >> 8;
  const units = new RxFrameAssembler('modbus-rtu').push(frame);
  assert.equal(units.length, 1);
  assert.equal(units[0].kind, 'binary');
  assert.equal(units[0].decoded.valid, true);
});

test('binary data that matches no protocol is shown as raw bytes once it cannot become a frame', () => {
  const buf = new Uint8Array([0xff, 0x00, 0x13, 0x37]);
  const fx = new RxFrameAssembler('auto');
  assert.deepEqual(fx.push(buf), []);
  const units = fx.flush();
  assert.equal(units.length, 1);
  assert.equal(units[0].kind, 'raw');
  assert.deepEqual(units[0].bytes, buf);
});

test('a forced cut in auto mode does not split a binary frame', () => {
  const frame = justFloatFrame(3.5);
  const fx = new RxFrameAssembler('auto');
  // One read ends inside the frame; the forced flush must not emit the partial frame.
  assert.deepEqual(fx.push(frame.subarray(0, 5)), []);
  const units = fx.push(frame.subarray(5));
  assert.equal(units.length, 1);
  assert.deepEqual(units[0].bytes, frame);
});

test('a forced cut releases only the bytes that cannot be part of a frame, and loses none', () => {
  const fx = new RxFrameAssembler('auto');
  const buf = new Uint8Array(200).fill(0x1b);
  const released = fx.push(buf);
  const tail = fx.flush();
  const total = [...released, ...tail].reduce((sum, u) => sum + u.bytes.length, 0);
  assert.equal(total, 200);
  assert.equal(released[0].bytes.length, 200 - 69);
});

test('an endless partial frame is released instead of growing without bound', () => {
  const fx = new RxFrameAssembler('justfloat');
  const junk = new Uint8Array(5000).fill(0x41);
  assert.deepEqual(fx.push(junk), []);
  const units = fx.push(junk);
  assert.equal(units.length, 1);
  assert.equal(units[0].kind, 'raw');
  assert.equal(units[0].bytes.length, 10000);
});

test('changing the protocol drops bytes that were waiting', () => {
  const fx = new RxFrameAssembler('auto');
  fx.push(enc('partial'));
  assert.equal(fx.hasPending, true);
  fx.setProtocol('raw');
  assert.equal(fx.hasPending, false);
});
