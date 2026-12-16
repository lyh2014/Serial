const { app, BrowserWindow, ipcMain, session } = require('electron');
const path = require('path');
const net = require('net');
const dgram = require('dgram');
const { execFile } = require('child_process');

let mainWindow = null;
let activeTcpSocket = null;
let activeUdpSocket = null;
let udpTarget = { host: '127.0.0.1', port: 9001 };

// Serial ports, seen from two sources:
//  - Windows keeps a list of the attached ports in the registry, which changes as devices
//    are plugged and unplugged. It is read once a second, so the list stays current without
//    the user clicking refresh, and an open port that disappears is noticed.
//  - Chromium's own enumeration runs only inside a `requestPort()` call, which needs a
//    click. It supplies what the registry list lacks: the id needed to open a port.
const DEVICEMAP_KEY = 'HKLM\\HARDWARE\\DEVICEMAP';
const SERIALCOMM_SECTION = 'HKEY_LOCAL_MACHINE\\HARDWARE\\DEVICEMAP\\SERIALCOMM';
const PORT_POLL_INTERVAL_MS = 1000;
/** Windows code pages and the encoding Node knows them by. */
const CODE_PAGE_ENCODINGS = {
  '936': 'gbk',
  '950': 'big5',
  '932': 'shift_jis',
  '949': 'euc-kr',
  '1252': 'windows-1252',
};
let registryDecoderPromise = null;
/** What is known about each port name, from either source. */
const serialPortDetails = new Map();
/** The list last handed to the renderer. */
let serialPortsCache = [];
let livePortNames = [];
let portPollTimer = null;
let portPollBusy = false;
let emptyListSeenOnce = false;

// The port the renderer wants the next `navigator.serial.requestPort()` to resolve to:
//   undefined        -> cancel the request (enumeration only)
//   ''               -> the first port found
//   otherwise        -> the port with that name, e.g. "COM5"
let wantedSerialPortName = undefined;

function sendNetEvent(channel, payload) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send(channel, payload);
  }
}

function toPortInfo(port) {
  return {
    portId: port.portId,
    portName: port.portName,
    displayName: port.displayName || port.portName,
    vendorId: port.vendorId ?? null,
    productId: port.productId ?? null,
  };
}

/**
 * Parses the output of `reg query HKLM\HARDWARE\DEVICEMAP /s` and returns the names of the
 * attached ports. They are the values of the SERIALCOMM section:
 *     HKEY_LOCAL_MACHINE\HARDWARE\DEVICEMAP\SERIALCOMM
 *         \Device\Serial2    REG_SZ    COM11
 * With no port attached that section is absent altogether.
 */
function parseSerialCommNames(stdout) {
  const names = [];
  let inSection = false;
  for (const rawLine of String(stdout || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (/^HKEY_/i.test(line)) {
      inSection = line.toUpperCase() === SERIALCOMM_SECTION;
      continue;
    }
    if (!inSection) continue;
    const match = /^\S+\s+REG_SZ\s+(COM\d+)$/i.exec(line);
    if (match) names.push(match[1].toUpperCase());
  }
  return names.sort();
}

/**
 * `reg.exe` writes its output in the system's code page, not UTF-8, so a device name in
 * Chinese would be garbled. The decoder for that code page is looked up once.
 */
function registryDecoder() {
  if (!registryDecoderPromise) {
    registryDecoderPromise = new Promise((resolve) => {
      execFile(
        'reg.exe',
        ['query', 'HKLM\\SYSTEM\\CurrentControlSet\\Control\\Nls\\CodePage', '/v', 'ACP'],
        { windowsHide: true, timeout: 5000, encoding: 'utf8' },
        (error, stdout) => {
          const codePage = error ? null : /\bACP\s+REG_SZ\s+(\d+)/.exec(stdout)?.[1];
          resolve(new TextDecoder(CODE_PAGE_ENCODINGS[codePage] ?? 'utf-8'));
        }
      );
    });
  }
  return registryDecoderPromise;
}

/** Runs `reg.exe` and returns its output as text. Resolves to null when the read failed. */
async function runRegQuery(args) {
  const decoder = await registryDecoder();
  return new Promise((resolve) => {
    execFile('reg.exe', ['query', ...args], { windowsHide: true, timeout: 15000, encoding: 'buffer' }, (error, stdout) => {
      if (error) {
        resolve(null);
        return;
      }
      resolve(Buffer.isBuffer(stdout) ? decoder.decode(stdout) : String(stdout));
    });
  });
}

/**
 * Reads the names of the attached ports. The parent key is queried because it always
 * exists: a query of SERIALCOMM itself fails both when no port is attached and when the
 * read fails, and those two must not be confused. Resolves to null when the list could not
 * be read.
 */
async function queryAttachedPortNames() {
  const output = await runRegQuery([DEVICEMAP_KEY, '/s']);
  return output === null ? null : parseSerialCommNames(output);
}

/**
 * Parses `reg query HKLM\SYSTEM\CurrentControlSet\Enum /s /d /f "<port>"` and returns what
 * it says about the device behind a port. Output looks like:
 *   HKEY_LOCAL_MACHINE\SYSTEM\CurrentControlSet\Enum\USB\VID_1A86&PID_55D4\5C8D070892
 *       FriendlyName    REG_SZ    USB-Enhanced-SERIAL CH9102 (COM11)
 */
function parsePortDetails(stdout, portName) {
  let keyPath = '';
  for (const line of String(stdout || '').split(/\r?\n/)) {
    if (/^HKEY_/i.test(line)) {
      keyPath = line.trim();
      continue;
    }
    const match = /^\s*FriendlyName\s+REG_SZ\s+(.*)$/i.exec(line);
    if (!match || !match[1].includes(`(${portName})`)) continue;
    const usb = /VID_([0-9A-F]{4})&PID_([0-9A-F]{4})/i.exec(keyPath);
    return {
      portId: '',
      portName,
      displayName: match[1].trim(),
      vendorId: usb ? usb[1].toLowerCase() : null,
      productId: usb ? usb[2].toLowerCase() : null,
    };
  }
  return null;
}

/** Finds the device name of a port that Chromium has not enumerated yet. */
async function lookupPortDetails(portName) {
  const output = await runRegQuery(['HKLM\\SYSTEM\\CurrentControlSet\\Enum', '/s', '/d', '/f', portName]);
  return output === null ? null : parsePortDetails(output, portName);
}

const sameNames = (a, b) => a.length === b.length && a.every((name, i) => name === b[i]);

/** Hands the current list to the renderer and remembers what is known about each port. */
function publishSerialPorts() {
  serialPortsCache = livePortNames.map((portName) => {
    const known = serialPortDetails.get(portName);
    return known ? { ...known, portName } : { portId: '', portName, displayName: portName, vendorId: null, productId: null };
  });
  sendNetEvent('desktop:serial-ports', serialPortsCache);
}

/**
 * Applies a list read from the registry. A list with no port at all is only believed on
 * the second read in a row, so one bad read cannot close an open port.
 */
function applyLivePortNames(names) {
  if (names.length === 0 && livePortNames.length > 0 && !emptyListSeenOnce) {
    emptyListSeenOnce = true;
    return;
  }
  emptyListSeenOnce = false;
  if (sameNames(names, livePortNames)) return;
  livePortNames = names;
  publishSerialPorts();

  // Names that arrived without Chromium's enumeration get their device name from the registry.
  for (const portName of names) {
    if (serialPortDetails.has(portName)) continue;
    lookupPortDetails(portName).then((details) => {
      if (!details || serialPortDetails.has(portName)) return;
      serialPortDetails.set(portName, details);
      if (livePortNames.includes(portName)) publishSerialPorts();
    });
  }
}

function startPortPolling() {
  if (process.platform !== 'win32' || portPollTimer) return;
  portPollTimer = setInterval(async () => {
    if (portPollBusy) return;
    portPollBusy = true;
    try {
      const names = await queryAttachedPortNames();
      if (names) applyLivePortNames(names);
    } finally {
      portPollBusy = false;
    }
  }, PORT_POLL_INTERVAL_MS);
}

/**
 * The Web Serial chooser is not shown. Every `requestPort()` call lands here instead: the
 * port list is refreshed from Chromium and pushed to the renderer, and the port is chosen
 * by the name the renderer asked for. When the renderer asked for enumeration only, the
 * request is cancelled, which makes `requestPort()` reject and leaves the list behind.
 */
function registerSerialPortHandlers(ses) {
  ses.setPermissionCheckHandler((_webContents, permission) => {
    if (permission === 'serial') return true;
    return false;
  });

  ses.setDevicePermissionHandler((details) => {
    if (details.deviceType === 'serial') return true;
    return false;
  });

  ses.on('select-serial-port', (event, portList, _webContents, callback) => {
    event.preventDefault();
    let ports = [];
    if (Array.isArray(portList)) {
      ports = portList.map(toPortInfo);
      for (const port of ports) serialPortDetails.set(port.portName, port);
      emptyListSeenOnce = false;
      livePortNames = ports.map((port) => port.portName).sort();
      publishSerialPorts();
    }
    const wanted = wantedSerialPortName;
    wantedSerialPortName = undefined;
    // Chosen from Chromium's own list: a port the registry reported but Chromium has not
    // seen before only gets the id needed to open it from this list.
    const chosen =
      wanted === undefined
        ? undefined
        : wanted === ''
          ? ports[0]
          : ports.find((p) => p.portName === wanted);
    callback(chosen ? chosen.portId : '');
  });
}

ipcMain.handle('desktop:serial-set-choice', (_event, portName) => {
  wantedSerialPortName =
    portName === '' || (typeof portName === 'string' && portName) ? portName : undefined;
  return { ok: true };
});

ipcMain.handle('desktop:get-serial-ports', () => serialPortsCache);

function closeActiveSockets() {
  if (activeTcpSocket) {
    try {
      activeTcpSocket.destroy();
    } catch (_) {
      // ignore
    }
    activeTcpSocket = null;
  }
  if (activeUdpSocket) {
    try {
      activeUdpSocket.close();
    } catch (_) {
      // ignore
    }
    activeUdpSocket = null;
  }
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 1080,
    minHeight: 720,
    title: 'SerialPulse · 串口调试助手 + TCP/UDP',
    backgroundColor: '#0B0E14',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });

  const devUrl = process.env.ELECTRON_START_URL;
  if (devUrl) {
    mainWindow.loadURL(devUrl);
  } else {
    mainWindow.loadFile(path.join(__dirname, '..', 'dist', 'index.html'));
  }

  mainWindow.on('closed', () => {
    closeActiveSockets();
    mainWindow = null;
  });
}

ipcMain.handle('desktop:set-always-on-top', (_event, flag) => {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.setAlwaysOnTop(Boolean(flag));
    return mainWindow.isAlwaysOnTop();
  }
  return false;
});

ipcMain.handle('desktop:net-connect', async (_event, { mode, host, port }) => {
  closeActiveSockets();

  if (mode === 'tcp-client') {
    return new Promise((resolve) => {
      const socket = new net.Socket();
      activeTcpSocket = socket;

      const onError = (err) => {
        sendNetEvent('desktop:net-status', {
          connected: false,
          message: `TCP 错误: ${err.message}`,
        });
        resolve({ ok: false, error: err.message });
      };

      socket.once('error', onError);
      socket.connect(Number(port) || 9000, host || '127.0.0.1', () => {
        socket.removeListener('error', onError);
        sendNetEvent('desktop:net-status', {
          connected: true,
          message: `已连接 TCP ${host}:${port}`,
        });
        resolve({ ok: true });
      });

      socket.on('data', (chunk) => {
        sendNetEvent('desktop:net-data', Array.from(chunk));
      });

      socket.on('error', (err) => {
        sendNetEvent('desktop:net-status', {
          connected: false,
          message: `TCP 连接异常: ${err.message}`,
        });
      });

      socket.on('close', () => {
        if (activeTcpSocket === socket) activeTcpSocket = null;
        sendNetEvent('desktop:net-status', {
          connected: false,
          message: 'TCP 连接已关闭',
        });
      });
    });
  }

  if (mode === 'udp') {
    return new Promise((resolve) => {
      const sock = dgram.createSocket('udp4');
      activeUdpSocket = sock;
      udpTarget = { host: host || '127.0.0.1', port: Number(port) || 9001 };

      sock.on('message', (msg) => {
        sendNetEvent('desktop:net-data', Array.from(msg));
      });

      sock.on('error', (err) => {
        sendNetEvent('desktop:net-status', {
          connected: false,
          message: `UDP 错误: ${err.message}`,
        });
        resolve({ ok: false, error: err.message });
      });

      sock.bind(0, () => {
        sendNetEvent('desktop:net-status', {
          connected: true,
          message: `UDP 就绪 -> ${udpTarget.host}:${udpTarget.port}`,
        });
        resolve({ ok: true });
      });
    });
  }

  return { ok: false, error: 'Unsupported network mode' };
});

ipcMain.handle('desktop:net-send', async (_event, byteArray) => {
  const buf = Buffer.from(byteArray || []);
  if (activeTcpSocket && !activeTcpSocket.destroyed) {
    return new Promise((resolve) => {
      activeTcpSocket.write(buf, (err) => {
        resolve(err ? { ok: false, error: err.message } : { ok: true });
      });
    });
  }
  if (activeUdpSocket) {
    return new Promise((resolve) => {
      activeUdpSocket.send(buf, udpTarget.port, udpTarget.host, (err) => {
        resolve(err ? { ok: false, error: err.message } : { ok: true });
      });
    });
  }
  return { ok: false, error: 'Socket not connected' };
});

ipcMain.handle('desktop:net-disconnect', async () => {
  closeActiveSockets();
  return { ok: true };
});

app.whenReady().then(() => {
  registerSerialPortHandlers(session.defaultSession);
  startPortPolling();
  createWindow();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  closeActiveSockets();
  if (process.platform !== 'darwin') app.quit();
});

// The parts that do not need Electron, for the tests in test/main-serial-ports.test.cjs.
module.exports = {
  parseSerialCommNames,
  parsePortDetails,
  applyLivePortNames,
  queryAttachedPortNames,
  lookupPortDetails,
  stopPortPolling: () => {
    clearInterval(portPollTimer);
    portPollTimer = null;
  },
  getSerialPorts: () => serialPortsCache,
};
