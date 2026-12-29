import crypto from 'node:crypto';
import pg from 'pg';
import { loadConfig } from '../src/config.js';
import { createApp } from '../src/app.js';
import { startLocalN8n } from '../scripts/local-n8n.js';

export const DB = process.env.TEST_DATABASE_URL || 'postgres://chudo:chudo@127.0.0.1:5432/chudo_test';
export const rid = () => crypto.randomUUID();

export const REAL_ENV = {
  APP_ENV: 'production', PUBLIC_URL: 'https://example.ru', DATABASE_URL: DB,
  APP_SECRET: 'a'.repeat(40), INTERNAL_SECRET: 'b'.repeat(40),
  SUPPORT_EMAIL: 'help@example.ru', SELLER_NAME: 'ИП Тест', SELLER_INN: '1', SELLER_OGRN: '2',
  MWS_API_KEY: 'mws-key', MWS_PROJECT: 'proj', MWS_CHAT_DEPLOYMENT: 'chat-dep', MWS_ASR_DEPLOYMENT: 'asr-dep',
  YC_API_KEY: 'yc-key', YC_FOLDER_ID: 'b1gtest',
  VKID_CLIENT_ID: '123', VKID_SERVICE_TOKEN: 'svc', YOOKASSA_SHOP_ID: 'shop', YOOKASSA_SECRET_KEY: 'sk',
  SMARTCAPTCHA_CLIENT_KEY: 'ck', SMARTCAPTCHA_SERVER_KEY: 'sk2', PARSER_URL: 'http://parser:4000',
};

export async function setup(env = {}, overrides = {}) {
  const c = new pg.Client({ connectionString: DB });
  await c.connect();
  await c.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public');
  await c.end();
  const secret = env.INTERNAL_SECRET || 's'.repeat(40);
  let internalUrl;
  const n8n = await startLocalN8n({ secret, appUrl: () => internalUrl });
  const cfg = loadConfig({ APP_ENV: 'test', DEMO_MODE: 'true', DATABASE_URL: DB, INTERNAL_SECRET: secret, N8N_WEBHOOK_URL: n8n.url, CAPTCHA_ENABLED: 'false', RATE_LIMIT_PER_MINUTE: '100000', ...env });
  const clock = { t: new Date('2026-12-10T09:00:00Z') }; // 12:00 МСК
  clock.add = (ms) => { clock.t = new Date(clock.t.getTime() + ms); };
  const ctx = await createApp(cfg, { now: () => new Date(clock.t), log: () => {}, demoDelay: 0, ...overrides });
  internalUrl = await ctx.internal.listen({ host: '127.0.0.1', port: 0 });

  async function login(name = 'u1') {
    const r = await ctx.app.inject({ method: 'POST', url: '/api/auth/start', payload: { acceptTerms: true, acceptData: true, demoUser: name } });
    const cookie = r.cookies.map((k) => `${k.name}=${k.value}`).join('; ');
    const user = await ctx.db.one('SELECT * FROM users WHERE vk_id=$1', [`demo-${name}`]);
    const req = async (method, url, payload, headers = {}) => {
      const res = await ctx.app.inject({ method, url, payload, headers: { cookie, ...headers } });
      let body = null;
      try { body = res.json(); } catch {}
      return { status: res.statusCode, body, raw: res };
    };
    return {
      user, cookie, req,
      ask: (text = 'Привет', extra = {}) => req('POST', '/api/chat', { text, requestId: rid(), ...extra }),
      me: async () => (await req('GET', '/api/me')).body,
      plan: (plan) => req('POST', '/api/demo/plan', { plan }),
      upload: (kind, name, buf) => {
        const b = 'XBOUNDARY';
        const payload = Buffer.concat([Buffer.from(`--${b}\r\nContent-Disposition: form-data; name="file"; filename="${name}"\r\nContent-Type: application/octet-stream\r\n\r\n`), buf, Buffer.from(`\r\n--${b}--\r\n`)]);
        return req('POST', `/api/attachments?kind=${kind}`, payload, { 'content-type': `multipart/form-data; boundary=${b}` });
      },
      checkout: (plan, extra = {}) => req('POST', '/api/payments', { plan, acceptOffer: true, email: 'a@example.ru', requestId: rid(), ...extra }),
      async pay(plan, extra = {}, ok = true) {
        const r = await this.checkout(plan, extra);
        if (r.status !== 200) throw new Error(JSON.stringify(r.body));
        const pid = `demo-${r.body.id}`;
        const o = await ctx.providers.gateway.settle(pid, ok);
        await ctx.app.inject({ method: 'POST', url: '/api/payments/webhook', payload: { event: ok ? 'payment.succeeded' : 'payment.canceled', object: { id: o.id } } });
        return r.body.id;
      },
    };
  }
  const flow = async (name) => (await fetch(`${n8n.url}/${name}`, { method: 'POST', headers: { 'X-Internal-Secret': secret } })).json();
  return { ...ctx, cfg, clock, login, flow, internalUrl, stop: async () => { await n8n.close(); await ctx.close(); } };
}

export function wav(seconds) {
  const n = Math.floor(seconds * 16000) * 2;
  const b = Buffer.alloc(44 + n);
  b.write('RIFF', 0); b.writeUInt32LE(36 + n, 4); b.write('WAVEfmt ', 8); b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22);
  b.writeUInt32LE(16000, 24); b.writeUInt32LE(32000, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34); b.write('data', 36); b.writeUInt32LE(n, 40);
  return b;
}

/** Минимальный PDF с заданным числом страниц. */
export function pdf(pages, text) {
  const objs = ['<< /Type /Catalog /Pages 2 0 R >>', '', '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'];
  const kids = [];
  for (let i = 0; i < pages; i++) {
    const stream = text ? `BT /F1 12 Tf 50 700 Td (${text} ${i + 1}) Tj ET` : '0 0 1 rg 50 50 200 200 re f';
    objs.push(`<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`);
    objs.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents ${objs.length} 0 R /Resources << /Font << /F1 3 0 R >> >> >>`);
    kids.push(`${objs.length} 0 R`);
  }
  objs[1] = `<< /Type /Pages /Kids [${kids.join(' ')}] /Count ${pages} >>`;
  let out = '%PDF-1.4\n';
  const offs = objs.map((o, i) => { const p = out.length; out += `${i + 1} 0 obj\n${o}\nendobj\n`; return p; });
  const x = out.length;
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offs.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${x}\n%%EOF`;
  return Buffer.from(out);
}
