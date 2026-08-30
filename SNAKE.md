# Snake

A phone-first Snake game in one file (`snake.html`) with no build step and no
runtime dependencies. Swipe anywhere on the screen to steer.

## Playing it

Open `snake.html` in any modern browser. It also runs from `file://`, though
installing it to the home screen needs it served over HTTPS.

## Publishing

The repo ships a GitHub Pages workflow (`.github/workflows/pages.yml`).

1. In the repository, go to **Settings → Pages** and set **Source** to
   **GitHub Actions**.
2. Merge this branch into `main`, or run the **Deploy to GitHub Pages**
   workflow manually from the **Actions** tab.

The game is then at `https://<owner>.github.io/<repo>/snake.html`.

## Installing on a phone

Served over HTTPS the game is a PWA, so it can be added to the home screen and
runs full screen with no browser chrome, and works offline after the first
load.

- **Android (Chrome):** open the page, then menu **⋮ → Add to Home screen**
  (Chrome usually offers an install prompt on its own).
- **iOS (Safari):** open the page, then **Share → Add to Home Screen**. This
  must be Safari; other iOS browsers do not offer the option.

## Settings

The gear in the top bar opens a settings sheet with switches for music, sound
effects, random extras, board effects (shake, flashes, particles), menu
animations, grid lines and vibration, plus a two-tap reset for best scores.
Everything is stored per browser in `localStorage`.

## Platform notes

- **iOS audio:** the hardware silent/ring switch mutes Web Audio. If the game
  is silent on an iPhone, flip the silent switch off. Sound also needs one tap
  anywhere before it can start, which browsers require of every site.
- **iOS install:** the home-screen icon comes from `icons/apple-touch-icon.png`;
  iOS does not read icons from the web manifest.
- **Offline:** the service worker (`sw.js`) is network-first and falls back to
  its cache, so an updated game is picked up on the next online load. Bump
  `CACHE` in `sw.js` when assets change.
