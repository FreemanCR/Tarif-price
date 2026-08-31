#!/usr/bin/env node
/* Embeds vendor/three.min.js directly into checkers3d.html, replacing whatever
 * currently sits between the THREE:BEGIN and THREE:END markers.
 *
 * The game is meant to be one file you can copy to a phone and open. Fetching
 * the library from a CDN breaks that whenever the page is opened from local
 * storage without network access, which is the normal case on iOS. Embedding
 * it removes the failure mode entirely.
 *
 * Idempotent: run it again after editing the game, or to update three.js.
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const HTML = path.join(ROOT, 'checkers3d.html');
const LIB = path.join(ROOT, 'vendor', 'three.min.js');

const BEGIN = '<!-- THREE:BEGIN -->';
const END = '<!-- THREE:END -->';

let html = fs.readFileSync(HTML, 'utf8');
const lib = fs.readFileSync(LIB, 'utf8');

// A literal </script> inside the library would close the tag early.
if (/<\/script/i.test(lib)) {
  console.error('vendor/three.min.js contains "</script>" and cannot be inlined verbatim.');
  process.exit(1);
}

const i = html.indexOf(BEGIN);
const j = html.indexOf(END);
if (i < 0 || j < 0) {
  console.error('Could not find the THREE:BEGIN / THREE:END markers in checkers3d.html.');
  process.exit(1);
}

const block =
  BEGIN + '\n' +
  '<!-- three.js r150 UMD build, embedded verbatim from vendor/three.min.js.\n' +
  '     Nothing is fetched over the network: the page runs offline, from a\n' +
  '     file, and in browsers that will not let a local page reach a CDN.\n' +
  '     Regenerate with: node tools/inline-three.js -->\n' +
  '<script>' + lib + '</script>\n' +
  END;

html = html.slice(0, i) + block + html.slice(j + END.length);
fs.writeFileSync(HTML, html);

const kb = n => Math.round(n / 1024);
console.log(`inlined three.js (${kb(lib.length)} KB) -> checkers3d.html (${kb(html.length)} KB)`);
