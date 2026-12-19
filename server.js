const http = require('http');
const path = require('path');
const express = require('express');
const { Server, Room, matchMaker } = require('colyseus');
const { WebSocketTransport } = require('@colyseus/ws-transport');

const PORT = process.env.PORT || 8095;
const ARENA_R = 1600;
const GRID_N = 160;
const STEP = (ARENA_R * 2) / GRID_N;
const SPEED = 225;
const TURN_SPEED = 12.0;
const CUBE_SIZE = 28;
const WIN_PCT = 98.5;

const PALETTE = [
  { fill: '#3b82f6', dark: '#1d4ed8' },
  { fill: '#ec4899', dark: '#be185d' },
  { fill: '#10b981', dark: '#047857' },
  { fill: '#f59e0b', dark: '#b45309' },
  { fill: '#8b5cf6', dark: '#6d28d9' },
  { fill: '#ef4444', dark: '#b91c1c' },
  { fill: '#06b6d4', dark: '#0e7490' },
  { fill: '#84cc16', dark: '#4d7c0f' }
];

function normAngle(a) {
  while (a > Math.PI) a -= Math.PI * 2;
  while (a < -Math.PI) a += Math.PI * 2;
  return a;
}

function distToSegSq(px, py, ax, ay, bx, by) {
  const dx = bx - ax, dy = by - ay, lenSq = dx * dx + dy * dy;
  if (lenSq === 0) return (px - ax) ** 2 + (py - ay) ** 2;
  const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / lenSq));
  return (px - (ax + t * dx)) ** 2 + (py - (ay + t * dy)) ** 2;
}

let activeRoomInstance = null;

class ChakraRoom extends Room {
  onAuth() {
    if (activeRoomInstance && activeRoomInstance !== this) {
      throw new Error('Only one global arena room is allowed. Please wait for a slot.');
    }
    if (this.clients.length >= 10) {
      throw new Error('Arena is full (10/10). Please wait for a slot.');
    }
    return true;
  }

  onCreate() {
    if (activeRoomInstance && activeRoomInstance !== this) {
      throw new Error('Global arena room already exists.');
    }
    this.maxClients = 10;
    this.autoDispose = true;
    activeRoomInstance = this;

    this.cells = new Int16Array(GRID_N * GRID_N);
    this.validMask = new Uint8Array(GRID_N * GRID_N);
    this.totalValid = 0;
    for (let gy = 0; gy < GRID_N; gy++) {
      const wy = -ARENA_R + (gy + 0.5) * STEP;
      for (let gx = 0; gx < GRID_N; gx++) {
        const wx = -ARENA_R + (gx + 0.5) * STEP;
        if (wx * wx + wy * wy <= ARENA_R * ARENA_R) {
          this.validMask[gy * GRID_N + gx] = 1;
          this.totalValid++;
        }
      }
    }

    this.players = new Map(); // sessionId -> player object
    this.shapes = [];
    this.pickups = [];
    this.nextPlayerId = 100;
    this.nextPickupId = 1;
    this.roundEnding = false;
    this.pickupCooldown = 3.0;
    this.lastTime = Date.now();

    // Real-time ping/pong for client corner latency display
    this.onMessage('ping', (client, ts) => {
      client.send('pong', ts);
    });

    // Client sends only steering intent
    this.onMessage('steer', (client, { targetAngle, turnDir, snap }) => {
      const p = this.players.get(client.sessionId);
      if (!p || !p.alive || this.roundEnding) return;
      p.turnDir = turnDir || 0;
      p.targetAngle = typeof targetAngle === 'number' ? targetAngle : null;
      p.snapTurn = !!snap;
    });

    // Authoritative 30 Hz simulation & broadcast loop
    this.setSimulationInterval(() => this.tick(), 1000 / 30);
  }

  worldToGrid(x, y) {
    return {
      gx: Math.max(0, Math.min(GRID_N - 1, Math.floor((x + ARENA_R) / STEP))),
      gy: Math.max(0, Math.min(GRID_N - 1, Math.floor((y + ARENA_R) / STEP)))
    };
  }

  getOwner(x, y) {
    const { gx, gy } = this.worldToGrid(x, y);
    return this.cells[gy * GRID_N + gx];
  }

  fillCircle(cx, cy, r, id) {
    const rSq = r * r;
    const minG = this.worldToGrid(cx - r, cy - r);
    const maxG = this.worldToGrid(cx + r, cy + r);
    for (let gy = minG.gy; gy <= maxG.gy; gy++) {
      const wy = -ARENA_R + (gy + 0.5) * STEP;
      for (let gx = minG.gx; gx <= maxG.gx; gx++) {
        const wx = -ARENA_R + (gx + 0.5) * STEP;
        const idx = gy * GRID_N + gx;
        if (this.validMask[idx] && (wx - cx) ** 2 + (wy - cy) ** 2 <= rSq) {
          this.cells[idx] = id;
        }
      }
    }
  }

  isAreaClear(cx, cy, r) {
    const rSq = r * r;
    const minG = this.worldToGrid(cx - r, cy - r);
    const maxG = this.worldToGrid(cx + r, cy + r);
    for (let gy = minG.gy; gy <= maxG.gy; gy++) {
      const wy = -ARENA_R + (gy + 0.5) * STEP;
      for (let gx = minG.gx; gx <= maxG.gx; gx++) {
        const wx = -ARENA_R + (gx + 0.5) * STEP;
        const idx = gy * GRID_N + gx;
        if ((wx - cx) ** 2 + (wy - cy) ** 2 <= rSq && (!this.validMask[idx] || this.cells[idx] !== 0)) {
          return false;
        }
      }
    }
    for (const pl of this.players.values()) {
      if (!pl.alive) continue;
      if (Math.hypot(cx - pl.x, cy - pl.y) < 180) return false;
      for (const pt of pl.trail) {
        if (Math.hypot(cx - pt.x, cy - pt.y) < 140) return false;
      }
    }
    return true;
  }

  findSafeSpawn() {
    for (let attempt = 0; attempt < 80; attempt++) {
      const r = Math.sqrt(Math.random()) * (ARENA_R - 250);
      const a = Math.random() * Math.PI * 2;
      const cx = Math.round(Math.cos(a) * r);
      const cy = Math.round(Math.sin(a) * r);
      if (this.isAreaClear(cx, cy, 100)) return { x: cx, y: cy };
    }
    const a = Math.random() * Math.PI * 2;
    return { x: Math.round(Math.cos(a) * 400), y: Math.round(Math.sin(a) * 400) };
  }

  captureLoop(p, customPts = null) {
    const pts = customPts || [p.lastHome || p.trail[0] || { x: p.x, y: p.y }, ...p.trail, { x: p.x, y: p.y }];
    const roundedPts = pts.map(pt => ({ x: Math.round(pt.x), y: Math.round(pt.y) }));
    const capturedList = [];
    const claimCell = (idx) => {
      if (this.validMask[idx] && this.cells[idx] !== p.id) {
        this.cells[idx] = p.id;
        capturedList.push(idx);
      }
    };

    let prevGx = null, prevGy = null;
    for (let i = 0; i < roundedPts.length - 1; i++) {
      const a = roundedPts[i], b = roundedPts[i + 1];
      const dist = Math.hypot(b.x - a.x, b.y - a.y);
      const steps = Math.max(1, Math.ceil(dist / (STEP * 0.35)));
      for (let s = 0; s <= steps; s++) {
        const t = s / steps;
        const { gx, gy } = this.worldToGrid(a.x + (b.x - a.x) * t, a.y + (b.y - a.y) * t);
        claimCell(gy * GRID_N + gx);
        if (prevGx !== null && prevGx !== gx && prevGy !== gy) {
          claimCell(gy * GRID_N + prevGx);
        }
        if (i === 0 || i === roundedPts.length - 2) {
          for (const [ox, oy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
            const nx = gx + ox, ny = gy + oy;
            if (nx >= 0 && ny >= 0 && nx < GRID_N && ny < GRID_N) {
              claimCell(ny * GRID_N + nx);
            }
          }
        }
        prevGx = gx;
        prevGy = gy;
      }
    }

    // BFS flood fill from outside edges
    const visited = new Uint8Array(GRID_N * GRID_N);
    const queue = new Int32Array(GRID_N * GRID_N);
    let head = 0, tail = 0;
    for (let i = 0; i < GRID_N; i++) {
      for (const idx of [i, (GRID_N - 1) * GRID_N + i, i * GRID_N, i * GRID_N + GRID_N - 1]) {
        if (!visited[idx] && this.cells[idx] !== p.id) { visited[idx] = 1; queue[tail++] = idx; }
      }
    }
    while (head < tail) {
      const idx = queue[head++];
      const gx = idx % GRID_N, gy = (idx - gx) / GRID_N;
      if (gx > 0 && !visited[idx - 1] && this.cells[idx - 1] !== p.id) { visited[idx - 1] = 1; queue[tail++] = idx - 1; }
      if (gx < GRID_N - 1 && !visited[idx + 1] && this.cells[idx + 1] !== p.id) { visited[idx + 1] = 1; queue[tail++] = idx + 1; }
      if (gy > 0 && !visited[idx - GRID_N] && this.cells[idx - GRID_N] !== p.id) { visited[idx - GRID_N] = 1; queue[tail++] = idx - GRID_N; }
      if (gy < GRID_N - 1 && !visited[idx + GRID_N] && this.cells[idx + GRID_N] !== p.id) { visited[idx + GRID_N] = 1; queue[tail++] = idx + GRID_N; }
    }
    for (let i = 0; i < this.cells.length; i++) {
      if (!visited[i] && this.validMask[i]) claimCell(i);
    }

    const polyShape = { ownerId: p.id, pal: p.pal, type: 'poly', pts: roundedPts };
    this.shapes.push(polyShape);
    const cellShape = capturedList.length > 0 ? { ownerId: p.id, pal: p.pal, type: 'cells', list: capturedList } : null;
    if (cellShape) this.shapes.push(cellShape);

    p.trail = [];
    this.broadcast('capture', {
      ownerId: p.id,
      pal: p.pal,
      pts: roundedPts,
      capturedCells: capturedList,
      gained: capturedList.length
    });
  }

  getPct(id) {
    let c = 0;
    for (let i = 0; i < this.cells.length; i++) if (this.cells[i] === id) c++;
    return (c / Math.max(1, this.totalValid)) * 100;
  }

  eliminate(victim, killer, reason) {
    if (!victim.alive) return;
    const finalPct = this.getPct(victim.id);
    victim.alive = false;

    const transferTo = (killer && killer !== victim) ? killer.id : 0;
    for (let i = 0; i < this.cells.length; i++) {
      if (this.cells[i] === victim.id) this.cells[i] = transferTo;
    }
    for (const s of this.shapes) {
      if (s.ownerId === victim.id) {
        s.ownerId = transferTo;
        if (killer) s.pal = killer.pal;
      }
    }
    this.shapes = this.shapes.filter(s => s.ownerId > 0);

    const vTrail = victim.trail.length > 0
      ? [victim.lastHome || victim.trail[0], ...victim.trail, { x: victim.x, y: victim.y }]
      : null;
    victim.trail = [];

    if (killer && killer !== victim) {
      killer.kills++;
      const kTrail = killer.trail.length > 0
        ? [killer.lastHome || killer.trail[0], ...killer.trail, { x: killer.x, y: killer.y }]
        : null;
      if (kTrail) this.captureLoop(killer, kTrail);
      if (vTrail) this.captureLoop(killer, vTrail);
      killer.lastHome = { x: killer.x, y: killer.y };
    }

    this.broadcast('eliminated', {
      victimId: victim.id,
      victimName: victim.name,
      victimX: Math.round(victim.x),
      victimY: Math.round(victim.y),
      victimColor: victim.pal.fill,
      finalPct: Number(finalPct.toFixed(1)),
      victimKills: victim.kills,
      killerId: killer ? killer.id : 0,
      killerName: killer ? killer.name : '',
      killerColor: killer ? killer.pal.fill : '',
      reason,
      shapes: this.shapes
    });
  }

  tick() {
    const now = Date.now();
    const dt = Math.min(0.05, (now - this.lastTime) / 1000);
    this.lastTime = now;
    if (this.roundEnding) return;

    this.pickupCooldown -= dt;
    if (this.pickupCooldown <= 0 && this.pickups.length < 5) {
      this.pickupCooldown = 5.5;
      const r = Math.sqrt(Math.random()) * (ARENA_R - 200);
      const a = Math.random() * Math.PI * 2;
      this.pickups.push({ id: this.nextPickupId++, x: Math.round(Math.cos(a) * r), y: Math.round(Math.sin(a) * r) });
    }

    const activeEdgeGlows = [];

    for (const p of this.players.values()) {
      if (!p.alive) continue;
      if (p.spawnGrace > 0) p.spawnGrace = Math.max(0, p.spawnGrace - dt);
      if (p.boostTimer > 0) p.boostTimer = Math.max(0, p.boostTimer - dt);

      if (p.turnDir !== 0) {
        p.angle = normAngle(p.angle + p.turnDir * TURN_SPEED * dt);
      } else if (p.targetAngle !== null) {
        const diff = normAngle(p.targetAngle - p.angle);
        if (p.snapTurn && Math.abs(diff) > 2.0) {
          p.angle = p.targetAngle;
        } else {
          p.angle = normAngle(p.angle + Math.max(-TURN_SPEED * dt, Math.min(TURN_SPEED * dt, diff)));
        }
      }

      const wallMult = 1 + Math.min(1.4, p.wallTouchTime * 0.55);
      const sp = SPEED * (p.boostTimer > 0 ? 1.4 : 1.0) * wallMult;
      p.speed = sp;
      p.x += Math.cos(p.angle) * sp * dt;
      p.y += Math.sin(p.angle) * sp * dt;

      const d = Math.hypot(p.x, p.y);
      if (d > ARENA_R - CUBE_SIZE / 2) {
        const ang = Math.atan2(p.y, p.x);
        p.x = Math.cos(ang) * (ARENA_R - CUBE_SIZE / 2);
        p.y = Math.sin(ang) * (ARENA_R - CUBE_SIZE / 2);
        const t1 = normAngle(ang + Math.PI / 2);
        const t2 = normAngle(ang - Math.PI / 2);
        const tangent = Math.abs(normAngle(t1 - p.angle)) < Math.abs(normAngle(t2 - p.angle)) ? t1 : t2;
        p.angle = normAngle(p.angle + normAngle(tangent - p.angle) * Math.min(1, dt * 14));
        p.wallTouchTime += dt;
        activeEdgeGlows.push({ angle: Number(ang.toFixed(3)), color: p.pal.fill });
      } else {
        p.wallTouchTime = Math.max(0, p.wallTouchTime - dt * 2.5);
      }

      for (let i = this.pickups.length - 1; i >= 0; i--) {
        if (Math.hypot(p.x - this.pickups[i].x, p.y - this.pickups[i].y) < 28) {
          p.boostTimer = 5.0;
          this.pickups.splice(i, 1);
        }
      }

      if (this.getOwner(p.x, p.y) === p.id) {
        if (p.trail.length > 0) this.captureLoop(p);
        else p.trail = [];
        p.lastHome = { x: p.x, y: p.y };
      } else {
        const last = p.trail[p.trail.length - 1];
        if (!last || Math.hypot(p.x - last.x, p.y - last.y) > 10) {
          p.trail.push({ x: Math.round(p.x), y: Math.round(p.y) });
        }
      }
    }

    // Authoritative Trail Cutting
    const list = [...this.players.values()];
    for (const a of list) {
      if (!a.alive || a.spawnGrace > 0) continue;
      for (const b of list) {
        if (!b.alive || a === b || b.trail.length === 0 || b.spawnGrace > 0) continue;
        let hit = false;
        for (let i = 0; i < b.trail.length - 1; i++) {
          if (distToSegSq(a.x, a.y, b.trail[i].x, b.trail[i].y, b.trail[i + 1].x, b.trail[i + 1].y) < 16 * 16) {
            hit = true; break;
          }
        }
        if (!hit && distToSegSq(a.x, a.y, b.trail[b.trail.length - 1].x, b.trail[b.trail.length - 1].y, b.x, b.y) < 16 * 16) {
          hit = true;
        }
        if (hit) this.eliminate(b, a, `${a.name} cut your trail!`);
      }
    }

    // Compute percentages & check win condition
    const counts = new Map();
    for (let i = 0; i < this.cells.length; i++) {
      const owner = this.cells[i];
      if (owner > 0) counts.set(owner, (counts.get(owner) || 0) + 1);
    }

    let winner = null;
    const snapshot = [];
    for (const p of this.players.values()) {
      const pct = Number((((counts.get(p.id) || 0) / Math.max(1, this.totalValid)) * 100).toFixed(1));
      if (p.alive && pct >= WIN_PCT) winner = { p, pct };
      snapshot.push({
        id: p.id,
        name: p.name,
        pal: p.pal,
        x: Math.round(p.x),
        y: Math.round(p.y),
        angle: Number(p.angle.toFixed(3)),
        speed: Math.round(p.speed || SPEED),
        kills: p.kills,
        alive: p.alive,
        pct,
        trail: p.trail
      });
    }

    this.broadcast('tick', {
      players: snapshot,
      pickups: this.pickups,
      edgeGlows: activeEdgeGlows
    });

    if (winner && !this.roundEnding) {
      this.roundEnding = true;
      this.broadcast('winner', {
        winnerId: winner.p.id,
        winnerName: winner.p.name,
        kills: winner.p.kills
      });

      setTimeout(() => {
        this.roundEnding = false;
        this.cells.fill(0);
        this.shapes = [];
        this.pickups = [];
        for (const pl of this.players.values()) {
          const sp = this.findSafeSpawn();
          pl.x = sp.x;
          pl.y = sp.y;
          pl.lastHome = { x: sp.x, y: sp.y };
          pl.angle = Math.random() * Math.PI * 2;
          pl.trail = [];
          pl.alive = true;
          pl.kills = 0;
          pl.boostTimer = 0;
          pl.wallTouchTime = 0;
          pl.spawnGrace = 1.5;
          this.fillCircle(sp.x, sp.y, 85 - STEP * 0.5, pl.id);
          this.shapes.push({ ownerId: pl.id, pal: pl.pal, type: 'circle', x: sp.x, y: sp.y, r: 85 });
        }
        this.broadcast('newRound', { shapes: this.shapes });
      }, 10000);
    }
  }

  onJoin(client, options = {}) {
    const used = new Set();
    for (const pl of this.players.values()) used.add(pl.pal.fill);

    let pal = PALETTE.find(c => c.fill === options.preferredColor && !used.has(c.fill))
      || PALETTE.find(c => !used.has(c.fill));
    if (!pal) {
      const hue = Math.floor(Math.random() * 360);
      pal = { fill: `hsl(${hue}, 82%, 56%)`, dark: `hsl(${hue}, 82%, 38%)` };
    }

    const sp = this.findSafeSpawn();
    const p = {
      id: this.nextPlayerId++,
      name: String(options.name || 'Player').slice(0, 14),
      pal,
      x: sp.x,
      y: sp.y,
      lastHome: { x: sp.x, y: sp.y },
      angle: Math.random() * Math.PI * 2,
      speed: SPEED,
      targetAngle: null,
      turnDir: 0,
      snapTurn: false,
      trail: [],
      alive: true,
      kills: 0,
      boostTimer: 0,
      wallTouchTime: 0,
      spawnGrace: 1.5
    };

    this.players.set(client.sessionId, p);
    this.fillCircle(sp.x, sp.y, 85 - STEP * 0.5, p.id);
    const baseShape = { ownerId: p.id, pal, type: 'circle', x: sp.x, y: sp.y, r: 85 };
    this.shapes.push(baseShape);

    // Send complete authoritative state to the newly joined player
    client.send('init', {
      myId: p.id,
      pal,
      x: sp.x,
      y: sp.y,
      shapes: this.shapes,
      pickups: this.pickups
    });

    // Broadcast new player's base shape to everyone else
    this.broadcast('shape', baseShape, { except: client });
  }

  onLeave(client) {
    const p = this.players.get(client.sessionId);
    if (p) {
      const ownerId = p.id;
    this.players.delete(client.sessionId);
      for (let i = 0; i < this.cells.length; i++) {
        if (this.cells[i] === ownerId) this.cells[i] = 0;
      }
      this.shapes = this.shapes.filter(s => s.ownerId !== ownerId);
      this.broadcast('playerLeft', { ownerId, shapes: this.shapes });
    }
  }

  onDispose() {
    if (activeRoomInstance === this) activeRoomInstance = null;
  }
}

const app = express();
app.use((req, res, next) => {
  res.header('Access-Control-Allow-Origin', '*');
  res.header('Access-Control-Allow-Headers', 'Origin, X-Requested-With, Content-Type, Accept');
  next();
});
app.get('/health', (req, res) => res.json({ status: 'ok' }));
app.get('/room-status', async (req, res) => {
  const rooms = await matchMaker.query({ name: 'chakra' });
  const r = rooms[0] || null;
  res.json({
    exists: !!r,
    roomId: r ? r.roomId : null,
    clients: r ? r.clients : 0,
    maxClients: 10,
    full: r ? r.clients >= 10 : false
  });
});
app.use(express.static(path.join(__dirname)));

const server = http.createServer(app);
const gameServer = new Server({
  transport: new WebSocketTransport({ server })
});

// Single shared global room key ensures all players join the same open room
gameServer.define('chakra', ChakraRoom).filterBy(['roomKey']);

gameServer.listen(PORT).then(() => {
  console.log(`CHAKRA.IO Authoritative Colyseus server listening on http://localhost:${PORT}`);
});
