# DEAD SECTOR — first-person co-op zombie survival

A complete first-person multiplayer zombie survival shooter that runs in a mobile browser.
Two files do everything:

| file | what it is |
|---|---|
| `index.html` | the whole game — PBR texture generation, rendering, viewmodels, gameplay, audio, UI, netcode |
| `server.js`  | HTTP static host + authoritative WebSocket game server |

Every texture, mesh and sound is generated procedurally at load time. The only external
dependency is Three.js from a CDN (with jsDelivr/unpkg fallbacks, and a local `three.min.js`
next to the file as a last resort for offline play).

## Play solo

Open `index.html` in a browser — solo needs no server. Landscape only; portrait shows a
rotate prompt. A loading bar runs while the PBR texture set is generated (once, at startup).

## Play together (up to 4)

```bash
npm install        # installs ws
node server.js     # listens on :8080, or `node server.js 3000`
```

Open `http://<your-lan-ip>:8080/` on each phone (same Wi-Fi). One player picks
**CREATE ROOM** and reads out the 4-letter code; the others pick **JOIN ROOM**.
Players who join mid-raid deploy at the next wave break. If the host leaves, the room
survives and the host role transfers. `GET /health` reports rooms, players and zombies.

## Controls

| | touch | mouse + keyboard |
|---|---|---|
| move | left stick (push forward to sprint) | WASD, Shift |
| look | swipe anywhere on the right | mouse (click to lock the pointer) |
| fire | FIRE button, or auto-fire when a zombie is in the crosshair (settings) | left button |
| aim down sights | ADS button (toggle) | right button or F |
| jump / reload / swap / grenade | on-screen buttons | Space / R / Q / hold G |
| revive | contextual button near a downed teammate | hold E |
| pause | ❚❚ | Esc |

Grenades are **cooked** while the button is held — a live trajectory arc and blast marker
show where it lands, and holding too long detonates it in your hand.

Every button can be dragged to a new position (Settings → EDIT BUTTON LAYOUT), scaled, and
faded; there is a left-handed layout, adjustable look and ADS sensitivity, and FOV 60–100.

## Feel

* **Recoil moves the camera**, not just the gun: a sharp kick up plus a random horizontal
  component, recovered to ~70% so sustained fire climbs. The rifle has a learnable pattern
  (up, then drifting right).
* **Viewmodels** are modelled from real geometry — receiver, barrel, magazine, sights,
  moving slide/bolt/pump — rendered by a second camera with its own near plane so they
  never clip into walls. Each has idle sway, a figure-eight walk bob, strafe tilt, a lowered
  sprint pose, draw/holster, fire, dry-click with the slide locked back, and separate
  tactical (mag not empty) and dry reload animations.
* **ADS** pulls the weapon to centre, narrows FOV, tightens spread, drops sensitivity and
  damps sway. The sniper gets a scope overlay with a lens vignette and chromatic fringe,
  and its viewmodel is hidden once the scope fills the screen.
* Landing dips the camera, damage punches it toward the source, and head bob is
  footstep-synced (and switchable).

## Textures

Every surface gets a full PBR set generated into canvases at startup — albedo, normal,
roughness and ambient occlusion, plus metalness where it matters. Normals come from the
gradient of the same height field that drives the albedo, and AO from that field's local
average, so bumps, grout and pitting all agree.

* **Concrete** — layered fractal mottling, streaks running down from the top, fine pitting,
  damp patches that read glossier.
* **Rusted metal** — rust blooming from panel seams, metalness dropping where it eats in,
  scratches as bright lines in the normal map.
* **Wood planks** — per-plank grain from stretched noise, per-plank tone, gaps, nail heads.
* **Tile** — grout recessed in the normal map with grime collecting in it, randomly cracked
  and missing tiles.
* **Zombie skin** — mottled grey-green with necrotic patches, wet high-gloss wounds and torn
  clothing with a frayed hem; hue and shade are randomized per zombie.

UVs are scaled per face from each surface's real size, so texel density is identical on a
1 m crate and a 30 m wall. A fine detail texture is blended in by a shader patch at close
range, and anisotropy is set to the device maximum.

## Settings

Quality (Low/Medium/High) scales texture resolution (512/1024/2048), particle budget,
shadows, active light count and zombie draw distance; pixel ratio is capped at 2 everywhere.
Also: FOV, look and ADS sensitivity, auto-fire, music/SFX, control opacity and size,
button layout, left-handed mode, head bob, haptics, damage numbers, screen shake, FPS meter.

## What the server owns

The server simulates every zombie, every wave and every point of damage. Clients send
*"I fired in this direction with seed N"* — never damage numbers — and the server re-runs
the shot with the same deterministic spread RNG against its own zombie positions, resolving
head / torso / limb capsules. Your own movement is predicted locally at a fixed 30 Hz step
and reconciled against the server's authoritative position; everything else is interpolated.
Zombies go out as a 10-byte-per-zombie binary frame at 20 Hz, players as field-level JSON
deltas.

## Zombies

Walker (wave 1), Runner (wave 3), Spitter (wave 6, acid pools that slow you), Brute
(wave 10, knocks you back). Every 5th wave is a boss wave with an oversized Brute. They path
with a flow field rebuilt 5× a second, take direct routes only when they can actually see
you, push against each other instead of stacking, and have a watchdog that re-inserts
anything that stops making progress. Each has a real limb hierarchy — upper and lower arms
and legs driven by forward kinematics — plus a shambling gait, a wind-up lunge, and a grab
that briefly fills your screen.
