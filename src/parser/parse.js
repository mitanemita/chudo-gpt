import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import sharp from 'sharp';
import { unzipSync } from 'fflate';

const run = promisify(execFile);
sharp.cache(false);
sharp.concurrency(1);

class ParseError extends Error {
  constructor(code) { super(code); this.code = code; }
}

export function sniff(buf, name = '') {
  if (buf.length < 4) return null;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpeg';
  if (buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'png';
  if (buf.toString('latin1', 0, 4) === 'RIFF' && buf.toString('latin1', 8, 12) === 'WEBP') return 'webp';
  if (buf.toString('latin1', 0, 5) === '%PDF-') return 'pdf';
  if (buf[0] === 0x50 && buf[1] === 0x4b && buf[2] === 3 && buf[3] === 4) return /\.docx$/i.test(name) ? 'docx' : null;
  if (/\.txt$/i.test(name)) return 'txt';
  return null;
}

async function toJpeg(buf, side) {
  // Перекодирование убирает EXIF, включая место съёмки.
  const out = await sharp(buf, { limitInputPixels: 80e6, failOn: 'error' })
    .rotate()
    .resize({ width: side, height: side, fit: 'inside', withoutEnlargement: true })
    .flatten({ background: '#ffffff' })
    .jpeg({ quality: 80 })
    .toBuffer();
  return out.toString('base64');
}

const clean = (s) => s.replace(/[\u0000-\u0008\u000B\u000E-\u001F]/g, '').replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim();

function clip(text, maxChars) {
  if (text.length <= maxChars) return { text, truncated: false };
  return { text: text.slice(0, maxChars), truncated: true, percent: Math.max(1, Math.floor((maxChars / text.length) * 100)) };
}

function parseTxt(buf, o) {
  let text;
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(buf); } catch { text = new TextDecoder('windows-1251').decode(buf); }
  const ctrl = (text.slice(0, 20000).match(/[\u0000-\u0008\u000E-\u001F]/g) || []).length;
  if (text.includes('\u0000') || ctrl > 20) throw new ParseError('bad_type');
  text = clean(text);
  if (!text) throw new ParseError('empty');
  return clip(text, o.maxChars);
}

function parseDocx(buf, o) {
  let files;
  let tooBig = false;
  try {
    files = unzipSync(new Uint8Array(buf), {
      filter: (f) => {
        if (f.name !== 'word/document.xml') return false;
        if (f.originalSize > 20 * 1048576) { tooBig = true; return false; }
        return true;
      },
    });
  } catch { throw new ParseError('corrupt'); }
  if (tooBig) throw new ParseError('too_complex');
  const doc = files['word/document.xml'];
  if (!doc) throw new ParseError('bad_type');
  const xml = Buffer.from(doc).toString('utf8');
  const parts = [];
  const re = /<w:t(?:\s[^<>]*)?>([^<]*)<\/w:t>|<\/w:p>|<w:(?:br|tab)\b[^<>]*>/g;
  for (let m; (m = re.exec(xml));) parts.push(m[1] ?? (m[0].startsWith('<w:tab') ? ' ' : '\n'));
  const text = clean(parts.join('').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&'));
  if (!text) throw new ParseError('empty');
  return clip(text, o.maxChars);
}

async function parsePdf(buf, o) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'parse-'));
  const file = path.join(dir, 'in.pdf');
  const opts = { timeout: o.timeoutMs, maxBuffer: 20 * 1048576, env: { PATH: process.env.PATH, LANG: 'C.UTF-8' }, killSignal: 'SIGKILL' };
  try {
    await fs.writeFile(file, buf);
    let info;
    try { info = (await run('pdfinfo', [file], opts)).stdout; } catch (e) {
      if (e.code === 'ENOENT') throw e;
      throw new ParseError(/password/i.test(e.stderr || '') ? 'encrypted' : 'corrupt');
    }
    const pages = Number(info.match(/^Pages:\s+(\d+)/m)?.[1]);
    if (!pages) throw new ParseError('corrupt');
    const n = Math.min(pages, o.maxTextPages);
    const { stdout } = await run('pdftotext', ['-enc', 'UTF-8', '-f', '1', '-l', String(n), file, '-'], opts);
    const text = clean(stdout.replace(/\f/g, '\n\n'));
    if (text.replace(/\s/g, '').length >= 40) {
      const r = clip(text, o.maxChars);
      return { ...r, pages, readPages: n, truncated: r.truncated || n < pages };
    }
    const scans = Math.min(pages, o.maxScanPages);
    await run('pdftoppm', ['-jpeg', '-scale-to', String(o.maxSide), '-f', '1', '-l', String(scans), file, path.join(dir, 'p')], opts);
    const imgs = (await fs.readdir(dir)).filter((f) => f.endsWith('.jpg')).sort();
    if (!imgs.length) throw new ParseError('corrupt');
    const images = [];
    for (const f of imgs) images.push(await toJpeg(await fs.readFile(path.join(dir, f)), o.maxSide));
    return { images, scan: true, pages, readPages: scans, truncated: scans < pages };
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

export async function parseUpload(buf, o) {
  try {
    const type = sniff(buf, o.name);
    if (o.kind === 'photo') {
      if (!['jpeg', 'png', 'webp'].includes(type)) throw new ParseError('bad_type');
      try { return { ok: true, images: [await toJpeg(buf, o.maxSide)] }; } catch { throw new ParseError('corrupt'); }
    }
    if (type === 'pdf') return { ok: true, ...(await parsePdf(buf, o)) };
    if (type === 'docx') return { ok: true, ...parseDocx(buf, o) };
    if (type === 'txt') return { ok: true, ...parseTxt(buf, o) };
    throw new ParseError('bad_type');
  } catch (e) {
    if (e instanceof ParseError) return { ok: false, code: e.code };
    if (e.code === 'ENOENT') return { ok: false, code: 'unavailable' };
    return { ok: false, code: e.killed ? 'too_complex' : 'corrupt' };
  }
}
