'use strict';

require('../helpers/env');

const test = require('node:test');
const assert = require('node:assert/strict');
const net = require('net');
const os = require('os');

const { selectPhysicalNic, findFreePort, parseArgs, probeSubnet, resolveTrackerUrl } = require('../../peer/daemon');

const VIRTUAL_RE = /^(vmnet|vEthernet|VirtualBox|VMware|Hyper-V|docker|br-|veth|virbr|utun|tun\d|tap\d|vboxnet|wsl|loopback|lo\d)/i;

test('CLI argument parser handles --key value, --key=value and flags', () => {
  const args = parseArgs([
    '--mode',
    'virtual',
    '--pin=849210',
    '--virtual',
    '--port',
    '5003',
    '--name',
    'Virtual-Peer-03',
  ]);
  assert.equal(args.mode, 'virtual');
  assert.equal(args.pin, '849210');
  assert.equal(args.virtual, true);
  assert.equal(args.port, '5003');
  assert.equal(args.name, 'Virtual-Peer-03');
});

test('physical NIC selector never picks loopback, APIPA or virtual adapters', () => {
  const nic = selectPhysicalNic();
  assert.ok(nic && typeof nic.address === 'string');
  assert.equal(/^127\./.test(nic.address), false, `loopback selected: ${nic.address}`);
  assert.equal(/^169\.254\./.test(nic.address), false, `APIPA selected: ${nic.address}`);
  assert.equal(VIRTUAL_RE.test(nic.name), false, `virtual adapter selected: ${nic.name}`);

  const candidates = [];
  for (const [name, list] of Object.entries(os.networkInterfaces())) {
    for (const addr of list || []) {
      if ((addr.family === 'IPv4' || addr.family === 4) && !addr.internal) candidates.push(name);
    }
  }
  if (candidates.length === 0) {
    // Headless machine: the documented loopback fallback is acceptable.
    assert.equal(nic.address, '127.0.0.1');
  }
});

test('findFreePort returns a bindable port inside the peer range', async () => {
  const port = await findFreePort(5001, 5099);
  assert.ok(port >= 5001 && port <= 5099);
  await new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(port, '0.0.0.0', () => server.close(resolve));
  });
});

test('subnet probe is a no-op for a virtual loopback NIC', async () => {
  const found = await probeSubnet({ address: '127.0.0.1' }, 41234);
  assert.equal(found, null);
});

test('explicit tracker URL wins over discovery', async () => {
  const explicit = await resolveTrackerUrl({
    args: { tracker: '192.168.1.50' },
    config: { peer: {}, tracker: { port: 4000 } },
    nic: { address: '192.168.1.10' },
    virtual: false,
    log: () => {},
  });
  assert.equal(explicit, 'http://192.168.1.50:4000');

  const withScheme = await resolveTrackerUrl({
    args: { tracker: 'http://10.0.0.5:4000' },
    config: { peer: {}, tracker: { port: 4000 } },
    nic: { address: '10.0.0.10' },
    virtual: false,
    log: () => {},
  });
  assert.equal(withScheme, 'http://10.0.0.5:4000');
});

test('virtual mode defaults to the loopback tracker', async () => {
  const url = await resolveTrackerUrl({
    args: {},
    config: { peer: {}, tracker: { port: 4000 } },
    nic: { address: '127.0.0.1' },
    virtual: true,
    log: () => {},
  });
  assert.equal(url, 'http://127.0.0.1:4000');
});
