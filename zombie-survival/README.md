# DEAD SECTOR — top-down co-op zombie survival

A complete top-down multiplayer zombie survival shooter that runs in a mobile browser.
Two files do everything:

| file | what it is |
|---|---|
| `index.html` | the whole game — rendering, gameplay, audio, UI, netcode |
| `server.js`  | HTTP static host + authoritative WebSocket game server |

All geometry, textures and audio are generated procedurally at runtime. The only
external dependency is Three.js, loaded from a CDN (with jsDelivr/unpkg fallbacks,
and a local `three.min.js` next to the file as a last resort for offline play).

## Play solo

Open `index.html` in a browser. That's it — solo mode needs no server.

## Play together (up to 4)

```bash
npm install        # installs ws
node server.js     # listens on :8080, or `node server.js 3000`
```

Open `http://<your-lan-ip>:8080/` on each phone (same Wi-Fi).
One player picks **CREATE ROOM** and reads out the 4-letter code, the others pick
**JOIN ROOM** and type it in. Players who join mid-raid deploy at the next wave break.
If the host leaves, the room stays alive and the host role transfers.

`GET /health` reports rooms, players and zombie counts.

## Controls

| | touch | keyboard/mouse |
|---|---|---|
| move | left stick (push to the edge to sprint) | WASD, Shift to sprint |
| aim / fire | right stick — auto-fires while held | mouse aim, hold left button |
| reload / swap / grenade | on-screen buttons | R / Q / hold G then release |
| revive | contextual button near a downed teammate | hold E |
| pause | ❚❚ | Esc |

Grenades show a live trajectory arc while the button is held; hold longer to throw further.

## What the server owns

The server simulates every zombie, every wave and every point of damage. Clients send
*"I fired in this direction with seed N"* — never damage numbers — and the server
re-runs the shot with the same deterministic spread RNG. Your own movement is predicted
locally at a fixed 30 Hz step and reconciled against the server's authoritative position;
everything else is interpolated. Zombies go out as a 10-byte-per-zombie binary frame at
20 Hz, players as field-level JSON deltas.

## Settings

Quality (Low/Medium/High) scales particle budget, shadow map size, visible zombie cap and
pixel ratio (capped at 2 everywhere). Also: music/SFX sliders, control opacity, left-handed
layout, haptics, damage numbers, screen shake, FPS counter, auto-fire.

## Classes

* **Soldier** — 110 HP, +60% ammo reserves, 28% faster reloads
* **Medic** — revives in 1.8 s and passively heals nearby survivors
* **Scout** — fastest on foot, huge stamina pool

## Zombies

Walker (wave 1), Runner (wave 3), Spitter (wave 6, leaves slowing acid pools),
Brute (wave 10, knocks you back). Every 5th wave is a boss wave with an oversized Brute.
They path with a flow field rebuilt 5× a second, and push against each other instead of
stacking.
