const test = require('node:test');
const { after } = require('node:test');
const assert = require('node:assert/strict');
const Module = require('module');
const path = require('node:path');

// Load electron/main.cjs with a stand-in `electron` module and a stand-in `reg.exe`, so the
// port list logic can be driven the way Windows and the renderer drive it.
let onReady = null;
const sentEvents = [];
const ipcHandlers = {};
const sessionHandlers = {};
let nextRegOutput = { stdout: '', error: null };
const regCalls = [];

const electronStub = {
  app: {
    whenReady: () => ({ then: (cb) => (onReady = cb) }),
    on: () => {},
    quit: () => {},
  },
  BrowserWindow: class {
    constructor() {
      this.isDestroyed = () => false;
      this.webContents = { send: (channel, payload) => sentEvents.push({ channel, payload }) };
      this.loadFile = () => {};
      this.on = () => {};
    }
  },
  ipcMain: { handle: (channel, fn) => (ipcHandlers[channel] = fn) },
  session: {
    defaultSession: {
      setPermissionCheckHandler() {},
      setDevicePermissionHandler() {},
      on: (name, fn) => (sessionHandlers[name] = fn),
    },
  },
};

const childProcessStub = {
  execFile: (_file, args, _options, callback) => {
    regCalls.push(args.join(' '));
    const reply = nextRegOutput;
    // Every query but the first in a row answers with the next prepared output.
    setImmediate(() => callback(reply.error, reply.stdout, ''));
  },
};

const originalLoad = Module._load;
Module._load = function (request, ...rest) {
  if (request === 'electron') return electronStub;
  if (request === 'child_process') return childProcessStub;
  return originalLoad.call(this, request, ...rest);
};

const main = require(path.resolve(__dirname, '..', 'electron', 'main.cjs'));
Module._load = originalLoad;
// The app polls the port list forever; the test stops it once it is done.
after(() => main.stopPortPolling());

// The registry as this looks with a CH9102 adapter and a J-Link attached. The other
// sections are what else lives under DEVICEMAP.
const REGISTRY_TWO_PORTS = `
HKEY_LOCAL_MACHINE\\HARDWARE\\DEVICEMAP\\PARPORTS

HKEY_LOCAL_MACHINE\\HARDWARE\\DEVICEMAP\\SERIALCOMM
    \\Device\\Serial2    REG_SZ    COM11
    \\Device\\JLinkCDC1    REG_SZ    COM15

HKEY_LOCAL_MACHINE\\HARDWARE\\DEVICEMAP\\VIDEO
    \\Device\\Video0    REG_SZ    \\Device\\VideoNT

`;
const REGISTRY_ONE_PORT = `
HKEY_LOCAL_MACHINE\\HARDWARE\\DEVICEMAP\\SERIALCOMM
    \\Device\\JLinkCDC1    REG_SZ    COM15

`;
const REGISTRY_NO_PORT = `
HKEY_LOCAL_MACHINE\\HARDWARE\\DEVICEMAP\\PARPORTS

HKEY_LOCAL_MACHINE\\HARDWARE\\DEVICEMAP\\VIDEO
`;
const ENUM_OUTPUT = `
HKEY_LOCAL_MACHINE\\SYSTEM\\CurrentControlSet\\Enum\\USB\\VID_1A86&PID_55D4\\5C8D070892
    FriendlyName    REG_SZ    USB-Enhanced-SERIAL CH9102 (COM11)

End of search: 1 match(es)
`;
const chromiumPorts = [
  { portId: 'usb#vid_1a86', portName: 'COM11', displayName: 'USB-Enhanced-SERIAL CH9102 (COM11)', vendorId: '1a86', productId: '55d4' },
  { portId: 'usb#vid_1366', portName: 'COM15', displayName: 'JLink CDC UART Port (COM15)', vendorId: '1366', productId: '1015' },
];
const regError = (code) => Object.assign(new Error('reg.exe failed'), { code });
const tick = () => new Promise((resolve) => setImmediate(resolve));

test('the registry output is read into port names', () => {
  assert.deepEqual(main.parseSerialCommNames(REGISTRY_TWO_PORTS), ['COM11', 'COM15']);
  assert.deepEqual(main.parseSerialCommNames(REGISTRY_NO_PORT), [], 'no SERIALCOMM section: no port attached');
  assert.deepEqual(main.parseSerialCommNames(''), []);
});

test('the device name and USB ids are read from the enumeration output', () => {
  assert.deepEqual(main.parsePortDetails(ENUM_OUTPUT, 'COM11'), {
    portId: '',
    portName: 'COM11',
    displayName: 'USB-Enhanced-SERIAL CH9102 (COM11)',
    vendorId: '1a86',
    productId: '55d4',
  });
  assert.equal(main.parsePortDetails(ENUM_OUTPUT, 'COM15'), null, 'a name that is not in the output');
});

test('a registry read that fails is not mistaken for "no ports"', async () => {
  // Both would be exit code 1 with no output; a failed read must stay "unknown".
  nextRegOutput = { stdout: '', error: Object.assign(new Error('timed out'), { killed: true }) };
  assert.equal(await main.queryAttachedPortNames(), null);
  nextRegOutput = { stdout: '', error: Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' }) };
  assert.equal(await main.queryAttachedPortNames(), null);
  nextRegOutput = { stdout: '', error: regError(1) };
  assert.equal(await main.queryAttachedPortNames(), null);
  // No port attached: the parent key is still there, the section is not.
  nextRegOutput = { stdout: REGISTRY_NO_PORT, error: null };
  assert.deepEqual(await main.queryAttachedPortNames(), []);
});

test('before anything is known the renderer can ask for the list and gets nothing', () => {
  onReady();
  assert.deepEqual(main.getSerialPorts(), []);
});

test('a list read from the registry is handed to the renderer, with the device name looked up', async () => {
  nextRegOutput = { stdout: REGISTRY_TWO_PORTS, error: null };
  const names = await main.queryAttachedPortNames();
  // The lookup of a device name is answered by a different registry query.
  nextRegOutput = { stdout: ENUM_OUTPUT, error: null };
  main.applyLivePortNames(names);
  // Not enumerated by Chromium yet: the names are there, the device names are looked up.
  assert.deepEqual(
    main.getSerialPorts().map((p) => p.portName),
    ['COM11', 'COM15']
  );
  await tick();
  await tick();
  const ports = main.getSerialPorts();
  assert.equal(ports[0].portId, '', 'only Chromium can supply the id needed to open a port');
  assert.equal(ports[0].displayName, 'USB-Enhanced-SERIAL CH9102 (COM11)');
  assert.equal(ports[0].vendorId, '1a86');
  assert.equal(ports[1].displayName, 'COM15', 'nothing found for this one');
});

test('an unchanged list is not sent again', () => {
  const before = sentEvents.length;
  main.applyLivePortNames(['COM11', 'COM15']);
  assert.equal(sentEvents.length, before);
});

test('unplugging: the port leaves the list', () => {
  main.applyLivePortNames(['COM15']);
  assert.deepEqual(
    main.getSerialPorts().map((p) => p.portName),
    ['COM15']
  );
});

test('plugging back in: the port is back in the list', () => {
  main.applyLivePortNames(['COM11', 'COM15']);
  assert.equal(main.getSerialPorts().length, 2);
});

test('an empty list is only believed on the second read in a row', () => {
  main.applyLivePortNames([]);
  assert.equal(main.getSerialPorts().length, 2, 'one empty read changes nothing');
  main.applyLivePortNames(['COM11', 'COM15']);
  main.applyLivePortNames([]);
  main.applyLivePortNames([]);
  assert.deepEqual(main.getSerialPorts(), []);
  // From empty to empty, and a list that is not empty, need no confirmation.
  main.applyLivePortNames(['COM15']);
  assert.equal(main.getSerialPorts().length, 1);
});

test("Chromium's enumeration adds the id and the device name of each port", () => {
  let chosen = '__not called__';
  sentEvents.length = 0;
  sessionHandlers['select-serial-port']({ preventDefault() {} }, chromiumPorts, {}, (portId) => (chosen = portId));
  assert.equal(chosen, '');
  assert.deepEqual(
    main.getSerialPorts().map((p) => [p.portName, p.portId]),
    [
      ['COM11', 'usb#vid_1a86'],
      ['COM15', 'usb#vid_1366'],
    ]
  );
});

test('a port the registry reported but Chromium has not enumerated is opened by its id', () => {
  ipcHandlers['desktop:serial-set-choice']({}, 'COM11');
  let chosen = '__not called__';
  sessionHandlers['select-serial-port']({ preventDefault() {} }, chromiumPorts, {}, (portId) => (chosen = portId));
  assert.equal(chosen, 'usb#vid_1a86');
  assert.deepEqual(
    main.getSerialPorts().map((p) => [p.portName, p.portId]),
    [['COM11', 'usb#vid_1a86'], ['COM15', 'usb#vid_1366']]
  );
});

test('the list comes from the registry, read again and again', async () => {
  nextRegOutput = { stdout: REGISTRY_ONE_PORT, error: null };
  const names = await main.queryAttachedPortNames();
  assert.deepEqual(names, ['COM15']);
  assert.ok(regCalls.some((args) => args.includes('HKLM\\HARDWARE\\DEVICEMAP /s')));
  assert.ok(regCalls.some((args) => args.includes('/f COM11')), 'the device name of a new port is looked up');
});
