import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { TopToolbar } from './components/TopToolbar';
import { SerialSidebar } from './components/SerialSidebar';
import { TerminalPane } from './components/TerminalPane';
import { WaveformView } from './components/WaveformView';
import { PluginsView } from './components/PluginsView';
import { CommandsView } from './components/CommandsView';
import { DocsView } from './components/DocsView';
import { SettingsModal } from './components/SettingsModal';
import {
  AppSettings,
  ExtendedCommand,
  LogEntry,
  MainViewMode,
  ModemSignals,
  ScriptPlugin,
  SerialConnectionConfig,
  SerialPortInfo,
  WaveformChannel,
} from './types/serial';
import {
  bytesToHexString,
  decodeTextEncoding,
  encodeText,
  formatHexDump,
  parseHexString,
  parseTextLine,
} from './core/protocols';
import { hasStyling, parseAnsiText } from './core/ansi';
import { RxFrameAssembler, RxUnit } from './core/framer';
import { getSerialApi, sameUsbDevice, SerialPortLike, usbInfoOf } from './core/webSerial';
import { DEFAULT_PLUGINS, runRxPlugin, runTxPlugin } from './core/pluginEngine';
import { appendExtendedCommand, removeCommandGroup } from './core/commands';
import {
  buildSimulatedEchoReply,
  createNextSimulatedPacket,
  DEFAULT_EXTENDED_COMMANDS,
} from './core/simulator';

const WAVEFORM_COLORS = ['#F59E0B', '#38BDF8', '#10B981', '#A78BFA', '#FB7185', '#FACC15'];
const EMPTY_BYTES = new Uint8Array(0);
// How long a port that was reopened automatically may stay silent before it is closed and
// opened again, as a user would do by hand. Devices that sent nothing before they dropped
// are left alone.
const SILENT_REOPEN_MS = 5000;
const MAX_RECONNECT_ATTEMPTS = 40;
const MAX_RECONNECT_OPEN_FAILURES = 5;

function formatNowTimestamp(): string {
  const d = new Date();
  return `${d.toTimeString().slice(0, 8)}.${String(d.getMilliseconds()).padStart(3, '0')}`;
}

function unescapeControlChars(input: string): string {
  return input.replace(/\\r/g, '\r').replace(/\\n/g, '\n').replace(/\\t/g, '\t');
}

function describeError(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Resolves when the promise does, or when the time is up, whichever comes first. */
function settleWithin(promise: Promise<void>, ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = window.setTimeout(resolve, ms);
    promise.finally(() => {
      window.clearTimeout(timer);
      resolve();
    });
  });
}

function formatPortSettings(config: SerialConnectionConfig): string {
  return `${config.baudRate}, ${config.dataBits}${config.parity[0].toUpperCase()}${config.stopBits}`;
}

export default function App() {
  const [activeView, setActiveView] = useState<MainViewMode>('terminal');
  const [docsSection, setDocsSection] = useState('basics');
  const [settingsOpen, setSettingsOpen] = useState(false);

  const [settings, setSettings] = useState<AppSettings>(() => {
    try {
      const saved = localStorage.getItem('serialpulse_settings_v1');
      if (saved) return JSON.parse(saved);
    } catch {
      // ignore
    }
    return {
      encoding: 'UTF-8',
      fontSize: 13,
      maxLogLines: 3000,
      alwaysOnTopHint: false,
      txEchoColor: '#F59E0B',
      rxTextColor: '#D5DEE8',
      waveformBufferSize: 800,
      showWaveformGrid: true,
      autoTimestampFormat: 'HH:mm:ss.SSS',
    };
  });

  // Nothing is selected until the first enumeration: the app must never look connected to
  // a port it has not actually found.
  const [config, setConfig] = useState<SerialConnectionConfig>({
    portName: '',
    transport: 'serial',
    baudRate: 115200,
    customBaudRate: false,
    dataBits: 8,
    parity: 'none',
    stopBits: 1,
    dtr: true,
    rts: false,
    tcpHost: '127.0.0.1',
    tcpPort: 9000,
    protocolParser: 'auto',
  });

  const [isConnected, setIsConnected] = useState(false);
  const [isReconnecting, setIsReconnecting] = useState(false);
  const [serialPorts, setSerialPorts] = useState<SerialPortInfo[]>([]);
  const [isRefreshingPorts, setIsRefreshingPorts] = useState(false);
  const [modemSignals, setModemSignals] = useState<ModemSignals>({
    ri: false,
    dsr: false,
    cts: false,
  });

  // Receive & Send Sidebar Flags
  const [saveToFile, setSaveToFile] = useState(false);
  const [hexDisplay, setHexDisplay] = useState(false);
  const [isPaused, setIsPaused] = useState(false);
  const [autoFrameBreak, setAutoFrameBreak] = useState(true);
  const [frameBreakMs, setFrameBreakMs] = useState(20);
  const [rxScriptEnabled, setRxScriptEnabled] = useState(false);
  const [selectedRxPluginId, setSelectedRxPluginId] = useState('rx-zephyr-plot');
  const [hexSend, setHexSend] = useState(false);
  const [txScriptEnabled, setTxScriptEnabled] = useState(false);
  const [selectedTxPluginId, setSelectedTxPluginId] = useState('tx-add8');
  const [timerSendEnabled, setTimerSendEnabled] = useState(false);
  const [timerSendSec, setTimerSendSec] = useState(1.0);
  const [showTxInLog, setShowTxInLog] = useState(true);
  const [terminalMode, setTerminalMode] = useState(true);
  const [autoTogglePort, setAutoTogglePort] = useState(false);
  const [autoReconnect, setAutoReconnect] = useState(true);

  const [txInput, setTxInput] = useState('AT+INFO?');

  // Plugins state
  const [plugins, setPlugins] = useState<ScriptPlugin[]>(() => {
    try {
      const saved = localStorage.getItem('serialpulse_plugins_v1');
      if (saved) {
        const parsed = JSON.parse(saved);
        if (Array.isArray(parsed) && parsed.length > 0) return parsed;
      }
    } catch {
      // ignore
    }
    return DEFAULT_PLUGINS;
  });
  const [editingPluginId, setEditingPluginId] = useState<string>(DEFAULT_PLUGINS[1].id);

  // Extended commands state
  const [extendedCommands, setExtendedCommands] = useState<ExtendedCommand[]>(() => {
    try {
      const saved = localStorage.getItem('serialpulse_commands_v1');
      if (saved) {
        const parsed = JSON.parse(saved);
        if (Array.isArray(parsed) && parsed.length > 0) return parsed;
      }
    } catch {
      // ignore
    }
    return DEFAULT_EXTENDED_COMMANDS;
  });

  // Logs & Counters (start empty; simulators only produce data once their port is opened)
  const [logs, setLogs] = useState<LogEntry[]>([]);
  const [txByteCount, setTxByteCount] = useState(0);
  const [rxByteCount, setRxByteCount] = useState(0);
  const [rxFrameCount, setRxFrameCount] = useState(0);

  // Waveform state
  const [channels, setChannels] = useState<WaveformChannel[]>([]);
  const sampleCursorRef = useRef(0);

  // Batch execution state
  const [isBatchRunning, setIsBatchRunning] = useState(false);
  const [activeBatchStepId, setActiveBatchStepId] = useState<string | null>(null);
  const batchStopRef = useRef(false);

  // Web Serial refs
  const webSerialPortRef = useRef<SerialPortLike | null>(null);
  const webSerialReaderRef = useRef<ReadableStreamDefaultReader<Uint8Array> | null>(null);
  // The open port: its name, its USB ids (to find it again), and whether the list of
  // attached ports has been seen to contain it (from then on its absence means removal).
  const serialIdentityRef = useRef<{
    portName: string;
    info: { usbVendorId?: number; usbProductId?: number };
    seenLive: boolean;
  } | null>(null);
  // The port object last closed; it can be reopened after the device is plugged back in.
  const lastSerialPortRef = useRef<SerialPortLike | null>(null);
  // The close in progress, if any. A device that was just unplugged may never answer it.
  const serialClosingRef = useRef<Promise<void> | null>(null);
  // Names of the attached ports as last reported by the main process.
  const lastLiveNamesRef = useRef<string[] | null>(null);
  const isConnectedRef = useRef(isConnected);
  // Bumped on every open and close, so a read loop can tell whether it is still current.
  const serialConnIdRef = useRef(0);
  const reconnectRef = useRef<{
    portName: string;
    info: { usbVendorId?: number; usbProductId?: number };
    port: SerialPortLike | null;
    attempts: number;
    failedOpens: number;
    lastError: string;
    /** The device was sending before it dropped, so a silent reopen is not trusted. */
    expectData: boolean;
    namesAtDrop: string[];
  } | null>(null);
  const reconnectTimerRef = useRef<number | null>(null);
  // An attempt that is still running; the list update and the timer can both ask for one.
  const reconnectBusyRef = useRef(false);
  // Bytes received by the serial connection that is open now.
  const serialRxBytesRef = useRef(0);
  // Set after an automatic reconnect, to check that data actually arrives.
  const silentWatchRef = useRef<number | null>(null);
  // Bumped whenever the user closes the port or cancels a reconnect, so an open that was
  // requested before that does not stay open behind them.
  const openIntentRef = useRef(0);
  const simTickRef = useRef(0);

  // Receive pipeline. Reads are grouped by idle gap, then cut into lines / frames.
  const frameAssemblerRef = useRef(new RxFrameAssembler(config.protocolParser));
  const rxAccRef = useRef<Uint8Array>(EMPTY_BYTES);
  const rxHoldTimerRef = useRef<number | null>(null);
  const rxHoldStartRef = useRef(0);
  const rxLineTimerRef = useRef<number | null>(null);
  // Latest callbacks and settings, for code that runs outside the render that created it.
  const processRxUnitRef = useRef<(unit: RxUnit) => void>(() => {});
  const serialLostHandlerRef = useRef<(portName: string, reason: string | null) => Promise<void>>(async () => {});
  const reconnectAttemptRef = useRef<() => Promise<void>>(async () => {});
  const isPausedRef = useRef(isPaused);
  const frameBreakRef = useRef({ on: autoFrameBreak, ms: frameBreakMs });
  const autoReconnectRef = useRef(autoReconnect);

  // Persist user preferences, plugins, commands
  useEffect(() => {
    try {
      localStorage.setItem('serialpulse_settings_v1', JSON.stringify(settings));
    } catch {
      // ignore
    }
  }, [settings]);

  useEffect(() => {
    try {
      localStorage.setItem('serialpulse_plugins_v1', JSON.stringify(plugins));
    } catch {
      // ignore
    }
  }, [plugins]);

  useEffect(() => {
    try {
      localStorage.setItem('serialpulse_commands_v1', JSON.stringify(extendedCommands));
    } catch {
      // ignore
    }
  }, [extendedCommands]);

  const rxPlugins = useMemo(() => plugins.filter((p) => p.type === 'rx'), [plugins]);
  const txPlugins = useMemo(() => plugins.filter((p) => p.type === 'tx'), [plugins]);

  const activeRxPlugin = useMemo(
    () => (rxScriptEnabled ? plugins.find((p) => p.id === selectedRxPluginId) ?? null : null),
    [rxScriptEnabled, plugins, selectedRxPluginId]
  );

  const activeTxPlugin = useMemo(
    () => (txScriptEnabled ? plugins.find((p) => p.id === selectedTxPluginId) ?? null : null),
    [txScriptEnabled, plugins, selectedTxPluginId]
  );

  const appendWaveformSamples = useCallback(
    (pointsByChannel: Record<string, number>) => {
      const entries = Object.entries(pointsByChannel);
      if (entries.length === 0) return;
      const sampleX = sampleCursorRef.current++;

      setChannels((prev) => {
        const next = [...prev];
        for (const [name, rawVal] of entries) {
          if (!Number.isFinite(rawVal)) continue;
          const idx = next.findIndex((c) => c.name === name);
          if (idx === -1) {
            const color = WAVEFORM_COLORS[next.length % WAVEFORM_COLORS.length];
            next.push({
              id: name,
              name,
              color,
              visible: true,
              paneId: 'pane-0',
              latestValue: rawVal,
              minValue: rawVal,
              maxValue: rawVal,
              points: [{ x: sampleX, y: rawVal }],
            });
          } else {
            const ch = next[idx];
            const updatedPts = [...ch.points, { x: sampleX, y: rawVal }].slice(
              -settings.waveformBufferSize
            );
            next[idx] = {
              ...ch,
              latestValue: rawVal,
              minValue: Math.min(ch.minValue, rawVal),
              maxValue: Math.max(ch.maxValue, rawVal),
              points: updatedPts,
            };
          }
        }
        return next;
      });
    },
    [settings.waveformBufferSize]
  );

  const appendSystemLog = useCallback(
    (text: string, direction: 'sys' | 'err' = 'sys') => {
      const bytes = encodeText(text);
      setLogs((prev) => [
        ...prev.slice(-(settings.maxLogLines - 1)),
        {
          id: `${direction}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
          timestamp: formatNowTimestamp(),
          direction,
          rawBytes: bytes,
          text,
          hexDump: formatHexDump(bytes),
        },
      ]);
    },
    [settings.maxLogLines]
  );

  // One thing to display: a text line, a decoded binary frame or an undecodable chunk.
  const processRxUnit = useCallback(
    (unit: RxUnit) => {
      const rawBytes = unit.bytes;
      if (rawBytes.length === 0) return;

      setRxFrameCount((c) => c + 1);

      const isText = unit.kind === 'text';
      // Keep the colors the device asked for (ESC[31m ...), but work with the plain text.
      const spans = parseAnsiText(decodeTextEncoding(rawBytes, settings.encoding));
      let decodedText = spans
        .map((span) => span.text)
        .join('')
        .replace(/\r?\n$/, '');
      let protocolTag: string | undefined;
      let decodedSummary: string | undefined;
      let scriptError: string | undefined;

      // 1. Run active RX JS plugin if enabled
      if (activeRxPlugin) {
        const res = runRxPlugin(activeRxPlugin, rawBytes, decodedText);
        if (res.error) {
          scriptError = `脚本错误: ${res.error}`;
        } else {
          // Only a text line can be replaced by plugin output; binary frames keep their hex form.
          if (res.writtenText.length > 0 && isText) {
            decodedText = res.writtenText.join('\n');
          }
          if (res.protocolTag) {
            protocolTag = res.protocolTag;
          }
          if (res.waveformPoints.length > 0) {
            const map: Record<string, number> = {};
            res.waveformPoints.forEach((pt) => {
              map[pt.channel] = pt.value;
            });
            appendWaveformSamples(map);
          }
        }
      }

      // 2. Decode. Binary frames were decoded while being framed; text lines go through
      //    the text parsers. The frame assembler already ran the binary decoders.
      const parsed = unit.kind === 'binary' ? unit.decoded : parseTextLine(config.protocolParser, decodedText);
      if (parsed) {
        protocolTag = protocolTag ?? parsed.protocolName;
        decodedSummary = scriptError ?? parsed.decodedSummary;
        if (Object.keys(parsed.channels).length > 0) {
          appendWaveformSamples(parsed.channels);
        }
      } else if (scriptError) {
        decodedSummary = scriptError;
      }

      const entry: LogEntry = {
        id: `rx-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        timestamp: formatNowTimestamp(),
        direction: 'rx',
        rawBytes,
        text: isText ? decodedText : `[BIN ${rawBytes.length}B] ${bytesToHexString(rawBytes)}`,
        hexDump: formatHexDump(rawBytes),
        protocolTag,
        decodedSummary,
        spans: isText && hasStyling(spans) ? spans : undefined,
      };

      setLogs((prev) => [...prev.slice(-(settings.maxLogLines - 1)), entry]);
    },
    [settings.encoding, settings.maxLogLines, activeRxPlugin, config.protocolParser, appendWaveformSamples]
  );

  /**
   * Displays units. An incomplete line or frame keeps waiting for its rest: the next read
   * of a line that was merely split arrives within one more frame-break period, and that
   * read is itself only framed after another period, so the wait is three periods. A tail
   * that is already waiting keeps its deadline: new bytes extend it but never push it
   * back, so a stream that never pauses cannot keep a line waiting forever.
   */
  const emitRxUnits = useCallback((units: RxUnit[], freshTail: boolean) => {
    for (const unit of units) {
      processRxUnitRef.current(unit);
    }

    const assembler = frameAssemblerRef.current;
    if (!freshTail && rxLineTimerRef.current !== null) return;
    if (rxLineTimerRef.current !== null) {
      window.clearTimeout(rxLineTimerRef.current);
      rxLineTimerRef.current = null;
    }
    if (!assembler.hasPending) return;
    rxLineTimerRef.current = window.setTimeout(() => {
      rxLineTimerRef.current = null;
      for (const unit of assembler.flush()) {
        processRxUnitRef.current(unit);
      }
    }, Math.max(50, frameBreakRef.current.ms * 3));
  }, []);

  // Hands the buffered bytes to the frame assembler.
  const flushRxBuffer = useCallback(() => {
    if (rxHoldTimerRef.current !== null) {
      window.clearTimeout(rxHoldTimerRef.current);
      rxHoldTimerRef.current = null;
    }
    const chunk = rxAccRef.current;
    rxAccRef.current = EMPTY_BYTES;
    rxHoldStartRef.current = 0;
    if (chunk.length === 0) return;
    const assembler = frameAssemblerRef.current;
    const wasWaiting = assembler.hasPending;
    const units = assembler.push(chunk);
    // A new tail starts when nothing was waiting before, or when what was waiting was
    // completed and displayed and the chunk left a different tail behind.
    emitRxUnits(units, !wasWaiting || units.length > 0);
  }, [emitRxUnits]);

  // Discards bytes that are only partly received. Called when the port closes, the parser
  // changes or display is paused, so half a line is never joined to later data.
  const clearRxPipeline = useCallback(() => {
    if (rxHoldTimerRef.current !== null) {
      window.clearTimeout(rxHoldTimerRef.current);
      rxHoldTimerRef.current = null;
    }
    if (rxLineTimerRef.current !== null) {
      window.clearTimeout(rxLineTimerRef.current);
      rxLineTimerRef.current = null;
    }
    rxAccRef.current = EMPTY_BYTES;
    rxHoldStartRef.current = 0;
    frameAssemblerRef.current.clear();
  }, []);

  /**
   * Entry point for every received byte, from a real port, a socket or a simulator.
   * With auto frame break on, reads that follow each other within the timeout are grouped
   * into one chunk before framing; otherwise each read is a chunk of its own.
   */
  const ingressRx = useCallback(
    (bytes: Uint8Array) => {
      if (bytes.length === 0) return;
      setRxByteCount((c) => c + bytes.length);
      if (isPausedRef.current) return;

      const frameBreak = frameBreakRef.current;
      const held = rxAccRef.current;
      if (held.length === 0) {
        rxAccRef.current = bytes;
      } else {
        const merged = new Uint8Array(held.length + bytes.length);
        merged.set(held, 0);
        merged.set(bytes, held.length);
        rxAccRef.current = merged;
      }

      if (!frameBreak.on) {
        flushRxBuffer();
        return;
      }
      const now = performance.now();
      if (rxHoldStartRef.current === 0) rxHoldStartRef.current = now;
      // A stream that never pauses still has to be shown: do not wait for a gap forever.
      const maxHoldMs = Math.max(60, frameBreak.ms * 4);
      if (rxAccRef.current.length >= 8192 || now - rxHoldStartRef.current >= maxHoldMs) {
        flushRxBuffer();
        return;
      }
      if (rxHoldTimerRef.current !== null) {
        window.clearTimeout(rxHoldTimerRef.current);
      }
      rxHoldTimerRef.current = window.setTimeout(() => flushRxBuffer(), frameBreak.ms);
    },
    [flushRxBuffer]
  );

  // A reconnect attempt in progress is cancelled by closing the port or starting a new open.
  const stopReconnect = useCallback(() => {
    reconnectRef.current = null;
    if (reconnectTimerRef.current !== null) {
      window.clearInterval(reconnectTimerRef.current);
      reconnectTimerRef.current = null;
    }
    setIsReconnecting(false);
  }, []);

  const clearSilentWatch = useCallback(() => {
    if (silentWatchRef.current !== null) {
      window.clearTimeout(silentWatchRef.current);
      silentWatchRef.current = null;
    }
  }, []);

  /**
   * Closes the open port. The bookkeeping happens at once; releasing the port itself is
   * returned as a promise because a device that was just unplugged may never answer, and
   * callers that only need the window to reflect the close can wait with a time limit.
   */
  const closeSerialPort = useCallback(async () => {
    // Bumping the id tells the read loop that this close was requested, not a fault.
    serialConnIdRef.current += 1;
    const reader = webSerialReaderRef.current;
    webSerialReaderRef.current = null;
    const port = webSerialPortRef.current;
    webSerialPortRef.current = null;
    if (port) {
      // Kept for an automatic reconnect: this object is still bound to the same device.
      lastSerialPortRef.current = port;
    }
    const closing: Promise<void> = (async () => {
      // The reader's lock has to go before the port can be closed. Releasing it ends a
      // pending read at once. Cancelling the reader instead would wait for the device to
      // finish the read, and a device that was just unplugged never does; the port would
      // then never be closed and could not be opened again.
      try {
        reader?.releaseLock();
      } catch {
        // the lock is already gone
      }
      try {
        await port?.close();
      } catch {
        // ignore close errors
      }
    })();
    serialClosingRef.current = closing;
    await closing;
    if (serialClosingRef.current === closing) serialClosingRef.current = null;
  }, []);

  const disconnectPort = useCallback(async () => {
    const isSerial = config.transport === 'serial';
    openIntentRef.current += 1;
    stopReconnect();
    clearSilentWatch();
    if (isSerial) {
      await settleWithin(closeSerialPort(), 1500);
    }
    clearRxPipeline();
    if (window.desktopBridge && (config.transport === 'tcp-client' || config.transport === 'udp')) {
      await window.desktopBridge.netDisconnect();
    }
    setIsConnected(false);
    setModemSignals({ ri: false, dsr: false, cts: false });
    appendSystemLog(`[系统] 已关闭${isSerial ? '串口' : '端口'} ${config.portName}`);
  }, [appendSystemLog, closeSerialPort, config.portName, config.transport, clearRxPipeline, stopReconnect]);

  const startSerialReadLoop = useCallback(
    (port: SerialPortLike, portName: string) => {
      const connId = serialConnIdRef.current;
      if (!port.readable) {
        void serialLostHandlerRef.current(portName, '串口不可读');
        return;
      }
      const reader = port.readable.getReader();
      webSerialReaderRef.current = reader;
      (async () => {
        let failure: unknown = null;
        try {
          while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            if (value) {
              serialRxBytesRef.current += value.length;
              ingressRx(value);
            }
          }
        } catch (err) {
          // A close releases the lock, which ends a pending read with an error. That is
          // not a fault: the id check below tells it from an unexpected end.
          failure = err;
        } finally {
          try {
            reader.releaseLock();
          } catch {
            // ignore release errors
          }
          if (webSerialReaderRef.current === reader) webSerialReaderRef.current = null;
          // A requested close has already bumped the id; only an unexpected end gets here.
          if (serialConnIdRef.current === connId) {
            void serialLostHandlerRef.current(portName, failure ? describeError(failure) : null);
          }
        }
      })();
    },
    [ingressRx]
  );

  /** An open port becomes the current connection: it is shown as connected and read. */
  const activateSerialPort = useCallback(
    async (port: SerialPortLike, portName: string, quiet: boolean) => {
      const identity = { portName, info: usbInfoOf(port), seenLive: false };
      webSerialPortRef.current = port;
      serialIdentityRef.current = identity;
      serialConnIdRef.current += 1;
      serialRxBytesRef.current = 0;
      clearSilentWatch();
      try {
        await port.setSignals({ dataTerminalReady: config.dtr, requestToSend: config.rts });
      } catch {
        // Some adapters reject modem signals; data transfer still works.
      }
      if (webSerialPortRef.current !== port) {
        // Closed by the user while the signals were being set.
        return false;
      }
      clearRxPipeline();
      setIsConnected(true);
      if (!quiet) {
        appendSystemLog(`[系统] 已连接串口 ${portName} (${formatPortSettings(config)})`);
      }
      startSerialReadLoop(port, portName);

      // Watch for the device being unplugged. The list of attached ports is kept current
      // by the main process; once the open port has been seen in it, its absence from a
      // later list means it was removed, even if the read call never returns.
      void window.desktopBridge?.getSerialPorts().then((ports) => {
        if (serialIdentityRef.current === identity && ports.some((p) => p.portName === portName)) {
          identity.seenLive = true;
        }
      });
      return true;
    },
    [appendSystemLog, clearRxPipeline, clearSilentWatch, config, startSerialReadLoop]
  );

  const openSerialPort = useCallback(
    async (port: SerialPortLike, portName: string, quiet: boolean) => {
      await port.open({
        baudRate: config.baudRate,
        dataBits: config.dataBits,
        stopBits: config.stopBits,
        parity: config.parity,
      });
      await activateSerialPort(port, portName, quiet);
    },
    [activateSerialPort, config]
  );

  /**
   * Opens a port without the chooser, which only a click can bring up. The port object used
   * before is tried first; if it is refused, the ports already granted are searched for one
   * with the same USB ids. Returns the port that is now open, or why none could be.
   */
  const openWithoutChooser = useCallback(
    async (info: { usbVendorId?: number; usbProductId?: number }, preferred: SerialPortLike | null) => {
      const openOptions = {
        baudRate: config.baudRate,
        dataBits: config.dataBits,
        stopBits: config.stopBits,
        parity: config.parity,
      };
      let error: string | null = '没有可用的串口对象';
      if (preferred) {
        try {
          await preferred.open(openOptions);
          return { port: preferred as SerialPortLike | null, error: null as string | null };
        } catch (err) {
          error = describeError(err);
        }
      }
      const api = getSerialApi();
      if (api && info.usbVendorId !== undefined) {
        const matching = (await api.getPorts()).filter((granted) =>
          sameUsbDevice(usbInfoOf(granted), info)
        );
        // A composite device can expose several ports under one USB id (the J-Link's two
        // CDC UART ports, for example). Picking one of them by USB id could open the
        // sibling port instead of the one that dropped, so refuse to guess.
        if (matching.length > 1) {
          return {
            port: null as SerialPortLike | null,
            error: `${error}（检测到 ${matching.length} 个同型号串口，无法自动确定是哪一个）`,
          };
        }
        const only = matching[0];
        if (only && only !== preferred) {
          try {
            await only.open(openOptions);
            return { port: only as SerialPortLike | null, error: null as string | null };
          } catch (err) {
            error = describeError(err);
          }
        }
      }
      return { port: null as SerialPortLike | null, error };
    },
    [config]
  );

  /** Closes a port that finished opening after the user had cancelled or closed. */
  const abandonSerialOpen = useCallback(async (port: SerialPortLike) => {
    try {
      await port.close();
    } catch {
      // ignore close errors
    }
  }, []);

  /**
   * After an automatic reconnect the port is not trusted until data arrives: a device that
   * has just been plugged back in can be opened yet stay silent. If the device was sending
   * before it dropped and nothing arrives in time, the port is closed and opened once more,
   * which is what closing and opening it by hand does.
   */
  const handleSilentReopen = useCallback(
    async (canReopen: boolean) => {
      silentWatchRef.current = null;
      const port = webSerialPortRef.current;
      const portName = serialIdentityRef.current?.portName;
      if (!port || !portName || serialRxBytesRef.current > 0 || !isConnectedRef.current) return;
      if (!canReopen) {
        appendSystemLog(`[自动重连] ${portName} 已打开，但没有收到数据。设备若正在发送，请点击“关闭”再“打开”，或检查波特率与接线`, 'err');
        return;
      }
      const info = usbInfoOf(port);
      appendSystemLog(`[自动重连] ${portName} 已打开，但 ${SILENT_REOPEN_MS / 1000} 秒内没有收到数据，正在关闭后重新打开…`, 'err');
      await settleWithin(closeSerialPort(), 1500);
      clearRxPipeline();
      // The user may have opened another port meanwhile.
      if (webSerialPortRef.current) return;
      const intent = openIntentRef.current;
      const opened = await openWithoutChooser(info, port);
      if (!opened.port) {
        setIsConnected(false);
        setModemSignals({ ri: false, dsr: false, cts: false });
        appendSystemLog(`[自动重连] 重新打开 ${portName} 失败（${opened.error}），请手动点击“打开”`, 'err');
        return;
      }
      if (openIntentRef.current !== intent || webSerialPortRef.current) {
        await abandonSerialOpen(opened.port);
        return;
      }
      await activateSerialPort(opened.port, portName, true);
      appendSystemLog(`[系统] 已重新打开串口 ${portName}`);
      // A port that stays silent a second time is left open; the log then says so.
      silentWatchRef.current = window.setTimeout(() => {
        void handleSilentReopen(false);
      }, SILENT_REOPEN_MS);
    },
    [abandonSerialOpen, activateSerialPort, appendSystemLog, clearRxPipeline, closeSerialPort, openWithoutChooser]
  );

  const armSilentWatch = useCallback(
    (expectData: boolean, canReopen: boolean) => {
      clearSilentWatch();
      if (!expectData) return;
      silentWatchRef.current = window.setTimeout(() => {
        void handleSilentReopen(canReopen);
      }, SILENT_REOPEN_MS);
    },
    [clearSilentWatch, handleSilentReopen]
  );

  /**
   * Reopens a port that dropped without a click, so without the chooser. It waits until the
   * list of attached ports shows the device again, then opens the same port object as
   * before; if that is refused, the granted ports are searched by USB vendor and product id.
   */
  const reconnectAttempt = useCallback(async () => {
    const rec = reconnectRef.current;
    const api = getSerialApi();
    const bridge = window.desktopBridge;
    // The list update and the timer can both ask for an attempt; one runs at a time.
    if (!rec || !api || !bridge || reconnectBusyRef.current) return;
    if (rec.attempts >= MAX_RECONNECT_ATTEMPTS) {
      stopReconnect();
      appendSystemLog('[自动重连] 等待设备重新接入超时，请手动点击“打开”', 'err');
      return;
    }
    if (rec.failedOpens >= MAX_RECONNECT_OPEN_FAILURES) {
      stopReconnect();
      appendSystemLog(`[自动重连] 无法自动打开 ${rec.portName}${rec.lastError ? `（${rec.lastError}）` : ''}，请手动点击“打开”`, 'err');
      return;
    }
    rec.attempts += 1;
    reconnectBusyRef.current = true;
    try {
      const live = await bridge.getSerialPorts();
      const byName = live.find((p) => p.portName === rec.portName);
      // Windows may give the device a different port number when it is plugged back in:
      // a name that was not there when the port dropped is then the one that came back.
      // A USB match only counts among those arrived names: a composite device (the
      // J-Link's two CDC UART ports) shares its USB ids, and the sibling port staying
      // attached must not be mistaken for the dropped one coming back.
      const arrived = live.filter((p) => !rec.namesAtDrop.includes(p.portName));
      const arrivedUsb = arrived.filter((p) => sameUsbDevice(p, rec.info));
      const byUsb = arrivedUsb.length === 1 ? arrivedUsb[0] : undefined;
      const back = byName ?? byUsb ?? (arrived.length === 1 ? arrived[0] : undefined);
      if (!back) return; // not plugged back in yet

      // The previous close may still be waiting on a device that never answers.
      await settleWithin(serialClosingRef.current ?? Promise.resolve(), 1500);
      if (reconnectRef.current !== rec) return;
      const opened = await openWithoutChooser(rec.info, rec.port);
      if (!opened.port) {
        rec.failedOpens += 1;
        rec.lastError = opened.error ?? '';
        return;
      }
      if (reconnectRef.current !== rec) {
        // Reconnect was cancelled while opening: do not leave the port open.
        await abandonSerialOpen(opened.port);
        return;
      }
      stopReconnect();
      // Closed again by the user while it was being set up: nothing to report.
      if (!(await activateSerialPort(opened.port, back.portName, true))) return;
      if (back.portName !== rec.portName) {
        setConfig((prev) => (prev.transport === 'serial' ? { ...prev, portName: back.portName } : prev));
      }
      appendSystemLog(
        back.portName === rec.portName
          ? `[系统] 已自动重新连接 ${back.portName}`
          : `[系统] 已自动重新连接 ${back.portName}（设备重新接入后端口号由 ${rec.portName} 变为 ${back.portName}）`
      );
      // The device was sending before it dropped, so it has to send again.
      armSilentWatch(rec.expectData, true);
    } catch (err) {
      rec.failedOpens += 1;
      rec.lastError = describeError(err);
    } finally {
      reconnectBusyRef.current = false;
    }
  }, [abandonSerialOpen, activateSerialPort, appendSystemLog, armSilentWatch, openWithoutChooser, stopReconnect]);

  /** Called when the read ends or the port is found missing from the list of attached ports. */
  const handleSerialLost = useCallback(
    async (portName: string, reason: string | null) => {
      stopReconnect();
      clearSilentWatch();
      // Data that arrived before the drop is what the reopened port is checked against.
      const expectData = serialRxBytesRef.current > 0;
      // A device that was just unplugged may never answer the close: the window shows the
      // disconnect right away and the close is given a little time in the background.
      void settleWithin(closeSerialPort(), 1500);
      clearRxPipeline();
      setIsConnected(false);
      setModemSignals({ ri: false, dsr: false, cts: false });
      appendSystemLog(`[串口断开] ${portName}${reason ? `: ${reason}` : '（设备已移除或连接中断）'}`, 'err');

      const previous = lastSerialPortRef.current;
      const info = serialIdentityRef.current?.info ?? {};
      if (!autoReconnectRef.current) {
        appendSystemLog('[系统] 自动重连已关闭，请手动点击“打开”重新连接');
        return;
      }
      if (!previous && info.usbVendorId === undefined) {
        appendSystemLog('[系统] 该串口不支持自动重连，请手动点击“打开”重新连接');
        return;
      }
      reconnectRef.current = {
        portName,
        info,
        port: previous ?? null,
        attempts: 0,
        failedOpens: 0,
        lastError: '',
        expectData,
        // The removal can be reported before the list of attached ports has caught up.
        namesAtDrop: (lastLiveNamesRef.current ?? []).filter((name) => name !== portName),
      };
      setIsReconnecting(true);
      appendSystemLog(`[系统] 正在等待 ${portName} 重新接入，接入后自动重连…`);
      reconnectTimerRef.current = window.setInterval(() => {
        void reconnectAttemptRef.current();
      }, 1500);
      // Not at once: a port that drops again immediately must not be reopened in a tight loop.
      window.setTimeout(() => {
        void reconnectAttemptRef.current();
      }, 500);
    },
    [appendSystemLog, clearRxPipeline, clearSilentWatch, closeSerialPort, stopReconnect]
  );

  /**
   * Chromium reports a removed device itself, without waiting for a read to end or for the
   * list of attached ports to be refreshed. The event is for the open port when its target
   * is the port object in use.
   */
  useEffect(() => {
    const api = getSerialApi();
    if (typeof api?.addEventListener !== 'function') return;
    const onDeviceChange = (event: Event) => {
      if (event.type !== 'disconnect') return;
      const port = event.target as unknown as SerialPortLike | null;
      if (port && port === webSerialPortRef.current) {
        void serialLostHandlerRef.current(serialIdentityRef.current?.portName ?? config.portName, '设备已移除');
      }
    };
    api.addEventListener('disconnect', onDeviceChange);
    return () => api.removeEventListener?.('disconnect', onDeviceChange);
  }, [config.portName]);

  /**
   * The main process reports the list of attached ports whenever it changes. An open port
   * that is no longer in it has been unplugged, and a port that is back is reconnected.
   */
  const handleLivePortNames = useCallback((names: string[]) => {
    lastLiveNamesRef.current = names;
    const identity = serialIdentityRef.current;
    if (identity && isConnectedRef.current) {
      if (names.includes(identity.portName)) {
        identity.seenLive = true;
      } else if (identity.seenLive) {
        void serialLostHandlerRef.current(identity.portName, '设备已移除');
      }
    }
    if (reconnectRef.current) {
      void reconnectAttemptRef.current();
    }
  }, []);

  /** Finds the serial ports currently attached. Must run inside a click. */
  const enumerateSerialPorts = useCallback(async () => {
    const api = getSerialApi();
    const bridge = window.desktopBridge;
    if (!api || !bridge) return;
    await bridge.serialSetChoice(null);
    try {
      // Enumerating cancels the request, which makes requestPort reject. That is expected.
      const port = await api.requestPort();
      await port.close();
    } catch {
      // expected
    }
    const list = await bridge.getSerialPorts();
    setSerialPorts(list);
    // Keep a real port selected whenever one exists.
    setConfig((prev) =>
      prev.transport === 'serial' && !list.some((p) => p.portName === prev.portName)
        ? { ...prev, portName: list[0]?.portName ?? '' }
        : prev
    );
  }, []);

  const refreshSerialPorts = useCallback(async () => {
    setIsRefreshingPorts(true);
    try {
      await enumerateSerialPorts();
      const list = await window.desktopBridge?.getSerialPorts();
      if (list && list.length === 0) {
        appendSystemLog('[提示] 未发现串口。请连接设备、确认驱动已安装后再次刷新', 'err');
      }
    } catch (err) {
      appendSystemLog(`[刷新串口失败] ${describeError(err)}`, 'err');
    } finally {
      setIsRefreshingPorts(false);
    }
  }, [appendSystemLog, enumerateSerialPorts]);

  const handleToggleConnect = useCallback(async () => {
    if (isConnected) {
      await disconnectPort();
      return;
    }

    if (isReconnecting) {
      openIntentRef.current += 1;
      stopReconnect();
      appendSystemLog('[系统] 已取消自动重连');
      return;
    }

    if (config.transport === 'serial') {
      const api = getSerialApi();
      if (!api) {
        appendSystemLog('[提示] 当前运行环境不支持 Web Serial，无法打开真实串口。', 'err');
        return;
      }
      const bridge = window.desktopBridge;
      let portName = config.portName;
      if (bridge) {
        // In the desktop app the port is opened by the name that is selected. That name has
        // to be one of the ports the main process knows: asking for none lets Chromium pick
        // the first of its own list, which is not the port shown in the dropdown (its list
        // can start with Bluetooth devices).
        let known = await bridge.getSerialPorts();
        if (known.length === 0) {
          // The list has not arrived yet (or is empty). Ask for it now; this click is the
          // user gesture the enumeration needs.
          await enumerateSerialPorts();
          known = (await bridge.getSerialPorts()) ?? [];
        }
        if (!portName || !known.some((p) => p.portName === portName)) {
          portName = known[0]?.portName ?? '';
        }
        if (!portName) {
          appendSystemLog('[打开失败] 未发现可用串口，请连接设备后点击端口右侧的刷新按钮', 'err');
          return;
        }
        if (portName !== config.portName) {
          setConfig((prev) => (prev.transport === 'serial' ? { ...prev, portName } : prev));
        }
        await bridge.serialSetChoice(portName);
      } else {
        // In a plain browser the browser's own chooser is shown.
        portName = portName || '串口';
      }

      try {
        const port = await api.requestPort();
        await openSerialPort(port, portName, false);
      } catch (err) {
        const notFound = bridge && err instanceof Error && err.name === 'NotFoundError';
        appendSystemLog(
          notFound
            ? `[打开失败] 未找到串口 ${portName || ''}，它可能已被占用、已拔出或正被其他程序使用。请点击端口右侧的刷新按钮后重试`
            : `[打开失败] ${portName}: ${describeError(err)}`,
          'err'
        );
      }
      return;
    }

    // Real native TCP / UDP sockets when running inside Windows Electron .exe
    if (window.desktopBridge && (config.transport === 'tcp-client' || config.transport === 'udp')) {
      const res = await window.desktopBridge.netConnect({
        mode: config.transport,
        host: config.tcpHost,
        port: config.tcpPort,
      });
      if (res.ok) {
        setIsConnected(true);
        setModemSignals({ ri: false, dsr: true, cts: true });
      } else {
        appendSystemLog(`[网络错误] ${res.error ?? '无法建立连接'}`, 'err');
      }
      return;
    }

    // Simulator: the port name itself says SIM so the log cannot be mistaken for hardware.
    setIsConnected(true);
    setModemSignals({ ri: false, dsr: true, cts: true });
    appendSystemLog(
      `[仿真] 已打开模拟端口 ${config.portName} (${formatPortSettings(config)}) · 解析模式: ${config.protocolParser} · 以下为模拟数据，不是真实串口`
    );
  }, [
    isConnected,
    isReconnecting,
    config,
    disconnectPort,
    stopReconnect,
    openSerialPort,
    enumerateSerialPorts,
    appendSystemLog,
  ]);

  // Code that runs from timers and read loops reads the latest state through these refs.
  useEffect(() => {
    processRxUnitRef.current = processRxUnit;
    serialLostHandlerRef.current = handleSerialLost;
    reconnectAttemptRef.current = reconnectAttempt;
    isPausedRef.current = isPaused;
    isConnectedRef.current = isConnected;
    frameBreakRef.current = { on: autoFrameBreak, ms: frameBreakMs };
    autoReconnectRef.current = autoReconnect;
  });

  // A new protocol parser or a pause makes bytes that were still being framed unreliable.
  useEffect(() => {
    frameAssemblerRef.current.setProtocol(config.protocolParser);
    clearRxPipeline();
  }, [config.protocolParser, clearRxPipeline, isPaused]);

  // The main process reports the list of attached ports: on enumeration, and whenever a
  // device is plugged in or unplugged.
  useEffect(() => {
    return window.desktopBridge?.onSerialPorts((ports) => {
      setSerialPorts(ports);
      handleLivePortNames(ports.map((p) => p.portName));
      // The dropdown and the stored selection must agree. When the chosen port is not
      // attached (none chosen yet, or it was unplugged), follow the first real port so the
      // port shown as selected is the one that will be opened.
      if (!isConnectedRef.current && !reconnectRef.current) {
        setConfig((prev) => {
          if (prev.transport !== 'serial') return prev;
          if (ports.some((p) => p.portName === prev.portName)) return prev;
          const next = ports[0]?.portName ?? '';
          return next === prev.portName ? prev : { ...prev, portName: next };
        });
      }
    });
  }, [handleLivePortNames]);

  // Apply DTR / RTS to the open port, on connect and whenever the buttons are toggled.
  useEffect(() => {
    const port = webSerialPortRef.current;
    if (!isConnected || config.transport !== 'serial' || !port) return;
    port.setSignals({ dataTerminalReady: config.dtr, requestToSend: config.rts }).catch(() => {
      // Some adapters reject modem signals.
    });
  }, [isConnected, config.transport, config.dtr, config.rts]);

  // Show the real modem lines of the open port instead of fixed values.
  useEffect(() => {
    const port = webSerialPortRef.current;
    if (!isConnected || config.transport !== 'serial' || !port) return;
    let active = true;
    const poll = async () => {
      try {
        const signals = await port.getSignals();
        if (!active) return;
        setModemSignals({
          ri: Boolean(signals.ringIndicator),
          dsr: Boolean(signals.dataSetReady),
          cts: Boolean(signals.clearToSend),
        });
      } catch {
        // the read loop reports a port that has gone away
      }
    };
    void poll();
    const timer = window.setInterval(poll, 500);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [isConnected, config.transport]);

  // Tell a first-time user where the real ports are.
  useEffect(() => {
    appendSystemLog('[提示] 真实串口显示在“端口名”下拉框的“串口”一组，点击右侧刷新按钮检测');
    // Shown once per launch.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Subscribe to Electron native TCP/UDP incoming data and status events
  useEffect(() => {
    if (!window.desktopBridge) return;
    const unsubData = window.desktopBridge.onNetData((bytes) => {
      ingressRx(bytes);
    });
    const unsubStatus = window.desktopBridge.onNetStatus((status) => {
      appendSystemLog(`[网络] ${status.message}`, status.connected ? 'sys' : 'err');
      if (!status.connected) {
        setIsConnected(false);
        setModemSignals({ ri: false, dsr: false, cts: false });
      }
    });
    return () => {
      unsubData();
      unsubStatus();
    };
  }, [ingressRx, appendSystemLog]);

  // Sync window always-on-top state in Electron desktop app
  useEffect(() => {
    window.desktopBridge?.setAlwaysOnTop(settings.alwaysOnTopHint);
  }, [settings.alwaysOnTopHint]);

  // Streaming simulation loop when connected to a simulator. Real ports and sockets deliver
  // their data themselves and must never be mixed with simulated data.
  useEffect(() => {
    const isNativeDesktopNet =
      Boolean(window.desktopBridge) &&
      (config.transport === 'tcp-client' || config.transport === 'udp');
    if (!isConnected || config.transport === 'serial' || isNativeDesktopNet) return;
    const intervalMs = config.transport === 'sim-pid' || config.transport === 'sim-justfloat' ? 75 : 160;
    const timer = window.setInterval(() => {
      simTickRef.current += 1;
      const pkt = createNextSimulatedPacket(config.transport, simTickRef.current);
      ingressRx(pkt.bytes);
    }, intervalMs);
    return () => window.clearInterval(timer);
  }, [isConnected, config.transport, ingressRx]);

  const sendPayload = useCallback(
    async (rawPayload: string, overrideHex?: boolean) => {
      const useHex = overrideHex !== undefined ? overrideHex : hexSend;
      let bytes: Uint8Array;
      try {
        bytes = useHex ? parseHexString(rawPayload) : encodeText(unescapeControlChars(rawPayload));
      } catch (err) {
        appendSystemLog(
          `[发送格式错误] ${err instanceof Error ? err.message : String(err)}`,
          'err'
        );
        return;
      }

      if (bytes.length === 0) return;

      // Apply active TX JS Plugin if enabled
      let txTag: string | undefined;
      if (activeTxPlugin) {
        const res = runTxPlugin(activeTxPlugin, bytes);
        if (res.error) {
          appendSystemLog(`[TX脚本错误] ${res.error}`, 'err');
        } else {
          bytes = res.outputBytes;
          txTag = activeTxPlugin.name;
        }
      }

      // Write to the real serial port
      if (isConnected && config.transport === 'serial' && webSerialPortRef.current?.writable) {
        const writer = webSerialPortRef.current.writable.getWriter();
        try {
          await writer.write(bytes);
        } catch (err) {
          appendSystemLog(`[写入失败] ${describeError(err)}`, 'err');
        } finally {
          writer.releaseLock();
        }
      }

      // Write to native Electron TCP/UDP socket if connected
      const isNativeDesktopNet =
        Boolean(window.desktopBridge) &&
        (config.transport === 'tcp-client' || config.transport === 'udp');
      if (isConnected && isNativeDesktopNet && window.desktopBridge) {
        const netRes = await window.desktopBridge.netSend(Array.from(bytes));
        if (!netRes.ok) {
          appendSystemLog(`[网络发送失败] ${netRes.error ?? '未连接'}`, 'err');
        }
      }

      setTxByteCount((c) => c + bytes.length);

      const txText = useHex
        ? bytesToHexString(bytes)
        : decodeTextEncoding(bytes, settings.encoding).replace(/\r?\n$/, '');

      setLogs((prev) => [
        ...prev.slice(-(settings.maxLogLines - 1)),
        {
          id: `tx-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
          timestamp: formatNowTimestamp(),
          direction: 'tx',
          rawBytes: bytes,
          text: txText,
          hexDump: formatHexDump(bytes),
          protocolTag: txTag,
          decodedSummary: txTag ? `TX插件:${txTag}` : undefined,
        },
      ]);

      // Simulated device echo reply when connected to a virtual port
      // Simulated device echo reply, but only on a simulator: never answer on behalf of hardware.
      const isSimulated = config.transport.startsWith('sim-');
      if (isConnected && isSimulated) {
        const reply = buildSimulatedEchoReply(bytes, txText);
        if (reply) {
          setTimeout(() => ingressRx(reply), 45);
        }
      }
    },
    [
      hexSend,
      activeTxPlugin,
      isConnected,
      config.transport,
      settings.encoding,
      settings.maxLogLines,
      appendSystemLog,
      ingressRx,
    ]
  );

  // Timed Send loop
  useEffect(() => {
    if (!timerSendEnabled || !isConnected) return;
    const ms = Math.max(100, Math.round(timerSendSec * 1000));
    const id = window.setInterval(() => {
      if (txInput.trim()) {
        sendPayload(txInput);
      }
    }, ms);
    return () => window.clearInterval(id);
  }, [timerSendEnabled, isConnected, timerSendSec, txInput, sendPayload]);

  const handleSaveData = useCallback(() => {
    const content = logs
      .map((l) => (hexDisplay ? l.hexDump : `${l.direction === 'tx' ? `[TX ${l.timestamp}] ` : ''}${l.text}`))
      .join('\n');
    const blob = new Blob([content], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `serial_log_${config.portName.replace(/[^a-zA-Z0-9]/g, '_')}_${Date.now()}.log`;
    a.click();
    URL.revokeObjectURL(url);
  }, [logs, hexDisplay, config.portName]);

  const handleClearData = useCallback(() => {
    setLogs([]);
  }, []);

  const handleSendFileBytes = useCallback(
    (fileName: string, bytes: Uint8Array) => {
      appendSystemLog(`[文件发送] ${fileName} (${bytes.length} 字节)`);
      setTxByteCount((c) => c + bytes.length);
      setLogs((prev) => [
        ...prev.slice(-(settings.maxLogLines - 1)),
        {
          id: `tx-file-${Date.now()}`,
          timestamp: formatNowTimestamp(),
          direction: 'tx',
          rawBytes: bytes,
          text: `[FILE ${fileName}] ${bytes.length} bytes`,
          hexDump: formatHexDump(bytes.subarray(0, 256)),
        },
      ]);
    },
    [appendSystemLog, settings.maxLogLines]
  );

  const handleAddExtendedCommand = useCallback((cmd: Omit<ExtendedCommand, 'id'>) => {
    setExtendedCommands((prev) => appendExtendedCommand(prev, cmd));
  }, []);

  const handleDeleteExtendedCommand = useCallback((id: string) => {
    setExtendedCommands((prev) => prev.filter((c) => c.id !== id));
  }, []);

  const handleDeleteExtendedCommandGroup = useCallback((group: string) => {
    setExtendedCommands((prev) => removeCommandGroup(prev, group));
  }, []);

  const handleStartBatch = useCallback(async () => {
    if (extendedCommands.length === 0) return;
    batchStopRef.current = false;
    setIsBatchRunning(true);
    for (const cmd of extendedCommands) {
      if (batchStopRef.current) break;
      setActiveBatchStepId(cmd.id);
      await sendPayload(cmd.payload, cmd.isHex);
      await new Promise((r) => setTimeout(r, cmd.delayMs));
    }
    setActiveBatchStepId(null);
    setIsBatchRunning(false);
  }, [extendedCommands, sendPayload]);

  const handleStopBatch = useCallback(() => {
    batchStopRef.current = true;
    setIsBatchRunning(false);
    setActiveBatchStepId(null);
  }, []);

  // Global view switching & Ctrl+Shift+T shortcuts
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.ctrlKey && e.shiftKey && e.key.toLowerCase() === 't') {
        e.preventDefault();
        setSettings((s) => ({ ...s, alwaysOnTopHint: !s.alwaysOnTopHint }));
      } else if (e.altKey && e.key === '1') {
        setActiveView('terminal');
      } else if (e.altKey && e.key === '2') {
        setActiveView('waveform');
      } else if (e.altKey && e.key === '3') {
        setActiveView('plugins');
      } else if (e.altKey && e.key === '4') {
        setActiveView('commands');
      } else if (e.altKey && e.key === '5') {
        setActiveView('docs');
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  const activePluginCount =
    (rxScriptEnabled ? 1 : 0) + (txScriptEnabled ? 1 : 0);

  const portLabel =
    config.transport === 'serial' ? config.portName || '串口' : config.portName;

  return (
    <div className="h-screen w-screen flex flex-col bg-[#0B0E14] text-[#E6EDF5] overflow-hidden">
      <TopToolbar
        activeView={activeView}
        onSelectView={setActiveView}
        onOpenSettings={() => setSettingsOpen(true)}
        isConnected={isConnected}
        portLabel={portLabel}
        baudRate={config.baudRate}
        alwaysOnTop={settings.alwaysOnTopHint}
        onToggleAlwaysOnTop={() =>
          setSettings((s) => ({ ...s, alwaysOnTopHint: !s.alwaysOnTopHint }))
        }
        activePluginCount={activePluginCount}
      />

      <main className="flex-1 min-h-0 flex overflow-hidden">
        {activeView === 'terminal' && (
          <>
            <SerialSidebar
              config={config}
              onChangeConfig={(patch) => setConfig((prev) => ({ ...prev, ...patch }))}
              isConnected={isConnected}
              onToggleConnect={handleToggleConnect}
              modemSignals={modemSignals}
              saveToFile={saveToFile}
              onToggleSaveToFile={(v) => {
                setSaveToFile(v);
                if (v) handleSaveData();
              }}
              hexDisplay={hexDisplay}
              onToggleHexDisplay={setHexDisplay}
              isPaused={isPaused}
              onTogglePause={() => setIsPaused((p) => !p)}
              autoFrameBreak={autoFrameBreak}
              onToggleAutoFrameBreak={setAutoFrameBreak}
              frameBreakMs={frameBreakMs}
              onChangeFrameBreakMs={setFrameBreakMs}
              rxScriptEnabled={rxScriptEnabled}
              onToggleRxScript={setRxScriptEnabled}
              selectedRxPluginId={selectedRxPluginId}
              onSelectRxPlugin={setSelectedRxPluginId}
              rxPlugins={rxPlugins}
              onEditPlugin={(id) => {
                setEditingPluginId(id);
                setActiveView('plugins');
              }}
              onSaveData={handleSaveData}
              onClearData={handleClearData}
              hexSend={hexSend}
              onToggleHexSend={setHexSend}
              txScriptEnabled={txScriptEnabled}
              onToggleTxScript={setTxScriptEnabled}
              selectedTxPluginId={selectedTxPluginId}
              onSelectTxPlugin={setSelectedTxPluginId}
              txPlugins={txPlugins}
              timerSendEnabled={timerSendEnabled}
              onToggleTimerSend={setTimerSendEnabled}
              timerSendSec={timerSendSec}
              onChangeTimerSendSec={setTimerSendSec}
              showTxInLog={showTxInLog}
              onToggleShowTxInLog={setShowTxInLog}
              txEchoColor={settings.txEchoColor}
              onChangeTxEchoColor={(c) => setSettings((s) => ({ ...s, txEchoColor: c }))}
              terminalMode={terminalMode}
              onToggleTerminalMode={setTerminalMode}
              autoTogglePort={autoTogglePort}
              onToggleAutoTogglePort={setAutoTogglePort}
              autoReconnect={autoReconnect}
              onToggleAutoReconnect={(v) => {
                setAutoReconnect(v);
                if (!v) stopReconnect();
              }}
              serialPorts={serialPorts}
              isRefreshingPorts={isRefreshingPorts}
              onRefreshSerialPorts={refreshSerialPorts}
              isReconnecting={isReconnecting}
              onSendFileBytes={handleSendFileBytes}
              onOpenExtendedCommands={() => setActiveView('commands')}
              onOpenDocsSection={(sec) => {
                setDocsSection(sec);
                setActiveView('docs');
              }}
            />

            <TerminalPane
              logs={logs}
              hexDisplay={hexDisplay}
              showTxInLog={showTxInLog}
              txEchoColor={settings.txEchoColor}
              fontSize={settings.fontSize}
              terminalMode={terminalMode}
              hexSend={hexSend}
              rxScriptActiveName={activeRxPlugin?.name ?? null}
              txScriptActiveName={activeTxPlugin?.name ?? null}
              isConnected={isConnected}
              portLabel={portLabel}
              encoding={settings.encoding}
              txByteCount={txByteCount}
              rxByteCount={rxByteCount}
              rxFrameCount={rxFrameCount}
              onResetCounters={() => {
                setTxByteCount(0);
                setRxByteCount(0);
                setRxFrameCount(0);
              }}
              txInput={txInput}
              onChangeTxInput={setTxInput}
              onSendPayload={sendPayload}
              onClearLogs={handleClearData}
              onSaveLogs={handleSaveData}
              extendedCommands={extendedCommands}
              onAddExtendedCommand={handleAddExtendedCommand}
              onDeleteExtendedCommand={handleDeleteExtendedCommand}
              onDeleteExtendedCommandGroup={handleDeleteExtendedCommandGroup}
              onManageExtendedCommands={() => setActiveView('commands')}
            />
          </>
        )}

        {activeView === 'waveform' && (
          <WaveformView
            channels={channels}
            isPaused={isPaused}
            onTogglePause={() => setIsPaused((p) => !p)}
            onClearWaveform={() => {
              setChannels([]);
              sampleCursorRef.current = 0;
            }}
            onToggleChannelVisible={(channelId) =>
              setChannels((prev) =>
                prev.map((c) => (c.id === channelId ? { ...c, visible: !c.visible } : c))
              )
            }
            onAssignChannelPane={(channelId, paneId) =>
              setChannels((prev) =>
                prev.map((c) => (c.id === channelId ? { ...c, paneId } : c))
              )
            }
            onImportCsvPoints={(rows) => {
              rows.forEach((r) => appendWaveformSamples(r));
            }}
            onInjectTestWave={() => {
              for (let i = 0; i < 40; i++) {
                const t = (sampleCursorRef.current + i) * 0.16;
                appendWaveformSamples({
                  Coil_X_mA: Number((Math.sin(t) * 420).toFixed(2)),
                  Coil_Y_mA: Number((Math.cos(t * 0.8) * 340).toFixed(2)),
                  Coil_Z_mA: Number((Math.sin(t * 1.4) * 260).toFixed(2)),
                });
              }
            }}
            onOpenWaveformDocs={() => {
              setDocsSection('waveform');
              setActiveView('docs');
            }}
            showGrid={settings.showWaveformGrid}
          />
        )}

        {activeView === 'plugins' && (
          <PluginsView
            plugins={plugins}
            selectedPluginId={editingPluginId}
            onSelectPlugin={setEditingPluginId}
            onUpdatePlugin={(id, patch) => {
              setPlugins((prev) => prev.map((p) => (p.id === id ? { ...p, ...patch } : p)));
              const target = plugins.find((p) => p.id === id);
              if (target && patch.enabled !== undefined) {
                if (target.type === 'rx') {
                  setSelectedRxPluginId(id);
                  setRxScriptEnabled(patch.enabled);
                } else {
                  setSelectedTxPluginId(id);
                  setTxScriptEnabled(patch.enabled);
                }
              }
            }}
            onCreatePlugin={(type) => {
              const id = `custom-${type}-${Date.now()}`;
              const newPlugin: ScriptPlugin = {
                id,
                name: type === 'rx' ? `自定义RX解析_${plugins.length + 1}` : `自定义TX校验_${plugins.length + 1}`,
                type,
                description: type === 'rx' ? '自定义接收数据解析与波形提取脚本' : '自定义发送数据组帧/校验脚本',
                enabled: true,
                code:
                  type === 'rx'
                    ? `// 使用 receive.text / receive.bytes 处理收到的数据\nreceive.write('[PLUGIN] ' + receive.text);`
                    : `// 使用 send.bytes 修改要发送的字节\nsend.write(send.bytes);`,
              };
              setPlugins((prev) => [...prev, newPlugin]);
              setEditingPluginId(id);
            }}
            onDeletePlugin={(id) => {
              setPlugins((prev) => prev.filter((p) => p.id !== id));
              if (editingPluginId === id) {
                setEditingPluginId(plugins[0]?.id ?? '');
              }
            }}
            onImportPlugins={(imported) => {
              setPlugins((prev) => {
                const map = new Map(prev.map((p) => [p.id, p]));
                imported.forEach((p) => {
                  if (p.id && p.name && p.code) map.set(p.id, p);
                });
                return Array.from(map.values());
              });
            }}
            onActivateInTerminal={(plugin) => {
              if (plugin.type === 'rx') {
                setSelectedRxPluginId(plugin.id);
                setRxScriptEnabled(true);
              } else {
                setSelectedTxPluginId(plugin.id);
                setTxScriptEnabled(true);
              }
              setActiveView('terminal');
            }}
          />
        )}

        {activeView === 'commands' && (
          <CommandsView
            commands={extendedCommands}
            onAddCommand={handleAddExtendedCommand}
            onDeleteCommand={handleDeleteExtendedCommand}
            onSendCommand={(cmd) => {
              sendPayload(cmd.payload, cmd.isHex);
            }}
            isBatchRunning={isBatchRunning}
            activeBatchStepId={activeBatchStepId}
            onStartBatch={handleStartBatch}
            onStopBatch={handleStopBatch}
          />
        )}

        {activeView === 'docs' && (
          <DocsView initialSection={docsSection} onNavigateView={setActiveView} />
        )}
      </main>

      <SettingsModal
        open={settingsOpen}
        onClose={() => setSettingsOpen(false)}
        settings={settings}
        onChangeSettings={(patch) => setSettings((prev) => ({ ...prev, ...patch }))}
      />
    </div>
  );
}
