const http = require('http');
const path = require('path');
const express = require('express');
const { Server, Room } = require('colyseus');
const { WebSocketTransport } = require('@colyseus/ws-transport');
const { Schema, MapSchema, defineTypes } = require('@colyseus/schema');

const PORT = process.env.PORT || 8095;
const ARENA_R = 1600;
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

class PlayerState extends Schema {}
defineTypes(PlayerState, {
  id: 'number',
  name: 'string',
  fill: 'string',
  dark: 'string',
  x: 'number',
  y: 'number',
  angle: 'number',
  alive: 'boolean',
  kills: 'number',
  trailJson: 'string'
});

class ArenaState extends Schema {
  constructor() {
    super();
    this.players = new MapSchema();
  }
}
defineTypes(ArenaState, {
  players: { map: PlayerState }
});

class ChakraRoom extends Room {
  onCreate() {
    this.maxClients = 12;
    this.autoDispose = true;
    this.setState(new ArenaState());
    this.shapes = [];
    this.pickups = [];
    this.nextPlayerId = 100;
    this.nextPickupId = 1;
    this.roundEnding = false;

    // Sync speed pickups across all online players
    this.pickupInterval = setInterval(() => {
      if (this.pickups.length < 5 && !this.roundEnding) {
        const r = Math.sqrt(Math.random()) * (ARENA_R - 200);
        const a = Math.random() * Math.PI * 2;
        const pk = { id: this.nextPickupId++, x: Math.round(Math.cos(a) * r), y: Math.round(Math.sin(a) * r) };
        this.pickups.push(pk);
        this.broadcast('pickups', this.pickups);
      }
    }, 6000);

    this.onMessage('move', (client, data) => {
      const p = this.state.players.get(client.sessionId);
      if (!p || !p.alive || this.roundEnding) return;
      p.x = data.x;
      p.y = data.y;
      p.angle = data.angle;
      p.kills = data.kills || 0;
      p.trailJson = data.trailJson || '[]';
      this.broadcast('playerMove', {
        id: p.id,
        x: p.x,
        y: p.y,
        angle: p.angle,
        kills: p.kills,
        boost: !!data.boost,
        wallTouchTime: data.wallTouchTime || 0,
        trail: Array.isArray(data.trail) ? data.trail : []
      }, { except: client });
    });

    this.onMessage('shape', (client, shape) => {
      const p = this.state.players.get(client.sessionId);
      if (!p || this.roundEnding) return;
      const entry = { ...shape, ownerId: p.id, pal: { fill: p.fill, dark: p.dark } };
      this.shapes.push(entry);
      this.broadcast('shape', entry, { except: client });
    });

    this.onMessage('pickup', (client, { id }) => {
      this.pickups = this.pickups.filter(pk => pk.id !== id);
      this.broadcast('pickups', this.pickups);
    });

    this.onMessage('kill', (client, { victimId, killerName }) => {
      for (const [, pl] of this.state.players.entries()) {
        if (pl.id === victimId && pl.alive) {
          pl.alive = false;
          const killer = this.state.players.get(client.sessionId);
          if (killer) killer.kills++;
          const kId = killer ? killer.id : 0;
          const kPal = killer ? { fill: killer.fill, dark: killer.dark } : null;
          this.shapes = this.shapes.map(s =>
            s.ownerId === victimId ? { ...s, ownerId: kId, pal: kPal || s.pal } : s
          ).filter(s => s.ownerId > 0);
          this.broadcast('killed', { victimId, killerId: kId, killerName: killerName || 'Opponent' });
          break;
        }
      }
    });

    this.onMessage('win', (client) => {
      if (this.roundEnding) return;
      const winner = this.state.players.get(client.sessionId);
      if (!winner) return;
      this.roundEnding = true;
      this.broadcast('winner', {
        winnerId: winner.id,
        winnerName: winner.name,
        kills: winner.kills
      });

      // Option A: Start fresh Round in same room after 8 seconds
      setTimeout(() => {
        this.roundEnding = false;
        this.shapes = [];
        this.pickups = [];
        const baseShapes = [];
        for (const [, pl] of this.state.players.entries()) {
          const r = Math.sqrt(Math.random()) * (ARENA_R - 250);
          const a = Math.random() * Math.PI * 2;
          pl.x = Math.round(Math.cos(a) * r);
          pl.y = Math.round(Math.sin(a) * r);
          pl.angle = Math.random() * Math.PI * 2;
          pl.alive = true;
          pl.kills = 0;
          pl.trailJson = '[]';
          const s = { ownerId: pl.id, pal: { fill: pl.fill, dark: pl.dark }, type: 'circle', x: pl.x, y: pl.y, r: 85 };
          this.shapes.push(s);
          baseShapes.push(s);
        }
        this.broadcast('newRound', { shapes: baseShapes });
      }, 8000);
    });
  }

  onJoin(client, options = {}) {
    const used = new Set();
    for (const pl of this.state.players.values()) used.add(pl.fill);

    let pal = PALETTE.find(c => c.fill === options.preferredColor && !used.has(c.fill))
      || PALETTE.find(c => !used.has(c.fill));
    if (!pal) {
      const hue = Math.floor(Math.random() * 360);
      pal = { fill: `hsl(${hue}, 82%, 56%)`, dark: `hsl(${hue}, 82%, 38%)` };
    }

    let x = 0, y = 0;
    for (let attempt = 0; attempt < 50; attempt++) {
      const r = Math.sqrt(Math.random()) * (ARENA_R - 250);
      const a = Math.random() * Math.PI * 2;
      const cx = Math.round(Math.cos(a) * r);
      const cy = Math.round(Math.sin(a) * r);
      let clear = true;
      for (const pl of this.state.players.values()) {
        if (Math.hypot(cx - pl.x, cy - pl.y) < 180) { clear = false; break; }
        try {
          const tr = JSON.parse(pl.trailJson || '[]');
          for (const pt of tr) {
            if (Math.hypot(cx - pt.x, cy - pt.y) < 140) { clear = false; break; }
          }
        } catch {}
        if (!clear) break;
      }
      if (clear) { x = cx; y = cy; break; }
      x = cx; y = cy;
    }

    const p = new PlayerState();
    p.id = this.nextPlayerId++;
    p.name = String(options.name || 'Player').slice(0, 14);
    p.fill = pal.fill;
    p.dark = pal.dark;
    p.x = x;
    p.y = y;
    p.angle = Math.random() * Math.PI * 2;
    p.alive = true;
    p.kills = 0;
    p.trailJson = '[]';

    this.state.players.set(client.sessionId, p);

    client.send('init', {
      mySessionId: client.sessionId,
      myId: p.id,
      pal,
      x,
      y,
      shapes: this.shapes,
      pickups: this.pickups
    });

    const baseShape = { ownerId: p.id, pal, type: 'circle', x, y, r: 85 };
    this.shapes.push(baseShape);
    this.broadcast('shape', baseShape);
  }

  onLeave(client) {
    const p = this.state.players.get(client.sessionId);
    if (p) {
      const ownerId = p.id;
      this.state.players.delete(client.sessionId);
      this.shapes = this.shapes.filter(s => s.ownerId !== ownerId);
      this.broadcast('removeOwner', { ownerId });
    }
  }

  onDispose() {
    clearInterval(this.pickupInterval);
  }
}

const app = express();
app.use((req, res, next) => {
  res.header('Access-Control-Allow-Origin', '*');
  res.header('Access-Control-Allow-Headers', 'Origin, X-Requested-With, Content-Type, Accept');
  next();
});
app.get('/health', (req, res) => res.json({ status: 'ok' }));
app.use(express.static(path.join(__dirname)));

const server = http.createServer(app);
const gameServer = new Server({
  transport: new WebSocketTransport({ server })
});

gameServer.define('chakra', ChakraRoom);

gameServer.listen(PORT).then(() => {
  console.log(`CHAKRA.IO Colyseus server listening on http://localhost:${PORT}`);
});
