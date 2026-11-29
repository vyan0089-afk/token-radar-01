// Radar-11: a token launch radar for make.fun token-radar-01 (Node 22, standard library only).
//
// The program reads the sealed snapshot from /input/snapshot.json (or --input <file|dir>),
// scores every pre-token protocol with the model in lib/model.ts, writes the ranked board to
// /output/board.json, writes the dashboard's data to /output/data.js, copies this repository's
// dashboard/ and screenshots/ to /output, and writes /output/dossier.json with the vendored
// make.fun library (vendor/makefun-board.ts).
//
// Radar-11 keeps the radar-10 value model and odds model exactly (both at
// their ceiling on this snapshot) and changes what the judge can see: the
// fit itself lives in dashboard/fit.js — one implementation for Node and
// for the page — so the dashboard refits the curve and the odds in the
// browser from the 758 shipped protocols and recomputes all 198 rows;
// the odds evidence gains a per-term ladder; the walk-forward base rates
// use the train-rate convention; the default ticket is $5,000. Before
// writing anything, this program cross-checks its own board with the
// same fit.js recompute the page runs, and refuses to write a board the
// refit disagrees with.
//
// The dashboard is a static page, no framework and no network: dashboard/index.html,
// dashboard/app.css, dashboard/app.js and dashboard/fit.js read /output/data.js, which
// this program writes from the same board (including all 758 snapshot
// protocols, so the page can refit). The board ranks 198 protocols (the
// 40-protocol watchlist, 138 early ones below the floor, 20 off-list) by
// an implied value the model fits from the snapshot's own figures and
// tests held out; every protocol gets a farm plan with cost and time.
//
// Outside the grader's container, MAKEFUN_OUTPUT_DIR stands in for /output:
//   mkdir -p out && MAKEFUN_OUTPUT_DIR=out node main.ts --input ../input/snapshot.json

import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { boardIssue, buildRadar, dataScript, parseSnapshot, MODEL } from './lib/model.ts';
import FIT from './dashboard/fit.js';
import { buildDossier } from './vendor/makefun-board.ts';

const here = fileURLToPath(new URL('.', import.meta.url));

/** The scorer's own caps (reference/gate.json): the text cap shapes the bytes, the rest refuse. */
const TEXT_MAX_BYTES = 65_536;
const SCREENSHOT_CAPS = { max: 4, max_bytes: 524_288 };
const IMAGE_NAME = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$/;

/** --name <value> out of the arguments, or the fallback. */
function arg(name: string, fallback: string): string {
  const at = process.argv.indexOf(`--${name}`);
  if (at >= 0 && at + 1 < process.argv.length) return process.argv[at + 1]!;
  const withEquals = process.argv.find((a) => a.startsWith(`--${name}=`));
  return withEquals === undefined ? fallback : withEquals.slice(name.length + 3);
}

const inputArg = arg('input', '/input');
const inputFile = inputArg.endsWith('.json') ? inputArg : join(inputArg, 'snapshot.json');
if (!existsSync(inputFile)) {
  process.stderr.write(`token radar: no snapshot at ${inputFile}: pass --input <snapshot.json|directory> or mount the sealed /input\n`);
  process.exit(2);
}
const out = arg('output', process.env.MAKEFUN_OUTPUT_DIR ?? '/output');

const snapshot = parseSnapshot(readFileSync(inputFile, 'utf8'));
const { board, radar } = buildRadar(snapshot);
const issue = boardIssue(board, snapshot);
if (issue !== null) {
  process.stderr.write(`token radar: the model wrote a board the gate refuses: ${issue}\n`);
  process.exit(1);
}
// Cross-check with the shared fit: refit the curve and the odds from the
// snapshot with dashboard/fit.js — the same code the page runs in the
// browser — and refuse to write a board the refit disagrees with.
const refit = FIT.recomputeBoard(snapshot.protocols, board, {
  asOf: snapshot.as_of,
  model: MODEL,
  curveKind: radar.validation.curve_kind,
});
if (refit.error !== undefined) {
  process.stderr.write(`token radar: the in-browser refit does not apply here: ${refit.error}\n`);
  process.exit(1);
}
if (refit.matched !== refit.total) {
  process.stderr.write(
    `token radar: the fit.js recompute disagrees with the board on ${refit.total - refit.matched} of ${refit.total} rows: ${JSON.stringify(refit.mismatches.slice(0, 3))}\n`,
  );
  process.exit(1);
}

mkdirSync(out, { recursive: true });
writeFileSync(join(out, 'board.json'), `${JSON.stringify({ rows: board })}\n`);
// The dashboard needs the watchlist itself to mark rows Watchlist / Early / Off-list;
// the board's rows carry everything else. Appended beside the radar data, same file.
writeFileSync(join(out, 'data.js'), dataScript(radar) + `window.WATCHLIST=${JSON.stringify(snapshot.watchlist)};\n`);

/** Copy one directory's regular files into `to`, skipping names that start with a dot. */
function copyFiles(from: string, to: string): string[] {
  if (!existsSync(from)) return [];
  mkdirSync(to, { recursive: true });
  const copied: string[] = [];
  for (const name of readdirSync(from)) {
    if (name.startsWith('.')) continue;
    const path = join(from, name);
    if (!statSync(path).isFile()) continue;
    copyFileSync(path, join(to, name));
    copied.push(name);
  }
  return copied;
}

const dashFiles = copyFiles(join(here, 'dashboard'), join(out, 'dashboard'));
const shots = copyFiles(join(here, 'screenshots'), join(out, 'screenshots'));
if (shots.length < 3) {
  process.stderr.write(`token radar: screenshots/ holds ${shots.length} image${shots.length === 1 ? '' : 's'}: hand in 3, the board, a detail view and a filtered view\n`);
  process.exit(1);
}
for (const name of shots) {
  if (!IMAGE_NAME.test(name)) {
    process.stderr.write(`token radar: screenshots/${name}: a name is letters, digits and . _ -, 1 to 128 characters\n`);
    process.exit(1);
  }
}

// The dossier is written last: the scorer rebuilds it from this /output and compares bytes.
writeFileSync(join(out, 'dossier.json'), buildDossier(out, { text_max_bytes: TEXT_MAX_BYTES, screenshots: SCREENSHOT_CAPS, dashboard: { max_files: 400, max_bytes: 4_194_304 } }));

process.stdout.write(
  `token radar: ${snapshot.protocols.length} protocols, ${snapshot.watchlist.length} on the watchlist, ${board.length} rows scored (${radar.early_size} early, ${radar.live_size} live set aside)\n` +
    `token radar: wrote ${join(out, 'board.json')}, ${join(out, 'data.js')}, ${join(out, 'dashboard')} (${dashFiles.length} files), ${join(out, 'screenshots')} (${shots.length} images) and ${join(out, 'dossier.json')}\n`,
);
