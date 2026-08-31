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

/* ==== 30-tex.js ==== */
/* ===================== procedural textures ===================== */
var TEX = {};

function makeCanvas(s) {
  var c = document.createElement('canvas'); c.width = c.height = s;
  return c;
}
function noiseFill(ctx, s, base, amp, grain) {
  var img = ctx.createImageData(s, s), d = img.data;
  for (var i = 0; i < s * s; i++) {
    var n = (Math.random() - 0.5) * amp;
    var x = i % s, y = (i / s) | 0;
    // low-frequency blotches
    var lf = Math.sin(x * 0.045 + Math.sin(y * 0.03) * 2.2) * Math.cos(y * 0.05) * grain;
    d[i * 4] = U.clamp(base[0] + n + lf, 0, 255);
    d[i * 4 + 1] = U.clamp(base[1] + n + lf, 0, 255);
    d[i * 4 + 2] = U.clamp(base[2] + n + lf, 0, 255);
    d[i * 4 + 3] = 255;
  }
  ctx.putImageData(img, 0, 0);
}

function texGround() {
  var s = 512, c = makeCanvas(s), x = c.getContext('2d');
  noiseFill(x, s, [108, 110, 102], 26, 10);
  // cracks
  x.strokeStyle = 'rgba(20,20,18,.55)';
  for (var i = 0; i < 26; i++) {
    x.beginPath(); x.lineWidth = Math.random() * 1.6 + 0.3;
    var px = Math.random() * s, py = Math.random() * s;
    x.moveTo(px, py);
    for (var k = 0; k < 5; k++) { px += U.rand(-60, 60); py += U.rand(-60, 60); x.lineTo(px, py); }
    x.stroke();
  }
  // rust / oil stains
  for (var j = 0; j < 22; j++) {
    var r = U.rand(18, 70), gx = Math.random() * s, gy = Math.random() * s;
    var g = x.createRadialGradient(gx, gy, 0, gx, gy, r);
    var rust = Math.random() < 0.5;
    g.addColorStop(0, rust ? 'rgba(112,58,26,.30)' : 'rgba(18,17,15,.42)');
    g.addColorStop(1, 'rgba(0,0,0,0)');
    x.fillStyle = g; x.beginPath(); x.arc(gx, gy, r, 0, 6.284); x.fill();
  }
  // painted hazard line
  x.strokeStyle = 'rgba(190,164,52,.22)'; x.lineWidth = 9;
  x.beginPath(); x.moveTo(0, s * 0.5); x.lineTo(s, s * 0.5); x.stroke();
  var t = new THREE.CanvasTexture(c);
  t.wrapS = t.wrapT = THREE.RepeatWrapping; t.repeat.set(16, 16);
  t.anisotropy = 4; t.colorSpace = THREE.SRGBColorSpace;
  return t;
}

function texConcrete() {
  var s = 256, c = makeCanvas(s), x = c.getContext('2d');
  noiseFill(x, s, [126, 128, 119], 24, 8);
  x.fillStyle = 'rgba(0,0,0,.25)';
  for (var i = 0; i < 40; i++) x.fillRect(Math.random() * s, Math.random() * s, U.rand(2, 20), U.rand(2, 8));
  x.strokeStyle = 'rgba(120,64,28,.28)';
  for (var j = 0; j < 8; j++) {
    x.beginPath(); x.lineWidth = U.rand(1, 4);
    x.moveTo(Math.random() * s, 0); x.lineTo(Math.random() * s, s); x.stroke();
  }
  var t = new THREE.CanvasTexture(c);
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  return t;
}

function texWood() {
  var s = 128, c = makeCanvas(s), x = c.getContext('2d');
  noiseFill(x, s, [132, 98, 58], 18, 6);
  x.strokeStyle = 'rgba(52,34,18,.55)';
  for (var i = 0; i < 10; i++) {
    x.beginPath(); x.lineWidth = U.rand(1, 3);
    var y = i * s / 10 + U.rand(-3, 3);
    x.moveTo(0, y); x.lineTo(s, y + U.rand(-4, 4)); x.stroke();
  }
  x.strokeStyle = 'rgba(30,20,10,.7)'; x.lineWidth = 5;
  x.strokeRect(2, 2, s - 4, s - 4);
  var t = new THREE.CanvasTexture(c);
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  return t;
}

function texMetal() {
  var s = 128, c = makeCanvas(s), x = c.getContext('2d');
  noiseFill(x, s, [112, 104, 94], 22, 7);
  for (var i = 0; i < 16; i++) {
    var g = x.createRadialGradient(Math.random() * s, Math.random() * s, 0, Math.random() * s, Math.random() * s, U.rand(8, 30));
    g.addColorStop(0, 'rgba(126,62,24,.5)'); g.addColorStop(1, 'rgba(0,0,0,0)');
    x.fillStyle = g; x.fillRect(0, 0, s, s);
  }
  var t = new THREE.CanvasTexture(c);
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  return t;
}

/* soft round sprite used by every particle system */
function texSpark() {
  var s = 64, c = makeCanvas(s), x = c.getContext('2d');
  var g = x.createRadialGradient(s / 2, s / 2, 0, s / 2, s / 2, s / 2);
  g.addColorStop(0, 'rgba(255,255,255,1)');
  g.addColorStop(0.35, 'rgba(255,255,255,.65)');
  g.addColorStop(1, 'rgba(255,255,255,0)');
  x.fillStyle = g; x.fillRect(0, 0, s, s);
  return new THREE.CanvasTexture(c);
}

function texBlood() {
  var s = 64, c = makeCanvas(s), x = c.getContext('2d');
  x.clearRect(0, 0, s, s);
  x.fillStyle = 'rgba(120,10,12,.92)';
  x.beginPath(); x.ellipse(s / 2, s / 2, s * 0.32, s * 0.28, U.rand(0, 3), 0, 6.284); x.fill();
  for (var i = 0; i < 14; i++) {
    var a = Math.random() * 6.284, r = U.rand(s * 0.2, s * 0.48);
    x.globalAlpha = U.rand(0.25, 0.8);
    x.beginPath(); x.arc(s / 2 + Math.cos(a) * r, s / 2 + Math.sin(a) * r, U.rand(1.5, 6), 0, 6.284); x.fill();
  }
  x.globalAlpha = 1;
  return new THREE.CanvasTexture(c);
}

function texAcid() {
  var s = 96, c = makeCanvas(s), x = c.getContext('2d');
  var g = x.createRadialGradient(s / 2, s / 2, 2, s / 2, s / 2, s / 2);
  g.addColorStop(0, 'rgba(180,255,60,.85)');
  g.addColorStop(0.55, 'rgba(110,190,30,.55)');
  g.addColorStop(1, 'rgba(60,120,10,0)');
  x.fillStyle = g; x.beginPath(); x.arc(s / 2, s / 2, s / 2, 0, 6.284); x.fill();
  for (var i = 0; i < 10; i++) {
    x.fillStyle = 'rgba(200,255,90,.35)';
    x.beginPath(); x.arc(U.rand(s * .2, s * .8), U.rand(s * .2, s * .8), U.rand(2, 7), 0, 6.284); x.fill();
  }
  return new THREE.CanvasTexture(c);
}

/* muzzle flash shapes: each weapon reads differently at a glance */
function texFlash(shape) {
  var s = 128, c = makeCanvas(s), x = c.getContext('2d'), i, a;
  x.translate(s / 2, s / 2);
  x.fillStyle = '#fff';
  if (shape === 'star') {
    for (i = 0; i < 7; i++) {
      a = i / 7 * 6.284; var len = i % 2 ? s * 0.22 : s * 0.46;
      x.beginPath(); x.moveTo(0, 0);
      x.lineTo(Math.cos(a - 0.13) * len, Math.sin(a - 0.13) * len);
      x.lineTo(Math.cos(a + 0.13) * len, Math.sin(a + 0.13) * len);
      x.closePath(); x.fill();
    }
    var g = x.createRadialGradient(0, 0, 0, 0, 0, s * 0.26);
    g.addColorStop(0, 'rgba(255,255,255,1)'); g.addColorStop(1, 'rgba(255,255,255,0)');
    x.fillStyle = g; x.beginPath(); x.arc(0, 0, s * 0.26, 0, 6.284); x.fill();
  } else if (shape === 'bar') {
    var g2 = x.createLinearGradient(-s * 0.5, 0, s * 0.5, 0);
    g2.addColorStop(0, 'rgba(255,255,255,0)'); g2.addColorStop(.5, 'rgba(255,255,255,1)'); g2.addColorStop(1, 'rgba(255,255,255,0)');
    x.fillStyle = g2; x.fillRect(-s * 0.5, -s * 0.09, s, s * 0.18);
    x.beginPath(); x.arc(0, 0, s * 0.15, 0, 6.284); x.fillStyle = '#fff'; x.fill();
  } else if (shape === 'cross') {
    x.fillRect(-s * 0.5, -s * 0.07, s, s * 0.14);
    x.fillRect(-s * 0.07, -s * 0.5, s * 0.14, s);
    x.beginPath(); x.arc(0, 0, s * 0.2, 0, 6.284); x.fill();
  } else if (shape === 'lance') {
    x.beginPath(); x.moveTo(-s * 0.5, 0); x.lineTo(0, -s * 0.13); x.lineTo(s * 0.5, 0); x.lineTo(0, s * 0.13);
    x.closePath(); x.fill();
    x.beginPath(); x.arc(0, 0, s * 0.13, 0, 6.284); x.fill();
  } else { /* cone */
    var g3 = x.createRadialGradient(-s * 0.3, 0, 0, -s * 0.3, 0, s * 0.85);
    g3.addColorStop(0, 'rgba(255,255,255,1)'); g3.addColorStop(0.4, 'rgba(255,240,200,.6)'); g3.addColorStop(1, 'rgba(255,180,80,0)');
    x.fillStyle = g3;
    x.beginPath(); x.moveTo(-s * 0.5, 0); x.lineTo(s * 0.5, -s * 0.4); x.lineTo(s * 0.5, s * 0.4); x.closePath(); x.fill();
  }
  return new THREE.CanvasTexture(c);
}

function texVignetteSky() {
  var s = 128, c = makeCanvas(s), x = c.getContext('2d');
  var g = x.createLinearGradient(0, 0, 0, s);
  g.addColorStop(0, '#0a0e10'); g.addColorStop(0.55, '#0e1112'); g.addColorStop(1, '#06080a');
  x.fillStyle = g; x.fillRect(0, 0, s, s);
  return new THREE.CanvasTexture(c);
}

function buildTextures() {
  var srgb = function (t) { if (t && THREE.SRGBColorSpace) t.colorSpace = THREE.SRGBColorSpace; return t; };
  TEX.ground = srgb(texGround());
  TEX.concrete = srgb(texConcrete());
  TEX.wood = srgb(texWood());
  TEX.metal = srgb(texMetal());
  TEX.spark = texSpark();
  TEX.blood = texBlood();
  TEX.acid = texAcid();
  TEX.sky = texVignetteSky();
  TEX.flash = {
    star: texFlash('star'), bar: texFlash('bar'), cross: texFlash('cross'),
    lance: texFlash('lance'), cone: texFlash('cone')
  };
}

/* ==== 31-scene.js ==== */
/* ===================== renderer, arena, lighting ===================== */

var QUALITY = {
  low:  { shadows: false, shadowSize: 512,  particles: 220, maxZ: 70,  dpr: 1.25, decals: 20, lights: 2, aa: false, fogNear: 15, fogFar: 34 },
  med:  { shadows: true,  shadowSize: 1024, particles: 480, maxZ: 130, dpr: 1.75, decals: 44, lights: 4, aa: false, fogNear: 17, fogFar: 40 },
  high: { shadows: true,  shadowSize: 2048, particles: 950, maxZ: 220, dpr: 2.0,  decals: 80, lights: 6, aa: true,  fogNear: 19, fogFar: 46 }
};

var R = {
  renderer: null, scene: null, camera: null, q: QUALITY.med, qname: 'med',
  sun: null, hemi: null, camShakeX: 0, camShakeY: 0, shake: 0, shakeT: 0,
  crateMeshes: [], lights: [], lightIdx: 0, w: 0, h: 0
};

function setupRenderer() {
  var canvas = document.createElement('canvas');
  $('app').appendChild(canvas);
  R.renderer = new THREE.WebGLRenderer({
    canvas: canvas, antialias: R.q.aa, powerPreference: 'high-performance', stencil: false, alpha: false
  });
  R.renderer.setClearColor(0x080b0a, 1);
  R.renderer.shadowMap.enabled = R.q.shadows;
  R.renderer.shadowMap.type = THREE.PCFShadowMap;
  applyPixelRatio();

  R.scene = new THREE.Scene();
  R.scene.background = new THREE.Color(0x080b0a);
  R.scene.fog = new THREE.Fog(0x0b0f10, R.q.fogNear, R.q.fogFar);

  R.camera = new THREE.PerspectiveCamera(54, 1, 0.5, 140);
  R.camera.position.set(0, 18, 12);
  R.camera.lookAt(0, 0, 0);

  onResize();
  window.addEventListener('resize', onResize, false);
  window.addEventListener('orientationchange', function () { setTimeout(onResize, 220); }, false);
}

function applyPixelRatio() {
  // cap DPR at 2 (and lower on the cheap tiers) so fill rate stays sane
  var dpr = Math.min(window.devicePixelRatio || 1, R.q.dpr, 2);
  R.renderer.setPixelRatio(dpr);
}

function onResize() {
  var w = window.innerWidth, h = window.innerHeight;
  R.w = w; R.h = h;
  R.renderer.setSize(w, h, false);
  R.camera.aspect = w / h;
  // portrait needs a wider vertical fov to see the same amount of arena
  R.camera.fov = h > w ? 62 : 50;
  R.camera.updateProjectionMatrix();
}

function setQuality(name) {
  R.qname = name;
  R.q = QUALITY[name] || QUALITY.med;
  if (!R.renderer) return;
  applyPixelRatio();
  R.renderer.shadowMap.enabled = R.q.shadows;
  if (R.sun) {
    R.sun.castShadow = R.q.shadows;
    if (R.q.shadows && R.sun.shadow.mapSize.width !== R.q.shadowSize) {
      R.sun.shadow.mapSize.set(R.q.shadowSize, R.q.shadowSize);
      if (R.sun.shadow.map) { R.sun.shadow.map.dispose(); R.sun.shadow.map = null; }
    }
  }
  R.scene.fog.near = R.q.fogNear; R.scene.fog.far = R.q.fogFar;
  for (var i = 0; i < R.lights.length; i++) R.lights[i].visible = i < R.q.lights;
  if (ZR.setMax) ZR.setMax(R.q.maxZ);
}

function buildArena() {
  var g = new THREE.Group(); R.scene.add(g); R.arena = g;

  var groundMat = new THREE.MeshLambertMaterial({ map: TEX.ground, color: 0xa8ada0 });
  var ground = new THREE.Mesh(new THREE.PlaneGeometry(ARENA.size, ARENA.size), groundMat);
  ground.rotation.x = -Math.PI / 2;
  ground.receiveShadow = R.q.shadows;
  g.add(ground);

  // outer wall ring
  var wallMat = new THREE.MeshLambertMaterial({ map: TEX.concrete, color: 0x767c70 });
  var wallH = 3.4, t = 1.2, S = ARENA.size, H = ARENA.half;
  var wallGeoX = new THREE.BoxGeometry(S + t * 2, wallH, t);
  var wallGeoZ = new THREE.BoxGeometry(t, wallH, S + t * 2);
  [[0, -H - t / 2, wallGeoX], [0, H + t / 2, wallGeoX]].forEach(function (d) {
    var m = new THREE.Mesh(d[2], wallMat); m.position.set(d[0], wallH / 2, d[1]);
    m.castShadow = R.q.shadows; m.receiveShadow = R.q.shadows; g.add(m);
  });
  [[-H - t / 2, 0, wallGeoZ], [H + t / 2, 0, wallGeoZ]].forEach(function (d) {
    var m = new THREE.Mesh(d[2], wallMat); m.position.set(d[0], wallH / 2, d[1]);
    m.castShadow = R.q.shadows; m.receiveShadow = R.q.shadows; g.add(m);
  });

  // cover + barricades
  var coverMat = new THREE.MeshLambertMaterial({ map: TEX.concrete, color: 0x82887b });
  var barMat = new THREE.MeshLambertMaterial({ map: TEX.metal, color: 0x8a6b48 });
  for (var i = 0; i < OBSTACLES.length; i++) {
    var o = OBSTACLES[i];
    var h = o.t === 2 ? 0.95 : 1.9;
    var m2 = new THREE.Mesh(new THREE.BoxGeometry(o.w, h, o.d), o.t === 2 ? barMat : coverMat);
    m2.position.set(o.x, h / 2, o.z);
    m2.castShadow = R.q.shadows; m2.receiveShadow = R.q.shadows;
    g.add(m2);
    if (o.t === 2) {                       // sandbag lumps on the barricades
      var n = Math.max(2, Math.round(Math.max(o.w, o.d) / 1.2));
      for (var k = 0; k < n; k++) {
        var s = new THREE.Mesh(new THREE.SphereGeometry(0.42, 6, 5), barMat);
        var f = (k / (n - 1) - 0.5);
        s.position.set(o.x + (o.w > o.d ? f * o.w * 0.8 : 0), 0.95, o.z + (o.d > o.w ? f * o.d * 0.8 : 0));
        s.scale.set(1, 0.7, 1); s.castShadow = R.q.shadows; g.add(s);
      }
    }
  }

  // destructible crates
  var crateMat = new THREE.MeshLambertMaterial({ map: TEX.wood, color: 0xa8814f });
  var crateGeo = new THREE.BoxGeometry(CRATE_R * 2, CRATE_R * 2, CRATE_R * 2);
  R.crateMeshes.length = 0;
  for (var c = 0; c < CRATE_SPOTS.length; c++) {
    var cm = new THREE.Mesh(crateGeo, crateMat);
    cm.position.set(CRATE_SPOTS[c].x, CRATE_R, CRATE_SPOTS[c].z);
    cm.rotation.y = U.rand(-0.4, 0.4);
    cm.castShadow = R.q.shadows; cm.receiveShadow = R.q.shadows;
    g.add(cm); R.crateMeshes.push(cm);
  }

  // spawn markers so players can read where the horde comes from
  var markMat = new THREE.MeshBasicMaterial({ color: 0x3a1416, transparent: true, opacity: 0.5 });
  for (var sp = 0; sp < SPAWN_POINTS.length; sp++) {
    var mk = new THREE.Mesh(new THREE.RingGeometry(1.1, 1.5, 16), markMat);
    mk.rotation.x = -Math.PI / 2; mk.position.set(SPAWN_POINTS[sp].x, 0.03, SPAWN_POINTS[sp].z);
    g.add(mk);
  }

  buildLights();
}

function buildLights() {
  R.hemi = new THREE.HemisphereLight(0x44505e, 0x11150f, 0.95);
  R.scene.add(R.hemi);

  // the single dim overhead source
  R.sun = new THREE.DirectionalLight(0xaec2d0, 1.45);
  R.sun.position.set(14, 34, 10);
  R.sun.castShadow = R.q.shadows;
  R.sun.shadow.mapSize.set(R.q.shadowSize, R.q.shadowSize);
  R.sun.shadow.camera.near = 6; R.sun.shadow.camera.far = 70;
  var d = 26;
  R.sun.shadow.camera.left = -d; R.sun.shadow.camera.right = d;
  R.sun.shadow.camera.top = d; R.sun.shadow.camera.bottom = -d;
  R.sun.shadow.bias = -0.0016;
  R.scene.add(R.sun);
  R.scene.add(R.sun.target);

  // pooled dynamic lights: muzzle flashes, fire, explosions
  R.lights.length = 0;
  for (var i = 0; i < 6; i++) {
    var l = new THREE.PointLight(0xffaa44, 0, 16, 2);
    l.decay = 1.6;
    l.visible = i < R.q.lights;
    l.userData.life = 0;
    R.scene.add(l);
    R.lights.push(l);
  }
}

/* grab one of the pooled point lights for a flash */
function flashLight(x, y, z, color, intensity, dist, life) {
  var n = Math.min(R.q.lights, R.lights.length);
  if (n <= 0) return null;
  var l = R.lights[R.lightIdx % n];
  R.lightIdx++;
  l.color.setHex(color);
  l.intensity = intensity;
  l.distance = dist;
  l.position.set(x, y, z);
  l.userData.life = life;
  l.userData.max = intensity;
  return l;
}

function updateLights(dt) {
  for (var i = 0; i < R.lights.length; i++) {
    var l = R.lights[i];
    if (l.userData.life > 0) {
      l.userData.life -= dt;
      var f = Math.max(0, l.userData.life);
      l.intensity = l.userData.max * f * (0.85 + Math.random() * 0.3);
      if (l.userData.life <= 0) l.intensity = 0;
    }
  }
}

function addShake(mag, time) {
  if (!SET.shake) return;
  R.shake = Math.max(R.shake, mag);
  R.shakeT = Math.max(R.shakeT, time);
}

function updateShake(dt) {
  if (R.shakeT > 0) {
    R.shakeT -= dt;
    var f = Math.max(0, R.shakeT);
    R.camShakeX = (Math.random() - 0.5) * R.shake * f * 2.2;
    R.camShakeY = (Math.random() - 0.5) * R.shake * f * 2.2;
    if (R.shakeT <= 0) { R.shake = 0; R.camShakeX = R.camShakeY = 0; }
  }
}

/* ==== 32-actors.js ==== */
/* ===================== survivor rig + instanced zombies ===================== */

var _dummy = null, _q = null, _v = null, _e = null, _s = null;

function initActorTemps() {
  _dummy = new THREE.Object3D();
  _q = new THREE.Quaternion(); _v = new THREE.Vector3(); _e = new THREE.Euler(); _s = new THREE.Vector3(1, 1, 1);
}

function pivotBox(w, h, d, oy) {
  var g = new THREE.BoxGeometry(w, h, d);
  g.translate(0, oy, 0);
  return g;
}

/* ------------------------------ survivor ------------------------------ */
function Survivor(colorHex, isLocal) {
  var skin = 0xb08a6a, dark = 0x2a2e26;
  var matBody = new THREE.MeshLambertMaterial({ color: colorHex });
  var matDark = new THREE.MeshLambertMaterial({ color: dark });
  var matSkin = new THREE.MeshLambertMaterial({ color: skin });
  var matGun = new THREE.MeshLambertMaterial({ color: 0x23262a });

  var g = new THREE.Group();
  var body = new THREE.Group(); g.add(body);          // yaw = movement direction
  var torso = new THREE.Group(); body.add(torso);     // yaw = aim direction (independent)

  var hips = new THREE.Mesh(new THREE.BoxGeometry(0.42, 0.26, 0.28), matDark);
  hips.position.y = 0.86; body.add(hips);

  var chest = new THREE.Mesh(pivotBox(0.5, 0.62, 0.31, 0.31), matBody);
  chest.position.y = 0.98; torso.add(chest);

  var vest = new THREE.Mesh(pivotBox(0.54, 0.3, 0.35, 0.15), matDark);
  vest.position.y = 1.16; torso.add(vest);

  var head = new THREE.Mesh(new THREE.BoxGeometry(0.27, 0.29, 0.27), matSkin);
  head.position.y = 1.74; torso.add(head);
  var cap = new THREE.Mesh(new THREE.BoxGeometry(0.3, 0.1, 0.3), matDark);
  cap.position.y = 1.91; torso.add(cap);

  var armGeo = pivotBox(0.14, 0.52, 0.15, -0.26);
  var armL = new THREE.Mesh(armGeo, matBody); armL.position.set(-0.32, 1.46, 0); torso.add(armL);
  var armR = new THREE.Mesh(armGeo, matBody); armR.position.set(0.32, 1.46, 0); torso.add(armR);

  var legGeo = pivotBox(0.17, 0.78, 0.2, -0.39);
  var legL = new THREE.Mesh(legGeo, matDark); legL.position.set(-0.13, 0.86, 0); body.add(legL);
  var legR = new THREE.Mesh(legGeo, matDark); legR.position.set(0.13, 0.86, 0); body.add(legR);

  // weapon (rebuilt per weapon id)
  var gun = new THREE.Group(); gun.position.set(0.26, 1.4, 0.1); torso.add(gun);
  var muzzlePoint = new THREE.Object3D(); muzzlePoint.position.set(0, 0, 0.62); gun.add(muzzlePoint);

  [hips, chest, vest, head, cap, armL, armR, legL, legR].forEach(function (m) {
    m.castShadow = R.q.shadows; m.receiveShadow = false;
  });

  this.group = g; this.body = body; this.torso = torso; this.gun = gun; this.muzzlePoint = muzzlePoint;
  this.head = head; this.armL = armL; this.armR = armR; this.legL = legL; this.legR = legR;
  this.chest = chest; this.matBody = matBody; this.matGun = matGun;
  this.phase = 0; this.recoil = 0; this.stumble = 0; this.stumbleDir = 0; this.lean = 0;
  this.reloadAnim = 0; this.gunParts = []; this.wid = null; this.isLocal = !!isLocal;
  this.setWeapon('pistol');
  R.scene.add(g);
}

Survivor.prototype.setWeapon = function (wid) {
  if (this.wid === wid) return;
  this.wid = wid;
  var i;
  for (i = 0; i < this.gunParts.length; i++) { this.gun.remove(this.gunParts[i]); this.gunParts[i].geometry.dispose(); }
  this.gunParts.length = 0;
  var mk = function (self, w, h, d, x, y, z, mat) {
    var m = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), mat || self.matGun);
    m.position.set(x, y, z); m.castShadow = R.q.shadows;
    self.gun.add(m); self.gunParts.push(m); return m;
  };
  var wood = new THREE.MeshLambertMaterial({ color: 0x4a3722 });
  var muzzleZ = 0.5;
  switch (wid) {
    case 'pistol':
      mk(this, 0.09, 0.15, 0.32, 0, 0, 0.06); mk(this, 0.07, 0.16, 0.09, 0, -0.13, -0.02); muzzleZ = 0.24; break;
    case 'smg':
      mk(this, 0.1, 0.15, 0.5, 0, 0, 0.14); mk(this, 0.07, 0.22, 0.1, 0, -0.16, 0.0);
      mk(this, 0.06, 0.16, 0.08, 0, -0.11, 0.2); muzzleZ = 0.42; break;
    case 'shotgun':
      mk(this, 0.12, 0.14, 0.86, 0, 0, 0.3); mk(this, 0.1, 0.11, 0.3, 0, -0.1, 0.16, wood);
      mk(this, 0.1, 0.16, 0.26, 0, -0.06, -0.14, wood); muzzleZ = 0.74; break;
    case 'rifle':
      mk(this, 0.1, 0.16, 0.82, 0, 0, 0.26); mk(this, 0.09, 0.24, 0.14, 0, -0.18, 0.02);
      mk(this, 0.1, 0.14, 0.28, 0, -0.02, -0.24, wood); mk(this, 0.06, 0.1, 0.2, 0, 0.13, 0.1);
      muzzleZ = 0.7; break;
    case 'sniper':
      mk(this, 0.1, 0.14, 1.2, 0, 0, 0.42); mk(this, 0.09, 0.22, 0.14, 0, -0.17, 0.0);
      mk(this, 0.11, 0.13, 0.4, 0, 0.0, -0.3, wood); mk(this, 0.08, 0.09, 0.36, 0, 0.14, 0.16);
      muzzleZ = 1.04; break;
    case 'flamer':
      mk(this, 0.13, 0.16, 0.66, 0, 0, 0.2); mk(this, 0.2, 0.3, 0.24, -0.12, 0.24, -0.36, this.matGun);
      mk(this, 0.09, 0.09, 0.2, 0, 0.0, 0.5, wood); muzzleZ = 0.62; break;
    default:
      mk(this, 0.09, 0.15, 0.32, 0, 0, 0.06); muzzleZ = 0.26;
  }
  this.muzzlePoint.position.set(0, 0, muzzleZ);
};

Survivor.prototype.kick = function (amount) { this.recoil = Math.min(1.1, this.recoil + amount); };
Survivor.prototype.hitReact = function (dirx, dirz) {
  this.stumble = 1;
  this.stumbleDir = Math.atan2(dirx, dirz);
};

Survivor.prototype.update = function (st, dt) {
  var g = this.group;
  g.position.x = st.x; g.position.z = st.z;

  var speed = st.moving || 0;
  this.phase += dt * (6.2 + speed * 5.6) * (st.sprinting ? 1.35 : 1) * (speed > 0.05 ? 1 : 0);
  this.recoil = Math.max(0, this.recoil - dt * 6.5);
  this.stumble = Math.max(0, this.stumble - dt * 2.6);
  if (this.reloadAnim > 0) this.reloadAnim = Math.max(0, this.reloadAnim - dt);

  if (st.down) {
    // crawling: face-down, dragging with the arms
    g.position.y = 0;
    this.body.rotation.set(-1.32, st.rot, 0);
    this.body.position.y = 0.02;
    this.torso.rotation.set(0, 0, 0);
    var cw = Math.sin(this.phase * 0.6);
    this.armL.rotation.set(-2.2 + cw * 0.5, 0, 0.3);
    this.armR.rotation.set(-2.2 - cw * 0.5, 0, -0.3);
    this.legL.rotation.set(0.2 - cw * 0.35, 0, 0);
    this.legR.rotation.set(0.2 + cw * 0.35, 0, 0);
    this.gun.visible = false;
    return;
  }
  this.gun.visible = true;
  this.body.position.y = 0;

  var moveDir = st.moveDir !== undefined ? st.moveDir : st.rot;
  this.body.rotation.set(0, moveDir, 0);
  // torso twists toward the aim direction, independently of the legs
  this.torso.rotation.y = U.angDelta(moveDir, st.aim);
  this.torso.rotation.x = -this.recoil * 0.22 + (st.sprinting ? 0.12 : 0.03);

  // walk cycle
  var amp = U.clamp(speed, 0, 1) * (st.sprinting ? 0.95 : 0.72);
  var sw = Math.sin(this.phase) * amp;
  var sw2 = Math.cos(this.phase * 2) * amp * 0.16;
  this.legL.rotation.x = sw;
  this.legR.rotation.x = -sw;
  this.legL.rotation.z = 0.02; this.legR.rotation.z = -0.02;
  g.position.y = Math.abs(sw2) * 0.5;

  // aim pose: both arms toward the weapon, right arm braced
  var aimDrop = 1.35 + this.recoil * 0.45;
  var rl = this.reloadAnim > 0 ? Math.sin(this.reloadAnim * 9) * 0.5 : 0;
  this.armR.rotation.set(-aimDrop, 0.12, -0.12);
  this.armL.rotation.set(-aimDrop + 0.12 + rl, -0.34, 0.3);
  this.gun.position.set(0.26, 1.4, 0.1 - this.recoil * 0.16);
  this.gun.rotation.set(-this.recoil * 0.5 + (this.reloadAnim > 0 ? -0.6 : 0), this.reloadAnim > 0 ? 0.5 : 0, 0);

  // heavy-hit stumble
  if (this.stumble > 0) {
    var s = this.stumble * this.stumble;
    this.body.rotation.z = Math.sin(this.stumbleDir - moveDir) * s * 0.4;
    this.body.rotation.x = Math.cos(this.stumbleDir - moveDir) * s * -0.35;
  } else { this.body.rotation.z = 0; this.body.rotation.x = 0; }
};

Survivor.prototype.dispose = function () {
  R.scene.remove(this.group);
};

/* ------------------------------ zombies ------------------------------ */
var ZR = {
  max: 0, parts: [], count: 0, colors: null, ready: false,
  init: function (max) {
    if (this.ready) this.dispose();
    this.max = max;
    var mat = new THREE.MeshLambertMaterial({ color: 0xffffff });
    var geos = [
      pivotBox(0.5, 0.72, 0.32, -0.36),   // 0 torso  (pivot at shoulders)
      new THREE.BoxGeometry(0.28, 0.3, 0.28),  // 1 head
      pivotBox(0.13, 0.56, 0.14, -0.28),  // 2 arm L
      pivotBox(0.13, 0.56, 0.14, -0.28),  // 3 arm R
      pivotBox(0.16, 0.74, 0.19, -0.37),  // 4 leg L
      pivotBox(0.16, 0.74, 0.19, -0.37)   // 5 leg R
    ];
    this.parts = [];
    for (var i = 0; i < geos.length; i++) {
      var im = new THREE.InstancedMesh(geos[i], mat, max);
      im.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
      im.frustumCulled = false;
      im.castShadow = R.q.shadows && i < 2;
      im.receiveShadow = false;
      im.count = 0;
      R.scene.add(im);
      this.parts.push(im);
    }
    this.ready = true;
  },
  setMax: function (max) { if (max !== this.max) this.init(max); },
  dispose: function () {
    for (var i = 0; i < this.parts.length; i++) {
      R.scene.remove(this.parts[i]);
      this.parts[i].geometry.dispose();
      this.parts[i].dispose();
    }
    this.parts.length = 0; this.ready = false;
  },

  update: function (zombies, dt, camX, camZ) {
    if (!this.ready) return;
    var n = 0, i, p, part;
    var col = new THREE.Color();
    var maxD2 = 62 * 62;
    for (i = 0; i < zombies.length && n < this.max; i++) {
      var z = zombies[i];
      if (z.state === 1 && z.dieT > 5.2) continue;
      if (U.dist2(z.x, z.z, camX, camZ) > maxD2) continue;

      var t = ZTYPES[z.type];
      var sc = z.scale;
      var dying = z.state === 1;
      var tumble = dying ? U.clamp(z.dieT * 2.4, 0, 1) : 0;
      var sink = dying ? Math.max(0, z.dieT - 3.6) : 0;
      var fade = dying ? U.clamp(1 - sink / 1.6, 0.02, 1) : 1;

      var yaw = z.rot;
      var lean = dying ? tumble * 1.62 : 0;
      var baseY = (dying ? -sink * 0.45 : 0);
      var bob = dying ? 0 : Math.sin(z.anim * 2) * 0.035 * sc;
      var swing = dying ? 0 : Math.sin(z.anim);
      var hurt = z.hitT > 0 ? 1 : 0;
      var burning = z.burnT > 0 ? 1 : 0;

      // torso
      _dummy.position.set(z.x, (t.bodyH + 0.55) * sc * fade + baseY + bob, z.z);
      _dummy.rotation.set(lean * 0.85, yaw, Math.sin(z.anim * 0.5) * 0.06);
      _dummy.scale.set(sc, sc * fade, sc);
      _dummy.updateMatrix();
      this.parts[0].setMatrixAt(n, _dummy.matrix);

      // head (hidden when blown off)
      var headScale = z.headGone ? 0.001 : sc;
      _dummy.position.set(
        z.x - Math.sin(yaw) * 0.02,
        (t.headH) * sc * fade + baseY + bob,
        z.z - Math.cos(yaw) * 0.02
      );
      _dummy.rotation.set(lean * 1.1 + 0.15, yaw + Math.sin(z.anim * 0.7) * 0.12, 0);
      _dummy.scale.set(headScale, headScale * fade, headScale);
      _dummy.updateMatrix();
      this.parts[1].setMatrixAt(n, _dummy.matrix);

      // arms — reaching forward, swaying
      var reach = -1.15 - (z.type === 'runner' ? 0.25 : 0);
      for (var a = 0; a < 2; a++) {
        var sgn = a ? 1 : -1;
        _dummy.position.set(
          z.x + Math.cos(yaw) * 0.3 * sc * sgn,
          (t.bodyH + 0.5) * sc * fade + baseY + bob,
          z.z - Math.sin(yaw) * 0.3 * sc * sgn
        );
        _dummy.rotation.set(reach + swing * 0.18 * sgn + lean, yaw, sgn * 0.16);
        _dummy.scale.set(sc, sc * fade, sc);
        _dummy.updateMatrix();
        this.parts[2 + a].setMatrixAt(n, _dummy.matrix);
      }

      // legs — shambling walk cycle
      for (var l = 0; l < 2; l++) {
        var sg = l ? 1 : -1;
        _dummy.position.set(
          z.x + Math.cos(yaw) * 0.12 * sc * sg,
          (t.bodyH + 0.2) * sc * fade + baseY,
          z.z - Math.sin(yaw) * 0.12 * sc * sg
        );
        _dummy.rotation.set(swing * 0.55 * sg + lean * 0.4, yaw, 0);
        _dummy.scale.set(sc, sc * fade, sc);
        _dummy.updateMatrix();
        this.parts[4 + l].setMatrixAt(n, _dummy.matrix);
      }

      // colour: type tint, white on hit, ember glow while burning
      var base = burning ? 0xff6a1e : (hurt ? 0xffffff : t.color);
      col.setHex(base);
      if (!hurt && !burning) {
        var hpf = z.hp / z.maxHp;
        col.multiplyScalar(0.72 + hpf * 0.38);
        if (z.boss) col.offsetHSL(0, 0.15, -0.05);
      }
      if (dying) col.multiplyScalar(0.55);
      this.parts[0].setColorAt(n, col);
      this.parts[4].setColorAt(n, col); this.parts[5].setColorAt(n, col);
      col.setHex(burning ? 0xffa040 : (hurt ? 0xffffff : t.headColor));
      if (dying) col.multiplyScalar(0.55);
      this.parts[1].setColorAt(n, col);
      this.parts[2].setColorAt(n, col); this.parts[3].setColorAt(n, col);
      n++;
    }
    this.count = n;
    for (i = 0; i < this.parts.length; i++) {
      part = this.parts[i];
      part.count = n;
      part.instanceMatrix.needsUpdate = true;
      if (part.instanceColor) part.instanceColor.needsUpdate = true;
    }
  }
};

/* ==== 33-fx.js ==== */
/* ===================== particles, tracers, decals, damage numbers ===================== */

var PART_VS = [
  'attribute float aSize;', 'attribute vec3 aColor;', 'attribute float aAlpha;',
  'varying vec3 vColor;', 'varying float vAlpha;',
  'void main(){',
  '  vColor = aColor; vAlpha = aAlpha;',
  '  vec4 mv = modelViewMatrix * vec4(position, 1.0);',
  '  gl_PointSize = aSize * (420.0 / max(1.0, -mv.z));',
  '  gl_Position = projectionMatrix * mv;',
  '}'
].join('\n');

var PART_FS = [
  'uniform sampler2D map;',
  'varying vec3 vColor;', 'varying float vAlpha;',
  'void main(){',
  '  vec4 t = texture2D(map, gl_PointCoord);',
  '  float a = t.a * vAlpha;',
  '  if (a < 0.01) discard;',
  '  gl_FragColor = vec4(vColor * t.rgb, a);',
  '}'
].join('\n');

function ParticleSystem(max, additive) {
  this.max = max; this.n = 0; this.cursor = 0;
  var pos = new Float32Array(max * 3), col = new Float32Array(max * 3);
  var siz = new Float32Array(max), alp = new Float32Array(max);
  this.pos = pos; this.col = col; this.siz = siz; this.alp = alp;
  this.vx = new Float32Array(max); this.vy = new Float32Array(max); this.vz = new Float32Array(max);
  this.life = new Float32Array(max); this.maxLife = new Float32Array(max);
  this.grav = new Float32Array(max); this.drag = new Float32Array(max);
  this.size0 = new Float32Array(max); this.fade = new Uint8Array(max);

  var geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(pos, 3).setUsage(THREE.DynamicDrawUsage));
  geo.setAttribute('aColor', new THREE.BufferAttribute(col, 3).setUsage(THREE.DynamicDrawUsage));
  geo.setAttribute('aSize', new THREE.BufferAttribute(siz, 1).setUsage(THREE.DynamicDrawUsage));
  geo.setAttribute('aAlpha', new THREE.BufferAttribute(alp, 1).setUsage(THREE.DynamicDrawUsage));
  geo.setDrawRange(0, 0);
  geo.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 200);

  var mat = new THREE.ShaderMaterial({
    uniforms: { map: { value: TEX.spark } },
    vertexShader: PART_VS, fragmentShader: PART_FS,
    transparent: true, depthWrite: false,
    blending: additive ? THREE.AdditiveBlending : THREE.NormalBlending
  });
  this.geo = geo;
  this.points = new THREE.Points(geo, mat);
  this.points.frustumCulled = false;
  this.points.renderOrder = additive ? 3 : 2;
  R.scene.add(this.points);
}

ParticleSystem.prototype.spawn = function (x, y, z, vx, vy, vz, r, g, b, size, life, grav, drag) {
  var i = this.cursor;
  // ring buffer: the oldest particle is recycled when we run out
  for (var k = 0; k < this.max; k++) {
    var j = (this.cursor + k) % this.max;
    if (this.life[j] <= 0) { i = j; break; }
    if (k === this.max - 1) i = this.cursor;
  }
  this.cursor = (i + 1) % this.max;
  var i3 = i * 3;
  this.pos[i3] = x; this.pos[i3 + 1] = y; this.pos[i3 + 2] = z;
  this.col[i3] = r; this.col[i3 + 1] = g; this.col[i3 + 2] = b;
  this.vx[i] = vx; this.vy[i] = vy; this.vz[i] = vz;
  this.life[i] = life; this.maxLife[i] = life;
  this.siz[i] = size; this.size0[i] = size;
  this.alp[i] = 1; this.grav[i] = grav === undefined ? -9 : grav;
  this.drag[i] = drag === undefined ? 1.6 : drag;
  if (i >= this.n) this.n = i + 1;
};

ParticleSystem.prototype.update = function (dt) {
  var n = this.n, alive = 0;
  for (var i = 0; i < n; i++) {
    if (this.life[i] <= 0) { this.alp[i] = 0; continue; }
    this.life[i] -= dt;
    if (this.life[i] <= 0) { this.alp[i] = 0; this.siz[i] = 0; continue; }
    var i3 = i * 3;
    var d = Math.max(0, 1 - this.drag[i] * dt);
    this.vx[i] *= d; this.vz[i] *= d;
    this.vy[i] = this.vy[i] * d + this.grav[i] * dt;
    this.pos[i3] += this.vx[i] * dt;
    this.pos[i3 + 1] += this.vy[i] * dt;
    this.pos[i3 + 2] += this.vz[i] * dt;
    if (this.pos[i3 + 1] < 0.02) { this.pos[i3 + 1] = 0.02; this.vy[i] = 0; this.vx[i] *= 0.6; this.vz[i] *= 0.6; }
    var f = this.life[i] / this.maxLife[i];
    this.alp[i] = f < 0.35 ? f / 0.35 : 1;
    this.siz[i] = this.size0[i] * (0.5 + f * 0.5);
    alive++;
  }
  this.geo.setDrawRange(0, this.n);
  this.geo.attributes.position.needsUpdate = true;
  this.geo.attributes.aColor.needsUpdate = true;
  this.geo.attributes.aSize.needsUpdate = true;
  this.geo.attributes.aAlpha.needsUpdate = true;
  return alive;
};

/* ------------------------------------------------------------------ FX ------ */
var FX = {
  soft: null, glow: null,
  tracers: null, tracerPos: null, tracerCol: null, tracerLife: null, tracerN: 0, tracerMax: 48, tracerCursor: 0,
  flashes: [], flashIdx: 0,
  shells: [], shellIdx: 0,
  decals: null, decalIdx: 0, decalMax: 0, decalDummy: null,
  pools: [], poolIdx: 0,
  booms: [], boomIdx: 0,
  nums: [], numIdx: 0,
  budget: 1,

  init: function () {
    var q = R.q;
    this.soft = new ParticleSystem(Math.round(q.particles * 0.6), false);
    this.glow = new ParticleSystem(Math.round(q.particles * 0.4), true);

    // tracers: one additive LineSegments batch
    var tm = this.tracerMax;
    var geo = new THREE.BufferGeometry();
    this.tracerPos = new Float32Array(tm * 6);
    this.tracerCol = new Float32Array(tm * 6);
    this.tracerLife = new Float32Array(tm);
    geo.setAttribute('position', new THREE.BufferAttribute(this.tracerPos, 3).setUsage(THREE.DynamicDrawUsage));
    geo.setAttribute('color', new THREE.BufferAttribute(this.tracerCol, 3).setUsage(THREE.DynamicDrawUsage));
    geo.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 200);
    this.tracers = new THREE.LineSegments(geo, new THREE.LineBasicMaterial({
      vertexColors: true, transparent: true, blending: THREE.AdditiveBlending, depthWrite: false
    }));
    this.tracers.frustumCulled = false;
    R.scene.add(this.tracers);

    // muzzle flash quads
    this.flashes.length = 0;
    for (var i = 0; i < 8; i++) {
      var mat = new THREE.MeshBasicMaterial({
        map: TEX.flash.star, transparent: true, blending: THREE.AdditiveBlending,
        depthWrite: false, side: THREE.DoubleSide, opacity: 1
      });
      var m = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), mat);
      m.visible = false; m.renderOrder = 4;
      R.scene.add(m);
      this.flashes.push({ mesh: m, life: 0, max: 0, size: 1 });
    }

    // shell casings
    this.shells.length = 0;
    var shellGeo = new THREE.BoxGeometry(1, 1, 1);
    for (var s = 0; s < 22; s++) {
      var sm = new THREE.Mesh(shellGeo, new THREE.MeshLambertMaterial({ color: 0xd9b45a }));
      sm.visible = false; sm.castShadow = false;
      R.scene.add(sm);
      this.shells.push({ mesh: sm, life: 0, vx: 0, vy: 0, vz: 0, rx: 0, ry: 0, rz: 0 });
    }

    // blood decals on the ground (ring buffer, oldest gets recycled)
    this.decalMax = R.q.decals;
    var dgeo = new THREE.PlaneGeometry(1, 1);
    dgeo.rotateX(-Math.PI / 2);
    var dmat = new THREE.MeshBasicMaterial({
      map: TEX.blood, transparent: true, depthWrite: false, opacity: 0.85, color: 0x8a1014
    });
    this.decals = new THREE.InstancedMesh(dgeo, dmat, this.decalMax);
    this.decals.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.decals.frustumCulled = false;
    this.decals.count = 0;
    this.decals.renderOrder = 1;
    R.scene.add(this.decals);
    this.decalDummy = new THREE.Object3D();

    // acid pools
    this.pools.length = 0;
    var pgeo = new THREE.PlaneGeometry(1, 1); pgeo.rotateX(-Math.PI / 2);
    for (var p = 0; p < 10; p++) {
      var pm = new THREE.Mesh(pgeo, new THREE.MeshBasicMaterial({
        map: TEX.acid, transparent: true, depthWrite: false, opacity: 0.62, blending: THREE.NormalBlending
      }));
      pm.visible = false; pm.renderOrder = 2;
      R.scene.add(pm);
      this.pools.push({ mesh: pm, life: 0, max: 1 });
    }

    // explosion shells
    this.booms.length = 0;
    var bgeo = new THREE.SphereGeometry(1, 10, 8);
    for (var b = 0; b < 4; b++) {
      var bm = new THREE.Mesh(bgeo, new THREE.MeshBasicMaterial({
        color: 0xffa83c, transparent: true, opacity: 0.8, blending: THREE.AdditiveBlending, depthWrite: false
      }));
      bm.visible = false;
      R.scene.add(bm);
      this.booms.push({ mesh: bm, life: 0 });
    }

    // floating damage numbers (DOM, pooled)
    var host = $('plates');
    this.nums.length = 0;
    for (var d2 = 0; d2 < 26; d2++) {
      var el = document.createElement('div');
      el.className = 'dmgnum'; el.style.opacity = '0';
      host.appendChild(el);
      this.nums.push({ el: el, life: 0, x: 0, y: 0, z: 0, vy: 0 });
    }
  },

  /* ---------------- emitters ---------------- */
  blood: function (x, y, z, dx, dz, amount) {
    amount = Math.round(amount * this.budget);
    for (var i = 0; i < amount; i++) {
      var sp = U.rand(1.5, 6.5);
      this.soft.spawn(x, y, z,
        dx * sp + U.rand(-2, 2), U.rand(0.6, 4.2), dz * sp + U.rand(-2, 2),
        U.rand(0.45, 0.72), 0.03, 0.04, U.rand(0.06, 0.16), U.rand(0.35, 0.8), -13, 1.1);
    }
    if (Math.random() < 0.55) this.decal(x, z, U.rand(0.5, 1.1));
  },

  gore: function (x, y, z, dx, dz, big) {
    var n = Math.round((big ? 26 : 14) * this.budget);
    for (var i = 0; i < n; i++) {
      var a = Math.random() * 6.283, sp = U.rand(2, 9);
      this.soft.spawn(x, y + U.rand(-0.3, 0.5), z,
        Math.sin(a) * sp + dx * 3, U.rand(1.5, 7), Math.cos(a) * sp + dz * 3,
        U.rand(0.4, 0.75), 0.02, 0.03, U.rand(0.1, 0.26), U.rand(0.5, 1.2), -15, 0.9);
    }
    this.decal(x, z, U.rand(1.2, 2.1));
  },

  sparks: function (x, y, z, dx, dz, col) {
    var n = Math.round(7 * this.budget);
    var r = ((col >> 16) & 255) / 255, g = ((col >> 8) & 255) / 255, b = (col & 255) / 255;
    for (var i = 0; i < n; i++) {
      this.glow.spawn(x, y, z,
        dx * U.rand(1, 7) + U.rand(-2.5, 2.5), U.rand(0.5, 3.5), dz * U.rand(1, 7) + U.rand(-2.5, 2.5),
        r, g, b, U.rand(0.05, 0.13), U.rand(0.12, 0.35), -12, 2.4);
    }
  },

  smoke: function (x, y, z, n, scale) {
    n = Math.round(n * this.budget);
    for (var i = 0; i < n; i++) {
      var v = U.rand(0.2, 1.1);
      this.soft.spawn(x + U.rand(-0.2, 0.2), y, z + U.rand(-0.2, 0.2),
        U.rand(-v, v), U.rand(0.4, 1.4), U.rand(-v, v),
        0.24, 0.23, 0.21, U.rand(0.3, 0.7) * (scale || 1), U.rand(0.6, 1.4), 0.6, 1.1);
    }
  },

  dust: function (x, z) {
    if (Math.random() > 0.5 * this.budget) return;
    this.soft.spawn(x + U.rand(-0.2, 0.2), 0.06, z + U.rand(-0.2, 0.2),
      U.rand(-0.4, 0.4), U.rand(0.2, 0.7), U.rand(-0.4, 0.4),
      0.34, 0.32, 0.28, U.rand(0.14, 0.3), U.rand(0.35, 0.7), 0.3, 2.2);
  },

  fire: function (x, y, z, n) {
    n = Math.round((n || 2) * this.budget);
    for (var i = 0; i < n; i++) {
      var hot = Math.random();
      this.glow.spawn(x + U.rand(-0.18, 0.18), y + U.rand(-0.1, 0.3), z + U.rand(-0.18, 0.18),
        U.rand(-0.7, 0.7), U.rand(1.2, 3.4), U.rand(-0.7, 0.7),
        1, 0.35 + hot * 0.45, 0.08 + hot * 0.12, U.rand(0.18, 0.42), U.rand(0.25, 0.6), 1.4, 1.6);
    }
  },

  flameJet: function (x, y, z, dx, dz, range) {
    var n = Math.max(2, Math.round(6 * this.budget));
    for (var i = 0; i < n; i++) {
      var spread = U.rand(-0.28, 0.28);
      var ca = Math.cos(spread), sa = Math.sin(spread);
      var rx = dx * ca - dz * sa, rz = dx * sa + dz * ca;
      var sp = U.rand(range * 0.6, range * 1.15);
      var hot = Math.random();
      this.glow.spawn(x + rx * 0.6, y + U.rand(-0.1, 0.15), z + rz * 0.6,
        rx * sp, U.rand(0.4, 1.6), rz * sp,
        1, 0.32 + hot * 0.5, 0.05 + hot * 0.15, U.rand(0.55, 1.25), U.rand(0.34, 0.62), 1.0, 2.2);
    }
    if (Math.random() < 0.4) this.smoke(x + dx * 2, y + 0.5, z + dz * 2, 1, 1.4);
  },

  acidSplash: function (x, z) {
    var n = Math.round(10 * this.budget);
    for (var i = 0; i < n; i++) {
      var a = Math.random() * 6.283;
      this.glow.spawn(x, 0.3, z, Math.sin(a) * U.rand(1, 4), U.rand(1, 3.5), Math.cos(a) * U.rand(1, 4),
        0.62, 0.95, 0.2, U.rand(0.1, 0.24), U.rand(0.3, 0.7), -10, 1.4);
    }
  },

  decal: function (x, z, size) {
    if (!this.decals || this.decalMax === 0) return;
    var i = this.decalIdx % this.decalMax;
    this.decalIdx++;
    var d = this.decalDummy;
    d.position.set(x, 0.015 + (i % 7) * 0.0012, z);
    d.rotation.set(0, Math.random() * 6.283, 0);
    d.scale.set(size, 1, size);
    d.updateMatrix();
    this.decals.setMatrixAt(i, d.matrix);
    this.decals.count = Math.min(this.decalMax, Math.max(this.decals.count, i + 1));
    this.decals.instanceMatrix.needsUpdate = true;
  },

  tracer: function (x, y, z, dx, dz, len, color) {
    var i = this.tracerCursor % this.tracerMax;
    this.tracerCursor++;
    var i6 = i * 6;
    this.tracerPos[i6] = x; this.tracerPos[i6 + 1] = y; this.tracerPos[i6 + 2] = z;
    this.tracerPos[i6 + 3] = x + dx * len; this.tracerPos[i6 + 4] = y; this.tracerPos[i6 + 5] = z + dz * len;
    var r = ((color >> 16) & 255) / 255, g = ((color >> 8) & 255) / 255, b = (color & 255) / 255;
    for (var k = 0; k < 2; k++) {
      this.tracerCol[i6 + k * 3] = r; this.tracerCol[i6 + k * 3 + 1] = g; this.tracerCol[i6 + k * 3 + 2] = b;
    }
    this.tracerLife[i] = 0.07;
    if (i >= this.tracerN) this.tracerN = i + 1;
    this.tracers.geometry.setDrawRange(0, this.tracerN * 2);
    this.tracers.geometry.attributes.position.needsUpdate = true;
    this.tracers.geometry.attributes.color.needsUpdate = true;
  },

  muzzle: function (x, y, z, angle, wp) {
    var f = this.flashes[this.flashIdx % this.flashes.length];
    this.flashIdx++;
    var m = wp.muzzle;
    f.mesh.material.map = TEX.flash[m.shape] || TEX.flash.star;
    f.mesh.material.color.setHex(m.color);
    f.mesh.material.needsUpdate = true;
    f.mesh.position.set(x, y, z);
    f.mesh.rotation.set(-Math.PI / 2, 0, -angle + Math.PI / 2, 'YXZ');
    f.size = m.size * U.rand(0.85, 1.2) * 2.4;
    f.mesh.scale.set(f.size * (m.len || 1), f.size, f.size);
    f.mesh.visible = true;
    f.life = f.max = 0.055;
    flashLight(x, y + 0.2, z, m.color, 34, 13, 0.09);
  },

  shell: function (x, y, z, angle, wp) {
    if (!wp.shell) return;
    var s = this.shells[this.shellIdx % this.shells.length];
    this.shellIdx++;
    var sz = wp.shell.s;
    s.mesh.scale.set(sz * 0.55, sz * 0.55, sz * 1.9);
    s.mesh.material.color.setHex(wp.shell.c);
    s.mesh.position.set(x, y, z);
    s.mesh.visible = true;
    var right = angle - Math.PI / 2;
    var sp = U.rand(1.8, 3.4);
    s.vx = Math.sin(right) * sp + U.rand(-0.4, 0.4);
    s.vz = Math.cos(right) * sp + U.rand(-0.4, 0.4);
    s.vy = U.rand(2.2, 3.6);
    s.rx = U.rand(-14, 14); s.ry = U.rand(-14, 14); s.rz = U.rand(-14, 14);
    s.life = 1.6;
  },

  acidPool: function (x, z, r, life) {
    var p = this.pools[this.poolIdx % this.pools.length];
    this.poolIdx++;
    p.mesh.position.set(x, 0.03, z);
    p.mesh.scale.set(r * 2, 1, r * 2);
    p.mesh.visible = true;
    p.life = p.max = life;
    this.acidSplash(x, z);
  },

  boom: function (x, z, r) {
    var b = this.booms[this.boomIdx % this.booms.length];
    this.boomIdx++;
    b.mesh.position.set(x, 0.9, z);
    b.mesh.scale.setScalar(0.5);
    b.mesh.visible = true;
    b.life = 0.42; b.r = r;
    var n = Math.round(30 * this.budget);
    for (var i = 0; i < n; i++) {
      var a = Math.random() * 6.283, sp = U.rand(3, 16);
      this.glow.spawn(x, 0.6, z, Math.sin(a) * sp, U.rand(1, 8), Math.cos(a) * sp,
        1, U.rand(0.4, 0.8), 0.12, U.rand(0.2, 0.5), U.rand(0.3, 0.8), -8, 1.5);
    }
    this.smoke(x, 1.0, z, 12, 2.0);
    flashLight(x, 1.5, z, 0xff9030, 90, 26, 0.5);
    addShake(GRENADE.shake, 0.45);
  },

  dmgNumber: function (x, y, z, dmg, head) {
    if (!SET.dmgNums) return;
    var n = this.nums[this.numIdx % this.nums.length];
    this.numIdx++;
    n.el.textContent = Math.round(dmg);
    n.el.className = 'dmgnum' + (head ? ' head' : (dmg >= 90 ? ' crit' : ''));
    n.x = x + U.rand(-0.3, 0.3); n.y = y; n.z = z + U.rand(-0.3, 0.3);
    n.life = 0.85; n.vy = 2.4;
  },

  /* ---------------- per-frame update ---------------- */
  update: function (dt, camera) {
    this.soft.update(dt);
    this.glow.update(dt);

    // tracers fade to black (additive → invisible)
    var tc = false;
    for (var i = 0; i < this.tracerN; i++) {
      if (this.tracerLife[i] <= 0) continue;
      this.tracerLife[i] -= dt;
      var f = Math.max(0, this.tracerLife[i] / 0.07);
      var i6 = i * 6;
      for (var k = 0; k < 6; k++) this.tracerCol[i6 + k] *= f > 0 ? 0.72 : 0;
      tc = true;
    }
    if (tc) this.tracers.geometry.attributes.color.needsUpdate = true;

    for (i = 0; i < this.flashes.length; i++) {
      var fl = this.flashes[i];
      if (fl.life > 0) {
        fl.life -= dt;
        if (fl.life <= 0) fl.mesh.visible = false;
        else {
          var t = fl.life / fl.max;
          fl.mesh.material.opacity = t;
          fl.mesh.scale.setScalar(fl.size * (1.25 - t * 0.25));
        }
      }
    }

    for (i = 0; i < this.shells.length; i++) {
      var s = this.shells[i];
      if (s.life <= 0) continue;
      s.life -= dt;
      if (s.life <= 0) { s.mesh.visible = false; continue; }
      s.vy -= 17 * dt;
      s.mesh.position.x += s.vx * dt;
      s.mesh.position.y += s.vy * dt;
      s.mesh.position.z += s.vz * dt;
      if (s.mesh.position.y < 0.04) {
        s.mesh.position.y = 0.04; s.vy *= -0.35; s.vx *= 0.6; s.vz *= 0.6;
        s.rx *= 0.4; s.ry *= 0.4; s.rz *= 0.4;
      }
      s.mesh.rotation.x += s.rx * dt; s.mesh.rotation.y += s.ry * dt; s.mesh.rotation.z += s.rz * dt;
    }

    for (i = 0; i < this.pools.length; i++) {
      var p = this.pools[i];
      if (p.life <= 0) continue;
      p.life -= dt;
      if (p.life <= 0) { p.mesh.visible = false; continue; }
      p.mesh.material.opacity = 0.26 + 0.34 * Math.min(1, p.life / 1.5) + Math.sin(U.now() * 6) * 0.04;
    }

    for (i = 0; i < this.booms.length; i++) {
      var b = this.booms[i];
      if (b.life <= 0) continue;
      b.life -= dt;
      if (b.life <= 0) { b.mesh.visible = false; continue; }
      var bt = 1 - b.life / 0.42;
      b.mesh.scale.setScalar(0.5 + bt * b.r);
      b.mesh.material.opacity = 0.85 * (1 - bt);
    }

    // damage numbers projected to screen space
    for (i = 0; i < this.nums.length; i++) {
      var nm = this.nums[i];
      if (nm.life <= 0) { if (nm.el.style.opacity !== '0') nm.el.style.opacity = '0'; continue; }
      nm.life -= dt;
      nm.y += nm.vy * dt; nm.vy -= 3.4 * dt;
      if (nm.life <= 0) { nm.el.style.opacity = '0'; continue; }
      _v.set(nm.x, nm.y, nm.z).project(camera);
      if (_v.z > 1) { nm.el.style.opacity = '0'; continue; }
      nm.el.style.transform = 'translate(-50%,-50%) translate(' +
        ((_v.x * 0.5 + 0.5) * R.w).toFixed(1) + 'px,' + ((-_v.y * 0.5 + 0.5) * R.h).toFixed(1) + 'px)';
      nm.el.style.opacity = String(Math.min(1, nm.life * 2.4));
    }
  }
};

/* ==== 38-data.js ==== */
/* ===================== gameplay data (shared client + server) ===================== */

var ARENA = { size: 64, half: 32, cell: 1 };

/* Static arena layout — identical on both sides so collision and pathing agree.
   type: 1 = concrete cover, 2 = low barricade (shootable over, blocks movement) */
var OBSTACLES = [
  { x: -14, z: -14, w: 5.0, d: 1.4, t: 1 }, { x: 14, z: -14, w: 5.0, d: 1.4, t: 1 },
  { x: -14, z: 14, w: 5.0, d: 1.4, t: 1 }, { x: 14, z: 14, w: 5.0, d: 1.4, t: 1 },
  { x: 0, z: -21, w: 1.4, d: 6.0, t: 1 }, { x: 0, z: 21, w: 1.4, d: 6.0, t: 1 },
  { x: -21, z: 0, w: 6.0, d: 1.4, t: 1 }, { x: 21, z: 0, w: 6.0, d: 1.4, t: 1 },
  { x: -6, z: -4, w: 1.2, d: 7.0, t: 2 }, { x: 6, z: 4, w: 1.2, d: 7.0, t: 2 },
  { x: -4, z: 7, w: 7.0, d: 1.2, t: 2 }, { x: 4, z: -7, w: 7.0, d: 1.2, t: 2 },
  { x: -25, z: -25, w: 3.0, d: 3.0, t: 1 }, { x: 25, z: 25, w: 3.0, d: 3.0, t: 1 },
  { x: 25, z: -25, w: 3.0, d: 3.0, t: 1 }, { x: -25, z: 25, w: 3.0, d: 3.0, t: 1 },
  { x: 0, z: 0, w: 4.2, d: 4.2, t: 1 }
];

/* destructible supply crates (respawn each wave break) */
var CRATE_SPOTS = [
  { x: -10, z: -22 }, { x: 10, z: -22 }, { x: -22, z: -10 }, { x: 22, z: -10 },
  { x: -22, z: 10 }, { x: 22, z: 10 }, { x: -10, z: 22 }, { x: 10, z: 22 },
  { x: -17, z: -3 }, { x: 17, z: 3 }
];
var CRATE_HP = 60, CRATE_R = 0.75;

var SPAWN_POINTS = [
  { x: -30, z: -30 }, { x: 0, z: -30 }, { x: 30, z: -30 }, { x: 30, z: 0 },
  { x: 30, z: 30 }, { x: 0, z: 30 }, { x: -30, z: 30 }, { x: -30, z: 0 }
];

var CLASSES = {
  soldier: {
    id: 'soldier', name: 'SOLDIER', color: 0x778a55, hp: 110, speed: 5.0, sprint: 1.55,
    stamMax: 100, stamDrain: 20, stamRegen: 15, reloadMul: 0.72, ammoMul: 1.6, reviveMul: 1.0, aura: 0,
    desc: 'Hardened trooper. +60% ammo reserves, 28% faster reloads, tougher hide.',
    pips: ['HP 110', 'AMMO ++', 'RELOAD ++']
  },
  medic: {
    id: 'medic', name: 'MEDIC', color: 0x5b8496, hp: 100, speed: 5.2, sprint: 1.5,
    stamMax: 105, stamDrain: 19, stamRegen: 17, reloadMul: 0.92, ammoMul: 1.0, reviveMul: 0.45, aura: 2.5,
    desc: 'Revives in 1.8s and radiates a slow heal aura to nearby survivors.',
    pips: ['REVIVE ++', 'HEAL AURA', 'HP 100']
  },
  scout: {
    id: 'scout', name: 'SCOUT', color: 0x9a7f4a, hp: 90, speed: 6.15, sprint: 1.78,
    stamMax: 155, stamDrain: 13, stamRegen: 21, reloadMul: 0.85, ammoMul: 1.05, reviveMul: 0.8, aura: 0,
    desc: 'Fast and slippery. Huge stamina pool and the longest sprint in the squad.',
    pips: ['SPEED ++', 'STAMINA ++', 'HP 90']
  }
};

/* Weapons. dmg is per bullet/pellet; rpm drives the fire interval; spread is in radians. */
var WEAPONS = {
  pistol: {
    id: 'pistol', name: 'M9 PISTOL', slotName: 'PISTOL', price: 0, dmg: 26, headMul: 2.0, rpm: 330,
    mag: 15, reserveMax: -1, auto: false, pellets: 1, spread: 0.004, spreadGrow: 0.006, spreadMax: 0.03,
    reload: 1.15, range: 42, falloff: 0.0, pierce: 0, knock: 1.2, shake: 0.22, shakeT: 0.08,
    recoil: { kick: 0.20, rise: 0.030, recover: 9 }, ammoPrice: 90, ammoAmount: 60,
    muzzle: { color: 0xffd166, size: 0.42, len: 0.5, shape: 'star' }, shell: { c: 0xd9b45a, s: 0.055 },
    sound: 'pistol', tracer: 0xffd9a0, desc: 'Infinite reserve sidearm. Pinpoint, moderate punch.'
  },
  smg: {
    id: 'smg', name: 'VECTOR SMG', slotName: 'SMG', price: 900, dmg: 15, headMul: 1.8, rpm: 900,
    mag: 34, reserveMax: 300, auto: true, pellets: 1, spread: 0.018, spreadGrow: 0.055, spreadMax: 0.115,
    reload: 1.55, range: 32, falloff: 0.55, pierce: 0, knock: 0.8, shake: 0.16, shakeT: 0.06,
    recoil: { kick: 0.12, rise: 0.016, recover: 14 }, ammoPrice: 250, ammoAmount: 150,
    muzzle: { color: 0xfff0b0, size: 0.3, len: 0.62, shape: 'bar' }, shell: { c: 0xc9a24a, s: 0.045 },
    sound: 'smg', tracer: 0xfff2b8, desc: 'Shreds up close. Spread blooms fast while you hold the trigger.'
  },
  shotgun: {
    id: 'shotgun', name: 'PUMP 12G', slotName: 'SHOTGUN', price: 1200, dmg: 30, headMul: 1.5, rpm: 90,
    mag: 6, reserveMax: 60, auto: false, pellets: 8, spread: 0.118, spreadGrow: 0, spreadMax: 0.118,
    reload: 2.6, range: 16, falloff: 1.5, pierce: 1, knock: 5.2, shake: 0.75, shakeT: 0.15,
    recoil: { kick: 0.55, rise: 0.075, recover: 6 }, ammoPrice: 300, ammoAmount: 32, pump: 0.48,
    muzzle: { color: 0xffb347, size: 0.75, len: 0.42, shape: 'cross' }, shell: { c: 0xb3241c, s: 0.085 },
    sound: 'shotgun', tracer: 0xffc98a, desc: '8 pellets of brutality. Point blank only — useless at range.'
  },
  rifle: {
    id: 'rifle', name: 'AK ASSAULT', slotName: 'RIFLE', price: 1800, dmg: 31, headMul: 2.0, rpm: 620,
    mag: 30, reserveMax: 270, auto: true, pellets: 1, spread: 0.009, spreadGrow: 0.016, spreadMax: 0.05,
    reload: 2.0, range: 46, falloff: 0.15, pierce: 0, knock: 1.8, shake: 0.3, shakeT: 0.07,
    recoil: { kick: 0.26, rise: 0.026, recover: 11, pattern: [0.2, 0.9, 1.0, -0.6, 0.7, 1.1, -0.9, 0.4] },
    ammoPrice: 320, ammoAmount: 120,
    muzzle: { color: 0xffdd7a, size: 0.4, len: 0.75, shape: 'star' }, shell: { c: 0xcf9d4d, s: 0.06 },
    sound: 'rifle', tracer: 0xffe08a, desc: 'The all-rounder. Tight cone, learnable recoil climb.'
  },
  sniper: {
    id: 'sniper', name: 'M82 SNIPER', slotName: 'SNIPER', price: 2600, dmg: 165, headMul: 2.2, rpm: 48,
    mag: 5, reserveMax: 40, auto: false, pellets: 1, spread: 0.0015, spreadGrow: 0, spreadMax: 0.02,
    reload: 3.1, range: 70, falloff: 0.0, pierce: 6, knock: 7, shake: 1.1, shakeT: 0.2,
    recoil: { kick: 0.8, rise: 0.1, recover: 5 }, ammoPrice: 420, ammoAmount: 20, scope: 0.32,
    muzzle: { color: 0xbfe6ff, size: 0.85, len: 1.25, shape: 'lance' }, shell: { c: 0xd6c07a, s: 0.11 },
    sound: 'sniper', tracer: 0xd8f0ff, desc: 'Punches a hole through a whole line of them. Slow to work.'
  },
  flamer: {
    id: 'flamer', name: 'INCINERATOR', slotName: 'FLAMER', price: 2400, dmg: 9, headMul: 1.0, rpm: 720,
    mag: 220, reserveMax: 600, auto: true, pellets: 1, spread: 0.22, spreadGrow: 0, spreadMax: 0.22,
    reload: 2.8, range: 9.5, falloff: 0.6, pierce: 99, knock: 0.15, shake: 0.05, shakeT: 0.05,
    recoil: { kick: 0.03, rise: 0.002, recover: 20 }, ammoPrice: 300, ammoAmount: 300,
    burn: { dps: 26, time: 4.5 },
    muzzle: { color: 0xff7a1e, size: 0.5, len: 1.0, shape: 'cone' }, shell: null,
    sound: 'flamer', tracer: 0xff9a3c, desc: 'Continuous flame cone. Sets the horde alight — burn ticks for seconds.'
  }
};
var WEAPON_ORDER = ['pistol', 'smg', 'shotgun', 'rifle', 'sniper', 'flamer'];

var GRENADE = {
  dmg: 190, headMul: 1, radius: 6.2, knock: 12, fuse: 1.6, speed: 15, price: 120, max: 6, shake: 1.4
};

var ZTYPES = {
  walker: {
    id: 'walker', name: 'WALKER', hp: 105, speed: 1.62, dmg: 11, atkCd: 1.05, atkRange: 1.35,
    radius: 0.44, mass: 1, scale: 1.0, cash: 26, headH: 1.62, bodyH: 0.95, knockRes: 1,
    color: 0x5d6b4a, color2: 0x47523a, headColor: 0x9aa07e, groan: 'low'
  },
  runner: {
    id: 'runner', name: 'RUNNER', hp: 62, speed: 3.85, dmg: 8, atkCd: 0.62, atkRange: 1.25,
    radius: 0.38, mass: 0.75, scale: 0.93, cash: 38, headH: 1.5, bodyH: 0.9, knockRes: 0.7,
    color: 0x6d4a3f, color2: 0x53382f, headColor: 0xa3796a, groan: 'screech'
  },
  spitter: {
    id: 'spitter', name: 'SPITTER', hp: 88, speed: 1.72, dmg: 6, atkCd: 1.3, atkRange: 1.3,
    radius: 0.46, mass: 1.05, scale: 1.06, cash: 62, headH: 1.68, bodyH: 1.0, knockRes: 1,
    color: 0x53703f, color2: 0x3d5330, headColor: 0x9dc45c, groan: 'gurgle',
    spit: { range: 17, cd: 3.4, speed: 13, dmg: 9, poolR: 2.6, poolTime: 7, slow: 0.45, poolDps: 7 }
  },
  brute: {
    id: 'brute', name: 'BRUTE', hp: 950, speed: 1.22, dmg: 34, atkCd: 1.5, atkRange: 2.1,
    radius: 0.98, mass: 6, scale: 1.72, cash: 165, headH: 2.7, bodyH: 1.6, knockRes: 0.12,
    color: 0x4a4438, color2: 0x342f28, headColor: 0x8a7f63, groan: 'roar', knockPlayer: 9.5
  }
};

var ZORDER = ['walker', 'runner', 'spitter', 'brute'];

var WAVE = {
  breakTime: 30,
  firstBreak: 12,
  baseCount: 9,
  perWave: 3.4,
  hpPerWave: 0.17,
  speedPerWave: 0.028,
  speedCap: 1.65,
  hpCap: 9.0,
  unlock: { runner: 3, spitter: 6, brute: 10 },
  bossEvery: 5,
  bossHpMul: 7.5,
  bossScale: 1.62,
  spawnRate: 0.45,          // seconds between spawn ticks
  spawnBatch: 2,            // zombies per tick (scales with wave)
  cashPerWave: 130
};

var UPGRADES = {
  hp:     { name: 'BODY ARMOR',   ds: '+25 max health',            base: 700,  step: 1.7, max: 4 },
  dmg:    { name: 'HOLLOW POINT', ds: '+12% weapon damage',        base: 900,  step: 1.75, max: 4 },
  reload: { name: 'SPEED LOADER', ds: '-15% reload time',          base: 650,  step: 1.6, max: 3 },
  speed:  { name: 'COMBAT BOOTS', ds: '+8% move speed & stamina',  base: 600,  step: 1.6, max: 3 },
  regen:  { name: 'FIELD KIT',    ds: 'Faster health regen',       base: 800,  step: 1.7, max: 3 }
};

var PLAYER = {
  radius: 0.42,
  regenDelay: 8,
  regenRate: 6.5,
  downTime: 30,
  crawlSpeed: 1.35,
  reviveTime: 4,
  reviveRange: 2.2,
  reviveHp: 50,
  startCash: 500,
  invuln: 0.55
};

/* ==== 39-shared.js ==== */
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

/* =====================================================================
   SIM — authoritative gameplay simulation.
   This exact code runs on the Node server (authority) and inside the
   browser (solo play + client-side prediction). No DOM, no THREE.
   ===================================================================== */
var SIM = (function () {

  var G = ARENA.size, HALF = ARENA.half;
  var GW = G;                       // flow field is 1 cell per world unit
  var tmpList = [];

  /* ---------------------------------------------------------------- world */
  function createWorld(mode) {
    var w = {
      mode: mode || 'solo',
      t: 0, state: 'break', wave: 0, timer: WAVE.firstBreak, kills: 0, startT: 0, elapsed: 0,
      zombies: [], zid: 1, toSpawn: 0, spawnT: 0, waveCount: 0,
      players: {}, order: [],
      crates: [], pools: [], projs: [], grenades: [], nextPid: 1, projId: 1,
      hash: new SpatialHash(G + 8, 2),
      flow: {
        dist: new Uint16Array(GW * GW), dirx: new Float32Array(GW * GW), dirz: new Float32Array(GW * GW),
        blocked: new Uint8Array(GW * GW), queue: new Int32Array(GW * GW), t: 0
      },
      events: [], maxZ: 220, seed: (Math.random() * 65535) | 0
    };
    bakeBlocked(w);
    resetCrates(w);
    return w;
  }

  function bakeBlocked(w) {
    var b = w.flow.blocked, i;
    for (i = 0; i < b.length; i++) b[i] = 0;
    for (i = 0; i < GW; i++) { b[i] = 1; b[(GW - 1) * GW + i] = 1; b[i * GW] = 1; b[i * GW + GW - 1] = 1; }
    for (var o = 0; o < OBSTACLES.length; o++) {
      var ob = OBSTACLES[o];
      if (ob.t === 2) continue;                       // barricades are passable-ish for pathing weight
      var x0 = Math.floor((ob.x - ob.w / 2 - 0.5) + HALF), x1 = Math.ceil((ob.x + ob.w / 2 + 0.5) + HALF);
      var z0 = Math.floor((ob.z - ob.d / 2 - 0.5) + HALF), z1 = Math.ceil((ob.z + ob.d / 2 + 0.5) + HALF);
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
    var p = {
      id: id, name: (name || 'SURVIVOR').slice(0, 10), cls: c.id, color: c.color,
      x: 0, z: 6, vx: 0, vz: 0, rot: 0, aim: 0, moving: 0, sprinting: 0,
      hp: c.hp, maxHp: c.hp, stam: c.stamMax, stamMax: c.stamMax,
      alive: true, down: false, downT: 0, revProg: 0, revBy: 0, dead: false, waiting: false,
      lastHurt: -99, invuln: 0, slow: 0, slowT: 0,
      cur: 0, slots: ['pistol', null], mags: { pistol: WEAPONS.pistol.mag }, res: { pistol: -1 },
      grenades: 2, cash: PLAYER.startCash, kills: 0, shots: 0, hits: 0,
      nextFire: 0, reloadT: 0, reloading: null, pumpT: 0, bloom: 0, scopeT: 0, firingT: 0,
      up: { hp: 0, dmg: 0, reload: 0, speed: 0, regen: 0 },
      seq: 0, lastSeq: 0
    };
    return p;
  }

  function addPlayer(w, id, name, cls) {
    var p = makePlayer(id, name, cls);
    var sp = spawnSpotForPlayer(w);
    p.x = sp.x; p.z = sp.z;
    if (w.state === 'wave') { p.waiting = true; p.alive = false; }   // joins at the next break
    w.players[id] = p; w.order.push(id);
    return p;
  }

  function removePlayer(w, id) {
    delete w.players[id];
    var i = w.order.indexOf(id);
    if (i >= 0) w.order.splice(i, 1);
  }

  function spawnSpotForPlayer(w) {
    var n = w.order.length, a = (n % 4) * Math.PI * 0.5;
    return { x: Math.cos(a) * 3.4, z: Math.sin(a) * 3.4 + 6 };
  }

  function classOf(p) { return CLASSES[p.cls] || CLASSES.soldier; }
  function maxHpOf(p) { return classOf(p).hp + p.up.hp * 25; }
  function speedOf(p) { return classOf(p).speed * (1 + p.up.speed * 0.08); }
  function reloadMulOf(p) { return classOf(p).reloadMul * (1 - p.up.reload * 0.15); }
  function dmgMulOf(p) { return 1 + p.up.dmg * 0.12; }
  function ammoCap(p, wid) {
    var wp = WEAPONS[wid];
    if (wp.reserveMax < 0) return -1;
    return Math.round(wp.reserveMax * classOf(p).ammoMul);
  }

  /* ------------------------------------------------------------ collisions */
  function collideCircle(w, o, r) {
    // arena walls
    var lim = HALF - r - 0.35;
    if (o.x < -lim) o.x = -lim; if (o.x > lim) o.x = lim;
    if (o.z < -lim) o.z = -lim; if (o.z > lim) o.z = lim;
    var i, ob, hx, hz, dx, dz, px, pz;
    for (i = 0; i < OBSTACLES.length; i++) {
      ob = OBSTACLES[i]; hx = ob.w / 2 + r; hz = ob.d / 2 + r;
      dx = o.x - ob.x; dz = o.z - ob.z;
      if (dx > -hx && dx < hx && dz > -hz && dz < hz) {
        px = hx - Math.abs(dx); pz = hz - Math.abs(dz);
        if (px < pz) o.x += dx < 0 ? -px : px; else o.z += dz < 0 ? -pz : pz;
      }
    }
    for (i = 0; i < w.crates.length; i++) {
      var c = w.crates[i]; if (!c.alive) continue;
      dx = o.x - c.x; dz = o.z - c.z;
      var rr = CRATE_R + r;
      if (dx > -rr && dx < rr && dz > -rr && dz < rr) {
        px = rr - Math.abs(dx); pz = rr - Math.abs(dz);
        if (px < pz) o.x += dx < 0 ? -px : px; else o.z += dz < 0 ? -pz : pz;
      }
    }
  }

  /* segment vs axis-aligned box (2D) — returns hit distance along dir or -1 */
  function raySegBox(ox, oz, dx, dz, maxD, bx, bz, hw, hd) {
    var t1, t2, tmin = 0, tmax = maxD, inv;
    if (Math.abs(dx) < 1e-6) { if (ox < bx - hw || ox > bx + hw) return -1; }
    else {
      inv = 1 / dx; t1 = (bx - hw - ox) * inv; t2 = (bx + hw - ox) * inv;
      if (t1 > t2) { var s = t1; t1 = t2; t2 = s; }
      if (t1 > tmin) tmin = t1; if (t2 < tmax) tmax = t2;
      if (tmin > tmax) return -1;
    }
    if (Math.abs(dz) < 1e-6) { if (oz < bz - hd || oz > bz + hd) return -1; }
    else {
      inv = 1 / dz; t1 = (bz - hd - oz) * inv; t2 = (bz + hd - oz) * inv;
      if (t1 > t2) { var s2 = t1; t1 = t2; t2 = s2; }
      if (t1 > tmin) tmin = t1; if (t2 < tmax) tmax = t2;
      if (tmin > tmax) return -1;
    }
    return tmin;
  }

  /* how far a bullet can travel before hitting cover / a crate */
  function clipRay(w, ox, oz, dx, dz, maxD, hitCrates) {
    var best = maxD, crate = null;
    for (var i = 0; i < OBSTACLES.length; i++) {
      var ob = OBSTACLES[i];
      if (ob.t === 2) continue;                        // shoot over low barricades
      var t = raySegBox(ox, oz, dx, dz, best, ob.x, ob.z, ob.w / 2, ob.d / 2);
      if (t >= 0 && t < best) best = t;
    }
    if (hitCrates) {
      for (var c = 0; c < w.crates.length; c++) {
        var cr = w.crates[c]; if (!cr.alive) continue;
        var tc = raySegBox(ox, oz, dx, dz, best, cr.x, cr.z, CRATE_R, CRATE_R);
        if (tc >= 0 && tc < best) { best = tc; crate = cr; }
      }
    }
    return { d: best, crate: crate };
  }

  /* --------------------------------------------------------------- zombies */
  function spawnZombie(w, type, boss) {
    if (w.zombies.length >= w.maxZ) return null;
    var t = ZTYPES[type];
    var sp = SPAWN_POINTS[(Math.random() * SPAWN_POINTS.length) | 0];
    var hpMul = Math.min(WAVE.hpCap, 1 + (w.wave - 1) * WAVE.hpPerWave) * (boss ? WAVE.bossHpMul : 1);
    var spMul = Math.min(WAVE.speedCap, 1 + (w.wave - 1) * WAVE.speedPerWave);
    var z = {
      id: w.zid++, type: type, ti: ZORDER.indexOf(type),
      x: sp.x + U.rand(-2.5, 2.5), z: sp.z + U.rand(-2.5, 2.5), vx: 0, vz: 0, rot: 0,
      hp: t.hp * hpMul, maxHp: t.hp * hpMul, speed: t.speed * spMul, dmg: t.dmg * (boss ? 1.6 : 1),
      atkT: 0, radius: t.radius * (boss ? WAVE.bossScale : 1), mass: t.mass * (boss ? 4 : 1),
      scale: t.scale * (boss ? WAVE.bossScale : 1), boss: boss ? 1 : 0, cash: t.cash * (boss ? 6 : 1),
      state: 0, stagger: 0, burn: 0, burnT: 0, burnBy: 0, slowT: 0, anim: Math.random() * 6.28,
      spitT: U.rand(1, 4), dieT: 0, kx: 0, kz: 0, hitT: 0, target: 0, groanT: U.rand(1, 9)
    };
    collideCircle(w, z, z.radius);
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
    if (tail === 0) return;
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
    // gradient (8-way) toward the lowest neighbour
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

  function flowAt(w, x, z, out) {
    var cx = U.clamp((x + HALF) | 0, 0, GW - 1), cz = U.clamp((z + HALF) | 0, 0, GW - 1);
    var i = cz * GW + cx;
    out.x = w.flow.dirx[i]; out.z = w.flow.dirz[i];
    return w.flow.dist[i];
  }

  var _fl = { x: 0, z: 0 };

  function stepZombies(w, dt) {
    var hash = w.hash; hash.clear();
    var i, z, n = w.zombies.length;
    for (i = 0; i < n; i++) { z = w.zombies[i]; if (z.state === 0) hash.insert(z); }

    for (i = n - 1; i >= 0; i--) {
      z = w.zombies[i];
      if (z.state === 1) {                                  // dying: fade out then remove
        z.dieT += dt;
        z.x += z.vx * dt; z.z += z.vz * dt;
        z.vx *= 0.86; z.vz *= 0.86;
        if (z.dieT > 5.5) w.zombies.splice(i, 1);
        continue;
      }
      if (z.hitT > 0) z.hitT -= dt;
      if (z.stagger > 0) z.stagger -= dt;
      if (z.slowT > 0) z.slowT -= dt;

      if (z.burnT > 0) {                                    // fire damage over time
        z.burnT -= dt;
        damageZombie(w, z, z.burn * dt, false, 0, 0, 0, z.burnBy, true);
        if (z.state === 1) continue;
      }

      var t = ZTYPES[z.type];
      var tp = nearestPlayer(w, z.x, z.z, false);
      z.target = tp ? tp.id : 0;

      var spd = z.speed * (z.stagger > 0 ? 0.35 : 1) * (z.slowT > 0 ? 0.55 : 1);
      var dx = 0, dz = 0;
      if (tp) {
        var pdx = tp.x - z.x, pdz = tp.z - z.z;
        var pd2 = pdx * pdx + pdz * pdz;
        if (pd2 < 64) {                                     // close enough: home in directly
          var pl = Math.sqrt(pd2) || 1; dx = pdx / pl; dz = pdz / pl;
        } else {
          flowAt(w, z.x, z.z, _fl);
          if (_fl.x === 0 && _fl.z === 0) { var l2 = Math.sqrt(pd2) || 1; dx = pdx / l2; dz = pdz / l2; }
          else { dx = _fl.x; dz = _fl.z; }
        }
      }

      // separation — they clump and shove instead of stacking
      var sepx = 0, sepz = 0;
      hash.query(z.x, z.z, tmpList);
      for (var j = 0; j < tmpList.length; j++) {
        var o = tmpList[j]; if (o === z) continue;
        var ox2 = z.x - o.x, oz2 = z.z - o.z;
        var d2 = ox2 * ox2 + oz2 * oz2;
        var rr = z.radius + o.radius;
        if (d2 < rr * rr && d2 > 1e-5) {
          var d = Math.sqrt(d2), push = (rr - d) / rr;
          var wgt = o.mass / (o.mass + z.mass) * 2;
          sepx += (ox2 / d) * push * wgt; sepz += (oz2 / d) * push * wgt;
        }
      }
      dx += sepx * 1.9; dz += sepz * 1.9;
      var ln = Math.sqrt(dx * dx + dz * dz);
      if (ln > 1e-4) { dx /= ln; dz /= ln; }

      z.vx += (dx * spd - z.vx) * Math.min(1, dt * 9);
      z.vz += (dz * spd - z.vz) * Math.min(1, dt * 9);
      z.x += (z.vx + z.kx) * dt; z.z += (z.vz + z.kz) * dt;
      z.kx *= Math.max(0, 1 - dt * 7); z.kz *= Math.max(0, 1 - dt * 7);
      collideCircle(w, z, z.radius);
      if (dx || dz) z.rot = U.angLerp(z.rot, Math.atan2(dx, dz), Math.min(1, dt * 7));
      z.anim += dt * (1.6 + Math.abs(z.vx) + Math.abs(z.vz)) * (z.type === 'runner' ? 1.7 : 1);

      // attacks
      if (z.atkT > 0) z.atkT -= dt;
      if (tp) {
        var adx = tp.x - z.x, adz = tp.z - z.z;
        var ad = Math.sqrt(adx * adx + adz * adz);
        var reach = t.atkRange * (z.boss ? WAVE.bossScale : 1) + PLAYER.radius;
        if (ad < reach && z.atkT <= 0) {
          z.atkT = t.atkCd;
          hurtPlayer(w, tp, z.dmg, adx / (ad || 1), adz / (ad || 1), t.knockPlayer || 0, z.id);
          w.events.push({ e: 'zatk', id: z.id, x: z.x, z: z.z });
        }
        // spitter ranged attack
        if (t.spit) {
          z.spitT -= dt;
          if (z.spitT <= 0 && ad < t.spit.range && ad > 3) {
            z.spitT = t.spit.cd * U.rand(0.8, 1.3);
            var sl = ad || 1;
            w.projs.push({
              id: w.projId++, x: z.x, z: z.z, y: 1.4,
              vx: adx / sl * t.spit.speed, vz: adz / sl * t.spit.speed,
              life: 3.0, owner: z.id, dmg: t.spit.dmg, kind: 'acid'
            });
            w.events.push({ e: 'spit', x: z.x, z: z.z, tx: tp.x, tz: tp.z });
          }
        }
      }
      if ((z.groanT -= dt) <= 0) { z.groanT = U.rand(4, 13); w.events.push({ e: 'groan', id: z.id, x: z.x, z: z.z, t: z.type }); }
    }
  }

  /* --------------------------------------------------------------- damage */
  function damageZombie(w, z, dmg, head, dirx, dirz, knock, byId, silent) {
    if (z.state !== 0) return 0;
    z.hp -= dmg;
    if (!silent) z.hitT = 0.12;
    if (knock) {
      z.kx += dirx * knock / Math.max(0.4, z.mass) ;
      z.kz += dirz * knock / Math.max(0.4, z.mass);
      z.stagger = Math.max(z.stagger, 0.22 * ZTYPES[z.type].knockRes);
    }
    if (z.hp <= 0) {
      z.state = 1; z.dieT = 0;
      z.vx = dirx * (knock ? 3.4 : 1.4); z.vz = dirz * (knock ? 3.4 : 1.4);
      w.kills++;
      var by = w.players[byId];
      if (by) { by.kills++; by.cash += Math.round(z.cash); }
      w.events.push({ e: 'kill', id: z.id, t: z.type, x: z.x, z: z.z, head: head ? 1 : 0, by: byId, b: z.boss, dx: dirx, dz: dirz });
      return 1;
    }
    if (!silent) w.events.push({ e: 'hit', id: z.id, x: z.x, z: z.z, d: Math.round(dmg), head: head ? 1 : 0, by: byId, dx: dirx, dz: dirz });
    return 0;
  }

  function hurtPlayer(w, p, dmg, dirx, dirz, knock, fromId) {
    if (!p.alive || p.invuln > 0) return;
    if (p.down) { return; }
    p.hp -= dmg;
    p.lastHurt = w.t;
    p.invuln = 0.18;
    if (knock) { p.vx += dirx * knock; p.vz += dirz * knock; }
    w.events.push({ e: 'pdmg', id: p.id, d: Math.round(dmg), x: p.x, z: p.z, dx: dirx, dz: dirz });
    if (p.hp <= 0) downPlayer(w, p);
  }

  function livingCount(w) {
    var n = 0;
    for (var i = 0; i < w.order.length; i++) {
      var p = w.players[w.order[i]];
      if (p && p.alive && !p.down && !p.waiting) n++;
    }
    return n;
  }
  function activeCount(w) {
    var n = 0;
    for (var i = 0; i < w.order.length; i++) {
      var p = w.players[w.order[i]];
      if (p && !p.waiting && (p.alive || p.down)) n++;
    }
    return n;
  }

  function downPlayer(w, p) {
    p.hp = 0;
    if (activeCount(w) <= 1) { killPlayer(w, p); return; }
    p.down = true; p.downT = PLAYER.downTime; p.revProg = 0; p.reloading = null; p.reloadT = 0;
    w.events.push({ e: 'down', id: p.id, x: p.x, z: p.z });
    checkOver(w);
  }

  function killPlayer(w, p) {
    p.down = false; p.alive = false; p.dead = true; p.hp = 0;
    w.events.push({ e: 'pdie', id: p.id, x: p.x, z: p.z });
    checkOver(w);
  }

  function checkOver(w) {
    if (w.state === 'over') return;
    var any = 0;
    for (var i = 0; i < w.order.length; i++) {
      var p = w.players[w.order[i]];
      if (p && p.alive && !p.down && !p.waiting) any++;
    }
    if (any === 0 && activeCount(w) > 0 || (any === 0 && w.order.length > 0)) {
      w.state = 'over';
      w.events.push({ e: 'over', wave: w.wave, kills: w.kills, time: w.elapsed });
    }
  }

  /* -------------------------------------------------------------- shooting */
  var hitBuf = [];

  function currentWeapon(p) { return WEAPONS[p.slots[p.cur]] || WEAPONS.pistol; }

  function canFire(w, p) {
    if (!p.alive || p.down || w.state === 'over') return false;
    if (w.t < p.nextFire || p.reloading) return false;
    var wid = p.slots[p.cur]; if (!wid) return false;
    return (p.mags[wid] | 0) > 0;
  }

  /* Server-authoritative shot resolution. The client sends only origin,
     direction and a seed — never damage. Both sides run this same code. */
  function shoot(w, p, ox, oz, dirx, dirz, seed) {
    if (!canFire(w, p)) return null;
    var wid = p.slots[p.cur], wp = WEAPONS[wid];
    p.mags[wid]--; p.shots++;
    p.nextFire = w.t + 60 / wp.rpm + (wp.pump || 0);
    p.bloom = Math.min(wp.spreadMax, p.bloom + wp.spreadGrow);
    p.firingT = w.t;

    // clamp the claimed origin to the player's real position (anti-cheat)
    ox = p.x; oz = p.z;
    var len = Math.sqrt(dirx * dirx + dirz * dirz) || 1;
    dirx /= len; dirz /= len;
    p.aim = Math.atan2(dirx, dirz);

    var rng = mulberry32(seed | 0);
    var spread = Math.max(wp.spread, p.bloom);
    var dmgMul = dmgMulOf(p);
    hitBuf.length = 0;

    if (wid === 'flamer') {
      flameCone(w, p, dirx, dirz, wp, dmgMul, hitBuf);
      w.events.push({ e: 'shot', id: p.id, w: wid, x: ox, z: oz, a: p.aim, s: seed });
      return hitBuf;
    }

    for (var pel = 0; pel < wp.pellets; pel++) {
      var a = Math.atan2(dirx, dirz) + (rng() * 2 - 1) * spread + (wp.pellets > 1 ? (pel / wp.pellets - 0.5) * spread * 0.7 : 0);
      var rx = Math.sin(a), rz = Math.cos(a);
      var clip = clipRay(w, ox, oz, rx, rz, wp.range, true);
      var maxD = clip.d;
      var pierce = wp.pierce, hitAny = false;

      // gather zombies along the ray
      var cands = [];
      for (var i = 0; i < w.zombies.length; i++) {
        var z = w.zombies[i]; if (z.state !== 0) continue;
        var vx = z.x - ox, vz = z.z - oz;
        var proj = vx * rx + vz * rz;
        if (proj < 0 || proj > maxD + z.radius) continue;
        var perp = Math.abs(vx * rz - vz * rx);
        if (perp > z.radius) continue;
        cands.push({ z: z, d: proj, perp: perp });
      }
      cands.sort(function (m, n) { return m.d - n.d; });

      for (var c = 0; c < cands.length; c++) {
        var zz = cands[c].z, dd = cands[c].d;
        var head = cands[c].perp < zz.radius * 0.34;
        var falloff = 1;
        if (wp.falloff > 0) {
          var near = wp.range * 0.3;
          var lin = dd <= near ? 1 : U.clamp(1 - (dd - near) / (wp.range - near), 0, 1);
          falloff = Math.max(0.08, Math.pow(lin, wp.falloff));
        }
        var dmg = wp.dmg * dmgMul * falloff * (head ? wp.headMul : 1);
        p.hits++;
        hitBuf.push({ id: zz.id, x: ox + rx * dd, z: oz + rz * dd, d: dmg, head: head });
        damageZombie(w, zz, dmg, head, rx, rz, wp.knock, p.id);
        hitAny = true;
        if (pierce-- <= 0) { maxD = dd; break; }
      }
      if (!hitAny && clip.crate) damageCrate(w, clip.crate, wp.dmg * dmgMul, ox + rx * clip.d, oz + rz * clip.d);
      w.events.push({ e: 'tracer', w: wid, x: ox, z: oz, dx: rx, dz: rz, len: Math.min(maxD, clip.d), by: p.id });
    }
    w.events.push({ e: 'shot', id: p.id, w: wid, x: ox, z: oz, a: p.aim, s: seed });
    return hitBuf;
  }

  function flameCone(w, p, dirx, dirz, wp, dmgMul, out) {
    var cosLim = Math.cos(wp.spread * 2.6);
    for (var i = 0; i < w.zombies.length; i++) {
      var z = w.zombies[i]; if (z.state !== 0) continue;
      var vx = z.x - p.x, vz = z.z - p.z;
      var d = Math.sqrt(vx * vx + vz * vz);
      if (d > wp.range || d < 0.01) continue;
      if ((vx / d) * dirx + (vz / d) * dirz < cosLim) continue;
      var dmg = wp.dmg * dmgMul * Math.max(0.35, 1 - (d / wp.range) * wp.falloff);
      z.burn = Math.max(z.burn, wp.burn.dps * dmgMul); z.burnT = wp.burn.time; z.burnBy = p.id;
      out.push({ id: z.id, x: z.x, z: z.z, d: dmg, head: false });
      damageZombie(w, z, dmg, false, vx / d, vz / d, wp.knock, p.id, true);
    }
  }

  function damageCrate(w, c, dmg, x, z) {
    if (!c.alive) return;
    c.hp -= dmg;
    if (c.hp <= 0) { c.alive = false; w.events.push({ e: 'crate', id: c.id, x: c.x, z: c.z }); }
    else w.events.push({ e: 'chip', x: x, z: z });
  }

  function reload(w, p) {
    if (!p.alive || p.down || p.reloading) return;
    var wid = p.slots[p.cur]; if (!wid) return;
    var wp = WEAPONS[wid];
    if (p.mags[wid] >= wp.mag) return;
    var res = p.res[wid];
    if (res === 0) { w.events.push({ e: 'empty', id: p.id }); return; }
    p.reloading = wid;
    p.reloadT = wp.reload * reloadMulOf(p);
    w.events.push({ e: 'reload', id: p.id, w: wid, t: p.reloadT });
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
    if (!p.alive || p.down) return;
    if (!p.slots[1]) return;
    p.cur = p.cur ? 0 : 1;
    p.reloading = null; p.reloadT = 0; p.bloom = 0;
    p.nextFire = Math.max(p.nextFire, w.t + 0.35);
    w.events.push({ e: 'swap', id: p.id, w: p.slots[p.cur], c: p.cur });
  }

  function throwGrenade(w, p, dirx, dirz, power) {
    if (!p.alive || p.down || p.grenades <= 0 || w.t < (p.nextNade || 0)) return;
    p.grenades--; p.nextNade = w.t + 0.8;
    var len = Math.sqrt(dirx * dirx + dirz * dirz) || 1;
    power = U.clamp(power || 1, 0.35, 1);
    w.grenades.push({
      id: w.projId++, x: p.x, z: p.z, y: 1.1,
      vx: dirx / len * GRENADE.speed * power, vz: dirz / len * GRENADE.speed * power, vy: 5.2 * power,
      fuse: GRENADE.fuse, owner: p.id
    });
    w.events.push({ e: 'nade', id: p.id, x: p.x, z: p.z });
  }

  function explode(w, x, z, ownerId) {
    w.events.push({ e: 'boom', x: x, z: z, r: GRENADE.radius });
    var owner = w.players[ownerId];
    var mul = owner ? dmgMulOf(owner) : 1;
    for (var i = 0; i < w.zombies.length; i++) {
      var zb = w.zombies[i]; if (zb.state !== 0) continue;
      var dx = zb.x - x, dz = zb.z - z;
      var d = Math.sqrt(dx * dx + dz * dz);
      if (d > GRENADE.radius) continue;
      var f = 1 - d / GRENADE.radius;
      damageZombie(w, zb, GRENADE.dmg * mul * f, false, dx / (d || 1), dz / (d || 1), GRENADE.knock * f, ownerId);
    }
    for (var c = 0; c < w.crates.length; c++) {
      var cr = w.crates[c]; if (!cr.alive) continue;
      if (U.dist2(cr.x, cr.z, x, z) < GRENADE.radius * GRENADE.radius) damageCrate(w, cr, 200, cr.x, cr.z);
    }
    for (var k = 0; k < w.order.length; k++) {          // friendly fire is halved but real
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
  /* Runs identically for prediction (client) and authority (server). */
  function movePlayer(w, p, inp, dt) {
    if (!p.alive) return;
    var cls = classOf(p);
    var mx = inp.mx || 0, mz = inp.mz || 0;
    var ml = Math.sqrt(mx * mx + mz * mz);
    if (ml > 1) { mx /= ml; mz /= ml; ml = 1; }

    var sprint = 1;
    var wantSprint = inp.sprint && ml > 0.55 && !p.down && p.stam > 1;
    if (wantSprint) {
      sprint = cls.sprint;
      p.stam = Math.max(0, p.stam - cls.stamDrain * dt);
    } else {
      p.stam = Math.min(p.stamMax, p.stam + cls.stamRegen * dt * (ml > 0.1 ? 0.55 : 1));
    }
    p.sprinting = wantSprint ? 1 : 0;

    var base = p.down ? PLAYER.crawlSpeed : speedOf(p) * sprint;
    if (p.slowT > 0) base *= (1 - p.slow);
    if (p.reloading && !p.down) base *= 0.86;

    var tvx = mx * base, tvz = mz * base;
    var k = Math.min(1, dt * (p.down ? 8 : 16));
    p.vx += (tvx - p.vx) * k;
    p.vz += (tvz - p.vz) * k;
    p.x += p.vx * dt; p.z += p.vz * dt;
    collideCircle(w, p, PLAYER.radius);
    p.moving = ml;

    if (inp.ax || inp.az) p.aim = Math.atan2(inp.ax, inp.az);
    else if (ml > 0.1) p.aim = Math.atan2(mx, mz);
    var face = ml > 0.1 ? Math.atan2(mx, mz) : p.aim;
    p.rot = U.angLerp(p.rot, p.down ? face : p.aim, Math.min(1, dt * 12));
  }

  /* ------------------------------------------------------------ world step */
  function step(w, dt) {
    if (dt > 0.1) dt = 0.1;
    w.t += dt;
    if (w.state === 'wave' || w.state === 'break') w.elapsed += dt;

    // flow field a few times a second is plenty for hundreds of zombies
    w.flow.t -= dt;
    if (w.flow.t <= 0) { w.flow.t = 0.2; rebuildFlow(w); }

    var i, p;

    /* ---- players ---- */
    for (i = 0; i < w.order.length; i++) {
      p = w.players[w.order[i]];
      if (!p) continue;
      if (p.invuln > 0) p.invuln -= dt;
      if (p.slowT > 0) p.slowT -= dt; else p.slow = 0;
      if (p.bloom > 0 && w.t - p.firingT > 0.16) p.bloom = Math.max(0, p.bloom - dt * 0.24);
      if (p.reloading) {
        p.reloadT -= dt;
        if (p.reloadT <= 0) finishReload(w, p);
      }
      if (!p.alive) continue;

      if (p.down) {
        p.downT -= dt;
        if (p.revProg > 0 && !p.beingRevived) p.revProg = Math.max(0, p.revProg - dt * 0.5);
        p.beingRevived = false;
        if (p.downT <= 0) killPlayer(w, p);
        continue;
      }
      // health regen after a quiet spell
      var delay = PLAYER.regenDelay - p.up.regen * 1.6;
      if (w.t - p.lastHurt > delay && p.hp < maxHpOf(p)) {
        p.hp = Math.min(maxHpOf(p), p.hp + (PLAYER.regenRate + p.up.regen * 3) * dt);
      }
      // medic aura
      if (classOf(p).aura > 0) {
        for (var m = 0; m < w.order.length; m++) {
          var o = w.players[w.order[m]];
          if (!o || o === p || !o.alive || o.down) continue;
          if (U.dist2(o.x, o.z, p.x, p.z) < 36 && o.hp < maxHpOf(o)) {
            o.hp = Math.min(maxHpOf(o), o.hp + classOf(p).aura * dt);
          }
        }
      }
      // acid pools
      for (var q = 0; q < w.pools.length; q++) {
        var pool = w.pools[q];
        if (U.dist2(p.x, p.z, pool.x, pool.z) < pool.r * pool.r) {
          p.slow = ZTYPES.spitter.spit.slow; p.slowT = 0.35;
          pool.dmgT -= dt;
          if (pool.dmgT <= 0) { pool.dmgT = 0.5; hurtPlayer(w, p, ZTYPES.spitter.spit.poolDps * 0.5, 0, 0, 0, 0); }
        }
      }
    }

    /* ---- zombies ---- */
    stepZombies(w, dt);

    /* ---- projectiles ---- */
    for (i = w.projs.length - 1; i >= 0; i--) {
      var pr = w.projs[i];
      pr.x += pr.vx * dt; pr.z += pr.vz * dt; pr.life -= dt;
      pr.y += (pr.vy = (pr.vy || 0) - 6 * dt) * dt;
      var hitP = null;
      for (var j = 0; j < w.order.length; j++) {
        var pl = w.players[w.order[j]];
        if (!pl || !pl.alive || pl.down) continue;
        if (U.dist2(pl.x, pl.z, pr.x, pr.z) < 0.7) { hitP = pl; break; }
      }
      if (hitP || pr.life <= 0 || pr.y < 0.05 || Math.abs(pr.x) > HALF || Math.abs(pr.z) > HALF) {
        if (hitP) hurtPlayer(w, hitP, pr.dmg, pr.vx, pr.vz, 0, pr.owner);
        var sp = ZTYPES.spitter.spit;
        w.pools.push({ x: pr.x, z: pr.z, r: sp.poolR, life: sp.poolTime, dmgT: 0 });
        w.events.push({ e: 'pool', x: pr.x, z: pr.z, r: sp.poolR });
        w.projs.splice(i, 1);
      }
    }
    for (i = w.pools.length - 1; i >= 0; i--) { if ((w.pools[i].life -= dt) <= 0) w.pools.splice(i, 1); }

    for (i = w.grenades.length - 1; i >= 0; i--) {
      var g = w.grenades[i];
      g.vy -= 17 * dt;
      g.x += g.vx * dt; g.z += g.vz * dt; g.y += g.vy * dt;
      if (g.y < 0.18) { g.y = 0.18; g.vy *= -0.42; g.vx *= 0.62; g.vz *= 0.62; }
      if (Math.abs(g.x) > HALF - 0.5) { g.x = U.clamp(g.x, -HALF + 0.5, HALF - 0.5); g.vx *= -0.5; }
      if (Math.abs(g.z) > HALF - 0.5) { g.z = U.clamp(g.z, -HALF + 0.5, HALF - 0.5); g.vz *= -0.5; }
      g.fuse -= dt;
      if (g.fuse <= 0) { explode(w, g.x, g.z, g.owner); w.grenades.splice(i, 1); }
    }

    /* ---- wave director ---- */
    stepWaves(w, dt);
  }

  function aliveZombies(w) {
    var n = 0;
    for (var i = 0; i < w.zombies.length; i++) if (w.zombies[i].state === 0) n++;
    return n;
  }

  function waveComposition(w, n) {
    var list = [], i;
    var unlocked = ['walker'];
    if (n >= WAVE.unlock.runner) unlocked.push('runner');
    if (n >= WAVE.unlock.spitter) unlocked.push('spitter');
    if (n >= WAVE.unlock.brute) unlocked.push('brute');
    var count = Math.round(WAVE.baseCount + (n - 1) * WAVE.perWave);
    for (i = 0; i < count; i++) {
      var r = Math.random(), type = 'walker';
      if (unlocked.indexOf('brute') >= 0 && r < 0.07) type = 'brute';
      else if (unlocked.indexOf('spitter') >= 0 && r < 0.22) type = 'spitter';
      else if (unlocked.indexOf('runner') >= 0 && r < 0.5) type = 'runner';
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
    // reinforcements: anyone waiting or bled out joins the fight
    for (var i = 0; i < w.order.length; i++) {
      var p = w.players[w.order[i]];
      if (!p) continue;
      if (p.waiting || p.dead) respawnPlayer(w, p);
    }
    w.events.push({ e: 'wave', n: w.wave, boss: w.boss ? 1 : 0, count: w.queue.length });
  }

  function respawnPlayer(w, p) {
    var sp = spawnSpotForPlayer(w);
    p.x = sp.x; p.z = sp.z; p.vx = p.vz = 0;
    p.waiting = false; p.dead = false; p.alive = true; p.down = false; p.downT = 0; p.revProg = 0;
    p.maxHp = maxHpOf(p); p.hp = p.maxHp; p.stam = p.stamMax;
    p.invuln = 1.5;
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
      if (p.down) { p.down = false; p.hp = maxHpOf(p) * 0.5; p.revProg = 0; }   // squad patches you up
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
          var type = w.queue[w.queue.length - w.toSpawn];
          spawnZombie(w, type, false);
          w.toSpawn--;
        }
        if (w.boss && !w.bossSpawned && w.toSpawn < w.queue.length * 0.55) {
          w.bossSpawned = true;
          spawnZombie(w, 'brute', true);
          w.events.push({ e: 'boss' });
        }
      }
    } else if (aliveZombies(w) === 0 && (!w.boss || w.bossSpawned)) {
      endWave(w);
    }
  }

  /* ---------------------------------------------------------------- revive */
  function tryRevive(w, p, dt) {
    if (!p.alive || p.down) return null;
    var best = null, bd = PLAYER.reviveRange * PLAYER.reviveRange;
    for (var i = 0; i < w.order.length; i++) {
      var o = w.players[w.order[i]];
      if (!o || !o.down || !o.alive) continue;
      var d = U.dist2(o.x, o.z, p.x, p.z);
      if (d < bd) { bd = d; best = o; }
    }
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

  /* ------------------------------------------------------------------ shop */
  function upgradeCost(key, lvl) {
    var u = UPGRADES[key];
    return Math.round(u.base * Math.pow(u.step, lvl));
  }

  function buy(w, p, kind, key) {
    if (w.state !== 'break' || !p.alive || p.down) return { ok: false, msg: 'NOT NOW' };
    if (kind === 'weapon') {
      var wp = WEAPONS[key]; if (!wp) return { ok: false, msg: '?' };
      if (p.slots.indexOf(key) >= 0) return { ok: false, msg: 'ALREADY CARRIED' };
      if (p.cash < wp.price) return { ok: false, msg: 'NOT ENOUGH CASH' };
      p.cash -= wp.price;
      var slot = p.slots[1] ? p.cur : 1;
      if (p.slots[0] === 'pistol' && !p.slots[1]) slot = 1;
      p.slots[slot] = key;
      p.mags[key] = wp.mag;
      p.res[key] = ammoCap(p, key);
      p.cur = slot;
      w.events.push({ e: 'bought', id: p.id, k: key, slot: slot });
      return { ok: true, msg: wp.name + ' EQUIPPED' };
    }
    if (kind === 'ammo') {
      var wq = WEAPONS[key]; if (!wq || p.slots.indexOf(key) < 0) return { ok: false, msg: 'NOT CARRIED' };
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
      var price = 400;
      if (p.hp >= maxHpOf(p)) return { ok: false, msg: 'ALREADY HEALTHY' };
      if (p.cash < price) return { ok: false, msg: 'NOT ENOUGH CASH' };
      p.cash -= price; p.hp = maxHpOf(p);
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
    canFire: canFire, maxHpOf: maxHpOf, speedOf: speedOf, ammoCap: ammoCap, classOf: classOf,
    dmgMulOf: dmgMulOf, reloadMulOf: reloadMulOf, livingCount: livingCount, collideCircle: collideCircle,
    resetCrates: resetCrates, clipRay: clipRay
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
          ax: clampf(f[3] / 100), az: clampf(f[4] / 100),
          sprint: f[5] ? 1 : 0
        });
      }
      break;
    }

    case 'shoot': {
      if (!p || !room.playing) return;
      // the server only accepts a shot with the weapon the player is actually holding
      if (p.slots[p.cur] !== m.w) return;
      var dx = +m.dx, dz = +m.dz;
      if (!isFinite(dx) || !isFinite(dz) || (dx === 0 && dz === 0)) return;
      SIM.shoot(w, p, p.x, p.z, dx, dz, (m.sd | 0) & 0xffff);
      break;
    }

    case 'reload': if (p) SIM.reload(w, p); break;
    case 'swap':   if (p) SIM.swap(w, p); break;

    case 'nade':
      if (p) SIM.throwGrenade(w, p, +m.dx || 0, +m.dz || 1, +m.p || 1);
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
      (z.hitT > 0 ? 64 : 0);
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
    x: round2(p.x), z: round2(p.z), vx: round2(p.vx), vz: round2(p.vz),
    r: round2(p.rot), a: round2(p.aim),
    hp: Math.round(p.hp), mh: Math.round(SIM.maxHpOf(p)),
    st: Math.round(p.stam), sm: Math.round(p.stamMax),
    f: (p.alive ? 1 : 0) | (p.down ? 2 : 0) | (p.waiting ? 4 : 0) | (p.sprinting ? 8 : 0) | (p.dead ? 16 : 0),
    dt: Math.round(p.downT * 10) / 10, rp: Math.round(p.revProg * 100) / 100,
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
