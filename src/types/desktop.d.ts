import { SerialPortInfo } from './serial';

export interface DesktopBridge {
  isElectron: boolean;
  platform: string;
  setAlwaysOnTop: (flag: boolean) => Promise<boolean>;
  /**
   * Names the port the next `navigator.serial.requestPort()` should resolve to:
   * a port name, '' for the first port found, or null to only enumerate ports (the call
   * then rejects with NotFoundError and `getSerialPorts()` returns the list).
   */
  serialSetChoice: (portName: string | null) => Promise<{ ok: boolean }>;
  /** Ports found by the most recent enumeration. */
  getSerialPorts: () => Promise<SerialPortInfo[]>;
  onSerialPorts: (callback: (ports: SerialPortInfo[]) => void) => () => void;
  netConnect: (opts: {
    mode: 'tcp-client' | 'udp';
    host: string;
    port: number;
  }) => Promise<{ ok: boolean; error?: string }>;
  netSend: (bytes: number[]) => Promise<{ ok: boolean; error?: string }>;
  netDisconnect: () => Promise<{ ok: boolean }>;
  onNetData: (callback: (bytes: Uint8Array) => void) => () => void;
  onNetStatus: (callback: (status: { connected: boolean; message: string }) => void) => () => void;
}

declare global {
  interface Window {
    desktopBridge?: DesktopBridge;
  }
}

export {};
