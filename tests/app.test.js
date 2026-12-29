import test from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import { zipSync, strToU8 } from 'fflate';
import { setup, rid, wav, pdf } from './helpers.js';
import { HOUR, DAY } from '../src/util.js';

const used = async (ctx, counter = 'question') => (await ctx.db.one('SELECT count(*)::int n FROM usage_events WHERE counter=$1', [counter])).n;
const png = () => sharp({ create: { width: 2000, height: 1000, channels: 3, background: '#888' } }).jpeg().withExif({ IFD0: { Copyright: 'secret-gps' } }).toBuffer();

test('лимиты бесплатного тарифа: 5 часов, день, полночь', async (t) => {
  const ctx = await setup(); t.after(ctx.stop);
  const u = await ctx.login();
  assert.equal((await u.me()).usage.counters.question.text, 'Сегодня осталось 5 вопросов');
  for (let i = 0; i < 3; i++) assert.equal((await u.ask()).status, 200);
  const r = await u.ask();
  assert.equal(r.status, 429);
  assert.equal(r.body.message, 'Следующий вопрос можно задать в 17:00 по Москве.');
  ctx.clock.add(5 * HOUR);
  assert.equal((await u.ask()).status, 200);
  assert.equal((await u.ask()).status, 200);
  assert.equal((await u.ask()).body.window, 'day');
  ctx.clock.add(7 * HOUR); // 00:00 МСК
  assert.equal((await u.ask()).status, 200);
});

test('месячные лимиты всех тарифов', async (t) => {
  const ctx = await setup(); t.after(ctx.stop);
  const u = await ctx.login();
  for (const plan of ['free', 'light', 'pro']) {
    await u.plan(plan);
    const ent = await ctx.limits.entitlement(ctx.db, u.user.id);
    for (const [counter, lim] of Object.entries(ent.plan.limits)) {
      if (!lim) continue;
      const old = new Date(ctx.clock.t - 3 * DAY);
      await ctx.db.query(`INSERT INTO usage_events (subject_key,counter,period_key,window_start,created_at) SELECT $1,$2,$3,$4,$4 FROM generate_series(1,$5)`, [u.user.subject_key, counter, ent.periodKey, old, lim[2]]);
      await assert.rejects(ctx.limits.reserve(u.user, rid(), [counter]), (e) => e.extra.window === 'month');
    }
  }
});

test('двойное нажатие и параллельные запросы', async (t) => {
  const ctx = await setup(); t.after(ctx.stop);
  const u = await ctx.login();
  ctx.demoState.delayMs = 100;
  const id = rid();
  const rs = await Promise.all([u.ask('a', { requestId: id }), u.ask('a', { requestId: id }), u.ask('b')]);
  assert.equal(rs.filter((r) => r.status === 200).length, 1);
  assert.equal(await used(ctx), 1);
  const id2 = rid();
  const a = await u.ask('c', { requestId: id2 });
  const b = await u.ask('c', { requestId: id2 });
  assert.equal(a.body.conversation.id, b.body.conversation.id);
  assert.equal(await used(ctx), 2);
});

test('сбой модели: резерв и возврат лимита', async (t) => {
  const ctx = await setup(); t.after(ctx.stop);
  const u = await ctx.login();
  ctx.demoState.failPrimary = true;
  assert.equal((await u.ask()).status, 200);
  assert.equal((await ctx.db.one('SELECT provider FROM spend')).provider, 'fallback');
  ctx.demoState.failAll = true;
  const r = await u.ask();
  assert.equal(r.status, 503);
  assert.equal(await used(ctx), 1);
});

test('бюджеты', async (t) => {
  const ctx = await setup({ FREE_BUDGET_RESERVE_RUB: '30', FREE_BUDGET_PER_SUBSCRIBER_RUB: '0', DAILY_BUDGET_RUB: '10' }); t.after(ctx.stop);
  const a = await ctx.login('a'), b = await ctx.login('b');
  await b.plan('light');
  await ctx.limits.recordSpend({ plan: 'free', kind: 'question', provider: 'primary', model: 'm', cost: 1 });
  assert.equal((await a.ask()).body.error, 'free_budget');
  assert.equal((await b.ask()).status, 200);
  await ctx.limits.recordSpend({ plan: 'light', kind: 'question', provider: 'primary', model: 'm', cost: 10 });
  await ctx.jobs.checkBudget(true);
  assert.equal((await b.ask()).body.error, 'budget');
  assert.ok(ctx.mailer.outbox.length >= 2);
});

test('изоляция пользователей и защита', async (t) => {
  const ctx = await setup(); t.after(ctx.stop);
  const a = await ctx.login('a'), b = await ctx.login('b');
  const id = (await a.ask()).body.conversation.id;
  assert.equal((await b.req('GET', `/api/conversations/${id}`)).status, 404);
  assert.equal((await b.req('DELETE', `/api/conversations/${id}`)).status, 404);
  assert.equal((await b.ask('x', { conversationId: id })).status, 404);
  assert.equal((await b.req('GET', '/api/conversations/not-a-uuid')).status, 404);
  const pay = await a.checkout('light');
  assert.equal((await b.req('GET', `/api/payments/${pay.body.id}`)).status, 404);
  await a.plan('pro');
  const img = (await a.req('POST', '/api/images', { prompt: 'котик', requestId: rid() })).body.conversation.messages[1].imageUrl;
  assert.equal((await a.req('GET', img)).status, 200);
  assert.equal((await b.req('GET', img)).status, 404);
  assert.equal((await ctx.app.inject({ url: '/api/conversations' })).statusCode, 401);
  assert.equal((await a.req('POST', '/api/chat', { text: 'x', requestId: rid() }, { origin: 'https://evil.example' })).status, 403);
  assert.equal((await ctx.app.inject({ method: 'POST', url: '/api/auth/start', payload: { acceptTerms: true } })).statusCode, 400);
  assert.equal((await a.req('POST', '/%61pi/chat', { text: 'x', requestId: rid() }, { origin: 'https://evil.example' })).status, 403);
  assert.equal((await fetch(`${ctx.internalUrl}/internal/report`)).status, 401);
  assert.equal((await ctx.app.inject({ url: '/internal/report' })).statusCode, 404);
  assert.match((await ctx.app.inject({ url: '/' })).headers['content-security-policy'], /default-src 'self'/);
  assert.equal((await b.ask('я'.repeat(3001))).status, 400);
  assert.equal((await a.req('DELETE', `/api/conversations/${id}`)).status, 200);
});

test('удаление аккаунта не сбрасывает лимит', async (t) => {
  const ctx = await setup(); t.after(ctx.stop);
  const a = await ctx.login('a');
  await a.ask();
  await a.req('DELETE', '/api/account');
  assert.equal((await ctx.db.all('SELECT 1 FROM conversations')).length, 0);
  const again = await ctx.login('a');
  assert.equal((await again.me()).usage.counters.question.day.left, 4);
});

test('фото, файлы и картинки закрыты вне тарифа Про', async (t) => {
  const ctx = await setup(); t.after(ctx.stop);
  const u = await ctx.login();
  for (const p of ['free', 'light']) {
    await u.plan(p);
    assert.equal((await u.upload('photo', 'a.jpg', await png())).status, 403);
    assert.equal((await u.upload('file', 'a.txt', Buffer.from('hello'))).status, 403);
    assert.equal((await u.req('POST', '/api/images', { prompt: 'котик', requestId: rid() })).status, 403);
  }
});

test('обработка фото и файлов', async (t) => {
  const ctx = await setup({ FILE_MAX_MB: '1' }); t.after(ctx.stop);
  const u = await ctx.login();
  await u.plan('pro');
  const ph = await u.upload('photo', 'a.jpg', await png());
  assert.equal(ph.status, 200);
  const stored = await ctx.db.one('SELECT data FROM attachments WHERE id=$1', [ph.body.id]);
  const meta = await sharp(Buffer.from(stored.data.images[0], 'base64')).metadata();
  assert.equal(meta.width, 1280);
  assert.equal(meta.exif, undefined);
  const r = await u.ask('', { attachmentId: ph.body.id });
  assert.equal(r.status, 200);
  assert.equal(await used(ctx, 'photo'), 1);
  assert.equal(await used(ctx), 0);

  const docx = Buffer.from(zipSync({ 'word/document.xml': strToU8('<w:document><w:p><w:r><w:t>Договор аренды</w:t></w:r></w:p></w:document>') }));
  const d = await u.upload('file', 'd.docx', docx);
  assert.equal(d.status, 200);
  const f1 = await u.ask('', { attachmentId: d.body.id });
  await u.ask('А сроки?', { attachmentId: d.body.id, conversationId: f1.body.conversation.id });
  assert.equal(await used(ctx, 'file'), 2);

  const long = await u.upload('file', 'l.pdf', pdf(25, 'This is a long enough line of text for the parser test'));
  assert.match(long.body.notice, /20 из 25/);
  const scan = await u.upload('file', 's.pdf', pdf(2, ''));
  assert.equal((await ctx.db.one('SELECT data FROM attachments WHERE id=$1', [scan.body.id])).data.images.length, 2);
  assert.equal((await u.upload('file', 'bad.pdf', Buffer.from('%PDF-1.4 garbage'))).status, 422);
  assert.equal((await u.upload('file', 'x.exe', Buffer.from('MZ\x90\x00\x03'))).status, 422);
  assert.equal((await u.upload('photo', 'x.jpg', Buffer.from([0xff, 0xd8, 0xff, 0, 1, 2]))).status, 422);
  assert.equal((await u.upload('file', 'big.txt', Buffer.alloc(1.5 * 1048576, 'a'))).status, 413);
  ctx.clock.add(2 * HOUR);
  assert.equal((await u.ask('x', { attachmentId: scan.body.id })).status, 410);
});

test('голос и поиск', async (t) => {
  const ctx = await setup(); t.after(ctx.stop);
  const u = await ctx.login();
  const voice = (b) => u.req('POST', '/api/voice', b, { 'content-type': 'audio/wav', 'x-request-id': rid() });
  assert.equal((await voice(wav(2))).status, 200);
  assert.equal(await used(ctx, 'voice'), 1);
  assert.equal(await used(ctx), 0);
  assert.equal((await voice(wav(31.5))).status, 413);
  assert.equal((await voice(Buffer.alloc(100))).status, 415);
  ctx.demoState.failAll = true;
  assert.equal((await voice(wav(2))).status, 503);
  assert.equal((await u.ask('курс', { search: true })).status, 503);
  assert.equal(await used(ctx, 'voice'), 1);
  assert.equal(await used(ctx, 'search'), 0);
  ctx.demoState.failAll = false;
  const r = await u.ask('курс', { search: true });
  assert.equal(r.body.conversation.messages[1].sources[0].url, 'https://www.gosuslugi.ru/');
  assert.equal(await used(ctx, 'search'), 1);
  assert.equal(await used(ctx), 1);
  assert.equal((await u.ask('курс', { search: true })).body.counter, 'search');
});

test('проверка «я не робот»', async (t) => {
  const ctx = await setup({ CAPTCHA_ENABLED: 'true', CAPTCHA_FREE_BURST: '1' }); t.after(ctx.stop);
  const u = await ctx.login();
  await u.ask();
  const r = await u.ask();
  assert.equal(r.status, 428);
  const [, a, b] = r.body.captcha.question.match(/(\d+) \+ (\d+)/);
  assert.equal((await u.ask('x', { captchaToken: `${r.body.captcha.challenge}:0` })).status, 428);
  assert.equal((await u.ask('x', { captchaToken: `${r.body.captcha.challenge}:${+a + +b}` })).status, 200);
});

test('оплата: отказ, успех, продление, переход, возврат', async (t) => {
  const ctx = await setup({ SESSION_DAYS: '365' }); t.after(ctx.stop);
  const u = await ctx.login();
  assert.equal((await u.checkout('light', { acceptOffer: false })).status, 400);
  assert.equal((await u.checkout('free')).status, 400);
  await u.pay('light', {}, false);
  assert.equal((await u.me()).usage.plan, 'free');

  // Потерянное уведомление: статус подтягивается при возврате.
  const c = await u.checkout('light');
  await ctx.providers.gateway.settle(`demo-${c.body.id}`, true);
  assert.equal((await u.req('GET', `/api/payments/${c.body.id}`)).body.status, 'succeeded');
  let me = await u.me();
  assert.equal(me.usage.plan, 'light');
  assert.equal(me.billing.autoRenew, null);
  assert.equal(new Date(me.billing.subscriptions[0].endsAt) - ctx.clock.t, 30 * DAY);

  ctx.clock.add(10 * DAY);
  const up = await u.pay('pro');
  me = await u.me();
  assert.equal(me.usage.plan, 'pro');
  assert.equal(me.billing.subscriptions[1].plan, 'light');
  assert.equal((await u.checkout('light')).status, 409);
  const rf = await ctx.providers.gateway.refund(`demo-${up}`);
  await ctx.billing.webhook({ event: 'refund.succeeded', object: { id: rf.id } });
  assert.equal((await u.me()).usage.plan, 'light');

  const v = await ctx.login('v');
  const lost = await v.checkout('light');
  await ctx.providers.gateway.settle(`demo-${lost.body.id}`, true);
  ctx.clock.add(120e3);
  await ctx.jobs.tick();
  assert.equal((await v.me()).usage.plan, 'light');
  ctx.clock.add(28 * DAY);
  assert.equal((await ctx.flow('reminders')).sent, 1);
  assert.equal((await ctx.flow('reminders')).sent, 0);
  await v.pay('light');
  assert.equal((await v.me()).billing.subscriptions.length, 2);
});

test('автопродление: согласие, напоминание, списание, отмена, сбой', async (t) => {
  const ctx = await setup({ SESSION_DAYS: '365' }); t.after(ctx.stop);
  const u = await ctx.login();
  const id = await u.pay('light', { autoRenew: true });
  const consent = await ctx.db.one(`SELECT * FROM consents WHERE kind='auto_renew'`);
  assert.equal(consent.details.paymentId, id);
  assert.equal(consent.details.amountKop, 50000);
  assert.ok(consent.version && consent.details.text);

  ctx.clock.add(29 * DAY);
  await ctx.flow('reminders');
  ctx.clock.add(23 * HOUR);
  await ctx.billing.renewDue(); await ctx.billing.renewDue();
  assert.equal((await ctx.db.all(`SELECT 1 FROM payments WHERE kind='renewal' AND status='succeeded'`)).length, 1);
  ctx.clock.add(2 * HOUR);
  assert.ok((await u.me()).billing.autoRenew);

  await u.req('POST', '/api/subscription/cancel');
  assert.equal((await u.me()).billing.autoRenew, null);
  assert.equal((await u.me()).usage.plan, 'light');
  ctx.clock.add(29 * DAY + 23 * HOUR);
  await ctx.flow('reminders');
  await ctx.billing.renewDue();
  assert.equal((await ctx.db.all(`SELECT 1 FROM payments WHERE kind='renewal'`)).length, 1);

  const v = await ctx.login('v');
  await v.pay('light', { autoRenew: true });
  const orig = ctx.providers.gateway.create;
  ctx.providers.gateway.create = async (a) => ({ ...(await orig(a)), status: 'canceled', paid: false });
  ctx.clock.add(29 * DAY);
  await ctx.flow('reminders');
  ctx.clock.add(23 * HOUR);
  await ctx.billing.renewDue();
  const me = await v.me();
  assert.equal(me.billing.autoRenew, null);
  assert.match(me.notifications[0].text, /Не удалось/);
  ctx.clock.add(DAY);
  assert.equal((await ctx.flow('report')).sent, true);
});
