// Finding analyzers on the local network, with nothing typed in.
//
// This is what VISA does to find LAN instruments: broadcast an ONC-RPC
// portmapper GETPORT for the VXI-11 core program over UDP to port 111, and
// every VXI-11 instrument on the segment answers with the TCP port of its core
// channel. Each responder is then asked *IDN? over a VXI-11 link, and nothing
// else: no clear, no settings, because most of what answers is somebody else's
// instrument. Some switches and Wi-Fi bridges drop broadcasts, so when nothing
// answers the fallback is to knock on TCP 111 across the interface's own /24.
//
// Carried over from RAFT's lib/discovery.js. UNVERIFIED on a real Siglent: a
// real SVA1015X does serve VXI-11 through the port mapper on TCP 111; whether
// it also answers the UDP broadcast has not been seen. The fallback covers it
// if it does not.

import dgram from 'node:dgram';
import net from 'node:net';
import os from 'node:os';
import { Vxi11Client } from './vxi11.js';

const PORTMAP_PORT = 111;
const DEVICE_CORE_PROG = 395183;
/** The fallback never knocks on more than one /24: 254 addresses. */
const SCAN_PREFIX = 24;

const ipToInt = (ip) => ip.split('.').reduce((n, o) => (n << 8) + Number(o), 0) >>> 0;
const intToIp = (n) => [24, 16, 8, 0].map((s) => (n >>> s) & 255).join('.');

/** IPv4, non-loopback interfaces, with what discovery needs to know. */
export function listNics() {
  const out = [];
  for (const [name, addrs] of Object.entries(os.networkInterfaces())) {
    for (const a of addrs ?? []) {
      if (a.family !== 'IPv4' && a.family !== 4) continue;
      if (a.internal || a.address.startsWith('169.254.')) continue;
      const ip = ipToInt(a.address);
      const mask = ipToInt(a.netmask);
      const prefix = a.cidr ? Number(a.cidr.split('/')[1]) : 32 - Math.log2((~mask >>> 0) + 1);
      // a point-to-point link (a VPN tunnel, say) has no segment to broadcast on
      if (prefix >= 31) continue;
      out.push({
        name,
        address: a.address,
        netmask: a.netmask,
        prefix,
        broadcast: intToIp((ip | ~mask) >>> 0),
      });
    }
  }
  return out;
}

function getPortCall(xid) {
  const b = Buffer.alloc(56);
  [xid, 0, 2, 100000, 2, 3, 0, 0, 0, 0, DEVICE_CORE_PROG, 1, 6, 0].forEach((v, i) =>
    b.writeUInt32BE(v >>> 0, i * 4)
  );
  return b;
}

/**
 * UDP broadcast GETPORT on one interface. Resolves with a Map of the addresses
 * that answered to the VXI-11 core port each one gave. Never rejects.
 */
export function broadcastPortmap(nic, { waitMs = 1_200, portmapPort = PORTMAP_PORT } = {}) {
  return new Promise((resolve) => {
    const found = new Map();
    const xid = (Math.random() * 0x7fffffff) >>> 0;
    const socket = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    const timers = [];
    let closed = false;
    const finish = () => {
      if (closed) return;
      closed = true;
      timers.forEach(clearTimeout);
      try {
        socket.close();
      } catch {}
      resolve(found);
    };
    // a send on a socket that an error already closed throws, and inside a
    // timer that would take the whole plugin down
    const send = (call) => {
      if (closed) return;
      try {
        socket.send(call, portmapPort, nic.broadcast, (err) => err && finish());
      } catch {
        finish();
      }
    };
    socket.on('error', finish);
    socket.on('message', (msg, rinfo) => {
      if (msg.length < 28 || msg.readUInt32BE(0) !== xid) return;
      // xid, REPLY, MSG_ACCEPTED, verf{flavor,len,body}, accept_stat, port
      const verfLen = msg.readUInt32BE(16);
      const at = 20 + verfLen + ((4 - (verfLen % 4)) % 4);
      if (msg.length < at + 8 || msg.readUInt32BE(at) !== 0) return;
      const port = msg.readUInt32BE(at + 4);
      if (port !== 0) found.set(rinfo.address, port);
    });
    socket.bind({ address: nic.address, port: 0 }, () => {
      try {
        socket.setBroadcast(true);
      } catch {
        return finish();
      }
      const call = getPortCall(xid);
      // twice, because a single lost datagram is common on busy show networks
      send(call);
      timers.push(setTimeout(() => send(call), 300), setTimeout(finish, waitMs));
    });
  });
}

/** The addresses the fallback would knock on: the interface's own /24, less itself. */
export function scanHosts(nic) {
  const prefix = Math.max(nic.prefix, SCAN_PREFIX);
  if (prefix >= 31) return [];
  const mask = (~0 << (32 - prefix)) >>> 0;
  const self = ipToInt(nic.address);
  const base = (self & mask) >>> 0;
  const size = 2 ** (32 - prefix);
  const hosts = [];
  for (let i = 1; i < size - 1; i++) if (base + i !== self) hosts.push(intToIp(base + i));
  return hosts;
}

function tcpKnock(host, port, localAddress, timeoutMs) {
  return new Promise((resolve) => {
    const s = net.createConnection({ host, port, localAddress });
    const done = (ok) => {
      s.destroy();
      resolve(ok);
    };
    s.setTimeout(timeoutMs, () => done(false));
    s.once('connect', () => done(true));
    s.once('error', () => done(false));
  });
}

/** Knock on the port mapper's TCP port across the interface's /24. Resolves with who answered. */
export async function scanPortmap(nic, { timeoutMs = 400, portmapPort = PORTMAP_PORT } = {}) {
  const hosts = scanHosts(nic);
  const open = [];
  let next = 0;
  const worker = async () => {
    while (next < hosts.length) {
      const host = hosts[next++];
      if (await tcpKnock(host, portmapPort, nic.address, timeoutMs)) open.push(host);
    }
  };
  await Promise.all(Array.from({ length: 64 }, worker));
  return open;
}

/**
 * Ask one address who it is, over VXI-11. `port` is the core port its port
 * mapper gave, when known. Resolves with the identity, or null. Never rejects.
 */
export async function identify(host, { port, localAddress, timeoutMs = 2_000 } = {}) {
  const vxi = new Vxi11Client({
    host,
    ...(port ? { port } : {}),
    localAddress,
    connectTimeoutMs: timeoutMs,
    ioTimeoutMs: timeoutMs,
  });
  try {
    await vxi.connect();
    const reply = await vxi.query('*IDN?', { timeoutMs });
    const [manufacturer, model, serial, firmware] = reply.split(',').map((s) => s.trim());
    return model ? { host, manufacturer, model, serial, firmware } : null;
  } catch {
    return null;
  } finally {
    await vxi.close().catch(() => {});
  }
}
