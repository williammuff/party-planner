// Background file scan for the Library tab: does each file carry cover art, and has Serato analyzed it
// (waveform overview / beatgrid stored in the file)? Results are cached by file mtime in
// <data>/library-scan.json, so re-scans only read files that changed.
import fs from 'node:fs';
import path from 'node:path';
import { readArtwork } from './artwork.js';
import { readSeratoTags } from './seratoTags.js';

const syncsafe = (b, i) => (b[i] << 21) | (b[i + 1] << 14) | (b[i + 2] << 7) | b[i + 3];

// MP3: walk ID3 frames once for APIC (art) and Serato GEOB descriptions.
function inspectMp3(file) {
  const fd = fs.openSync(file, 'r');
  try {
    const head = Buffer.alloc(10);
    fs.readSync(fd, head, 0, 10, 0);
    if (head.toString('latin1', 0, 3) !== 'ID3') return { art: false, overview: false, beatgrid: false };
    const ver = head[3];
    const body = Buffer.alloc(syncsafe(head, 6));
    fs.readSync(fd, body, 0, body.length, 10);
    let i = head[5] & 0x40 ? (ver === 4 ? syncsafe(body, 0) : body.readUInt32BE(0) + 4) : 0;
    const out = { art: false, overview: false, beatgrid: false };
    while (i + 10 <= body.length) {
      const id = body.toString('latin1', i, i + 4);
      if (!/^[A-Z0-9]{4}$/.test(id)) break;
      const len = ver === 4 ? syncsafe(body, i + 4) : body.readUInt32BE(i + 4);
      if (id === 'APIC' && len > 64) out.art = true;
      if (id === 'GEOB') {
        const desc = body.toString('latin1', i + 10, Math.min(i + 10 + len, i + 10 + 80));
        if (desc.includes('Serato Overview')) out.overview = true;
        if (desc.includes('Serato BeatGrid')) out.beatgrid = true;
      }
      i += 10 + len;
    }
    return out;
  } finally {
    fs.closeSync(fd);
  }
}

// Mixed In Key writes hot cues named "Cue 1".."Cue 8" (or "Energy N") in a fixed color order;
// cues you set yourself are usually unnamed or custom-named.
const MIK_NAME = /^(cue|energy) \d+$/i;

function inspect(file) {
  const ext = path.extname(file).slice(1).toLowerCase();
  const tags = readSeratoTags(file);
  const named = tags.cues.filter((c) => c.name);
  const cues = {
    count: tags.cues.length,
    mik: tags.cues.filter((c) => MIK_NAME.test(c.name)).length,
    custom: tags.cues.filter((c) => !MIK_NAME.test(c.name)).length,
    allMik: tags.cues.length > 0 && named.length === tags.cues.length && named.every((c) => MIK_NAME.test(c.name)),
  };
  if (ext === 'mp3') return { ...inspectMp3(file), cues };
  const overview = !!tags.overview;
  return { art: !!readArtwork(file)?.data?.length, overview, beatgrid: overview, cues };
}
const SCAN_VERSION = 2; // bump when inspect() starts collecting something new

export function createScanner(lib, cacheFile) {
  let results = new Map();
  try {
    const saved = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
    results = new Map(Object.entries(saved.results || {}));
  } catch { /* first run */ }
  let state = { state: results.size ? 'done' : 'idle', done: 0, total: 0, finishedAt: null };

  const save = () => {
    fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
    fs.writeFileSync(cacheFile, JSON.stringify({ results: Object.fromEntries(results) }));
  };

  async function run() {
    const tracks = lib().tracks;
    state = { state: 'scanning', done: 0, total: tracks.length, startedAt: Date.now(), finishedAt: null };
    for (let i = 0; i < tracks.length; i++) {
      const t = tracks[i];
      try {
        const mtime = fs.statSync(t.file).mtimeMs;
        const prev = results.get(t.id);
        if (!prev || prev.mtime !== mtime || prev.v !== SCAN_VERSION) results.set(t.id, { ...inspect(t.file), mtime, v: SCAN_VERSION });
      } catch {
        results.delete(t.id); // unreadable right now
      }
      state.done = i + 1;
      if (i % 200 === 0) await new Promise((r) => setImmediate(r)); // stay responsive
      if (i % 3000 === 2999) save();
    }
    save();
    state = { ...state, state: 'done', finishedAt: Date.now() };
  }

  return {
    start() {
      if (state.state !== 'scanning') run().catch((e) => { state = { ...state, state: 'error', message: e.message }; });
      return state;
    },
    status: () => ({ ...state, cached: results.size }),
    get results() { return results; },
  };
}
