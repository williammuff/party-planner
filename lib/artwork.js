// Embedded cover art: ID3 APIC (MP3), covr atom (M4A/MP4), PICTURE block (FLAC).
// Thumbnails are made once with macOS `sips` and cached on disk; tracks without art are remembered
// so they aren't re-read.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFile } from 'node:child_process';

const syncsafe = (b, i) => (b[i] << 21) | (b[i + 1] << 14) | (b[i + 2] << 7) | b[i + 3];

function readId3Art(fd) {
  const head = Buffer.alloc(10);
  fs.readSync(fd, head, 0, 10, 0);
  if (head.toString('latin1', 0, 3) !== 'ID3') return null;
  const ver = head[3];
  const body = Buffer.alloc(syncsafe(head, 6));
  fs.readSync(fd, body, 0, body.length, 10);
  let i = head[5] & 0x40 ? (ver === 4 ? syncsafe(body, 0) : body.readUInt32BE(0) + 4) : 0;
  let fallback = null;
  while (i + 10 <= body.length) {
    const id = body.toString('latin1', i, i + 4);
    if (!/^[A-Z0-9]{4}$/.test(id)) break;
    const len = ver === 4 ? syncsafe(body, i + 4) : body.readUInt32BE(i + 4);
    if (id === 'APIC') {
      // encoding(1) mime\0 type(1) description\0 (two zero bytes for UTF-16) data
      const f = body.subarray(i + 10, i + 10 + len);
      const enc = f[0];
      const mimeEnd = f.indexOf(0, 1);
      const type = f[mimeEnd + 1];
      let p = mimeEnd + 2;
      if (enc === 1 || enc === 2) { while (p + 1 < f.length && (f[p] || f[p + 1])) p += 2; p += 2; }
      else { while (p < f.length && f[p]) p++; p += 1; }
      const art = { mime: f.toString('latin1', 1, mimeEnd) || 'image/jpeg', data: f.subarray(p) };
      if (type === 3) return art; // front cover
      fallback ||= art;
    }
    i += 10 + len;
  }
  return fallback;
}

function readMp4Art(fd, size) {
  const head = Buffer.alloc(16);
  let pos = 0;
  let moov = null;
  while (pos + 8 <= size) {
    fs.readSync(fd, head, 0, 16, pos);
    let len = head.readUInt32BE(0);
    const type = head.toString('latin1', 4, 8);
    if (len === 1) len = Number(head.readBigUInt64BE(8));
    else if (len === 0) len = size - pos;
    if (len < 8) break;
    if (type === 'moov') {
      moov = Buffer.alloc(len - 8);
      fs.readSync(fd, moov, 0, len - 8, pos + 8);
      break;
    }
    pos += len;
  }
  if (!moov) return null;
  const find = (buf, want) => {
    let i = 0;
    while (i + 8 <= buf.length) {
      const len = buf.readUInt32BE(i);
      const type = buf.toString('latin1', i + 4, i + 8);
      if (len < 8) return null;
      if (type === want) return buf.subarray(i + 8, i + len);
      i += len;
    }
    return null;
  };
  const meta = find(find(moov, 'udta') || Buffer.alloc(0), 'meta');
  const covr = meta && find(find(meta.subarray(4), 'ilst') || Buffer.alloc(0), 'covr');
  const data = covr && find(covr, 'data');
  if (!data) return null;
  return { mime: data.readUInt32BE(0) === 14 ? 'image/png' : 'image/jpeg', data: data.subarray(8) };
}

function readFlacArt(fd) {
  const head = Buffer.alloc(4);
  fs.readSync(fd, head, 0, 4, 0);
  if (head.toString('latin1') !== 'fLaC') return null;
  let pos = 4;
  for (let guard = 0; guard < 64; guard++) {
    fs.readSync(fd, head, 0, 4, pos);
    const last = head[0] & 0x80;
    const type = head[0] & 0x7f;
    const len = head.readUIntBE(1, 3);
    if (type === 6) {
      const b = Buffer.alloc(len);
      fs.readSync(fd, b, 0, len, pos + 4);
      let i = 4;
      const mimeLen = b.readUInt32BE(i); i += 4;
      const mime = b.toString('latin1', i, i + mimeLen); i += mimeLen;
      const descLen = b.readUInt32BE(i); i += 4 + descLen + 16;
      const dataLen = b.readUInt32BE(i); i += 4;
      return { mime: mime || 'image/jpeg', data: b.subarray(i, i + dataLen) };
    }
    pos += 4 + len;
    if (last) break;
  }
  return null;
}

export function readArtwork(file) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const ext = path.extname(file).slice(1).toLowerCase();
    if (ext === 'mp3') return readId3Art(fd);
    if (ext === 'm4a' || ext === 'mp4' || ext === 'aac') return readMp4Art(fd, fs.fstatSync(fd).size);
    if (ext === 'flac') return readFlacArt(fd);
    return null;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

// Thumbnail cache: <dir>/<id>.jpg; ids known to have no art are kept in memory.
export function createArtCache(dir, size = 96) {
  const none = new Set();
  const pending = new Map();
  let running = 0;
  const queue = [];
  const limit = (fn) => new Promise((resolve, reject) => {
    const go = () => { running++; fn().then(resolve, reject).finally(() => { running--; queue.shift()?.(); }); };
    running < 4 ? go() : queue.push(go);
  });

  async function make(id, file) {
    const out = path.join(dir, `${id}.jpg`);
    if (fs.existsSync(out)) return out;
    const art = readArtwork(file);
    if (!art?.data?.length) { none.add(id); return null; }
    fs.mkdirSync(dir, { recursive: true });
    const tmp = path.join(os.tmpdir(), `pp-art-${id}-${process.pid}`);
    fs.writeFileSync(tmp, art.data);
    try {
      await new Promise((resolve, reject) => execFile('/usr/bin/sips', ['-Z', String(size), '-s', 'format', 'jpeg', tmp, '--out', out], (err) => (err ? reject(err) : resolve())));
      return out;
    } catch {
      none.add(id); // unreadable image data
      return null;
    } finally {
      fs.rmSync(tmp, { force: true });
    }
  }

  return function thumb(id, file) {
    if (none.has(id)) return Promise.resolve(null);
    if (!pending.has(id)) pending.set(id, limit(() => make(id, file)).finally(() => pending.delete(id)));
    return pending.get(id);
  };
}
