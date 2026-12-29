// Локальная замена n8n только для тестов и разработки без Docker.
// Выполняет тот же код узлов, что и настоящие сценарии n8n.
import fs from 'node:fs';
import http from 'node:http';

const load = (file, fn) => new Function(`${fs.readFileSync(new URL(`../n8n/src/${file}`, import.meta.url), 'utf8')}\nreturn ${fn};`)();
const prepare = load('prepare.js', 'prepare');
const composeReminders = load('reminders.js', 'composeReminders');
const composeReport = load('report.js', 'composeReport');

export async function startLocalN8n({ secret, appUrl, port = 0 }) {
  const call = async (path, body) => {
    const r = await fetch(appUrl() + path, { method: body ? 'POST' : 'GET', headers: { 'Content-Type': 'application/json', 'X-Internal-Secret': secret }, body: body && JSON.stringify(body) });
    return r.json();
  };
  const flows = {
    '/webhook/chat': async (input) => {
      const p = prepare(input);
      let r = await call('/internal/model/primary', p);
      if (!r.ok && p.hasFallback) r = await call('/internal/model/fallback', p);
      return r.ok ? r : { ok: false };
    },
    '/webhook/reminders': async () => call('/internal/reminders/deliver', { items: composeReminders(await call('/internal/reminders')) }),
    '/webhook/report': async () => call('/internal/report/send', composeReport(await call('/internal/report'))),
  };
  const server = http.createServer(async (req, res) => {
    if (req.headers['x-internal-secret'] !== secret || !flows[req.url]) { res.writeHead(403); return res.end('{}'); }
    let raw = '';
    req.setEncoding('utf8');
    for await (const c of req) raw += c;
    try {
      const out = await flows[req.url](raw ? JSON.parse(raw) : {});
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(out));
    } catch (e) { console.error(e); res.writeHead(500); res.end('{}'); }
  });
  await new Promise((r) => server.listen(port, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${server.address().port}/webhook`, close: () => new Promise((r) => { server.closeAllConnections(); server.close(r); }) };
}
