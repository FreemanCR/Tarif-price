#!/usr/bin/env node
/* =====================================================================
   DEAD SECTOR — authoritative game server.
   Run:  npm install ws  &&  node server.js  [port]
   Serves index.html over HTTP and runs the rooms over WebSocket.

   The simulation below is the exact same code the browser runs, so the
   client can predict its own movement and reconcile against this server.
   The server owns every zombie, every wave and every point of damage —
   clients never send damage numbers, only "I fired in this direction".
   ===================================================================== */
'use strict';

var http = require('http');
var fs = require('fs');
var pathmod = require('path');

var WebSocketServer;
try {
  WebSocketServer = require('ws').Server;
} catch (e) {
  console.error('\n  Missing dependency "ws".  Install it first:\n\n     npm install ws\n');
  process.exit(1);
}

/* ===================== shared helpers (client + server) ===================== */
var U = {
  clamp: function (v, a, b) { return v < a ? a : (v > b ? b : v); },
  lerp: function (a, b, t) { return a + (b - a) * t; },
  damp: function (a, b, lambda, dt) { return U.lerp(a, b, 1 - Math.exp(-lambda * dt)); },
  angLerp: function (a, b, t) { return a + U.angDelta(a, b) * t; },
  angDelta: function (a, b) { return ((b - a + Math.PI) % (Math.PI * 2) + Math.PI * 2) % (Math.PI * 2) - Math.PI; },
  rand: function (a, b) { return a + Math.random() * (b - a); },
  randInt: function (a, b) { return (a + Math.random() * (b - a + 1)) | 0; },
  pick: function (arr) { return arr[(Math.random() * arr.length) | 0]; },
  dist2: function (ax, az, bx, bz) { var dx = ax - bx, dz = az - bz; return dx * dx + dz * dz; },
  now: function () { return (typeof performance !== 'undefined' ? performance.now() : Date.now()) / 1000; },
  fmtTime: function (s) { s = Math.max(0, s | 0); return (s / 60 | 0) + ':' + ('0' + (s % 60)).slice(-2); }
};

/* deterministic RNG: client and server reproduce the same bullet spread from one seed */
function mulberry32(a) {
  return function () {
    a |= 0; a = a + 0x6D2B79F5 | 0;
    var t = Math.imul(a ^ a >>> 15, 1 | a);
    t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
    return ((t ^ t >>> 14) >>> 0) / 4294967296;
  };
}

/* uniform grid for separation / proximity queries */
function SpatialHash(worldSize, cell) {
  this.cell = cell;
  this.w = Math.ceil(worldSize / cell);
  this.half = worldSize / 2;
  this.buckets = new Array(this.w * this.w);
  for (var i = 0; i < this.buckets.length; i++) this.buckets[i] = [];
}
SpatialHash.prototype.clear = function () {
  for (var i = 0; i < this.buckets.length; i++) if (this.buckets[i].length) this.buckets[i].length = 0;
};
SpatialHash.prototype.cellOf = function (x, z) {
  var cx = U.clamp(((x + this.half) / this.cell) | 0, 0, this.w - 1);
  var cz = U.clamp(((z + this.half) / this.cell) | 0, 0, this.w - 1);
  return cz * this.w + cx;
};
SpatialHash.prototype.insert = function (o) { this.buckets[this.cellOf(o.x, o.z)].push(o); };
SpatialHash.prototype.query = function (x, z, out) {
  out.length = 0;
  var cx = U.clamp(((x + this.half) / this.cell) | 0, 0, this.w - 1);
  var cz = U.clamp(((z + this.half) / this.cell) | 0, 0, this.w - 1);
  for (var dz = -1; dz <= 1; dz++) for (var dx = -1; dx <= 1; dx++) {
    var nx = cx + dx, nz = cz + dz;
    if (nx < 0 || nz < 0 || nx >= this.w || nz >= this.w) continue;
    var b = this.buckets[nz * this.w + nx];
    for (var i = 0; i < b.length; i++) out.push(b[i]);
  }
  return out;
};

/* ===================== gameplay data (shared client + server) ===================== */

var ARENA = { size: 58, half: 29, cell: 1 };

/* Level geometry. Every box is an axis-aligned volume [x±w/2, y..y+h, z±d/2].
   `mat` picks the procedural PBR material; `climb` marks boxes you can stand on. */
function BOX(x, z, w, d, h, mat, y, climb) {
  return { x: x, z: z, w: w, d: d, h: h, y: y || 0, mat: mat || 'concrete', climb: !!climb };
}

var LEVEL = (function () {
  var b = [], i, sx, sz;
  var H = ARENA.half;

  // outer shell
  b.push(BOX(0, -H - 0.5, ARENA.size + 2, 1, 5, 'concrete'));
  b.push(BOX(0, H + 0.5, ARENA.size + 2, 1, 5, 'concrete'));
  b.push(BOX(-H - 0.5, 0, 1, ARENA.size + 2, 5, 'concrete'));
  b.push(BOX(H + 0.5, 0, 1, ARENA.size + 2, 5, 'concrete'));

  // central hall walls, one doorway per side
  b.push(BOX(-8, -12, 8, 0.9, 3.6, 'concrete'));
  b.push(BOX(8, -12, 8, 0.9, 3.6, 'concrete'));
  b.push(BOX(-8, 12, 8, 0.9, 3.6, 'concrete'));
  b.push(BOX(8, 12, 8, 0.9, 3.6, 'concrete'));
  b.push(BOX(-12, -8, 0.9, 8, 3.6, 'concrete'));
  b.push(BOX(-12, 8, 0.9, 8, 3.6, 'concrete'));
  b.push(BOX(12, -8, 0.9, 8, 3.6, 'concrete'));
  b.push(BOX(12, 8, 0.9, 8, 3.6, 'concrete'));

  // four corner rooms with a diagonal entrance
  for (i = 0; i < 4; i++) {
    sx = (i & 1) ? 1 : -1; sz = (i & 2) ? 1 : -1;
    b.push(BOX(sx * 16, sz * 23, 0.9, 11, 3.6, 'metal'));
    b.push(BOX(sx * 23, sz * 16, 11, 0.9, 3.6, 'metal'));
  }

  // ring dividers so the outer loop is not one long sightline
  b.push(BOX(0, -20, 0.9, 9, 3.6, 'metal'));
  b.push(BOX(0, 20, 0.9, 9, 3.6, 'metal'));
  b.push(BOX(-20, 0, 9, 0.9, 3.6, 'metal'));
  b.push(BOX(20, 0, 9, 0.9, 3.6, 'metal'));

  // hall pillars
  b.push(BOX(-6, -6, 1.3, 1.3, 3.6, 'concrete'));
  b.push(BOX(6, -6, 1.3, 1.3, 3.6, 'concrete'));
  b.push(BOX(-6, 6, 1.3, 1.3, 3.6, 'concrete'));
  b.push(BOX(6, 6, 1.3, 1.3, 3.6, 'concrete'));

  // waist-high cover you can vault onto
  b.push(BOX(0, -3.5, 5.0, 1.0, 1.0, 'metal', 0, true));
  b.push(BOX(0, 3.5, 5.0, 1.0, 1.0, 'metal', 0, true));
  b.push(BOX(-3.5, 0, 1.0, 5.0, 1.0, 'metal', 0, true));
  b.push(BOX(3.5, 0, 1.0, 5.0, 1.0, 'metal', 0, true));
  b.push(BOX(-21, -21, 3.4, 1.0, 1.0, 'metal', 0, true));
  b.push(BOX(21, 21, 3.4, 1.0, 1.0, 'metal', 0, true));
  b.push(BOX(-21, 21, 1.0, 3.4, 1.0, 'metal', 0, true));
  b.push(BOX(21, -21, 1.0, 3.4, 1.0, 'metal', 0, true));
  return b;
})();

/* destructible supply crates — also climbable while intact */
var CRATE_SPOTS = [
  { x: -18, z: -8 }, { x: 18, z: 8 }, { x: -8, z: 18 }, { x: 8, z: -18 },
  { x: -24, z: 24 }, { x: 24, z: -24 }, { x: -2.4, z: -17 }, { x: 2.4, z: 17 },
  { x: -17, z: 2.4 }, { x: 17, z: -2.4 }
];
var CRATE_HP = 70, CRATE_R = 0.62, CRATE_H = 0.95;

var SPAWN_POINTS = [
  { x: -23, z: -23 }, { x: 23, z: -23 }, { x: -23, z: 23 }, { x: 23, z: 23 },
  { x: 0, z: -25 }, { x: 0, z: 25 }, { x: -25, z: 0 }, { x: 25, z: 0 }
];

/* ceiling fixtures — pools of light, some of them flickering */
var LIGHTS = [
  { x: 0, z: 0, h: 3.9, c: 0xffd9a8, i: 46, d: 22, flicker: 0.15 },
  { x: -9, z: -9, h: 3.5, c: 0xbcd0e8, i: 22, d: 15, flicker: 0.9 },
  { x: 9, z: 9, h: 3.5, c: 0xbcd0e8, i: 22, d: 15, flicker: 0.0 },
  { x: -9, z: 9, h: 3.5, c: 0xffc890, i: 20, d: 14, flicker: 0.5 },
  { x: 9, z: -9, h: 3.5, c: 0xffc890, i: 20, d: 14, flicker: 0.0 },
  { x: -21, z: -21, h: 3.4, c: 0xa8ffc0, i: 17, d: 13, flicker: 0.8 },
  { x: 21, z: 21, h: 3.4, c: 0xffa878, i: 17, d: 13, flicker: 0.2 },
  { x: -21, z: 21, h: 3.4, c: 0xd0d8ff, i: 17, d: 13, flicker: 0.0 },
  { x: 21, z: -21, h: 3.4, c: 0xffd0a0, i: 17, d: 13, flicker: 0.6 },
  { x: 0, z: -20, h: 3.4, c: 0xbcd0e8, i: 15, d: 12, flicker: 0.35 },
  { x: 0, z: 20, h: 3.4, c: 0xbcd0e8, i: 15, d: 12, flicker: 0.0 },
  { x: -20, z: 0, h: 3.4, c: 0xbcd0e8, i: 15, d: 12, flicker: 0.0 },
  { x: 20, z: 0, h: 3.4, c: 0xbcd0e8, i: 15, d: 12, flicker: 0.45 }
];

var CLASSES = {
  soldier: {
    id: 'soldier', name: 'SOLDIER', color: 0x6f8250, hp: 110, speed: 4.5, sprint: 1.55,
    stamMax: 100, stamDrain: 20, stamRegen: 15, reloadMul: 0.72, ammoMul: 1.6, reviveMul: 1.0, aura: 0,
    desc: 'Hardened trooper. +60% ammo reserves, 28% faster reloads, tougher hide.',
    pips: ['HP 110', 'AMMO ++', 'RELOAD ++']
  },
  medic: {
    id: 'medic', name: 'MEDIC', color: 0x4f7c92, hp: 100, speed: 4.65, sprint: 1.5,
    stamMax: 105, stamDrain: 19, stamRegen: 17, reloadMul: 0.92, ammoMul: 1.0, reviveMul: 0.45, aura: 2.5,
    desc: 'Revives in 1.8s and radiates a slow heal aura to nearby survivors.',
    pips: ['REVIVE ++', 'HEAL AURA', 'HP 100']
  },
  scout: {
    id: 'scout', name: 'SCOUT', color: 0x94793f, hp: 90, speed: 5.5, sprint: 1.78,
    stamMax: 155, stamDrain: 13, stamRegen: 21, reloadMul: 0.85, ammoMul: 1.05, reviveMul: 0.8, aura: 0,
    desc: 'Fast and slippery. Huge stamina pool and the longest sprint in the squad.',
    pips: ['SPEED ++', 'STAMINA ++', 'HP 90']
  }
};

/* Weapons. `recoil` drives the camera (not just the viewmodel):
   up = vertical kick per shot, side = horizontal spread of the kick,
   pattern = deterministic climb shape, recover = how fast the camera settles,
   keep = fraction of the kick that is NOT recovered (so sustained fire climbs). */
var WEAPONS = {
  pistol: {
    id: 'pistol', name: 'M9 PISTOL', price: 0, dmg: 27, headMul: 2.0, limbMul: 0.7, rpm: 330,
    mag: 15, reserveMax: -1, auto: false, pellets: 1, spread: 0.006, spreadGrow: 0.008, spreadMax: 0.05,
    moveSpread: 0.02, adsSpread: 0.3, reload: 1.35, reloadTac: 1.05, draw: 0.45, holster: 0.3,
    range: 55, falloff: 0.25, pierce: 0, knock: 1.2, shake: 0.16, shakeT: 0.07,
    recoil: { up: 0.021, side: 0.008, recover: 11, keep: 0.18, vmKick: 0.05, vmRot: 0.22 },
    ads: { fov: 0.82, time: 0.16, sens: 0.62 },
    ammoPrice: 90, ammoAmount: 60, slideLock: true,
    muzzle: { color: 0xffd070, size: 0.34, len: 0.6, shape: 'star' }, shell: { c: 0xd9b45a, s: 0.05 },
    sound: 'pistol', tracer: 0xffd9a0, vm: 'pistol',
    desc: 'Infinite reserve sidearm. Slide locks back dry. Pinpoint, moderate punch.'
  },
  smg: {
    id: 'smg', name: 'VECTOR SMG', price: 900, dmg: 16, headMul: 1.8, limbMul: 0.7, rpm: 900,
    mag: 34, reserveMax: 300, auto: true, pellets: 1, spread: 0.012, spreadGrow: 0.05, spreadMax: 0.13,
    moveSpread: 0.03, adsSpread: 0.55, reload: 1.75, reloadTac: 1.35, draw: 0.5, holster: 0.3,
    range: 40, falloff: 0.6, pierce: 0, knock: 0.8, shake: 0.11, shakeT: 0.05,
    recoil: { up: 0.011, side: 0.010, recover: 15, keep: 0.30, vmKick: 0.03, vmRot: 0.13 },
    ads: { fov: 0.86, time: 0.14, sens: 0.7 },
    ammoPrice: 250, ammoAmount: 150,
    muzzle: { color: 0xfff0b0, size: 0.26, len: 0.7, shape: 'bar' }, shell: { c: 0xc9a24a, s: 0.042 },
    sound: 'smg', tracer: 0xfff2b8, vm: 'smg',
    desc: 'Shreds up close. The cone blooms fast while you hold the trigger.'
  },
  shotgun: {
    id: 'shotgun', name: 'PUMP 12G', price: 1200, dmg: 26, headMul: 1.5, limbMul: 0.8, rpm: 95,
    mag: 6, reserveMax: 60, auto: false, pellets: 8, spread: 0.085, spreadGrow: 0, spreadMax: 0.085,
    moveSpread: 0.01, adsSpread: 0.62, reload: 2.9, reloadTac: 2.3, draw: 0.6, holster: 0.35,
    range: 22, falloff: 1.5, pierce: 1, knock: 5.2, shake: 0.55, shakeT: 0.14, pump: 0.45,
    recoil: { up: 0.075, side: 0.02, recover: 7, keep: 0.1, vmKick: 0.16, vmRot: 0.6 },
    ads: { fov: 0.9, time: 0.2, sens: 0.7 },
    ammoPrice: 300, ammoAmount: 32,
    muzzle: { color: 0xffb347, size: 0.6, len: 0.5, shape: 'cross' }, shell: { c: 0xb3241c, s: 0.08 },
    sound: 'shotgun', tracer: 0xffc98a, vm: 'shotgun',
    desc: '8 pellets of brutality. Point blank only — the cone opens fast.'
  },
  rifle: {
    id: 'rifle', name: 'AK ASSAULT', price: 1800, dmg: 32, headMul: 2.0, limbMul: 0.7, rpm: 620,
    mag: 30, reserveMax: 270, auto: true, pellets: 1, spread: 0.007, spreadGrow: 0.013, spreadMax: 0.06,
    moveSpread: 0.026, adsSpread: 0.45, reload: 2.25, reloadTac: 1.8, draw: 0.55, holster: 0.32,
    range: 60, falloff: 0.25, pierce: 0, knock: 1.8, shake: 0.22, shakeT: 0.06,
    recoil: { up: 0.019, side: 0.009, recover: 12, keep: 0.34, vmKick: 0.05, vmRot: 0.24,
              pattern: [0.1, 0.3, 0.55, 0.8, 1.0, 1.0, 1.0, 1.0] },
    ads: { fov: 0.78, time: 0.18, sens: 0.6 },
    ammoPrice: 320, ammoAmount: 120,
    muzzle: { color: 0xffdd7a, size: 0.34, len: 0.85, shape: 'star' }, shell: { c: 0xcf9d4d, s: 0.055 },
    sound: 'rifle', tracer: 0xffe08a, vm: 'rifle',
    desc: 'The all-rounder. Climbs up, then drifts right — learn it and hold the beam.'
  },
  sniper: {
    id: 'sniper', name: 'M82 SNIPER', price: 2600, dmg: 170, headMul: 2.2, limbMul: 0.8, rpm: 48,
    mag: 5, reserveMax: 40, auto: false, pellets: 1, spread: 0.02, spreadGrow: 0, spreadMax: 0.05,
    moveSpread: 0.05, adsSpread: 0.02, reload: 3.3, reloadTac: 2.8, draw: 0.8, holster: 0.45,
    range: 90, falloff: 0, pierce: 6, knock: 7, shake: 0.85, shakeT: 0.18, bolt: 0.75,
    recoil: { up: 0.1, side: 0.015, recover: 6, keep: 0.05, vmKick: 0.22, vmRot: 0.8 },
    ads: { fov: 0.26, time: 0.28, sens: 0.32, scope: true },
    ammoPrice: 420, ammoAmount: 20,
    muzzle: { color: 0xbfe6ff, size: 0.7, len: 1.3, shape: 'lance' }, shell: { c: 0xd6c07a, s: 0.1 },
    sound: 'sniper', tracer: 0xd8f0ff, vm: 'sniper',
    desc: 'Punches through a whole line of them. Scoped, bolt-cycled, unforgiving.'
  },
  flamer: {
    id: 'flamer', name: 'INCINERATOR', price: 2400, dmg: 9, headMul: 1.0, limbMul: 1.0, rpm: 720,
    mag: 220, reserveMax: 600, auto: true, pellets: 1, spread: 0.16, spreadGrow: 0, spreadMax: 0.16,
    moveSpread: 0, adsSpread: 1, reload: 3.0, reloadTac: 2.6, draw: 0.7, holster: 0.4,
    range: 10.5, falloff: 0.55, pierce: 99, knock: 0.15, shake: 0.04, shakeT: 0.05,
    recoil: { up: 0.002, side: 0.002, recover: 20, keep: 0, vmKick: 0.008, vmRot: 0.05 },
    ads: { fov: 0.95, time: 0.15, sens: 0.8 },
    ammoPrice: 300, ammoAmount: 300, burn: { dps: 26, time: 4.5 },
    muzzle: { color: 0xff7a1e, size: 0.4, len: 1.0, shape: 'cone' }, shell: null,
    sound: 'flamer', tracer: 0xff9a3c, vm: 'flamer', pilot: true,
    desc: 'Continuous flame cone with a live pilot light. Burn ticks for seconds.'
  }
};
var WEAPON_ORDER = ['pistol', 'smg', 'shotgun', 'rifle', 'sniper', 'flamer'];

var GRENADE = {
  dmg: 190, radius: 6.4, knock: 12, fuse: 3.0, speed: 16, price: 120, max: 6, shake: 1.3, cook: true
};

var ZORDER = ['walker', 'runner', 'spitter', 'brute'];

var ZTYPES = {
  walker: {
    id: 'walker', name: 'WALKER', hp: 105, speed: 1.65, dmg: 11, atkCd: 1.15, atkRange: 1.5,
    radius: 0.44, mass: 1, scale: 1.0, cash: 26, eyeH: 1.62, torsoH: 1.05, knockRes: 1,
    hue: 0.26, hueVar: 0.06, groan: 'low', lunge: 0.35, grabChance: 0.22
  },
  runner: {
    id: 'runner', name: 'RUNNER', hp: 62, speed: 3.9, dmg: 8, atkCd: 0.7, atkRange: 1.4,
    radius: 0.38, mass: 0.75, scale: 0.94, cash: 38, eyeH: 1.5, torsoH: 0.98, knockRes: 0.7,
    hue: 0.04, hueVar: 0.05, groan: 'screech', lunge: 0.6, grabChance: 0.1
  },
  spitter: {
    id: 'spitter', name: 'SPITTER', hp: 88, speed: 1.75, dmg: 6, atkCd: 1.4, atkRange: 1.45,
    radius: 0.46, mass: 1.05, scale: 1.06, cash: 62, eyeH: 1.68, torsoH: 1.08, knockRes: 1,
    hue: 0.22, hueVar: 0.04, groan: 'gurgle', lunge: 0.2, grabChance: 0,
    spit: { range: 20, cd: 3.4, speed: 15, dmg: 9, poolR: 2.8, poolTime: 8, slow: 0.45, poolDps: 7 }
  },
  brute: {
    id: 'brute', name: 'BRUTE', hp: 980, speed: 1.3, dmg: 34, atkCd: 1.6, atkRange: 2.3,
    radius: 0.95, mass: 6, scale: 1.75, cash: 165, eyeH: 2.75, torsoH: 1.75, knockRes: 0.12,
    hue: 0.1, hueVar: 0.03, groan: 'roar', lunge: 0.45, grabChance: 0, knockPlayer: 9.5
  }
};

var WAVE = {
  breakTime: 30, firstBreak: 14, baseCount: 9, perWave: 3.4,
  hpPerWave: 0.17, speedPerWave: 0.028, speedCap: 1.65, hpCap: 9.0,
  unlock: { runner: 3, spitter: 6, brute: 10 },
  bossEvery: 5, bossHpMul: 7.5, bossScale: 1.6,
  spawnRate: 0.45, spawnBatch: 2, cashPerWave: 130
};

var UPGRADES = {
  hp:     { name: 'BODY ARMOR',   ds: '+25 max health',           base: 700, step: 1.7, max: 4 },
  dmg:    { name: 'HOLLOW POINT', ds: '+12% weapon damage',       base: 900, step: 1.75, max: 4 },
  reload: { name: 'SPEED LOADER', ds: '-15% reload time',         base: 650, step: 1.6, max: 3 },
  speed:  { name: 'COMBAT BOOTS', ds: '+8% move speed & stamina', base: 600, step: 1.6, max: 3 },
  regen:  { name: 'FIELD KIT',    ds: 'Faster health regen',      base: 800, step: 1.7, max: 3 }
};

var PLAYER = {
  radius: 0.36, height: 1.8, eye: 1.62, eyeDown: 0.42, step: 0.5,
  jump: 6.4, gravity: 18.5, airControl: 0.28,
  regenDelay: 8, regenRate: 6.5, downTime: 30, crawlSpeed: 1.3,
  reviveTime: 4, reviveRange: 2.4, reviveHp: 50, startCash: 500, invuln: 0.5
};

/* =====================================================================
   SIM — authoritative first-person gameplay simulation.
   Identical code runs on the Node server (authority) and in the browser
   (solo play + client-side prediction). No DOM, no THREE.
   ===================================================================== */
var SIM = (function () {

  var HALF = ARENA.half, GW = ARENA.size;
  var tmpList = [];

  /* ---------------------------------------------------------------- world */
  function createWorld(mode) {
    var w = {
      mode: mode || 'solo',
      t: 0, state: 'break', wave: 0, timer: WAVE.firstBreak, kills: 0, elapsed: 0,
      zombies: [], zid: 1, toSpawn: 0, spawnT: 0, queue: [], boss: false, bossSpawned: false,
      players: {}, order: [],
      crates: [], pools: [], projs: [], grenades: [], projId: 1,
      hash: new SpatialHash(GW + 8, 2),
      flow: {
        dist: new Uint16Array(GW * GW), dirx: new Float32Array(GW * GW), dirz: new Float32Array(GW * GW),
        blocked: new Uint8Array(GW * GW), queue: new Int32Array(GW * GW), t: 0
      },
      events: [], maxZ: 200
    };
    bakeBlocked(w);
    resetCrates(w);
    return w;
  }

  function bakeBlocked(w) {
    var b = w.flow.blocked, i;
    for (i = 0; i < b.length; i++) b[i] = 0;
    for (i = 0; i < GW; i++) { b[i] = 1; b[(GW - 1) * GW + i] = 1; b[i * GW] = 1; b[i * GW + GW - 1] = 1; }
    for (var o = 0; o < LEVEL.length; o++) {
      var ob = LEVEL[o];
      if (ob.h < 0.9) continue;
      var x0 = Math.floor(ob.x - ob.w / 2 - 0.45 + HALF), x1 = Math.ceil(ob.x + ob.w / 2 + 0.45 + HALF);
      var z0 = Math.floor(ob.z - ob.d / 2 - 0.45 + HALF), z1 = Math.ceil(ob.z + ob.d / 2 + 0.45 + HALF);
      for (var z = z0; z < z1; z++) for (var x = x0; x < x1; x++) {
        if (x < 0 || z < 0 || x >= GW || z >= GW) continue;
        b[z * GW + x] = 1;
      }
    }
  }

  function resetCrates(w) {
    w.crates.length = 0;
    for (var i = 0; i < CRATE_SPOTS.length; i++) {
      w.crates.push({ id: i, x: CRATE_SPOTS[i].x, z: CRATE_SPOTS[i].z, hp: CRATE_HP, alive: true });
    }
  }

  /* --------------------------------------------------------------- players */
  function makePlayer(id, name, cls) {
    var c = CLASSES[cls] || CLASSES.soldier;
    return {
      id: id, name: (name || 'SURVIVOR').slice(0, 10), cls: c.id,
      x: 0, y: 0, z: 4, vx: 0, vy: 0, vz: 0, yaw: 0, pitch: 0, grounded: true, floorY: 0,
      moving: 0, sprinting: 0, jumped: 0, landed: 0, fallV: 0,
      hp: c.hp, maxHp: c.hp, stam: c.stamMax, stamMax: c.stamMax,
      alive: true, down: false, downT: 0, revProg: 0, revBy: 0, dead: false, waiting: false,
      lastHurt: -99, invuln: 0, slow: 0, slowT: 0, grabbed: 0, grabBy: 0,
      cur: 0, slots: ['pistol', null], mags: { pistol: WEAPONS.pistol.mag }, res: { pistol: -1 },
      grenades: 2, cash: PLAYER.startCash, kills: 0, shots: 0, hits: 0,
      nextFire: 0, reloadT: 0, reloading: null, drawT: 0, bloom: 0, ads: 0, firingT: 0, nextNade: 0,
      up: { hp: 0, dmg: 0, reload: 0, speed: 0, regen: 0 },
      seq: 0
    };
  }

  function addPlayer(w, id, name, cls) {
    var p = makePlayer(id, name, cls);
    var sp = spawnSpot(w);
    p.x = sp.x; p.z = sp.z; p.y = 0;
    if (w.state === 'wave') { p.waiting = true; p.alive = false; }
    w.players[id] = p; w.order.push(id);
    return p;
  }

  function removePlayer(w, id) {
    delete w.players[id];
    var i = w.order.indexOf(id);
    if (i >= 0) w.order.splice(i, 1);
  }

  function spawnSpot(w) {
    var n = w.order.length, a = (n % 4) * Math.PI * 0.5;
    return { x: Math.cos(a) * 2.6, z: Math.sin(a) * 2.6 };
  }

  function classOf(p) { return CLASSES[p.cls] || CLASSES.soldier; }
  function maxHpOf(p) { return classOf(p).hp + p.up.hp * 25; }
  function speedOf(p) { return classOf(p).speed * (1 + p.up.speed * 0.08); }
  function reloadMulOf(p) { return classOf(p).reloadMul * (1 - p.up.reload * 0.15); }
  function dmgMulOf(p) { return 1 + p.up.dmg * 0.12; }
  function ammoCap(p, wid) {
    var wp = WEAPONS[wid];
    return wp.reserveMax < 0 ? -1 : Math.round(wp.reserveMax * classOf(p).ammoMul);
  }
  function currentWeapon(p) { return WEAPONS[p.slots[p.cur]] || WEAPONS.pistol; }

  /* ------------------------------------------------------------ collision */
  /* Horizontal push-out against every box whose top is above the feet.
     Boxes lower than the step height are walked over instead. */
  function collide(w, o, r, feetY, stepH) {
    var lim = HALF - r - 0.6, i, ob, hx, hz, dx, dz, px, pz;
    if (o.x < -lim) o.x = -lim; if (o.x > lim) o.x = lim;
    if (o.z < -lim) o.z = -lim; if (o.z > lim) o.z = lim;
    for (i = 0; i < LEVEL.length; i++) {
      ob = LEVEL[i];
      var top = ob.y + ob.h;
      if (top <= feetY + stepH) continue;             // low enough to step onto
      if (ob.y > feetY + PLAYER.height) continue;     // above our head
      hx = ob.w / 2 + r; hz = ob.d / 2 + r;
      dx = o.x - ob.x; dz = o.z - ob.z;
      if (dx > -hx && dx < hx && dz > -hz && dz < hz) {
        px = hx - Math.abs(dx); pz = hz - Math.abs(dz);
        if (px < pz) o.x += dx < 0 ? -px : px; else o.z += dz < 0 ? -pz : pz;
      }
    }
    for (i = 0; i < w.crates.length; i++) {
      var c = w.crates[i]; if (!c.alive) continue;
      if (CRATE_H <= feetY + stepH) continue;
      dx = o.x - c.x; dz = o.z - c.z;
      var rr = CRATE_R + r;
      if (dx > -rr && dx < rr && dz > -rr && dz < rr) {
        px = rr - Math.abs(dx); pz = rr - Math.abs(dz);
        if (px < pz) o.x += dx < 0 ? -px : px; else o.z += dz < 0 ? -pz : pz;
      }
    }
  }

  /* highest surface directly under a cylinder */
  function floorUnder(w, x, z, r, maxY) {
    var best = 0, i, ob;
    for (i = 0; i < LEVEL.length; i++) {
      ob = LEVEL[i];
      if (!ob.climb) continue;
      var top = ob.y + ob.h;
      if (top > maxY + 0.02 || top <= best) continue;
      if (Math.abs(x - ob.x) < ob.w / 2 + r * 0.6 && Math.abs(z - ob.z) < ob.d / 2 + r * 0.6) best = top;
    }
    for (i = 0; i < w.crates.length; i++) {
      var c = w.crates[i]; if (!c.alive) continue;
      if (CRATE_H > maxY + 0.02 || CRATE_H <= best) continue;
      if (Math.abs(x - c.x) < CRATE_R + r * 0.6 && Math.abs(z - c.z) < CRATE_R + r * 0.6) best = CRATE_H;
    }
    return best;
  }

  /* ------------------------------------------------------ ray intersection */
  /* squared distance between a ray and a vertical segment, plus the ray t */
  var _rs = { t: 0, d2: 0 };
  function raySeg(ox, oy, oz, dx, dy, dz, ax, ay, az, bx, by, bz, maxT) {
    var ux = dx, uy = dy, uz = dz;
    var vx = bx - ax, vy = by - ay, vz = bz - az;
    var wx = ox - ax, wy = oy - ay, wz = oz - az;
    var a = ux * ux + uy * uy + uz * uz;
    var b = ux * vx + uy * vy + uz * vz;
    var c = vx * vx + vy * vy + vz * vz;
    var d = ux * wx + uy * wy + uz * wz;
    var e = vx * wx + vy * wy + vz * wz;
    var D = a * c - b * b;
    var sc, tc;
    if (D < 1e-8) { sc = -d / a; tc = 0; }
    else { sc = (b * e - c * d) / D; tc = (a * e - b * d) / D; }
    if (sc < 0) sc = 0; else if (sc > maxT) sc = maxT;
    if (tc < 0) tc = 0; else if (tc > 1) tc = 1;
    var px = ox + ux * sc - (ax + vx * tc);
    var py = oy + uy * sc - (ay + vy * tc);
    var pz = oz + uz * sc - (az + vz * tc);
    _rs.t = sc; _rs.d2 = px * px + py * py + pz * pz;
    return _rs;
  }

  function rayBox(ox, oy, oz, dx, dy, dz, maxD, b) {
    var tmin = 0, tmax = maxD, t1, t2, inv, s;
    // x
    if (Math.abs(dx) < 1e-7) { if (ox < b.x - b.w / 2 || ox > b.x + b.w / 2) return -1; }
    else {
      inv = 1 / dx; t1 = (b.x - b.w / 2 - ox) * inv; t2 = (b.x + b.w / 2 - ox) * inv;
      if (t1 > t2) { s = t1; t1 = t2; t2 = s; }
      if (t1 > tmin) tmin = t1; if (t2 < tmax) tmax = t2;
      if (tmin > tmax) return -1;
    }
    // y
    if (Math.abs(dy) < 1e-7) { if (oy < b.y || oy > b.y + b.h) return -1; }
    else {
      inv = 1 / dy; t1 = (b.y - oy) * inv; t2 = (b.y + b.h - oy) * inv;
      if (t1 > t2) { s = t1; t1 = t2; t2 = s; }
      if (t1 > tmin) tmin = t1; if (t2 < tmax) tmax = t2;
      if (tmin > tmax) return -1;
    }
    // z
    if (Math.abs(dz) < 1e-7) { if (oz < b.z - b.d / 2 || oz > b.z + b.d / 2) return -1; }
    else {
      inv = 1 / dz; t1 = (b.z - b.d / 2 - oz) * inv; t2 = (b.z + b.d / 2 - oz) * inv;
      if (t1 > t2) { s = t1; t1 = t2; t2 = s; }
      if (t1 > tmin) tmin = t1; if (t2 < tmax) tmax = t2;
      if (tmin > tmax) return -1;
    }
    return tmin;
  }

  var _crateBox = { x: 0, y: 0, z: 0, w: 0, h: 0, d: 0 };
  function clipRay(w, ox, oy, oz, dx, dy, dz, maxD, wantCrate) {
    var best = maxD, crate = null, i, t;
    for (i = 0; i < LEVEL.length; i++) {
      t = rayBox(ox, oy, oz, dx, dy, dz, best, LEVEL[i]);
      if (t >= 0 && t < best) best = t;
    }
    if (oy + dy * best < 0.02 && dy < 0) best = Math.min(best, (0.02 - oy) / dy);
    if (wantCrate) {
      for (i = 0; i < w.crates.length; i++) {
        var c = w.crates[i]; if (!c.alive) continue;
        _crateBox.x = c.x; _crateBox.z = c.z; _crateBox.y = 0;
        _crateBox.w = CRATE_R * 2; _crateBox.d = CRATE_R * 2; _crateBox.h = CRATE_H;
        t = rayBox(ox, oy, oz, dx, dy, dz, best, _crateBox);
        if (t >= 0 && t < best) { best = t; crate = c; }
      }
    }
    return { d: best, crate: crate };
  }

  /* line of sight between two points (used for nameplates + spitters) */
  function losBlocked(w, ax, ay, az, bx, by, bz) {
    var dx = bx - ax, dy = by - ay, dz = bz - az;
    var len = Math.sqrt(dx * dx + dy * dy + dz * dz) || 1;
    var r = clipRay(w, ax, ay, az, dx / len, dy / len, dz / len, len, false);
    return r.d < len - 0.15;
  }

  /* --------------------------------------------------------------- zombies */
  function spawnZombie(w, type, boss) {
    if (w.zombies.length >= w.maxZ) return null;
    var t = ZTYPES[type];
    var sp = SPAWN_POINTS[(Math.random() * SPAWN_POINTS.length) | 0];
    var hpMul = Math.min(WAVE.hpCap, 1 + (w.wave - 1) * WAVE.hpPerWave) * (boss ? WAVE.bossHpMul : 1);
    var spMul = Math.min(WAVE.speedCap, 1 + (w.wave - 1) * WAVE.speedPerWave);
    var z = {
      id: w.zid++, type: type,
      x: sp.x + U.rand(-2, 2), z: sp.z + U.rand(-2, 2), y: 0, vx: 0, vz: 0, rot: 0,
      hp: t.hp * hpMul, maxHp: t.hp * hpMul, speed: t.speed * spMul, dmg: t.dmg * (boss ? 1.6 : 1),
      atkT: 0, radius: t.radius * (boss ? WAVE.bossScale : 1), mass: t.mass * (boss ? 4 : 1),
      scale: t.scale * (boss ? WAVE.bossScale : 1), boss: boss ? 1 : 0, cash: t.cash * (boss ? 6 : 1),
      state: 0, stagger: 0, staggerX: 0, staggerZ: 0, burn: 0, burnT: 0, burnBy: 0, slowT: 0,
      anim: Math.random() * 6.28, spitT: U.rand(1, 4), dieT: 0, kx: 0, kz: 0, hitT: 0,
      lunge: 0, grab: 0, target: 0, groanT: U.rand(1, 8), skin: (Math.random() * 255) | 0,
      limb: 0, headGone: 0, armGone: 0,
      los: 0, losT: U.rand(0, 0.4), stuckT: 0, lastD: 1e9
    };
    collide(w, z, z.radius, 0, 0.4);
    w.zombies.push(z);
    w.events.push({ e: 'spawn', id: z.id, t: type, x: z.x, z: z.z, b: z.boss });
    return z;
  }

  function nearestPlayer(w, x, z, includeDown) {
    var best = null, bd = 1e9;
    for (var i = 0; i < w.order.length; i++) {
      var p = w.players[w.order[i]];
      if (!p || !p.alive || p.waiting) continue;
      if (!includeDown && p.down) continue;
      var d = U.dist2(x, z, p.x, p.z);
      if (d < bd) { bd = d; best = p; }
    }
    if (!best && !includeDown) return nearestPlayer(w, x, z, true);
    return best;
  }

  /* ------------------------------------------------------------- flow field */
  function rebuildFlow(w) {
    var f = w.flow, dist = f.dist, q = f.queue, blocked = f.blocked;
    dist.fill(65535);
    var head = 0, tail = 0, i, p, cx, cz, idx;
    for (i = 0; i < w.order.length; i++) {
      p = w.players[w.order[i]];
      if (!p || !p.alive || p.waiting) continue;
      cx = U.clamp((p.x + HALF) | 0, 0, GW - 1); cz = U.clamp((p.z + HALF) | 0, 0, GW - 1);
      idx = cz * GW + cx;
      if (dist[idx] !== 0) { dist[idx] = 0; q[tail++] = idx; }
    }
    if (!tail) return;
    while (head < tail) {
      idx = q[head++];
      var d = dist[idx] + 1;
      var x = idx % GW, z = (idx / GW) | 0;
      for (var k = 0; k < 4; k++) {
        var nx = x + (k === 0 ? 1 : k === 1 ? -1 : 0), nz = z + (k === 2 ? 1 : k === 3 ? -1 : 0);
        if (nx < 0 || nz < 0 || nx >= GW || nz >= GW) continue;
        var ni = nz * GW + nx;
        if (blocked[ni] || dist[ni] <= d) continue;
        dist[ni] = d; q[tail++] = ni;
      }
    }
    for (idx = 0; idx < dist.length; idx++) {
      if (blocked[idx]) { f.dirx[idx] = 0; f.dirz[idx] = 0; continue; }
      var bx = 0, bz = 0, bd = dist[idx];
      var ix = idx % GW, iz = (idx / GW) | 0;
      for (var oz = -1; oz <= 1; oz++) for (var ox = -1; ox <= 1; ox++) {
        if (!ox && !oz) continue;
        var jx = ix + ox, jz = iz + oz;
        if (jx < 0 || jz < 0 || jx >= GW || jz >= GW) continue;
        var ji = jz * GW + jx;
        if (blocked[ji]) continue;
        if (dist[ji] < bd) { bd = dist[ji]; bx = ox; bz = oz; }
      }
      var len = Math.sqrt(bx * bx + bz * bz) || 1;
      f.dirx[idx] = bx / len; f.dirz[idx] = bz / len;
    }
  }

  var _fl = { x: 0, z: 0 };
  function flowAt(w, x, z, out) {
    var cx = U.clamp((x + HALF) | 0, 0, GW - 1), cz = U.clamp((z + HALF) | 0, 0, GW - 1);
    var i = cz * GW + cx;
    out.x = w.flow.dirx[i]; out.z = w.flow.dirz[i];
  }

  function stepZombies(w, dt) {
    var hash = w.hash; hash.clear();
    var i, z, n = w.zombies.length;
    for (i = 0; i < n; i++) { z = w.zombies[i]; if (z.state === 0) hash.insert(z); }

    for (i = n - 1; i >= 0; i--) {
      z = w.zombies[i];
      if (z.state === 1) {
        z.dieT += dt;
        z.x += z.vx * dt; z.z += z.vz * dt;
        z.vx *= 0.86; z.vz *= 0.86;
        if (z.dieT > 6) w.zombies.splice(i, 1);
        continue;
      }
      if (z.hitT > 0) z.hitT -= dt;
      if (z.stagger > 0) z.stagger -= dt;
      if (z.slowT > 0) z.slowT -= dt;
      if (z.lunge > 0) z.lunge -= dt;
      if (z.grab > 0) z.grab -= dt;

      if (z.burnT > 0) {
        z.burnT -= dt;
        damageZombie(w, z, z.burn * dt, 0, 0, 0, 0, z.burnBy, true);
        if (z.state === 1) continue;
      }

      var t = ZTYPES[z.type];
      var tp = nearestPlayer(w, z.x, z.z, false);
      z.target = tp ? tp.id : 0;

      var spd = z.speed * (z.stagger > 0 ? 0.3 : 1) * (z.slowT > 0 ? 0.55 : 1) * (z.grab > 0 ? 0 : 1);
      if (z.lunge > 0) spd *= 2.6;
      var dx = 0, dz = 0, pd2 = 0;
      if (tp) {
        var pdx = tp.x - z.x, pdz = tp.z - z.z;
        pd2 = pdx * pdx + pdz * pdz;
        // line of sight is rechecked a few times a second, not every frame
        z.losT -= dt;
        if (z.losT <= 0) {
          z.losT = U.rand(0.25, 0.45);
          z.los = (pd2 < 400 && !losBlocked(w, z.x, 1.1, z.z, tp.x, tp.y + 1.0, tp.z)) ? 1 : 0;
        }
        if (z.los && pd2 < 144) { var pl = Math.sqrt(pd2) || 1; dx = pdx / pl; dz = pdz / pl; }
        else {
          flowAt(w, z.x, z.z, _fl);
          if (!_fl.x && !_fl.z) { var l2 = Math.sqrt(pd2) || 1; dx = pdx / l2; dz = pdz / l2; }
          else { dx = _fl.x; dz = _fl.z; }
        }

        // stuck watchdog: anything that stops making progress is re-inserted
        z.stuckT += dt;
        if (z.stuckT > 4) {
          var d = Math.sqrt(pd2);
          if (d > z.lastD - 0.75 && d > 3) {
            var sp2 = SPAWN_POINTS[(Math.random() * SPAWN_POINTS.length) | 0];
            z.x = sp2.x + U.rand(-1.5, 1.5); z.z = sp2.z + U.rand(-1.5, 1.5);
            z.vx = z.vz = z.kx = z.kz = 0;
            collide(w, z, z.radius, 0, 0.4);
            w.events.push({ e: 'relocate', id: z.id, x: z.x, z: z.z });
          }
          z.lastD = d; z.stuckT = 0;
        }
      }

      var sepx = 0, sepz = 0;
      hash.query(z.x, z.z, tmpList);
      for (var j = 0; j < tmpList.length; j++) {
        var o = tmpList[j]; if (o === z) continue;
        var ox2 = z.x - o.x, oz2 = z.z - o.z;
        var d2 = ox2 * ox2 + oz2 * oz2;
        var rr = z.radius + o.radius;
        if (d2 < rr * rr && d2 > 1e-5) {
          var dd = Math.sqrt(d2), push = (rr - dd) / rr;
          var wgt = o.mass / (o.mass + z.mass) * 2;
          sepx += (ox2 / dd) * push * wgt; sepz += (oz2 / dd) * push * wgt;
        }
      }
      dx += sepx * 1.9; dz += sepz * 1.9;
      var ln = Math.sqrt(dx * dx + dz * dz);
      if (ln > 1e-4) { dx /= ln; dz /= ln; }

      z.vx += (dx * spd - z.vx) * Math.min(1, dt * 9);
      z.vz += (dz * spd - z.vz) * Math.min(1, dt * 9);
      z.x += (z.vx + z.kx) * dt; z.z += (z.vz + z.kz) * dt;
      z.kx *= Math.max(0, 1 - dt * 7); z.kz *= Math.max(0, 1 - dt * 7);
      collide(w, z, z.radius, 0, 0.35);
      if (dx || dz) z.rot = U.angLerp(z.rot, Math.atan2(dx, dz), Math.min(1, dt * 7));
      z.anim += dt * (1.5 + Math.abs(z.vx) + Math.abs(z.vz)) * (z.type === 'runner' ? 1.7 : 1);

      if (z.atkT > 0) z.atkT -= dt;
      if (tp) {
        var adx = tp.x - z.x, adz = tp.z - z.z;
        var ad = Math.sqrt(adx * adx + adz * adz);
        var reach = t.atkRange * (z.boss ? WAVE.bossScale : 1) + PLAYER.radius;
        if (ad < reach * 2.1 && ad > reach && z.atkT <= 0 && z.lunge <= 0 && t.lunge > 0 && Math.random() < dt * 1.6) {
          z.lunge = t.lunge;                                  // wind up and leap
          w.events.push({ e: 'lunge', id: z.id, x: z.x, z: z.z });
        }
        if (ad < reach && z.atkT <= 0 && Math.abs(tp.y - z.y) < 2.2) {
          z.atkT = t.atkCd;
          var grabbing = t.grabChance > 0 && Math.random() < t.grabChance && !tp.grabbed;
          hurtPlayer(w, tp, z.dmg, adx / (ad || 1), adz / (ad || 1), t.knockPlayer || 0, z.id);
          if (grabbing && tp.alive && !tp.down) {
            tp.grabbed = 1.1; tp.grabBy = z.id; z.grab = 1.1;
            w.events.push({ e: 'grab', id: z.id, p: tp.id, x: z.x, z: z.z });
          }
          w.events.push({ e: 'zatk', id: z.id, x: z.x, z: z.z });
        }
        if (t.spit) {
          z.spitT -= dt;
          if (z.spitT <= 0 && ad < t.spit.range && ad > 3.5 &&
              !losBlocked(w, z.x, t.eyeH * z.scale, z.z, tp.x, tp.y + 1.0, tp.z)) {
            z.spitT = t.spit.cd * U.rand(0.8, 1.3);
            var sy = t.eyeH * z.scale;
            var tx = tp.x - z.x, ty = (tp.y + 1.0) - sy, tz = tp.z - z.z;
            var tl = Math.sqrt(tx * tx + ty * ty + tz * tz) || 1;
            var fl = t.spit.speed / tl;
            w.projs.push({
              id: w.projId++, x: z.x, y: sy, z: z.z,
              vx: tx * fl, vy: ty * fl + 1.6, vz: tz * fl,
              life: 3.2, owner: z.id, dmg: t.spit.dmg
            });
            w.events.push({ e: 'spit', x: z.x, y: sy, z: z.z });
          }
        }
      }
      if ((z.groanT -= dt) <= 0) {
        z.groanT = U.rand(4, 12);
        w.events.push({ e: 'groan', id: z.id, x: z.x, z: z.z, t: z.type });
      }
    }
  }

  /* --------------------------------------------------------------- damage */
  function damageZombie(w, z, dmg, part, dirx, dirz, knock, byId, silent) {
    if (z.state !== 0) return 0;
    z.hp -= dmg;
    if (!silent) {
      z.hitT = 0.12;
      z.staggerX = dirx; z.staggerZ = dirz;
    }
    if (knock) {
      z.kx += dirx * knock / Math.max(0.4, z.mass);
      z.kz += dirz * knock / Math.max(0.4, z.mass);
      z.stagger = Math.max(z.stagger, 0.24 * ZTYPES[z.type].knockRes);
    }
    if (part === 3) z.armGone = 1;                    // limb knocked aside
    if (z.hp <= 0) {
      z.state = 1; z.dieT = 0;
      if (part === 1) z.headGone = 1;
      z.vx = dirx * (knock ? 3.2 : 1.2); z.vz = dirz * (knock ? 3.2 : 1.2);
      w.kills++;
      var by = w.players[byId];
      if (by) { by.kills++; by.cash += Math.round(z.cash); }
      w.events.push({ e: 'kill', id: z.id, t: z.type, x: z.x, z: z.z, part: part, by: byId, b: z.boss, dx: dirx, dz: dirz });
      return 1;
    }
    if (!silent) {
      w.events.push({ e: 'hit', id: z.id, x: z.x, y: z.hy || 1.1, z: z.z, d: Math.round(dmg), part: part, by: byId, dx: dirx, dz: dirz });
    }
    return 0;
  }

  function hurtPlayer(w, p, dmg, dirx, dirz, knock, fromId) {
    if (!p.alive || p.invuln > 0 || p.down) return;
    p.hp -= dmg;
    p.lastHurt = w.t;
    p.invuln = 0.16;
    if (knock) { p.vx += dirx * knock; p.vz += dirz * knock; p.vy = Math.max(p.vy, 2.4); p.grounded = false; }
    w.events.push({ e: 'pdmg', id: p.id, d: Math.round(dmg), x: p.x, y: p.y, z: p.z, dx: dirx, dz: dirz });
    if (p.hp <= 0) downPlayer(w, p);
  }

  function activeCount(w) {
    var n = 0;
    for (var i = 0; i < w.order.length; i++) {
      var p = w.players[w.order[i]];
      if (p && !p.waiting && (p.alive || p.down)) n++;
    }
    return n;
  }
  function livingCount(w) {
    var n = 0;
    for (var i = 0; i < w.order.length; i++) {
      var p = w.players[w.order[i]];
      if (p && p.alive && !p.down && !p.waiting) n++;
    }
    return n;
  }

  function downPlayer(w, p) {
    p.hp = 0;
    if (activeCount(w) <= 1) { killPlayer(w, p); return; }
    p.down = true; p.downT = PLAYER.downTime; p.revProg = 0;
    p.reloading = null; p.reloadT = 0; p.grabbed = 0;
    w.events.push({ e: 'down', id: p.id, x: p.x, z: p.z });
    checkOver(w);
  }

  function killPlayer(w, p) {
    p.down = false; p.alive = false; p.dead = true; p.hp = 0;
    w.events.push({ e: 'pdie', id: p.id, x: p.x, z: p.z });
    checkOver(w);
  }

  function checkOver(w) {
    if (w.state === 'over' || !w.order.length) return;
    if (livingCount(w) === 0) {
      w.state = 'over';
      w.events.push({ e: 'over', wave: w.wave, kills: w.kills, time: w.elapsed });
    }
  }

  /* -------------------------------------------------------------- shooting */
  var hitBuf = [];

  function canFire(w, p) {
    if (!p.alive || p.down || w.state === 'over') return false;
    if (w.t < p.nextFire || p.reloading || p.drawT > 0) return false;
    var wid = p.slots[p.cur];
    return !!wid && (p.mags[wid] | 0) > 0;
  }

  function spreadOf(p, wp) {
    var s = Math.max(wp.spread, p.bloom);
    s += (p.moving || 0) * wp.moveSpread * (p.sprinting ? 1.6 : 1);
    if (!p.grounded) s += wp.moveSpread * 1.4;
    if (p.ads > 0.6) s *= wp.adsSpread;
    return s;
  }

  /* Server-authoritative. Clients send origin-independent direction + seed. */
  function shoot(w, p, dirx, diry, dirz, seed) {
    if (!canFire(w, p)) return null;
    var wid = p.slots[p.cur], wp = WEAPONS[wid];
    p.mags[wid]--; p.shots++;
    p.nextFire = w.t + 60 / wp.rpm + (wp.pump || 0) + (wp.bolt || 0);
    p.bloom = Math.min(wp.spreadMax, p.bloom + wp.spreadGrow);
    p.firingT = w.t;

    var len = Math.sqrt(dirx * dirx + diry * diry + dirz * dirz) || 1;
    dirx /= len; diry /= len; dirz /= len;
    p.yaw = Math.atan2(dirx, dirz);
    p.pitch = Math.asin(U.clamp(diry, -1, 1));

    var ox = p.x, oy = p.y + PLAYER.eye, oz = p.z;
    var rng = mulberry32(seed | 0);
    var spread = spreadOf(p, wp);
    var dmgMul = dmgMulOf(p);
    hitBuf.length = 0;

    if (wid === 'flamer') {
      flameCone(w, p, dirx, diry, dirz, wp, dmgMul, hitBuf);
      w.events.push({ e: 'shot', id: p.id, w: wid, x: ox, y: oy, z: oz, dx: dirx, dy: diry, dz: dirz, s: seed });
      return hitBuf;
    }

    // orthonormal basis around the aim direction for cone spread
    var upx = 0, upy = 1, upz = 0;
    var rx = diry * upz - dirz * upy, ry = dirz * upx - dirx * upz, rz = dirx * upy - diry * upx;
    var rl = Math.sqrt(rx * rx + ry * ry + rz * rz) || 1;
    rx /= rl; ry /= rl; rz /= rl;
    var ux = ry * dirz - rz * diry, uy = rz * dirx - rx * dirz, uz = rx * diry - ry * dirx;

    for (var pel = 0; pel < wp.pellets; pel++) {
      var ang = rng() * Math.PI * 2;
      var mag = Math.sqrt(rng()) * spread * (wp.pellets > 1 ? 1 : 1);
      var sx = Math.cos(ang) * mag, sy = Math.sin(ang) * mag;
      var bx = dirx + rx * sx + ux * sy;
      var by = diry + ry * sx + uy * sy;
      var bz = dirz + rz * sx + uz * sy;
      var bl = Math.sqrt(bx * bx + by * by + bz * bz) || 1;
      bx /= bl; by /= bl; bz /= bl;
      castBullet(w, p, wp, ox, oy, oz, bx, by, bz, dmgMul, hitBuf);
    }
    w.events.push({ e: 'shot', id: p.id, w: wid, x: ox, y: oy, z: oz, dx: dirx, dy: diry, dz: dirz, s: seed });
    return hitBuf;
  }

  /* hit regions: 1 head (2x), 2 torso (1x), 3 limb (0.7x) */
  var _parts = [];
  /* hit regions, matching the rendered skeleton: 1 head, 2 torso, 3 limb */
  function zombieParts(z, out) {
    var s = z.scale, y = z.y || 0;
    out.length = 0;
    out.push({ p: 1, r: 0.17 * s, ax: z.x, ay: y + 1.56 * s, az: z.z, bx: z.x, by: y + 1.72 * s, bz: z.z });
    out.push({ p: 2, r: 0.26 * s, ax: z.x, ay: y + 0.86 * s, az: z.z, bx: z.x, by: y + 1.46 * s, bz: z.z });
    out.push({ p: 3, r: 0.19 * s, ax: z.x, ay: y + 0.06, az: z.z, bx: z.x, by: y + 0.86 * s, bz: z.z });
    var cx = Math.cos(z.rot) * 0.27 * s, cz = -Math.sin(z.rot) * 0.27 * s;
    out.push({ p: 3, r: 0.12 * s, ax: z.x + cx, ay: y + 1.05 * s, az: z.z + cz, bx: z.x + cx, by: y + 1.4 * s, bz: z.z + cz });
    out.push({ p: 3, r: 0.12 * s, ax: z.x - cx, ay: y + 1.05 * s, az: z.z - cz, bx: z.x - cx, by: y + 1.4 * s, bz: z.z - cz });
    return out;
  }

  function castBullet(w, p, wp, ox, oy, oz, bx, by, bz, dmgMul, out) {
    var clip = clipRay(w, ox, oy, oz, bx, by, bz, wp.range, true);
    var maxD = clip.d;
    var pierce = wp.pierce;
    var hits = [];

    for (var i = 0; i < w.zombies.length; i++) {
      var z = w.zombies[i];
      if (z.state !== 0) continue;
      var t = ZTYPES[z.type];
      // broad phase: distance from the ray to the zombie's centre column
      var bs = raySeg(ox, oy, oz, bx, by, bz, z.x, z.y || 0, z.z, z.x, (z.y || 0) + 1.8 * z.scale, z.z, maxD);
      if (bs.d2 > (0.9 * z.scale) * (0.9 * z.scale)) continue;
      var parts = zombieParts(z, _parts);
      var bestT = 1e9, bestPart = 0;
      for (var k = 0; k < parts.length; k++) {
        var pa = parts[k];
        var rr = raySeg(ox, oy, oz, bx, by, bz, pa.ax, pa.ay, pa.az, pa.bx, pa.by, pa.bz, maxD);
        if (rr.d2 <= pa.r * pa.r && rr.t < bestT) { bestT = rr.t; bestPart = pa.p; }
      }
      if (bestPart) hits.push({ z: z, t: bestT, part: bestPart });
    }
    hits.sort(function (a, b) { return a.t - b.t; });

    var hitAny = false, endD = maxD;
    for (var h = 0; h < hits.length; h++) {
      var hz = hits[h], zz = hz.z, dd = hz.t;
      var falloff = 1;
      if (wp.falloff > 0) {
        var near = wp.range * 0.3;
        var lin = dd <= near ? 1 : U.clamp(1 - (dd - near) / (wp.range - near), 0, 1);
        falloff = Math.max(0.08, Math.pow(lin, wp.falloff));
      }
      var mul = hz.part === 1 ? wp.headMul : (hz.part === 3 ? wp.limbMul : 1);
      var dmg = wp.dmg * dmgMul * falloff * mul;
      p.hits++;
      zz.hy = oy + by * dd;
      out.push({ id: zz.id, x: ox + bx * dd, y: oy + by * dd, z: oz + bz * dd, d: dmg, part: hz.part });
      damageZombie(w, zz, dmg, hz.part, bx, bz, wp.knock, p.id);
      hitAny = true;
      if (pierce-- <= 0) { endD = dd; break; }
    }
    if (!hitAny && clip.crate) damageCrate(w, clip.crate, wp.dmg * dmgMul, ox + bx * clip.d, oy + by * clip.d, oz + bz * clip.d);
    w.events.push({
      e: 'tracer', w: WEAPONS[p.slots[p.cur]] ? p.slots[p.cur] : 'pistol',
      x: ox, y: oy, z: oz, dx: bx, dy: by, dz: bz, len: Math.min(endD, clip.d), by: p.id,
      hit: hitAny ? 0 : 1
    });
  }

  function flameCone(w, p, dirx, diry, dirz, wp, dmgMul, out) {
    var cosLim = Math.cos(wp.spread * 3.0);
    var oy = p.y + PLAYER.eye;
    for (var i = 0; i < w.zombies.length; i++) {
      var z = w.zombies[i];
      if (z.state !== 0) continue;
      var t = ZTYPES[z.type];
      var vx = z.x - p.x, vy = (t.torsoH * z.scale) - oy, vz = z.z - p.z;
      var d = Math.sqrt(vx * vx + vy * vy + vz * vz);
      if (d > wp.range || d < 0.01) continue;
      if ((vx / d) * dirx + (vy / d) * diry + (vz / d) * dirz < cosLim) continue;
      if (losBlocked(w, p.x, oy, p.z, z.x, t.torsoH * z.scale, z.z)) continue;
      var dmg = wp.dmg * dmgMul * Math.max(0.4, 1 - (d / wp.range) * wp.falloff);
      z.burn = Math.max(z.burn, wp.burn.dps * dmgMul); z.burnT = wp.burn.time; z.burnBy = p.id;
      out.push({ id: z.id, x: z.x, y: t.torsoH * z.scale, z: z.z, d: dmg, part: 2 });
      damageZombie(w, z, dmg, 2, vx / d, vz / d, wp.knock, p.id, true);
    }
  }

  function damageCrate(w, c, dmg, x, y, z) {
    if (!c.alive) return;
    c.hp -= dmg;
    if (c.hp <= 0) { c.alive = false; w.events.push({ e: 'crate', id: c.id, x: c.x, z: c.z }); }
    else w.events.push({ e: 'chip', x: x, y: y, z: z });
  }

  /* ------------------------------------------------------------- mechanics */
  function reload(w, p) {
    if (!p.alive || p.down || p.reloading || p.drawT > 0) return;
    var wid = p.slots[p.cur]; if (!wid) return;
    var wp = WEAPONS[wid];
    if (p.mags[wid] >= wp.mag) return;
    if (p.res[wid] === 0) { w.events.push({ e: 'empty', id: p.id }); return; }
    // a tactical reload (round still chambered) is quicker than a dry one
    var tac = p.mags[wid] > 0;
    p.reloading = wid;
    p.reloadT = (tac ? wp.reloadTac : wp.reload) * reloadMulOf(p);
    w.events.push({ e: 'reload', id: p.id, w: wid, t: p.reloadT, tac: tac ? 1 : 0 });
  }

  function finishReload(w, p) {
    var wid = p.reloading; p.reloading = null;
    if (!wid) return;
    var wp = WEAPONS[wid];
    var need = wp.mag - p.mags[wid];
    if (p.res[wid] < 0) p.mags[wid] = wp.mag;
    else { var take = Math.min(need, p.res[wid]); p.mags[wid] += take; p.res[wid] -= take; }
    p.bloom = 0;
    w.events.push({ e: 'reloaded', id: p.id, w: wid });
  }

  function swap(w, p) {
    if (!p.alive || p.down || !p.slots[1] || p.drawT > 0) return;
    p.cur = p.cur ? 0 : 1;
    p.reloading = null; p.reloadT = 0; p.bloom = 0;
    var wp = WEAPONS[p.slots[p.cur]];
    p.drawT = wp.draw;
    p.nextFire = Math.max(p.nextFire, w.t + wp.draw);
    w.events.push({ e: 'swap', id: p.id, w: p.slots[p.cur], c: p.cur });
  }

  function throwGrenade(w, p, dx, dy, dz, cook) {
    if (!p.alive || p.down || p.grenades <= 0 || w.t < p.nextNade) return;
    p.grenades--; p.nextNade = w.t + 0.7;
    var l = Math.sqrt(dx * dx + dy * dy + dz * dz) || 1;
    w.grenades.push({
      id: w.projId++, x: p.x, y: p.y + PLAYER.eye - 0.1, z: p.z,
      vx: dx / l * GRENADE.speed + p.vx * 0.5, vy: dy / l * GRENADE.speed + 2.2, vz: dz / l * GRENADE.speed + p.vz * 0.5,
      fuse: Math.max(0.35, GRENADE.fuse - (cook || 0)), owner: p.id
    });
    w.events.push({ e: 'nade', id: p.id, x: p.x, z: p.z });
  }

  function explode(w, x, y, z, ownerId) {
    w.events.push({ e: 'boom', x: x, y: y, z: z, r: GRENADE.radius });
    var owner = w.players[ownerId];
    var mul = owner ? dmgMulOf(owner) : 1;
    for (var i = 0; i < w.zombies.length; i++) {
      var zb = w.zombies[i]; if (zb.state !== 0) continue;
      var dx = zb.x - x, dz = zb.z - z;
      var d = Math.sqrt(dx * dx + dz * dz);
      if (d > GRENADE.radius) continue;
      if (losBlocked(w, x, y, z, zb.x, 1.0, zb.z)) continue;
      var f = 1 - d / GRENADE.radius;
      damageZombie(w, zb, GRENADE.dmg * mul * f, 2, dx / (d || 1), dz / (d || 1), GRENADE.knock * f, ownerId);
    }
    for (var c = 0; c < w.crates.length; c++) {
      var cr = w.crates[c]; if (!cr.alive) continue;
      if (U.dist2(cr.x, cr.z, x, z) < GRENADE.radius * GRENADE.radius) damageCrate(w, cr, 250, cr.x, 0.6, cr.z);
    }
    for (var k = 0; k < w.order.length; k++) {
      var p = w.players[w.order[k]];
      if (!p || !p.alive || p.down) continue;
      var pdx = p.x - x, pdz = p.z - z, pd = Math.sqrt(pdx * pdx + pdz * pdz);
      if (pd < GRENADE.radius * 0.7) {
        var ff = 1 - pd / (GRENADE.radius * 0.7);
        hurtPlayer(w, p, GRENADE.dmg * 0.22 * ff, pdx / (pd || 1), pdz / (pd || 1), 6 * ff, 0);
      }
    }
  }

  /* --------------------------------------------------------- player motion */
  /* Runs identically for prediction (client) and authority (server).
     inp: { mx, mz } are stick axes in the player's own frame, plus yaw/pitch. */
  function movePlayer(w, p, inp, dt) {
    if (!p.alive) return;
    var cls = classOf(p);
    if (inp.yaw !== undefined) p.yaw = inp.yaw;
    if (inp.pitch !== undefined) p.pitch = inp.pitch;

    var mx = inp.mx || 0, mz = inp.mz || 0;
    var ml = Math.sqrt(mx * mx + mz * mz);
    if (ml > 1) { mx /= ml; mz /= ml; ml = 1; }

    // stick space → world space around the yaw
    var s = Math.sin(p.yaw), c = Math.cos(p.yaw);
    var wx = mx * c + mz * s;
    var wz = -mx * s + mz * c;

    var wantSprint = inp.sprint && ml > 0.55 && !p.down && p.stam > 1 && mz > 0.2 && p.ads < 0.5;
    var sprint = 1;
    if (wantSprint) { sprint = cls.sprint; p.stam = Math.max(0, p.stam - cls.stamDrain * dt); }
    else p.stam = Math.min(p.stamMax, p.stam + cls.stamRegen * dt * (ml > 0.1 ? 0.55 : 1));
    p.sprinting = wantSprint ? 1 : 0;

    var base = p.down ? PLAYER.crawlSpeed : speedOf(p) * sprint;
    if (p.slowT > 0) base *= (1 - p.slow);
    if (p.grabbed > 0) base *= 0.25;
    if (p.ads > 0.5 && !p.down) base *= 0.55;
    if (p.reloading && !p.down) base *= 0.9;

    var tvx = wx * base, tvz = wz * base;
    var k = Math.min(1, dt * (p.grounded ? (p.down ? 8 : 15) : PLAYER.airControl * 15));
    p.vx += (tvx - p.vx) * k;
    p.vz += (tvz - p.vz) * k;

    // vertical
    if (inp.jump && p.grounded && !p.down && p.stam > 8) {
      p.vy = PLAYER.jump; p.grounded = false; p.stam -= 8; p.jumped = 1;
    }
    p.vy -= PLAYER.gravity * dt;
    p.x += p.vx * dt; p.z += p.vz * dt;
    var newY = p.y + p.vy * dt;

    // resolve horizontally at the height we start the frame at: using the
    // post-gravity height would shove us off a ledge on the very frame we land
    collide(w, p, PLAYER.radius, p.y, p.grounded ? PLAYER.step : 0.02);

    var ground = floorUnder(w, p.x, p.z, PLAYER.radius, p.y + (p.grounded ? PLAYER.step : 0.05));
    if (newY <= ground + 1e-3) {
      if (!p.grounded && p.vy < -6) { p.landed = Math.min(1, -p.vy / 16); p.fallV = p.vy; }
      newY = ground; p.vy = 0; p.grounded = true;
    } else {
      p.grounded = false;
    }
    p.y = newY;
    p.floorY = ground;
    p.moving = ml;
  }

  /* ------------------------------------------------------------ world step */
  function step(w, dt) {
    if (dt > 0.1) dt = 0.1;
    w.t += dt;
    if (w.state === 'wave' || w.state === 'break') w.elapsed += dt;

    w.flow.t -= dt;
    if (w.flow.t <= 0) { w.flow.t = 0.2; rebuildFlow(w); }

    var i, p;
    for (i = 0; i < w.order.length; i++) {
      p = w.players[w.order[i]];
      if (!p) continue;
      if (p.invuln > 0) p.invuln -= dt;
      if (p.slowT > 0) p.slowT -= dt; else p.slow = 0;
      if (p.grabbed > 0) p.grabbed -= dt;
      if (p.drawT > 0) p.drawT -= dt;
      if (p.bloom > 0 && w.t - p.firingT > 0.15) p.bloom = Math.max(0, p.bloom - dt * 0.3);
      if (p.reloading) { p.reloadT -= dt; if (p.reloadT <= 0) finishReload(w, p); }
      if (!p.alive) continue;

      if (p.down) {
        p.downT -= dt;
        if (p.revProg > 0 && !p.beingRevived) p.revProg = Math.max(0, p.revProg - dt * 0.5);
        p.beingRevived = false;
        if (p.downT <= 0) killPlayer(w, p);
        continue;
      }
      var delay = PLAYER.regenDelay - p.up.regen * 1.6;
      if (w.t - p.lastHurt > delay && p.hp < maxHpOf(p)) {
        p.hp = Math.min(maxHpOf(p), p.hp + (PLAYER.regenRate + p.up.regen * 3) * dt);
      }
      if (classOf(p).aura > 0) {
        for (var m = 0; m < w.order.length; m++) {
          var o = w.players[w.order[m]];
          if (!o || o === p || !o.alive || o.down) continue;
          if (U.dist2(o.x, o.z, p.x, p.z) < 36 && o.hp < maxHpOf(o)) {
            o.hp = Math.min(maxHpOf(o), o.hp + classOf(p).aura * dt);
          }
        }
      }
      for (var q = 0; q < w.pools.length; q++) {
        var pool = w.pools[q];
        if (p.y < 0.6 && U.dist2(p.x, p.z, pool.x, pool.z) < pool.r * pool.r) {
          p.slow = ZTYPES.spitter.spit.slow; p.slowT = 0.35;
          pool.dmgT -= dt;
          if (pool.dmgT <= 0) { pool.dmgT = 0.5; hurtPlayer(w, p, ZTYPES.spitter.spit.poolDps * 0.5, 0, 0, 0, 0); }
        }
      }
    }

    stepZombies(w, dt);

    for (i = w.projs.length - 1; i >= 0; i--) {
      var pr = w.projs[i];
      pr.vy -= 9 * dt;
      pr.x += pr.vx * dt; pr.y += pr.vy * dt; pr.z += pr.vz * dt;
      pr.life -= dt;
      var hitP = null;
      for (var j = 0; j < w.order.length; j++) {
        var pl = w.players[w.order[j]];
        if (!pl || !pl.alive || pl.down) continue;
        if (U.dist2(pl.x, pl.z, pr.x, pr.z) < 0.55 && Math.abs(pl.y + 1 - pr.y) < 1.4) { hitP = pl; break; }
      }
      if (hitP || pr.life <= 0 || pr.y < 0.06 || Math.abs(pr.x) > HALF || Math.abs(pr.z) > HALF) {
        if (hitP) hurtPlayer(w, hitP, pr.dmg, pr.vx, pr.vz, 0, pr.owner);
        var sp = ZTYPES.spitter.spit;
        w.pools.push({ x: pr.x, z: pr.z, r: sp.poolR, life: sp.poolTime, dmgT: 0 });
        w.events.push({ e: 'pool', x: pr.x, z: pr.z, r: sp.poolR });
        w.projs.splice(i, 1);
      }
    }
    for (i = w.pools.length - 1; i >= 0; i--) if ((w.pools[i].life -= dt) <= 0) w.pools.splice(i, 1);

    for (i = w.grenades.length - 1; i >= 0; i--) {
      var g = w.grenades[i];
      g.vy -= 17 * dt;
      var nx = g.x + g.vx * dt, nz = g.z + g.vz * dt, ny = g.y + g.vy * dt;
      if (ny < 0.14) { ny = 0.14; g.vy *= -0.4; g.vx *= 0.65; g.vz *= 0.65; }
      // bounce off level geometry
      var probe = { x: nx, z: nz };
      collide(w, probe, 0.14, ny, 0.02);
      if (Math.abs(probe.x - nx) > 1e-4) { g.vx *= -0.45; nx = probe.x; }
      if (Math.abs(probe.z - nz) > 1e-4) { g.vz *= -0.45; nz = probe.z; }
      g.x = nx; g.z = nz; g.y = ny;
      g.fuse -= dt;
      if (g.fuse <= 0) { explode(w, g.x, g.y, g.z, g.owner); w.grenades.splice(i, 1); }
    }

    stepWaves(w, dt);
  }

  function aliveZombies(w) {
    var n = 0;
    for (var i = 0; i < w.zombies.length; i++) if (w.zombies[i].state === 0) n++;
    return n;
  }

  function waveComposition(w, n) {
    var list = [], i;
    var runner = n >= WAVE.unlock.runner, spitter = n >= WAVE.unlock.spitter, brute = n >= WAVE.unlock.brute;
    var count = Math.round(WAVE.baseCount + (n - 1) * WAVE.perWave);
    for (i = 0; i < count; i++) {
      var r = Math.random(), type = 'walker';
      if (brute && r < 0.07) type = 'brute';
      else if (spitter && r < 0.22) type = 'spitter';
      else if (runner && r < 0.5) type = 'runner';
      list.push(type);
    }
    return list;
  }

  function startWave(w) {
    w.wave++;
    w.state = 'wave';
    w.queue = waveComposition(w, w.wave);
    w.boss = (w.wave % WAVE.bossEvery === 0);
    w.bossSpawned = false;
    w.toSpawn = w.queue.length;
    w.spawnT = 0.8;
    for (var i = 0; i < w.order.length; i++) {
      var p = w.players[w.order[i]];
      if (p && (p.waiting || p.dead)) respawnPlayer(w, p);
    }
    w.events.push({ e: 'wave', n: w.wave, boss: w.boss ? 1 : 0, count: w.queue.length });
  }

  function respawnPlayer(w, p) {
    var sp = spawnSpot(w);
    p.x = sp.x; p.z = sp.z; p.y = 0; p.vx = p.vz = p.vy = 0;
    p.waiting = false; p.dead = false; p.alive = true; p.down = false; p.downT = 0; p.revProg = 0;
    p.maxHp = maxHpOf(p); p.hp = p.maxHp; p.stam = p.stamMax; p.invuln = 1.5;
    var wid = p.slots[p.cur] || 'pistol';
    p.mags[wid] = WEAPONS[wid].mag;
    w.events.push({ e: 'respawn', id: p.id, x: p.x, z: p.z });
  }

  function endWave(w) {
    w.state = 'break';
    w.timer = WAVE.breakTime;
    resetCrates(w);
    for (var i = 0; i < w.order.length; i++) {
      var p = w.players[w.order[i]];
      if (!p) continue;
      p.cash += WAVE.cashPerWave + w.wave * 20;
      if (p.down) { p.down = false; p.hp = maxHpOf(p) * 0.5; p.revProg = 0; }
      if (p.dead || p.waiting) respawnPlayer(w, p);
      p.grenades = Math.min(GRENADE.max, p.grenades + 1);
    }
    w.events.push({ e: 'break', t: w.timer, wave: w.wave });
  }

  function stepWaves(w, dt) {
    if (w.state === 'break') {
      w.timer -= dt;
      if (w.timer <= 0) startWave(w);
      return;
    }
    if (w.state !== 'wave') return;
    if (w.toSpawn > 0) {
      w.spawnT -= dt;
      if (w.spawnT <= 0) {
        w.spawnT = WAVE.spawnRate;
        var batch = Math.min(w.toSpawn, WAVE.spawnBatch + Math.floor(w.wave / 3));
        for (var i = 0; i < batch; i++) {
          if (aliveZombies(w) >= w.maxZ) break;
          spawnZombie(w, w.queue[w.queue.length - w.toSpawn], false);
          w.toSpawn--;
        }
        if (w.boss && !w.bossSpawned && w.toSpawn < w.queue.length * 0.55) {
          w.bossSpawned = true;
          spawnZombie(w, 'brute', true);
          w.events.push({ e: 'boss' });
        }
      }
    } else if (aliveZombies(w) === 0 && (!w.boss || w.bossSpawned)) endWave(w);
  }

  /* ---------------------------------------------------------------- revive */
  function nearestDowned(w, p) {
    var best = null, bd = PLAYER.reviveRange * PLAYER.reviveRange;
    for (var i = 0; i < w.order.length; i++) {
      var o = w.players[w.order[i]];
      if (!o || !o.down || !o.alive || o === p) continue;
      var d = U.dist2(o.x, o.z, p.x, p.z);
      if (d < bd) { bd = d; best = o; }
    }
    return best;
  }

  function tryRevive(w, p, dt) {
    if (!p || !p.alive || p.down) return null;
    var best = nearestDowned(w, p);
    if (!best) return null;
    best.beingRevived = true;
    best.revBy = p.id;
    best.revProg += dt / (PLAYER.reviveTime * classOf(p).reviveMul);
    if (best.revProg >= 1) {
      best.down = false; best.revProg = 0; best.downT = 0;
      best.hp = PLAYER.reviveHp; best.invuln = 1.6; best.lastHurt = w.t;
      w.events.push({ e: 'revived', id: best.id, by: p.id, x: best.x, z: best.z });
    }
    return best;
  }

  /* ------------------------------------------------------------------ shop */
  function upgradeCost(key, lvl) {
    var u = UPGRADES[key];
    return Math.round(u.base * Math.pow(u.step, lvl));
  }

  function buy(w, p, kind, key) {
    if (w.state !== 'break' || !p.alive || p.down) return { ok: false, msg: 'NOT DURING A WAVE' };
    if (kind === 'weapon') {
      var wp = WEAPONS[key]; if (!wp) return { ok: false, msg: '?' };
      if (p.slots.indexOf(key) >= 0) return { ok: false, msg: 'ALREADY CARRIED' };
      if (p.cash < wp.price) return { ok: false, msg: 'NOT ENOUGH CASH' };
      p.cash -= wp.price;
      var slot = p.slots[1] ? p.cur : 1;
      p.slots[slot] = key;
      p.mags[key] = wp.mag;
      p.res[key] = ammoCap(p, key);
      p.cur = slot;
      p.drawT = wp.draw;
      w.events.push({ e: 'bought', id: p.id, k: key, slot: slot });
      return { ok: true, msg: wp.name + ' EQUIPPED' };
    }
    if (kind === 'ammo') {
      var wq = WEAPONS[key];
      if (!wq || p.slots.indexOf(key) < 0) return { ok: false, msg: 'NOT CARRIED' };
      if (wq.reserveMax < 0) return { ok: false, msg: 'INFINITE ALREADY' };
      if (p.cash < wq.ammoPrice) return { ok: false, msg: 'NOT ENOUGH CASH' };
      var cap = ammoCap(p, key);
      if (p.res[key] >= cap) return { ok: false, msg: 'RESERVE FULL' };
      p.cash -= wq.ammoPrice;
      p.res[key] = Math.min(cap, p.res[key] + wq.ammoAmount);
      return { ok: true, msg: 'AMMO RESUPPLIED' };
    }
    if (kind === 'grenade') {
      if (p.grenades >= GRENADE.max) return { ok: false, msg: 'POUCH FULL' };
      if (p.cash < GRENADE.price) return { ok: false, msg: 'NOT ENOUGH CASH' };
      p.cash -= GRENADE.price; p.grenades++;
      return { ok: true, msg: 'GRENADE ADDED' };
    }
    if (kind === 'upgrade') {
      var u = UPGRADES[key]; if (!u) return { ok: false, msg: '?' };
      var lvl = p.up[key] | 0;
      if (lvl >= u.max) return { ok: false, msg: 'MAXED' };
      var cost = upgradeCost(key, lvl);
      if (p.cash < cost) return { ok: false, msg: 'NOT ENOUGH CASH' };
      p.cash -= cost; p.up[key] = lvl + 1;
      if (key === 'hp') { p.maxHp = maxHpOf(p); p.hp = Math.min(p.maxHp, p.hp + 25); }
      if (key === 'speed') p.stamMax = classOf(p).stamMax * (1 + p.up.speed * 0.08);
      return { ok: true, msg: u.name + ' LV' + (lvl + 1) };
    }
    if (kind === 'heal') {
      if (p.hp >= maxHpOf(p)) return { ok: false, msg: 'ALREADY HEALTHY' };
      if (p.cash < 400) return { ok: false, msg: 'NOT ENOUGH CASH' };
      p.cash -= 400; p.hp = maxHpOf(p);
      return { ok: true, msg: 'PATCHED UP' };
    }
    return { ok: false, msg: '?' };
  }

  return {
    createWorld: createWorld, addPlayer: addPlayer, removePlayer: removePlayer, makePlayer: makePlayer,
    step: step, movePlayer: movePlayer, shoot: shoot, reload: reload, swap: swap,
    throwGrenade: throwGrenade, explode: explode, tryRevive: tryRevive, nearestDowned: nearestDowned,
    buy: buy, upgradeCost: upgradeCost, startWave: startWave, endWave: endWave,
    damageZombie: damageZombie, hurtPlayer: hurtPlayer, respawnPlayer: respawnPlayer,
    aliveZombies: aliveZombies, nearestPlayer: nearestPlayer, currentWeapon: currentWeapon,
    canFire: canFire, spreadOf: spreadOf, maxHpOf: maxHpOf, speedOf: speedOf, ammoCap: ammoCap,
    classOf: classOf, dmgMulOf: dmgMulOf, reloadMulOf: reloadMulOf, livingCount: livingCount,
    collide: collide, floorUnder: floorUnder, resetCrates: resetCrates, clipRay: clipRay,
    losBlocked: losBlocked, zombieParts: zombieParts, PARTS: _parts
  };
})();

if (typeof module !== 'undefined' && module.exports) module.exports = SIM;


/* ===================== configuration ===================== */
var PORT = parseInt(process.argv[2] || process.env.PORT || '8080', 10);
var TICK = 1 / 40;              // simulation step
var SNAP_EVERY = 2;             // → 20 snapshots per second
var INPUT_DT = 1 / 30;          // must match the client's MPTICK
var MAX_INPUT_PER_TICK = 3;     // movement-speed guard
var MAX_PLAYERS = 4;
var IDLE_ROOM_MS = 5 * 60 * 1000;

/* ===================== static file server ===================== */
var ROOT = __dirname;
var MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'application/javascript', '.css': 'text/css',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.ico': 'image/x-icon', '.json': 'application/json'
};

var server = http.createServer(function (req, res) {
  var p = decodeURIComponent(req.url.split('?')[0]);
  if (p === '/') p = '/index.html';
  if (p === '/health') { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(stats())); return; }
  var file = pathmod.join(ROOT, pathmod.normalize(p).replace(/^([.][.][/\\])+/, ''));
  if (file.indexOf(ROOT) !== 0) { res.writeHead(403); res.end('forbidden'); return; }
  fs.readFile(file, function (err, data) {
    if (err) { res.writeHead(404, { 'Content-Type': 'text/plain' }); res.end('not found'); return; }
    res.writeHead(200, { 'Content-Type': MIME[pathmod.extname(file).toLowerCase()] || 'application/octet-stream' });
    res.end(data);
  });
});

/* ===================== rooms ===================== */
var rooms = Object.create(null);
var nextClientId = 1;

function makeCode() {
  var letters = 'ABCDEFGHJKLMNPQRSTUVWXYZ', code;
  do {
    code = '';
    for (var i = 0; i < 4; i++) code += letters[(Math.random() * letters.length) | 0];
  } while (rooms[code]);
  return code;
}

function createRoom() {
  var room = {
    code: makeCode(),
    world: SIM.createWorld('server'),
    clients: [],
    hostId: 0,
    playing: false,
    tick: 0,
    lastActivity: Date.now(),
    zsent: Object.create(null),
    psent: Object.create(null)
  };
  room.world.maxZ = 200;
  rooms[room.code] = room;
  log('room ' + room.code + ' created');
  return room;
}

function destroyRoom(room) {
  delete rooms[room.code];
  log('room ' + room.code + ' closed');
}

function stats() {
  var out = { rooms: 0, players: 0, zombies: 0, uptime: Math.round(process.uptime()) };
  for (var c in rooms) {
    out.rooms++;
    out.players += rooms[c].clients.length;
    out.zombies += rooms[c].world.zombies.length;
  }
  return out;
}

function log() {
  var a = Array.prototype.slice.call(arguments);
  console.log('[' + new Date().toISOString().slice(11, 19) + ']', a.join(' '));
}

/* ===================== messaging ===================== */
function sendJson(client, obj) {
  if (client.ws.readyState !== 1) return;
  try { client.ws.send(JSON.stringify(obj)); } catch (e) {}
}
function broadcast(room, obj, except) {
  var s = JSON.stringify(obj);
  for (var i = 0; i < room.clients.length; i++) {
    var c = room.clients[i];
    if (c === except || c.ws.readyState !== 1) continue;
    try { c.ws.send(s); } catch (e) {}
  }
}
function lobbyList(room) {
  return room.clients.map(function (c) {
    return { id: c.id, name: c.name, cls: c.cls, host: c.id === room.hostId };
  });
}
function pushLobby(room) {
  broadcast(room, { t: 'lobby', players: lobbyList(room) });
}

/* ===================== websocket wiring ===================== */
var wss = new WebSocketServer({ server: server });

wss.on('connection', function (ws, req) {
  var client = {
    id: 0, ws: ws, room: null, name: 'SURVIVOR', cls: 'soldier',
    inputs: [], lastSeq: 0, alive: true, joinedAt: Date.now(),
    ip: (req && req.socket && req.socket.remoteAddress) || '?'
  };

  ws.on('message', function (raw) {
    var m;
    try { m = JSON.parse(raw.toString()); } catch (e) { return; }
    if (!m || typeof m.c !== 'string') return;
    handle(client, m);
  });

  ws.on('close', function () { dropClient(client); });
  ws.on('error', function () { dropClient(client); });

  // pings keep mobile connections from being culled by NAT
  ws.isAlive = true;
  ws.on('pong', function () { ws.isAlive = true; });
});

setInterval(function () {
  wss.clients.forEach(function (ws) {
    if (ws.isAlive === false) return ws.terminate();
    ws.isAlive = false;
    try { ws.ping(); } catch (e) {}
  });
}, 25000);

function handle(client, m) {
  if (m.c === 'hello') return onHello(client, m);
  var room = client.room;
  if (!room) return;
  room.lastActivity = Date.now();
  var w = room.world;
  var p = w.players[client.id];

  switch (m.c) {
    case 'start':
      if (client.id !== room.hostId || room.playing) return;
      room.playing = true;
      w.state = 'break';
      w.timer = WAVE.firstBreak;
      broadcast(room, { t: 'start' });
      log('room ' + room.code + ' started with ' + room.clients.length + ' players');
      break;

    case 'in': {
      if (!p || !Array.isArray(m.f)) return;
      for (var i = 0; i < m.f.length && client.inputs.length < 24; i++) {
        var f = m.f[i];
        if (!Array.isArray(f) || f.length < 6) continue;
        client.inputs.push({
          seq: f[0] | 0,
          mx: clampf(f[1] / 100), mz: clampf(f[2] / 100),
          yaw: safef(f[3] / 1000), pitch: Math.max(-1.5, Math.min(1.5, safef(f[4] / 1000))),
          sprint: (f[5] & 1) ? 1 : 0, jump: (f[5] & 2) ? 1 : 0
        });
      }
      break;
    }

    case 'shoot': {
      if (!p || !room.playing) return;
      // the server only accepts a shot with the weapon the player is actually holding
      if (p.slots[p.cur] !== m.w) return;
      var dx = +m.dx, dy = +m.dy, dz = +m.dz;
      if (!isFinite(dx) || !isFinite(dy) || !isFinite(dz)) return;
      if (dx === 0 && dy === 0 && dz === 0) return;
      SIM.shoot(w, p, dx, dy, dz, (m.sd | 0) & 0xffff);
      break;
    }

    case 'reload': if (p) SIM.reload(w, p); break;
    case 'swap':   if (p) SIM.swap(w, p); break;

    case 'nade':
      if (p) SIM.throwGrenade(w, p, safef(m.dx), safef(m.dy), safef(m.dz) || 1,
                              Math.max(0, Math.min(GRENADE.fuse - 0.3, safef(m.ck))));
      break;

    case 'revive':
      if (p) { client.reviveT = 0.12; }        // held down: refreshed by each packet
      break;

    case 'buy': {
      if (!p) return;
      var r = SIM.buy(w, p, m.k, m.key);
      sendJson(client, { t: 'ev', e: [{ e: 'buyres', ok: r.ok ? 1 : 0, m: r.msg }] });
      break;
    }

    case 'restart': {
      if (w.state !== 'over') return;
      resetRoom(room);
      broadcast(room, { t: 'restart' });
      break;
    }
  }
}

function clampf(v) { return Math.max(-1, Math.min(1, isFinite(v) ? v : 0)); }
function safef(v) { v = +v; return isFinite(v) ? v : 0; }

function onHello(client, m) {
  if (client.room) return;
  client.name = String(m.name || 'SURVIVOR').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 10) || 'SURVIVOR';
  client.cls = CLASSES[m.cls] ? m.cls : 'soldier';

  var room;
  if (m.mode === 'host') {
    room = createRoom();
    room.hostId = 0;
  } else {
    var code = String(m.code || '').toUpperCase().slice(0, 4);
    room = rooms[code];
    if (!room) { sendJson(client, { t: 'err', m: 'NO ROOM WITH THAT CODE' }); return; }
    if (room.clients.length >= MAX_PLAYERS) { sendJson(client, { t: 'err', m: 'ROOM IS FULL' }); return; }
  }

  client.id = nextClientId++;
  if (client.id > 250) { nextClientId = 1; client.id = nextClientId++; }
  client.room = room;
  room.clients.push(client);
  if (!room.hostId) room.hostId = client.id;
  room.lastActivity = Date.now();

  var p = SIM.addPlayer(room.world, client.id, client.name, client.cls);
  p.res.pistol = -1;
  if (room.playing && room.world.state === 'wave') { p.waiting = true; p.alive = false; }

  sendJson(client, {
    t: 'joined', id: client.id, code: room.code,
    host: client.id === room.hostId, playing: room.playing
  });
  pushLobby(room);
  log('room ' + room.code + ': ' + client.name + ' (#' + client.id + ') joined [' + room.clients.length + '/4]');
}

function dropClient(client) {
  var room = client.room;
  if (!room) return;
  var i = room.clients.indexOf(client);
  if (i >= 0) room.clients.splice(i, 1);
  SIM.removePlayer(room.world, client.id);
  delete room.psent[client.id];
  client.room = null;
  broadcast(room, { t: 'bye', id: client.id });
  log('room ' + room.code + ': #' + client.id + ' left [' + room.clients.length + '/4]');

  if (!room.clients.length) { destroyRoom(room); return; }
  // the room survives; the host role moves to whoever has been in longest
  if (room.hostId === client.id) {
    room.hostId = room.clients[0].id;
    broadcast(room, { t: 'host', id: room.hostId });
    pushLobby(room);
  }
}

function resetRoom(room) {
  var old = room.world;
  var w = SIM.createWorld('server');
  w.maxZ = old.maxZ;
  room.world = w;
  room.zsent = Object.create(null);
  room.psent = Object.create(null);
  for (var i = 0; i < room.clients.length; i++) {
    var c = room.clients[i];
    var p = SIM.addPlayer(w, c.id, c.name, c.cls);
    p.res.pistol = -1;
    c.inputs.length = 0;
  }
  room.playing = true;
  w.state = 'break';
  w.timer = WAVE.firstBreak;
}

/* ===================== snapshot encoding ===================== */
/* zombies go out as a compact binary frame; players and world state as
   field-level JSON deltas. Only what actually changed is transmitted. */
function encodeZombies(room) {
  var w = room.world;
  var list = w.zombies;
  var n = Math.min(list.length, 500);
  var buf = Buffer.allocUnsafe(3 + n * 10);
  var off = 0;
  buf.writeUInt8(1, off); off += 1;
  buf.writeUInt16LE(n, off); off += 2;
  for (var i = 0; i < n; i++) {
    var z = list[i];
    var flags = (ZORDER.indexOf(z.type) & 7) |
      (z.state === 1 ? 8 : 0) |
      (z.burnT > 0 ? 16 : 0) |
      (z.boss ? 32 : 0) |
      (z.hitT > 0 ? 64 : 0) |
      ((z.lunge > 0 || z.grab > 0) ? 128 : 0);
    buf.writeUInt16LE(z.id & 0xffff, off); off += 2;
    buf.writeUInt8(flags, off); off += 1;
    buf.writeInt16LE(Math.max(-32767, Math.min(32767, Math.round(z.x * 100))), off); off += 2;
    buf.writeInt16LE(Math.max(-32767, Math.min(32767, Math.round(z.z * 100))), off); off += 2;
    var rot = ((z.rot + Math.PI) % (Math.PI * 2) + Math.PI * 2) % (Math.PI * 2);
    buf.writeUInt8(Math.min(255, Math.round(rot / (Math.PI * 2) * 255)), off); off += 1;
    buf.writeUInt8(Math.max(0, Math.min(255, Math.round(z.hp / z.maxHp * 255))), off); off += 1;
    buf.writeUInt8(Math.max(1, Math.min(255, Math.round(z.scale * 32))), off); off += 1;
  }
  return buf.subarray(0, off);
}

function playerState(p) {
  return {
    i: p.id, n: p.name, c: p.cls,
    x: round2(p.x), y: round2(p.y), z: round2(p.z),
    vx: round2(p.vx), vy: round2(p.vy), vz: round2(p.vz),
    a: round2(p.yaw), pt: round2(p.pitch),
    hp: Math.round(p.hp), mh: Math.round(SIM.maxHpOf(p)),
    st: Math.round(p.stam), sm: Math.round(p.stamMax),
    f: (p.alive ? 1 : 0) | (p.down ? 2 : 0) | (p.waiting ? 4 : 0) | (p.sprinting ? 8 : 0) |
       (p.dead ? 16 : 0) | (p.grounded ? 32 : 0),
    dt: Math.round(p.downT * 10) / 10, rp: Math.round(p.revProg * 100) / 100,
    gb: Math.round(Math.max(0, p.grabbed) * 100) / 100,
    cu: p.cur, s0: p.slots[0] || '', s1: p.slots[1] || '',
    mg: magsOf(p), rs: resOf(p), $: p.cash, gn: p.grenades, kl: p.kills,
    up: p.up, rl: p.reloading || '', rt: Math.round(p.reloadT * 100) / 100
  };
}
function magsOf(p) {
  var o = {};
  for (var i = 0; i < p.slots.length; i++) if (p.slots[i]) o[p.slots[i]] = p.mags[p.slots[i]] | 0;
  return o;
}
function resOf(p) {
  var o = {};
  for (var i = 0; i < p.slots.length; i++) if (p.slots[i]) o[p.slots[i]] = p.res[p.slots[i]];
  return o;
}
function round2(v) { return Math.round(v * 100) / 100; }

/* field-level diff so unchanged values never hit the wire */
function deltaFor(room, p, forceFull) {
  var cur = playerState(p);
  var prev = room.psent[p.id];
  if (!prev || forceFull) { room.psent[p.id] = cur; return cur; }
  var out = { i: cur.i }, changed = false, k;
  for (k in cur) {
    if (k === 'i') continue;
    var a = cur[k], b = prev[k];
    if (typeof a === 'object') {
      if (JSON.stringify(a) !== JSON.stringify(b)) { out[k] = a; changed = true; }
    } else if (a !== b) { out[k] = a; changed = true; }
  }
  room.psent[p.id] = cur;
  return changed ? out : null;
}

function crateMask(w) {
  var m = 0;
  for (var i = 0; i < w.crates.length && i < 31; i++) if (w.crates[i].alive) m |= (1 << i);
  return m;
}

function sendSnapshots(room) {
  var w = room.world;
  var zbuf = encodeZombies(room);

  var base = {
    t: 'snap', s: w.state, w: w.wave, tm: Math.round(w.timer * 10) / 10,
    k: w.kills, ts: w.toSpawn | 0, el: Math.round(w.elapsed),
    cr: crateMask(w),
    pl: w.pools.map(function (q) { return [round2(q.x), round2(q.z), round2(q.r)]; }),
    gr: w.grenades.map(function (g) { return [round2(g.x), round2(g.y), round2(g.z)]; }),
    pj: w.projs.map(function (q) { return [round2(q.x), round2(q.y), round2(q.z)]; })
  };

  var deltas = [];
  for (var i = 0; i < room.clients.length; i++) {
    var p = w.players[room.clients[i].id];
    if (!p) continue;
    var d = deltaFor(room, p, room.tick % 100 === 0);
    if (d) deltas.push(d);
  }

  for (var c = 0; c < room.clients.length; c++) {
    var cl = room.clients[c];
    if (cl.ws.readyState !== 1) continue;
    var msg = base;
    base.P = deltas;
    base.a = cl.lastSeq;
    try {
      cl.ws.send(JSON.stringify(msg));
      cl.ws.send(zbuf);
    } catch (e) {}
  }
}

/* ===================== the loop ===================== */
var acc = 0, lastTime = Date.now();

function loop() {
  var now = Date.now();
  var dt = (now - lastTime) / 1000;
  lastTime = now;
  if (dt > 0.5) dt = 0.5;
  acc += dt;

  var guard = 0;
  while (acc >= TICK && guard++ < 6) {
    acc -= TICK;
    for (var code in rooms) stepRoom(rooms[code], TICK);
  }

  for (var c2 in rooms) {
    var room = rooms[c2];
    if (Date.now() - room.lastActivity > IDLE_ROOM_MS && !room.clients.length) destroyRoom(room);
  }
}

function stepRoom(room, dt) {
  var w = room.world;
  room.tick++;

  // 1. apply queued client input (each frame carries the client's fixed step)
  for (var i = 0; i < room.clients.length; i++) {
    var c = room.clients[i];
    var p = w.players[c.id];
    if (!p) { c.inputs.length = 0; continue; }
    var used = 0;
    while (c.inputs.length && used < MAX_INPUT_PER_TICK) {
      var f = c.inputs.shift();
      SIM.movePlayer(w, p, f, INPUT_DT);
      c.lastSeq = f.seq;
      used++;
    }
    if (c.inputs.length > 20) c.inputs.length = 0;      // drop a backlog rather than let them speed up

    if (c.reviveT > 0) { c.reviveT -= dt; SIM.tryRevive(w, p, dt); }
  }

  // 2. advance the authoritative world
  if (room.playing) SIM.step(w, dt);

  // 3. ship state at 20Hz
  if (room.tick % SNAP_EVERY === 0) {
    if (w.events.length) {
      broadcast(room, { t: 'ev', e: w.events.slice(0, 120) });
      w.events.length = 0;
    }
    if (room.playing) sendSnapshots(room);
  } else if (w.events.length > 200) {
    w.events.length = 0;
  }

  if (w.state === 'over' && !room.overSent) {
    room.overSent = true;
    broadcast(room, { t: 'over', wave: w.wave, kills: w.kills, time: Math.round(w.elapsed) });
  } else if (w.state !== 'over') room.overSent = false;
}

setInterval(loop, 1000 / 60);

server.listen(PORT, function () {
  log('DEAD SECTOR server listening on port ' + PORT);
  log('open  http://localhost:' + PORT + '/  on this machine,');
  log('or    http://<your-lan-ip>:' + PORT + '/  on phones on the same Wi-Fi.');
});

process.on('SIGINT', function () { log('shutting down'); process.exit(0); });
