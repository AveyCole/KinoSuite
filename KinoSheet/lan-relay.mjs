// KinoSheet LAN relay — lets KinoSheet instances on the same local network
// co-edit one workbook with no cloud, no account, no external server.
//
// Run on any machine on the network that has Node.js (no dependencies):
//     node lan-relay.mjs [port]        (default port 8765)
//
// Then in each KinoSheet: Tools -> Co-editing (LAN)... -> enter the same
// session code and the relay URL ws://<this machine's LAN IP>:<port>
// (find the LAN IP with `ipconfig` on Windows / `ip addr` on Linux).
// Same-machine tabs do not need the relay: they sync via BroadcastChannel.
//
// Protocol: plain WebSocket text frames carrying JSON. First message from a
// client must be {type:'join-room', room:'<session code>', name:'...'}.
// Every later message is broadcast verbatim to the other clients in the
// same room. The relay never reads, stores or modifies workbook content.
import http from 'node:http';
import crypto from 'node:crypto';

const PORT = Number(process.argv[2] || 8765);
const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

// room -> Set<socket>
const rooms = new Map();
const clients = new Set();

function wsAccept(key) {
  return crypto.createHash('sha1').update(key + GUID).digest('base64');
}

function sendFrame(sock, payload, opcode = 1) {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload));
  let header;
  const len = data.length;
  if (len < 126) {
    header = Buffer.from([0x80 | opcode, len]);
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  try { sock.write(Buffer.concat([header, data])); } catch { /* socket gone */ }
}

function handleMessage(sock, text) {
  let msg;
  try { msg = JSON.parse(text); } catch { return; }
  if (msg && msg.type === 'join-room' && typeof msg.room === 'string') {
    const room = msg.room.toUpperCase().slice(0, 12);
    if (sock._room) rooms.get(sock._room)?.delete(sock);
    sock._room = room;
    sock._name = typeof msg.name === 'string' ? msg.name.slice(0, 40) : 'Peer';
    if (!rooms.has(room)) rooms.set(room, new Set());
    rooms.get(room).add(sock);
    console.log(`[${new Date().toLocaleTimeString()}] ${sock._name} joined room ${room} (${rooms.get(room).size} in room)`);
    return;
  }
  // Broadcast to the rest of the room (or to everyone if no room yet).
  const peers = sock._room ? rooms.get(sock._room) : clients;
  if (!peers) return;
  for (const peer of [...peers]) {
    if (peer !== sock && !peer.destroyed) sendFrame(peer, text);
  }
}

// Minimal WebSocket frame parser with fragmentation + ping/pong + close.
function attachSocket(sock) {
  sock._buf = Buffer.alloc(0);
  sock._fragments = [];
  clients.add(sock);
  sock.on('data', (chunk) => {
    sock._buf = Buffer.concat([sock._buf, chunk]);
    while (true) {
      const buf = sock._buf;
      if (buf.length < 2) return;
      const fin = (buf[0] & 0x80) !== 0;
      const opcode = buf[0] & 0x0f;
      const masked = (buf[1] & 0x80) !== 0;
      let len = buf[1] & 0x7f;
      let off = 2;
      if (len === 126) {
        if (buf.length < 4) return;
        len = buf.readUInt16BE(2);
        off = 4;
      } else if (len === 127) {
        if (buf.length < 10) return;
        len = Number(buf.readBigUInt64BE(2));
        off = 10;
      }
      const maskLen = masked ? 4 : 0;
      if (buf.length < off + maskLen + len) return;
      let payload = buf.subarray(off + maskLen, off + maskLen + len);
      if (masked) {
        const mask = buf.subarray(off, off + 4);
        const unmasked = Buffer.alloc(len);
        for (let i = 0; i < len; i++) unmasked[i] = payload[i] ^ mask[i % 4];
        payload = unmasked;
      }
      sock._buf = buf.subarray(off + maskLen + len);
      if (opcode === 9) { sendFrame(sock, payload, 10); continue; } // ping -> pong
      if (opcode === 8) { sock.end(); return; } // close
      if (opcode === 0 || opcode === 1 || opcode === 2) {
        sock._fragments.push(payload);
        if (fin) {
          const full = Buffer.concat(sock._fragments);
          sock._fragments = [];
          if (opcode === 1 || sock._fragments.length === 0) handleMessage(sock, full.toString('utf8'));
        }
      }
    }
  });
  const drop = () => {
    clients.delete(sock);
    if (sock._room) {
      const set = rooms.get(sock._room);
      if (set) { set.delete(sock); if (!set.size) rooms.delete(sock._room); }
    }
  };
  sock.on('close', drop);
  sock.on('error', drop);
}

const server = http.createServer((req, res) => {
  if (req.url === '/' || req.url === '/status') {
    const rows = [...rooms.entries()].map(([room, set]) =>
      `<tr><td>${room}</td><td>${set.size}</td><td>${[...set].map((s) => s._name || 'Peer').join(', ')}</td></tr>`).join('');
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end(`<!DOCTYPE html><html><head><meta charset="utf-8"><title>KinoSheet LAN relay</title></head><body style="font-family:sans-serif">`
      + `<h1>KinoSheet LAN relay</h1><p>Running on port ${PORT}. ${clients.size} client(s) connected.</p>`
      + `<table border="1" cellpadding="6"><tr><th>Session</th><th>Peers</th><th>Names</th></tr>${rows || '<tr><td colspan="3">No active sessions</td></tr>'}</table>`
      + `<p>Join from KinoSheet: Tools &rarr; Co-editing (LAN)&hellip; with relay URL <code>ws://${req.headers.host}</code>.</p></body></html>`);
    return;
  }
  res.writeHead(404);
  res.end('Not found');
});

server.on('upgrade', (req, sock) => {
  const key = req.headers['sec-websocket-key'];
  if (!key) { sock.destroy(); return; }
  sock.write(
    'HTTP/1.1 101 Switching Protocols\r\n' +
    'Upgrade: websocket\r\n' +
    'Connection: Upgrade\r\n' +
    `Sec-WebSocket-Accept: ${wsAccept(key)}\r\n\r\n`);
  attachSocket(sock);
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`KinoSheet LAN relay listening on 0.0.0.0:${PORT}`);
  console.log(`Status page: http://localhost:${PORT}/`);
  console.log('Join from KinoSheet with the relay URL ws://<this machine IP>:' + PORT);
});
