// Minimal ID3v2.3/2.4 editor for MP3s: replace text frames (genre, year) and edit Serato's cue
// GEOBs, leaving every other frame byte-for-byte as it was. The tag is rewritten in place when it
// still fits in the existing tag + padding; otherwise the file is rewritten to a temp copy and
// swapped in. Each edit returns the original frames so it can be undone exactly.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const syncsafe = (b, i) => (b[i] << 21) | (b[i + 1] << 14) | (b[i + 2] << 7) | b[i + 3];
const toSyncsafe = (n) => Buffer.from([(n >> 21) & 0x7f, (n >> 14) & 0x7f, (n >> 7) & 0x7f, n & 0x7f]);

// Frames that can repeat are told apart by their description (GEOB/TXXX/COMM).
function frameKey(id, data) {
  if (id === 'GEOB') {
    const a = data.indexOf(0, 1);
    const b = data.indexOf(0, a + 1);
    const c = data.indexOf(0, b + 1);
    return `GEOB:${data.toString('latin1', b + 1, c)}`;
  }
  return id;
}

export function readTag(file) {
  const fd = fs.openSync(file, 'r');
  try {
    const head = Buffer.alloc(10);
    fs.readSync(fd, head, 0, 10, 0);
    if (head.toString('latin1', 0, 3) !== 'ID3') throw new Error('no ID3 tag');
    const ver = head[3];
    if (ver !== 3 && ver !== 4) throw new Error(`ID3v2.${ver} not supported`);
    if (head[5] & 0x80) throw new Error('unsynchronised tag not supported');
    if (head[5] & 0x10) throw new Error('tag footer not supported');
    const size = syncsafe(head, 6);
    const body = Buffer.alloc(size);
    fs.readSync(fd, body, 0, size, 10);
    let i = 0;
    let ext = Buffer.alloc(0);
    if (head[5] & 0x40) {
      const extLen = ver === 4 ? syncsafe(body, 0) : body.readUInt32BE(0) + 4;
      ext = body.subarray(0, extLen);
      i = extLen;
    }
    const frames = [];
    while (i + 10 <= body.length) {
      const id = body.toString('latin1', i, i + 4);
      if (!/^[A-Z0-9]{4}$/.test(id)) break;
      const len = ver === 4 ? syncsafe(body, i + 4) : body.readUInt32BE(i + 4);
      if (i + 10 + len > body.length) break;
      const data = Buffer.from(body.subarray(i + 10, i + 10 + len));
      frames.push({ id, flags: Buffer.from(body.subarray(i + 8, i + 10)), data, key: frameKey(id, data) });
      i += 10 + len;
    }
    // Whatever follows the last frame (normally zero padding) is kept as-is on rewrite.
    return { file, ver, headFlags: head[5], size, ext, frames, framesEnd: i, tail: Buffer.from(body.subarray(i)) };
  } finally {
    fs.closeSync(fd);
  }
}

function serializeFrames(tag) {
  const parts = [tag.ext];
  for (const f of tag.frames) {
    const h = Buffer.alloc(10);
    h.write(f.id, 0, 'latin1');
    if (tag.ver === 4) toSyncsafe(f.data.length).copy(h, 4);
    else h.writeUInt32BE(f.data.length, 4);
    f.flags.copy(h, 8);
    parts.push(h, f.data);
  }
  return Buffer.concat(parts);
}

// Hash of everything after the tag (the audio, plus any ID3v1/APE tag at the end).
function audioHash(file, from) {
  const h = crypto.createHash('sha1');
  const fd = fs.openSync(file, 'r');
  try {
    const chunk = Buffer.alloc(1 << 20);
    let pos = from;
    let n;
    while ((n = fs.readSync(fd, chunk, 0, chunk.length, pos)) > 0) { h.update(chunk.subarray(0, n)); pos += n; }
  } finally {
    fs.closeSync(fd);
  }
  return h.digest('hex');
}

function sameFrames(a, b) {
  return a.length === b.length && a.every((f, i) => f.id === b[i].id && f.data.equals(b[i].data) && f.flags.equals(b[i].flags));
}

// Writes the edited tag and proves it: the audio after the tag hashes the same as before, and the
// tag reads back with exactly the intended frames. On any mismatch the original file is put back.
export function writeTag(tag) {
  const frames = serializeFrames(tag);
  const head = Buffer.alloc(10);
  head.write('ID3', 0, 'latin1');
  head[3] = tag.ver;
  head[4] = 0;
  head[5] = tag.headFlags;
  const sizeBefore = fs.statSync(tag.file).size;
  const checkFrames = (file, size) => {
    const back = readTag(file);
    if (back.size !== size || !sameFrames(back.frames, tag.frames)) throw new Error('tag did not read back as written');
  };

  if (frames.length <= tag.size) {
    // Fits: overwrite the tag region only; the audio data isn't touched.
    toSyncsafe(tag.size).copy(head, 6);
    const keepFrom = Math.max(frames.length, tag.framesEnd ?? frames.length);
    const out = Buffer.concat([head, frames, Buffer.alloc(keepFrom - frames.length), (tag.tail || Buffer.alloc(0)).subarray(keepFrom - (tag.framesEnd ?? keepFrom)), Buffer.alloc(tag.size)]).subarray(0, 10 + tag.size);
    // Only bytes [0, 10 + size) are written, so the audio can't change; verify those bytes and the file size.
    const original = Buffer.alloc(10 + tag.size);
    const fd = fs.openSync(tag.file, 'r+');
    try {
      fs.readSync(fd, original, 0, original.length, 0);
      fs.writeSync(fd, out, 0, out.length, 0);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    try {
      const back = Buffer.alloc(out.length);
      const fd3 = fs.openSync(tag.file, 'r');
      try { fs.readSync(fd3, back, 0, back.length, 0); } finally { fs.closeSync(fd3); }
      if (!back.equals(out) || fs.statSync(tag.file).size !== sizeBefore) throw new Error('write did not read back');
      checkFrames(tag.file, tag.size);
    } catch (e) {
      const fd2 = fs.openSync(tag.file, 'r+');
      try { fs.writeSync(fd2, original, 0, original.length, 0); fs.fsyncSync(fd2); } finally { fs.closeSync(fd2); }
      throw e;
    }
    return;
  }

  // Doesn't fit: build a new copy next to the original, verify it, then swap it in.
  const size = frames.length + 4096;
  toSyncsafe(size).copy(head, 6);
  const tmp = path.join(path.dirname(tag.file), `.pp-${process.pid}-${path.basename(tag.file)}`);
  const audioBefore = audioHash(tag.file, 10 + tag.size);
  try {
    const src = fs.openSync(tag.file, 'r');
    const dst = fs.openSync(tmp, 'w', fs.statSync(tag.file).mode);
    try {
      fs.writeSync(dst, Buffer.concat([head, frames, Buffer.alloc(size - frames.length)]));
      const chunk = Buffer.alloc(1 << 20);
      let pos = 10 + tag.size;
      let n;
      while ((n = fs.readSync(src, chunk, 0, chunk.length, pos)) > 0) { fs.writeSync(dst, chunk, 0, n); pos += n; }
      fs.fsyncSync(dst);
    } finally {
      fs.closeSync(dst);
      fs.closeSync(src);
    }
    checkFrames(tmp, size);
    if (audioHash(tmp, 10 + size) !== audioBefore) throw new Error('audio data changed');
    fs.renameSync(tmp, tag.file);
  } catch (e) {
    fs.rmSync(tmp, { force: true });
    throw e;
  }
}

function textData(ver, value) {
  const s = String(value);
  if (/^[\x00-\xff]*$/.test(s)) return Buffer.concat([Buffer.from([0]), Buffer.from(s, 'latin1')]);
  if (ver === 4) return Buffer.concat([Buffer.from([3]), Buffer.from(s, 'utf8')]);
  const u = Buffer.from(s, 'utf16le');
  return Buffer.concat([Buffer.from([1, 0xff, 0xfe]), u]);
}

// Snapshot of the frames an edit will touch, for undo: every frame with one of these keys.
function snapshot(tag, keys) {
  return tag.frames.flatMap((f, index) => (keys.includes(f.key) ? [{ index, id: f.id, key: f.key, flags: f.flags.toString('base64'), data: f.data.toString('base64') }] : []));
}

// Sets text frames, e.g. { genre: 'Hip-Hop', year: 1997 }. Year goes to TDRC (v2.4) or TYER (v2.3),
// and also overwrites whichever of the two already exists so taggers don't disagree.
export function setText(tag, { genre, year }) {
  const want = [];
  if (genre != null) want.push(['TCON', genre]);
  if (year != null) {
    const ids = new Set([tag.ver === 4 ? 'TDRC' : 'TYER']);
    for (const f of tag.frames) if (f.id === 'TDRC' || f.id === 'TYER') ids.add(f.id);
    for (const id of ids) want.push([id, String(year)]);
  }
  const before = snapshot(tag, want.map(([id]) => id));
  for (const [id, value] of want) {
    const data = textData(tag.ver, value);
    const existing = tag.frames.filter((f) => f.id === id);
    if (existing.length) {
      existing[0].data = data;
      tag.frames = tag.frames.filter((f) => f.id !== id || f === existing[0]);
    } else {
      tag.frames.unshift({ id, flags: Buffer.alloc(2), data, key: id });
    }
  }
  return { keys: want.map(([id]) => id), before };
}

// ---- Serato cues ----

const MIK_NAME = /^(cue|energy) \d+$/i;

function geobParts(data) {
  const a = data.indexOf(0, 1);
  const b = data.indexOf(0, a + 1);
  const c = data.indexOf(0, b + 1);
  return { header: data.subarray(0, c + 1), payload: data.subarray(c + 1) };
}

// Serato Markers2 payload: 01 01 + base64(01 01 + entries + 00), 72-char lines, no '=' padding
// ('A' instead), zero-padded to at least 470 bytes. Removes MIK-named CUE entries.
function stripMarkers2(payload) {
  const text = payload.subarray(2).toString('latin1').split('\0')[0];
  let s = text.replace(/[^A-Za-z0-9+/]/g, '');
  if (s.length % 4 === 1) s = s.slice(0, -1);
  const buf = Buffer.from(s, 'base64');
  const keep = [buf.subarray(0, 2)];
  const removed = [];
  let i = 2;
  while (i < buf.length) {
    const end = buf.indexOf(0, i);
    if (end <= i || end + 5 > buf.length) break;
    const name = buf.toString('latin1', i, end);
    const len = buf.readUInt32BE(end + 1);
    const entry = buf.subarray(i, end + 5 + len);
    const d = buf.subarray(end + 5, end + 5 + len);
    if (name === 'CUE' && d.length >= 12) {
      const nameEnd = d.indexOf(0, 12);
      const cueName = d.toString('utf8', 12, nameEnd < 0 ? d.length : nameEnd);
      if (MIK_NAME.test(cueName)) { removed.push(d[1]); i = end + 5 + len; continue; }
    }
    keep.push(entry);
    i = end + 5 + len;
  }
  if (!removed.length) return null;
  keep.push(buf.subarray(i)); // terminator / trailing zeros
  const b64 = Buffer.concat(keep).toString('base64').replace(/=/g, 'A');
  const lined = text.includes('\n') ? b64.match(/.{1,72}/g).join('\n') : b64;
  let out = Buffer.concat([payload.subarray(0, 2), Buffer.from(lined, 'latin1')]);
  if (out.length < payload.length) out = Buffer.concat([out, Buffer.alloc(payload.length - out.length)]);
  else if (out.length < 470) out = Buffer.concat([out, Buffer.alloc(470 - out.length)]);
  return { payload: out, removed };
}

// Serato Markers_ (legacy): 02 05, u32 count, then 22-byte entries; the first five are hot cues.
const EMPTY_CUE = Buffer.from('7f7f7f7f7f7f7f7f7f7f007f7f7f7f7f000000000000', 'hex');
function clearMarkers1(payload, slots) {
  const out = Buffer.from(payload);
  let changed = false;
  for (const k of slots) {
    if (k > 4) continue;
    const at = 6 + k * 22;
    if (at + 22 > out.length || out[at + 20] !== 1) continue; // not a set cue
    EMPTY_CUE.copy(out, at);
    changed = true;
  }
  return changed ? out : null;
}

// Removes Mixed In Key's automatic cues ("Cue 1".."Cue 8", "Energy N") from every Serato cue
// frame (MIK writes its own copies next to Serato's). Your own cues, loops, color and beatgrid stay.
export function removeMikCues(tag) {
  const keys = ['GEOB:Serato Markers2', 'GEOB:Serato Markers_'];
  const before = snapshot(tag, keys);
  const removed = new Set();
  for (const f of tag.frames) {
    if (f.key !== 'GEOB:Serato Markers2') continue;
    const { header, payload } = geobParts(f.data);
    const r = stripMarkers2(payload);
    if (!r) continue;
    r.removed.forEach((k) => removed.add(k));
    f.data = Buffer.concat([header, r.payload]);
  }
  if (!removed.size) return null;
  for (const f of tag.frames) {
    if (f.key !== 'GEOB:Serato Markers_') continue;
    const { header, payload } = geobParts(f.data);
    const cleared = clearMarkers1(payload, removed);
    if (cleared) f.data = Buffer.concat([header, cleared]);
  }
  return { keys, before, removed: [...removed].sort() };
}

// Undo: put back exactly the frames that were snapshotted (and drop ones the edit added).
// Each frame goes back to the position it had, so an undo restores the original tag exactly.
export function restoreFrames(tag, keys, before) {
  const frames = tag.frames.filter((f) => !keys.includes(f.key));
  for (const b of [...before].sort((x, y) => x.index - y.index)) {
    frames.splice(Math.min(b.index, frames.length), 0, { id: b.id, key: b.key, flags: Buffer.from(b.flags, 'base64'), data: Buffer.from(b.data, 'base64') });
  }
  tag.frames = frames;
}
