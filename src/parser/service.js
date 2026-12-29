// Изолированный сервис разбора файлов: без секретов и без выхода в интернет.
import http from 'node:http';
import { runIsolated } from './runner.js';

const MAX = 50 * 1048576;
let active = 0;

http.createServer(async (req, res) => {
  const send = (code, body) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
  if (req.url === '/health') return send(200, { ok: true });
  if (req.method !== 'POST' || req.url !== '/parse') return send(404, { ok: false });
  if (active >= 2) return send(503, { ok: false, code: 'busy' });
  active++;
  try {
    const opts = JSON.parse(Buffer.from(req.headers['x-parse-opts'], 'base64').toString());
    const chunks = [];
    let size = 0;
    for await (const c of req) {
      size += c.length;
      if (size > MAX) return send(413, { ok: false, code: 'too_complex' });
      chunks.push(c);
    }
    send(200, await runIsolated(Buffer.concat(chunks), opts));
  } catch {
    send(400, { ok: false, code: 'corrupt' });
  } finally { active--; }
}).listen(4000, '0.0.0.0');
