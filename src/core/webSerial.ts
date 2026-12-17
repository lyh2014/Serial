/**
 * Typed access to the Web Serial API. The DOM lib does not ship these types, so this
 * module declares the small subset SerialPulse uses.
 */

export interface SerialOpenOptions {
  baudRate: number;
  dataBits: number;
  stopBits: number;
  parity: string;
}

export interface SerialUsbInfo {
  usbVendorId?: number;
  usbProductId?: number;
}

export interface SerialModemSignals {
  dataCarrierDetect?: boolean;
  clearToSend?: boolean;
  dataSetReady?: boolean;
  ringIndicator?: boolean;
}

export interface SerialPortLike {
  readable?: ReadableStream<Uint8Array> | null;
  writable?: WritableStream<Uint8Array> | null;
  open: (options: SerialOpenOptions) => Promise<void>;
  close: () => Promise<void>;
  getInfo: () => SerialUsbInfo;
  setSignals: (signals: { dataTerminalReady?: boolean; requestToSend?: boolean }) => Promise<void>;
  getSignals: () => Promise<SerialModemSignals>;
}

export interface SerialApi {
  /** Ports this origin has already been granted; needs no user gesture. */
  getPorts: () => Promise<SerialPortLike[]>;
  /** Must be called from a user gesture (a click). */
  requestPort: () => Promise<SerialPortLike>;
  /** "connect" and "disconnect" fire when a device is plugged in or removed, open or not. */
  addEventListener?: (type: 'connect' | 'disconnect', listener: (event: Event) => void) => void;
  removeEventListener?: (type: 'connect' | 'disconnect', listener: (event: Event) => void) => void;
}

export function getSerialApi(): SerialApi | null {
  try {
    const api = (navigator as unknown as { serial?: SerialApi }).serial;
    return api ?? null;
  } catch {
    return null;
  }
}

/** Web Serial rejects data bits, stop bits and parity values outside this set. */
export const SERIAL_SUPPORTED = {
  dataBits: [7, 8],
  stopBits: [1, 2],
  parity: ['none', 'even', 'odd'],
} as const;

/**
 * USB ids arrive as hex strings from Electron ("1a86") and as numbers from Web Serial (6790).
 */
export function normalizeUsbId(value: string | number | null | undefined): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string' && /^[0-9a-f]+$/i.test(value)) return parseInt(value, 16);
  return null;
}

export function usbInfoOf(port: SerialPortLike): SerialUsbInfo {
  try {
    return port.getInfo() ?? {};
  } catch {
    return {};
  }
}

interface UsbIdSource {
  vendorId?: string | number | null;
  productId?: string | number | null;
  usbVendorId?: number;
  usbProductId?: number;
}

function usbIds(source: UsbIdSource | null | undefined): { vid: number | null; pid: number | null } {
  return {
    vid: normalizeUsbId(source?.usbVendorId ?? source?.vendorId),
    pid: normalizeUsbId(source?.usbProductId ?? source?.productId),
  };
}

/** True when both sides carry the same USB vendor and product id. */
export function sameUsbDevice(a: UsbIdSource | null | undefined, b: UsbIdSource | null | undefined): boolean {
  const left = usbIds(a);
  const right = usbIds(b);
  return left.vid !== null && left.pid !== null && left.vid === right.vid && left.pid === right.pid;
}

/** "USB-SERIAL CH340 (COM5)" -> "USB-SERIAL CH340", so the list does not show the name twice. */
export function describeSerialPort(port: { portName: string; displayName: string }): string {
  const name = port.displayName.replace(/\s*\([^)]*COM\d+\)\s*$/i, '').trim();
  return name && name !== port.portName ? `${port.portName} · ${name}` : port.portName;
}
