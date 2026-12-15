const { app, BrowserWindow, ipcMain, session } = require('electron');
const path = require('path');
const net = require('net');
const dgram = require('dgram');

let mainWindow = null;
let activeTcpSocket = null;
let activeUdpSocket = null;
let udpTarget = { host: '127.0.0.1', port: 9001 };

// Ports found by the most recent `navigator.serial.requestPort()` call, and the port the
// renderer wants that call to resolve to:
//   undefined        -> cancel the request (enumeration only)
//   ''               -> the first port found
//   otherwise        -> the port with that name, e.g. "COM5"
let serialPortsCache = [];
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
 * The Web Serial chooser is not shown. Every `requestPort()` call lands here instead: the
 * port list is cached and pushed to the renderer, and the port is chosen by the name the
 * renderer asked for. When the renderer asked for enumeration only, the request is
 * cancelled, which makes `requestPort()` reject and leaves the list behind.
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
    if (Array.isArray(portList)) {
      serialPortsCache = portList.map(toPortInfo);
      sendNetEvent('desktop:serial-ports', serialPortsCache);
    }
    const wanted = wantedSerialPortName;
    wantedSerialPortName = undefined;
    const chosen =
      wanted === undefined
        ? undefined
        : wanted === ''
          ? serialPortsCache[0]
          : serialPortsCache.find((p) => p.portName === wanted);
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
  createWindow();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  closeActiveSockets();
  if (process.platform !== 'darwin') app.quit();
});
