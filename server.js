'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');

const HOST = '0.0.0.0';
const PORT = Number(process.env.PORT) || 3000;
const INDEX_PATH = path.join(__dirname, 'index.html');

const rooms = new Map();
const VALID_FIGHTERS = new Set(['akuma', 'cammy', 'juri', 'ryu', 'chunli']);
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

function sanitizeFighter(fighter) {
  return VALID_FIGHTERS.has(fighter) ? fighter : 'ryu';
}

function sanitizeUsername(value) {
  const clean = String(value || '').trim().replace(/[\r\n\t]+/g, ' ').slice(0, 18);
  return clean || 'PLAYER';
}

function generateRoomCode() {
  for (let attempt = 0; attempt < 20; attempt++) {
    let code = '';
    const bytes = crypto.randomBytes(6);
    for (let i = 0; i < 6; i++) {
      code += CODE_ALPHABET[bytes[i] % CODE_ALPHABET.length];
    }
    if (!rooms.has(code)) return code;
  }
  return crypto.randomBytes(4).toString('hex').toUpperCase();
}

function sendJson(ws, payload) {
  if (ws && ws.readyState === 1) {
    try {
      ws.send(JSON.stringify(payload));
    } catch {
      // Ignore send errors on closing sockets
    }
  }
}

function getOpenPublicRooms() {
  const list = [];
  for (const room of rooms.values()) {
    if (room.visibility === 'public' && room.clients[0] && !room.clients[1]) {
      list.push({ code: room.code, hostFighter: room.fighters[0] });
    }
  }
  return list;
}

function broadcastRoomList() {
  const payload = { type: 'room-list', rooms: getOpenPublicRooms() };
  for (const client of wss.clients) {
    if (!client._roomCode && client.readyState === 1) {
      sendJson(client, payload);
    }
  }
}

function removeFromRoom(ws, notifySelf = false) {
  const code = ws._roomCode;
  if (!code) {
    if (notifySelf) sendJson(ws, { type: 'left-room' });
    return;
  }
  ws._roomCode = null;
  ws._slot = null;

  const room = rooms.get(code);
  if (!room) {
    if (notifySelf) sendJson(ws, { type: 'left-room' });
    return;
  }

  const remaining = [];
  for (let slot = 0; slot < 2; slot++) {
    if (room.clients[slot] === ws) {
      room.clients[slot] = null;
    } else if (room.clients[slot]) {
      remaining.push(room.clients[slot]);
    }
  }

  for (const peer of remaining) {
    peer._roomCode = null;
    peer._slot = null;
    sendJson(peer, { type: 'opponent-left' });
  }

  rooms.delete(code);
  if (notifySelf) sendJson(ws, { type: 'left-room' });
}

const server = http.createServer((req, res) => {
  const urlPath = (req.url || '/').split('?')[0];
  if (urlPath === '/' || urlPath === '/index.html') {
    fs.readFile(INDEX_PATH, (err, data) => {
      if (err) {
        res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Failed to load index.html');
        return;
      }
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-cache',
      });
      res.end(data);
    });
    return;
  }

  if (urlPath.startsWith('/stages/') && /^\/stages\/[a-z0-9_-]+\.jpg$/i.test(urlPath)) {
    const filePath = path.join(__dirname, urlPath.slice(1));
    fs.readFile(filePath, (err, data) => {
      if (err) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Stage not found');
        return;
      }
      res.writeHead(200, {
        'Content-Type': 'image/jpeg',
        'Cache-Control': 'public, max-age=86400',
      });
      res.end(data);
    });
    return;
  }

  if (urlPath === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ ok: true, rooms: rooms.size }));
    return;
  }

  res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('Not Found');
});

const wss = new WebSocketServer({ server, path: '/ws' });

wss.on('connection', (ws) => {
  ws._roomCode = null;
  ws._slot = null;
  ws.isAlive = true;

  ws.on('pong', () => {
    ws.isAlive = true;
  });

  ws.on('message', (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      sendJson(ws, { type: 'error', message: 'Invalid message format.' });
      return;
    }
    if (!msg || typeof msg.type !== 'string') return;

    switch (msg.type) {
      case 'list-rooms': {
        sendJson(ws, { type: 'room-list', rooms: getOpenPublicRooms() });
        break;
      }

      case 'create': {
        removeFromRoom(ws, false);
        const code = generateRoomCode();
        const fighter = sanitizeFighter(msg.fighter);
        const username = sanitizeUsername(msg.username);
        const visibility = msg.visibility === 'public' ? 'public' : 'private';
        const room = {
          code,
          visibility,
          clients: [ws, null],
          fighters: [fighter, null],
          usernames: [username, null],
          rematchVotes: new Set(),
          resultReported: false,
        };
        rooms.set(code, room);
        ws._roomCode = code;
        ws._slot = 0;
        sendJson(ws, { type: 'room-created', room: code, visibility });
        if (visibility === 'public') broadcastRoomList();
        break;
      }

      case 'join': {
        removeFromRoom(ws, false);
        const code = String(msg.room || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8);
        const room = rooms.get(code);
        if (!room || !room.clients[0]) {
          sendJson(ws, { type: 'error', message: `Room ${code || '—'} was not found. Check the code and try again.` });
          return;
        }
        if (room.clients[1]) {
          sendJson(ws, { type: 'error', message: `Room ${code} is already full.` });
          return;
        }
        const fighter = sanitizeFighter(msg.fighter);
        const username = sanitizeUsername(msg.username);
        room.clients[1] = ws;
        room.fighters[1] = fighter;
        room.usernames[1] = username;
        room.rematchVotes.clear();
        room.resultReported = false;
        ws._roomCode = code;
        ws._slot = 1;

        const players = [room.fighters[0], room.fighters[1]];
        const usernames = [room.usernames[0], room.usernames[1]];
        sendJson(room.clients[0], { type: 'match-ready', room: code, slot: 0, players, usernames });
        sendJson(room.clients[1], { type: 'match-ready', room: code, slot: 1, players, usernames });
        if (room.visibility === 'public') broadcastRoomList();
        break;
      }

      case 'leave': {
        removeFromRoom(ws, true);
        break;
      }

      case 'input': {
        const room = ws._roomCode ? rooms.get(ws._roomCode) : null;
        if (!room) return;
        const peer = room.clients[1 - ws._slot];
        if (peer) {
          sendJson(peer, {
            type: 'input',
            slot: ws._slot,
            seq: msg.seq,
            input: msg.input,
          });
        }
        break;
      }

      case 'action': {
        const room = ws._roomCode ? rooms.get(ws._roomCode) : null;
        if (!room) return;
        const peer = room.clients[1 - ws._slot];
        if (peer) {
          sendJson(peer, {
            type: 'action',
            slot: ws._slot,
            action: msg.action,
            direction: msg.direction,
            crouching: Boolean(msg.crouching),
            overhead: Boolean(msg.overhead),
          });
        }
        break;
      }

      case 'snapshot': {
        const room = ws._roomCode ? rooms.get(ws._roomCode) : null;
        if (!room || ws._slot !== 0) return;
        const peer = room.clients[1];
        if (peer) {
          sendJson(peer, {
            type: 'snapshot',
            seq: msg.seq,
            fighters: msg.fighters,
            projectiles: msg.projectiles,
            timer: msg.timer,
          });
        }
        break;
      }

      case 'pause': {
        const room = ws._roomCode ? rooms.get(ws._roomCode) : null;
        if (!room) return;
        const peer = room.clients[1 - ws._slot];
        if (peer) {
          sendJson(peer, { type: 'pause', paused: Boolean(msg.paused) });
        }
        break;
      }

      case 'chat': {
        const room = ws._roomCode ? rooms.get(ws._roomCode) : null;
        if (!room) return;
        const text = String(msg.text || '').trim().slice(0, 140);
        if (!text) return;
        const peer = room.clients[1 - ws._slot];
        if (peer) {
          sendJson(peer, {
            type: 'chat',
            slot: ws._slot,
            fighter: room.fighters[ws._slot],
            username: room.usernames[ws._slot] || 'OPPONENT',
            text,
          });
        }
        break;
      }

      case 'result': {
        const room = ws._roomCode ? rooms.get(ws._roomCode) : null;
        if (!room || room.resultReported) return;
        room.resultReported = true;
        room.rematchVotes.clear();
        const peer = room.clients[1 - ws._slot];
        if (peer) {
          sendJson(peer, {
            type: 'match-result',
            winnerSlot: msg.winnerSlot,
            timeout: Boolean(msg.timeout),
          });
        }
        break;
      }

      case 'rematch': {
        const room = ws._roomCode ? rooms.get(ws._roomCode) : null;
        if (!room || !room.clients[0] || !room.clients[1]) {
          sendJson(ws, { type: 'error', message: 'Opponent left the room. A rematch is no longer available.' });
          return;
        }
        room.rematchVotes.add(ws._slot);
        if (room.rematchVotes.size >= 2) {
          room.rematchVotes.clear();
          room.resultReported = false;
          const players = [room.fighters[0], room.fighters[1]];
          sendJson(room.clients[0], { type: 'match-ready', room: room.code, slot: 0, players });
          sendJson(room.clients[1], { type: 'match-ready', room: room.code, slot: 1, players });
        } else {
          sendJson(ws, { type: 'rematch-wait' });
        }
        break;
      }

      default:
        break;
    }
  });

  ws.on('close', () => {
    removeFromRoom(ws, false);
  });

  ws.on('error', () => {
    removeFromRoom(ws, false);
  });
});

const heartbeat = setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.isAlive) {
      ws.terminate();
      continue;
    }
    ws.isAlive = false;
    ws.ping();
  }
}, 30000);

wss.on('close', () => {
  clearInterval(heartbeat);
});

server.listen(PORT, HOST, () => {
  console.log(`Street Fighter 67 server listening on http://${HOST}:${PORT}`);
});
