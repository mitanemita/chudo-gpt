import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import Fastify from 'fastify';
import cookie from '@fastify/cookie';
import multipart from '@fastify/multipart';
import fstatic from '@fastify/static';
import { ROOT } from './config.js';
import { openDb } from './db.js';
import { createLimits } from './limits.js';
import { createChat } from './chat.js';
import { autoRenewText, createBilling } from './billing.js';
import { createJobs, createMailer } from './jobs.js';
import { SCENARIOS } from './scenarios.js';
import { LEGAL, layout, legalPage } from './pages.js';
import * as P from './providers.js';
import * as D from './demo.js';
import { AppError, DAY, cleanText, escapeHtml, fmtRub, hmac, isUuid, safeEqual, sha256, token } from './util.js';

function buildProviders(cfg, db, demoState) {
  const pick = (c, real, mock) => (!c ? null : c.mock ? mock() : real());
  return {
    llm: {
      primary: pick(cfg.llm.primary, () => P.createLlm('primary', cfg.llm.primary), () => D.demoLlm('primary', cfg.llm.primary, demoState)),
      fallback: pick(cfg.llm.fallback, () => P.createLlm('fallback', cfg.llm.fallback), () => D.demoLlm('fallback', cfg.llm.fallback, demoState)),
    },
    asr: pick(cfg.voice, () => P.createAsr(cfg.voice), () => D.demoAsr(demoState)),
    search: pick(cfg.search, () => P.createSearch(cfg.search), () => D.demoSearch(demoState)),
    image: pick(cfg.image, () => P.createImageGen(cfg.image), () => D.demoImage(demoState)),
    vk: cfg.demo ? null : P.createVk(cfg.vk),
    gateway: cfg.demo ? D.demoPayments(db, cfg) : P.createYooKassa(cfg.pay),
    captcha: !cfg.captcha ? null : cfg.demo ? D.demoCaptcha(cfg.appSecret) : P.createCaptcha(cfg.captcha),
  };
}

export async function createApp(cfg, overrides = {}) {
  if (cfg.demo && cfg.prod) throw new Error('DEMO_MODE in production');
  const now = overrides.now || (() => new Date());
  // В журнал пишем только событие и код, без текста переписки.
  const log = overrides.log || ((msg, code) => console.error(`[${new Date().toISOString()}] ${msg}${code !== undefined ? ` (${code})` : ''}`));
  const db = await openDb(cfg.databaseUrl, cfg.dbPoolSize);
  const demoState = { failPrimary: false, failAll: false, delayMs: overrides.demoDelay ?? 600 };
  const providers = { ...buildProviders(cfg, db, demoState), ...overrides.providers };
  const limits = createLimits({ db, cfg, now });
  const mailer = overrides.mailer || createMailer(cfg, log);
  let jobs;
  const billing = createBilling({ db, cfg, gateway: providers.gateway, now, log, notify: (...a) => jobs.notify(...a) });
  jobs = createJobs({ db, cfg, limits, billing, mailer, now, log });
  const chat = createChat({ db, cfg, limits, providers, now, log, onSpend: () => jobs.checkBudget() });

  const app = Fastify({ logger: false, trustProxy: cfg.trustProxy ? (addr, hop) => hop === 0 : false, bodyLimit: 64 * 1024 });
  await app.register(cookie);
  await app.register(multipart, { limits: { files: 1, fields: 0, parts: 1, fileSize: Math.max(cfg.files.photoMaxBytes, cfg.files.fileMaxBytes) } });
  app.addContentTypeParser('audio/wav', { parseAs: 'buffer', bodyLimit: ((cfg.voice?.maxSeconds || 30) + 2) * 32000 + 1024 }, (req, body, done) => done(null, body));

  const sid = cfg.secureCookies ? '__Host-sid' : 'sid';
  const cookieOpts = { path: '/', httpOnly: true, sameSite: 'lax', secure: cfg.secureCookies };
  const cap = cfg.captcha && !cfg.demo ? ' https://smartcaptcha.yandexcloud.net https://smartcaptcha.cloud.yandex.ru' : '';
  const csp = `default-src 'self'; script-src 'self'${cap}; style-src 'self'${cap ? " 'unsafe-inline'" : ''}; img-src 'self' data: blob:${cap}; connect-src 'self'${cap}; frame-src${cap || " 'none'"}; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'`;

  const hits = new Map();
  const uploads = new Map();
  const sweep = setInterval(() => { hits.clear(); uploads.clear(); }, 60e3).unref();

  app.addHook('onRequest', async (req, reply) => {
    reply.headers({ 'Content-Security-Policy': csp, 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'same-origin', 'X-Frame-Options': 'DENY', 'Permissions-Policy': 'microphone=(self), camera=(), geolocation=()' });
    if (cfg.secureCookies) reply.header('Strict-Transport-Security', 'max-age=31536000');
    // Проверяем сопоставленный маршрут: исходный путь может быть закодирован.
    const url = req.routeOptions?.url || '';
    if (!/^\/(api|auth|demo)\//.test(url)) return;
    reply.header('Cache-Control', 'no-store');
    const n = (hits.get(req.ip) || 0) + 1;
    hits.set(req.ip, n);
    const isHook = url === '/api/payments/webhook';
    if (n > cfg.rateLimit * (isHook ? 5 : 1)) throw new AppError(429, 'rate', 'Слишком много запросов. Подождите минуту.');
    if (!['GET', 'HEAD'].includes(req.method) && !isHook) {
      const origin = req.headers.origin;
      if ((origin && origin !== cfg.origin) || req.headers['sec-fetch-site'] === 'cross-site') throw new AppError(403, 'csrf', 'Запрос отклонён. Обновите страницу.');
    }
  });

  app.setErrorHandler((err, req, reply) => {
    if (err instanceof AppError) return reply.code(err.status).send({ error: err.code, message: err.message, ...err.extra });
    if (err.statusCode === 413 || err.code === 'FST_REQ_FILE_TOO_LARGE') return reply.code(413).send({ error: 'too_large', message: 'Файл или запись слишком большие.' });
    if (err.statusCode >= 400 && err.statusCode < 500) return reply.code(err.statusCode).send({ error: 'bad_request', message: 'Не удалось обработать запрос. Обновите страницу.' });
    log(`error ${req.method} ${req.routeOptions?.url}`, err.code || err.name);
    return reply.code(500).send({ error: 'internal', message: 'Что-то пошло не так. Попробуйте ещё раз.' });
  });

  const ipHash = (ip) => hmac(cfg.appSecret, `ip:${ip}`);
  const meta = (req) => ({ ip: req.ip, userAgent: String(req.headers['user-agent'] || '').slice(0, 200) });
  const body = (req) => (req.body && typeof req.body === 'object' && !Buffer.isBuffer(req.body) ? req.body : {});

  async function currentUser(req) {
    const t = req.cookies[sid];
    if (!t) return null;
    return db.one('SELECT u.* FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token_hash=$1 AND s.expires_at>$2', [sha256(t), now()]);
  }
  const auth = async (req) => {
    req.user = await currentUser(req);
    if (!req.user) throw new AppError(401, 'auth', 'Пожалуйста, войдите заново.');
  };

  async function login(req, reply, { id, name }, version) {
    const key = hmac(cfg.appSecret, `subject:${id}`);
    const user = await db.tx(async (t) => {
      const u = await t.one(`INSERT INTO users (vk_id,subject_key,name,signup_ip_hash,created_at) VALUES ($1,$2,$3,$4,$5)
        ON CONFLICT (vk_id) DO UPDATE SET name=EXCLUDED.name RETURNING *`, [id, key, cleanText(name), ipHash(req.ip), now()]);
      for (const kind of ['terms', 'personal_data']) {
        await t.query(`INSERT INTO consents (user_id,subject_key,kind,version,details,created_at) SELECT $1,$2,$3,$4,$5,$6
          WHERE NOT EXISTS (SELECT 1 FROM consents WHERE user_id=$1 AND kind=$3 AND version=$4)`, [u.id, key, kind, version, meta(req), now()]);
      }
      return u;
    });
    const t = token();
    await db.query('INSERT INTO sessions VALUES ($1,$2,$3)', [sha256(t), user.id, new Date(now().getTime() + cfg.sessionDays * DAY)]);
    reply.setCookie(sid, t, { ...cookieOpts, maxAge: cfg.sessionDays * 86400 });
    return user;
  }
  const requireConsents = (b) => {
    if (b.acceptTerms !== true || b.acceptData !== true) throw new AppError(400, 'consent_required', 'Чтобы войти, отметьте оба согласия.');
  };

  // ---- страницы ----
  const indexHtml = fs.readFileSync(path.join(ROOT, 'public/index.html'), 'utf8')
    .replaceAll('{{APP_NAME}}', escapeHtml(cfg.appName))
    .replace('{{DEMO_BANNER}}', cfg.demo ? '<div class="demo-banner" role="note">ДЕМО-РЕЖИМ: вход, ответы и оплата ненастоящие</div>' : '');
  app.get('/', (req, reply) => reply.type('text/html; charset=utf-8').header('Cache-Control', 'no-cache').send(indexHtml));
  app.get('/healthz', async () => { await db.query('SELECT 1'); return { ok: true }; });
  app.get('/legal/:slug', (req, reply) => {
    const html = legalPage(cfg, req.params.slug);
    if (!html) return reply.code(404).type('text/html; charset=utf-8').send(layout(cfg, 'Не найдено', '<h1>Страница не найдена</h1>'));
    return reply.type('text/html; charset=utf-8').send(html);
  });
  await app.register(fstatic, { root: path.join(ROOT, 'public'), index: false, allowedPath: (p) => p !== '/index.html' });

  // ---- публичные данные ----
  const featureOn = { voice: !!cfg.voice, search: !!cfg.search, image: !!cfg.image };
  app.get('/api/config', async () => ({
    appName: cfg.appName, demo: cfg.demo, periodDays: cfg.tariffs.periodDays, windowHours: cfg.tariffs.windowHours,
    plans: Object.entries(cfg.tariffs.plans).map(([id, p]) => ({
      id, name: p.name, price: p.priceRub, priceText: fmtRub(Math.round(p.priceRub * 100)),
      limits: Object.fromEntries(Object.entries(p.limits).filter(([k, v]) => v && featureOn[k] !== false)),
      autoRenewText: id !== 'free' && cfg.pay.autoRenew ? autoRenewText(Math.round(p.priceRub * 100), cfg.tariffs.periodDays) : null,
    })),
    scenarios: SCENARIOS.filter((s) => s.needs !== 'image' || cfg.image),
    loginProviders: cfg.vk.providers,
    voiceMaxSeconds: cfg.voice?.maxSeconds || 0,
    imageMaxPrompt: cfg.image?.maxPrompt || 0,
    photoMaxMb: cfg.files.photoMaxBytes / 1048576, fileMaxMb: cfg.files.fileMaxBytes / 1048576,
    needEmail: cfg.pay.receipts, retentionDays: cfg.retentionDays,
    support: cfg.support, seller: cfg.seller, disclosure: cfg.modelDisclosure,
    legal: Object.entries(LEGAL).map(([slug, title]) => ({ slug, title })),
  }));

  // ---- вход ----
  app.post('/api/auth/start', async (req, reply) => {
    const b = body(req);
    requireConsents(b);
    if (cfg.demo) {
      const id = typeof b.demoUser === 'string' && /^[\w-]{1,40}$/.test(b.demoUser) ? b.demoUser : token(8);
      await login(req, reply, { id: `demo-${id}`, name: 'Гость' }, cfg.termsVersion);
      return { url: '/' };
    }
    const provider = cfg.vk.providers.includes(b.provider) ? b.provider : cfg.vk.providers[0];
    const state = token(32), verifier = token(48);
    await db.query('INSERT INTO oauth_states VALUES ($1,$2,$3,$4)', [state, verifier, cfg.termsVersion, new Date(now().getTime() + 15 * 60e3)]);
    reply.setCookie('oauth', state, { ...cookieOpts, maxAge: 900 });
    const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
    return { url: providers.vk.authorizeUrl({ state, challenge, provider }) };
  });

  if (!cfg.demo) {
    app.get('/auth/vk/callback', async (req, reply) => {
      reply.clearCookie('oauth', cookieOpts);
      try {
        let q = req.query;
        if (typeof q.payload === 'string') q = JSON.parse(q.payload);
        const { code, state, device_id: deviceId } = q || {};
        if (![code, state, deviceId].every((v) => typeof v === 'string' && v && v.length < 2000)) throw new Error('params');
        if (!req.cookies.oauth || !safeEqual(req.cookies.oauth, state)) throw new Error('state');
        const row = await db.one('DELETE FROM oauth_states WHERE state=$1 AND expires_at>$2 RETURNING *', [state, now()]);
        if (!row) throw new Error('expired');
        await login(req, reply, await providers.vk.exchange({ code, verifier: row.verifier, deviceId, state }), row.terms_version);
        return reply.redirect('/');
      } catch (e) {
        log('login failed', e.status || e.name);
        return reply.redirect('/?login=failed');
      }
    });
  }

  app.post('/api/auth/logout', async (req, reply) => {
    if (req.cookies[sid]) await db.query('DELETE FROM sessions WHERE token_hash=$1', [sha256(req.cookies[sid])]);
    reply.clearCookie(sid, cookieOpts);
    return { ok: true };
  });

  // ---- аккаунт ----
  app.get('/api/me', async (req) => {
    const user = await currentUser(req);
    if (!user) return { user: null };
    const notes = await db.all('SELECT id::text, text FROM notifications WHERE user_id=$1 AND NOT read ORDER BY id DESC LIMIT 3', [user.id]);
    return { user: { name: user.name, email: user.email || '' }, usage: await limits.summary(user), billing: await billing.overview(user), notifications: notes };
  });
  app.post('/api/notifications/read', { preHandler: auth }, async (req) => {
    await db.query('UPDATE notifications SET read=true WHERE user_id=$1', [req.user.id]);
    return { ok: true };
  });
  app.delete('/api/account', { preHandler: auth }, async (req, reply) => {
    await billing.cancelAutoRenew(req.user, meta(req));
    await db.tx(async (t) => {
      await t.lockUser(req.user.id);
      await t.query('INSERT INTO consents (user_id,subject_key,kind,version,created_at) VALUES ($1,$2,$3,$4,$5)', [req.user.id, req.user.subject_key, 'account_deleted', cfg.termsVersion, now()]);
      await t.query('UPDATE payments SET email=NULL WHERE user_id=$1', [req.user.id]);
      await t.query('DELETE FROM users WHERE id=$1', [req.user.id]);
    });
    reply.clearCookie(sid, cookieOpts);
    return { ok: true };
  });

  // ---- чат ----
  app.get('/api/conversations', { preHandler: auth }, async (req) => ({
    items: await db.all('SELECT id, title, updated_at AS "updatedAt" FROM conversations WHERE user_id=$1 ORDER BY updated_at DESC LIMIT 100', [req.user.id]),
  }));
  app.get('/api/conversations/:id', { preHandler: auth }, (req) => chat.getConversation(req.user, req.params.id));
  app.delete('/api/conversations/:id', { preHandler: auth }, async (req) => {
    const c = await chat.ownConversation(req.user, req.params.id);
    await db.query('DELETE FROM conversations WHERE id=$1', [c.id]);
    return { ok: true };
  });
  app.delete('/api/conversations', { preHandler: auth }, async (req) => {
    await db.query('DELETE FROM conversations WHERE user_id=$1', [req.user.id]);
    return { ok: true };
  });
  app.get('/api/messages/:id/image', { preHandler: auth }, async (req, reply) => {
    const m = /^\d{1,18}$/.test(req.params.id) && await db.one('SELECT m.image FROM messages m JOIN conversations c ON c.id=m.conversation_id WHERE m.id=$1 AND c.user_id=$2 AND m.image IS NOT NULL', [req.params.id, req.user.id]);
    if (!m) throw new AppError(404, 'not_found', 'Картинка не найдена.');
    if (req.query.download) reply.header('Content-Disposition', 'attachment; filename="kartinka.jpg"');
    return reply.type('image/jpeg').send(m.image);
  });
  app.post('/api/chat', { preHandler: auth }, (req) => chat.ask(req.user, body(req), req.ip));
  app.post('/api/images', { preHandler: auth }, (req) => chat.draw(req.user, body(req)));
  app.post('/api/voice', { preHandler: auth }, (req) => chat.transcribe(req.user, req.body, req.headers['x-request-id'], req.headers['x-captcha-token'], req.ip));
  app.post('/api/attachments', { preHandler: auth }, async (req) => {
    const kind = req.query.kind;
    const ent = await chat.precheckUpload(req.user, kind);
    const n = (uploads.get(req.user.id) || 0) + 1;
    uploads.set(req.user.id, n);
    if (n > 10) throw new AppError(429, 'rate', 'Слишком много загрузок. Подождите минуту.');
    const max = kind === 'photo' ? cfg.files.photoMaxBytes : cfg.files.fileMaxBytes;
    const file = await req.file({ limits: { fileSize: max, files: 1 } });
    if (!file) throw new AppError(400, 'bad_request', 'Выберите файл.');
    let buf;
    try { buf = await file.toBuffer(); } catch (e) {
      if (e.code === 'FST_REQ_FILE_TOO_LARGE') throw new AppError(413, 'too_large', `Файл больше ${max / 1048576} МБ. Выберите файл поменьше.`);
      throw e;
    }
    return chat.upload(req.user, ent, kind, file.filename, buf);
  });
  app.delete('/api/attachments/:id', { preHandler: auth }, async (req) => {
    if (isUuid(req.params.id)) await db.query('DELETE FROM attachments WHERE id=$1 AND user_id=$2', [req.params.id, req.user.id]);
    return { ok: true };
  });

  // ---- оплата ----
  app.post('/api/payments', { preHandler: auth }, (req) => {
    const b = body(req);
    if (typeof b.requestId !== 'string' || !/^[\w-]{8,64}$/.test(b.requestId)) throw new AppError(400, 'bad_request', 'Обновите страницу и попробуйте снова.');
    return billing.checkout(req.user, b, meta(req));
  });
  app.get('/api/payments/:id', { preHandler: auth }, (req) => billing.status(req.user, req.params.id));
  app.post('/api/subscription/cancel', { preHandler: auth }, (req) => billing.cancelAutoRenew(req.user, meta(req)));
  app.post('/api/payments/webhook', async (req, reply) => {
    try { await billing.webhook(body(req)); } catch (e) {
      log('webhook failed', e.status || e.code);
      if (!(e.status >= 400 && e.status < 500 && e.status !== 429)) return reply.code(500).send({ ok: false });
    }
    return { ok: true };
  });

  // ---- демо ----
  if (cfg.demo) {
    app.addContentTypeParser('application/x-www-form-urlencoded', { parseAs: 'string' }, (req, b, done) => done(null, Object.fromEntries(new URLSearchParams(b))));
    const own = async (req) => {
      const user = await currentUser(req);
      const p = user && await db.one('SELECT 1 FROM payments WHERE provider_id=$1 AND user_id=$2', [req.params.id, user.id]);
      if (!p) throw new AppError(404, 'not_found', 'Платёж не найден.');
      return providers.gateway.get(req.params.id);
    };
    app.get('/demo/pay/:id', async (req, reply) => {
      const o = await own(req);
      return reply.type('text/html; charset=utf-8').send(layout(cfg, 'Тестовая оплата', `<h1>Тестовая страница оплаты</h1>
        <p class="notice">Это имитация страницы ЮKassa. Настоящие деньги не списываются.</p>
        <p>${escapeHtml(o.description)}</p><p><strong>Сумма: ${escapeHtml(fmtRub(P.toKop(o.amount)))}</strong></p>
        <form method="post" class="stack"><button class="btn primary" name="result" value="ok">Оплатить (тест)</button><button class="btn" name="result" value="fail">Отменить оплату</button></form>`));
    });
    app.post('/demo/pay/:id', async (req, reply) => {
      await own(req);
      const o = await providers.gateway.settle(req.params.id, body(req).result === 'ok');
      await billing.webhook({ event: o.status === 'succeeded' ? 'payment.succeeded' : 'payment.canceled', object: { id: o.id } });
      return reply.redirect(o.returnUrl, 303);
    });
    app.post('/api/demo/plan', { preHandler: auth }, async (req) => {
      const plan = body(req).plan;
      if (!cfg.tariffs.plans[plan] || !Object.hasOwn(cfg.tariffs.plans, plan)) throw new AppError(400, 'bad_plan', 'Нет такого тарифа.');
      await db.query('DELETE FROM subscriptions WHERE user_id=$1', [req.user.id]);
      await db.query('DELETE FROM usage_events WHERE subject_key=$1', [req.user.subject_key]);
      if (plan !== 'free') await db.query('INSERT INTO subscriptions (user_id,plan,starts_at,ends_at) VALUES ($1,$2,$3,$4)', [req.user.id, plan, now(), new Date(now().getTime() + cfg.tariffs.periodDays * DAY)]);
      return { ok: true };
    });
  }

  // ---- внутренний сервер для n8n ----
  const internal = Fastify({ logger: false, bodyLimit: 2 * 1048576 });
  internal.addHook('onRequest', async (req, reply) => {
    if (!safeEqual(req.headers['x-internal-secret'] || '', cfg.internalSecret)) return reply.code(401).send({ ok: false });
  });
  internal.post('/internal/model/:which', (req) => (['primary', 'fallback'].includes(req.params.which) ? chat.callModel(req.params.which, body(req)) : { ok: false }));
  internal.get('/internal/reminders', () => jobs.dueReminders());
  internal.post('/internal/reminders/deliver', (req) => jobs.deliverReminders(body(req).items));
  internal.get('/internal/report', () => jobs.reportData());
  internal.post('/internal/report/send', async (req) => ({ sent: await jobs.sendReport(body(req).subject, body(req).text) }));

  return {
    app, internal, db, limits, billing, jobs, chat, providers, mailer, demoState,
    async close() { clearInterval(sweep); await app.close(); await internal.close(); await db.close(); },
  };
}
