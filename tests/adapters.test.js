import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { loadConfig } from '../src/config.js';
import * as P from '../src/providers.js';
import { REAL_ENV, setup, wav } from './helpers.js';

async function mock(handler) {
  const calls = [];
  const s = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const raw = Buffer.concat(chunks).toString();
    const call = { url: req.url, method: req.method, headers: req.headers, raw };
    try { call.json = JSON.parse(raw); } catch {}
    calls.push(call);
    const [code, body] = handler(call);
    res.writeHead(code, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(body));
  });
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  return { calls, url: `http://127.0.0.1:${s.address().port}`, close: () => { s.closeAllConnections(); s.close(); } };
}
const realEnv = (u) => ({
  ...REAL_ENV, APP_ENV: 'test', DEMO_MODE: 'false', PUBLIC_URL: 'http://localhost:3000', PARSER_URL: '', CAPTCHA_ENABLED: 'false',
  ALLOWED_PROVIDER_HOSTS: '127.0.0.1', LLM_BASE_URL: `${u}/mws`, LLM_FALLBACK_BASE_URL: `${u}/yc`, ASR_BASE_URL: `${u}/mws`,
  IMAGE_BASE_URL: `${u}/yc`, SEARCH_URL: `${u}/search`, SEARCH_MIN_INTERVAL_MS: '0', VKID_BASE_URL: u, YOOKASSA_API_URL: `${u}/v3`,
});

test('адаптеры моделей, речи, поиска и картинок', async (t) => {
  const xml = Buffer.from('<doc><url>https://x.ru/</url><title>X</title></doc>').toString('base64');
  const m = await mock((c) => {
    if (c.url.endsWith('/chat/completions')) return [200, { choices: [{ message: { content: '<think>hm</think>Ответ' } }], usage: { prompt_tokens: 1000, completion_tokens: 500 } }];
    if (c.url.endsWith('/audio/transcriptions')) return [200, { text: ' привет ' }];
    if (c.url === '/search') return [200, { rawData: xml }];
    return [200, { data: [{ b64_json: Buffer.from('img').toString('base64') }] }];
  });
  t.after(m.close);
  const c = loadConfig(realEnv(m.url));
  const llm = P.createLlm('primary', c.llm.primary);
  const r = await llm.chat({ messages: [{ role: 'user', content: 'hi' }], maxTokens: 600 });
  assert.equal(r.text, 'Ответ');
  assert.equal(m.calls[0].headers.authorization, 'Bearer mws-key');
  assert.equal(m.calls[0].json.reasoning_effort, 'none');
  assert.equal(m.calls[0].json.max_completion_tokens, 600);
  assert.ok(Math.abs(llm.cost(1500, 500) - 0.394) < 0.001);
  await P.createLlm('fallback', c.llm.fallback).chat({ messages: [], maxTokens: 10 });
  assert.equal(m.calls[1].headers['x-data-logging-enabled'], 'false');
  assert.equal(m.calls[1].headers.authorization, 'Api-Key yc-key');
  assert.equal(await P.createAsr(c.voice).transcribe(wav(1)), 'привет');
  assert.match(m.calls[2].raw, /asr-dep/);
  assert.equal((await P.createSearch(c.search).search('q'))[0].url, 'https://x.ru/');
  assert.equal(m.calls[3].json.folderId, 'b1gtest');
  assert.equal((await P.createImageGen(c.image).generate('кот')).toString(), 'img');
  assert.equal(m.calls[4].json.model, 'art://b1gtest/aliceai-image-art-3.0');
});

test('полный путь с настоящими адаптерами: VK ID, резерв модели, ЮKassa', async (t) => {
  const pays = {};
  const m = await mock((c) => {
    if (c.url === '/oauth2/auth') return [200, { access_token: 'at', user_id: 77, state: new URLSearchParams(c.raw).get('state') }];
    if (c.url === '/oauth2/user_info') return [200, { user: { user_id: '77', first_name: 'Анна' } }];
    if (c.url === '/oauth2/logout') return [200, {}];
    if (c.url.startsWith('/mws')) return [503, {}];
    if (c.url.startsWith('/yc')) return [200, { choices: [{ message: { content: 'Из резерва' } }], usage: { prompt_tokens: 100, completion_tokens: 50 } }];
    if (c.url === '/v3/payments') {
      pays.p1 = { id: 'p1', status: 'pending', paid: false, amount: c.json.amount, metadata: c.json.metadata, confirmation: { confirmation_url: 'https://yoomoney.ru/pay' } };
      return [200, pays.p1];
    }
    if (c.url === '/v3/payments/p1') return [200, pays.p1];
    return [404, {}];
  });
  t.after(m.close);
  const ctx = await setup(realEnv(m.url));
  t.after(ctx.stop);
  const inj = (o) => ctx.app.inject(o);

  assert.equal((await inj({ method: 'POST', url: '/api/demo/plan', payload: { plan: 'pro' } })).statusCode, 404);
  const start = await inj({ method: 'POST', url: '/api/auth/start', payload: { acceptTerms: true, acceptData: true, provider: 'ok_ru' } });
  const u = new URL(start.json().url);
  assert.equal(u.searchParams.get('provider'), 'ok_ru');
  assert.equal(u.searchParams.get('code_challenge_method'), 'S256');
  const state = u.searchParams.get('state');
  const cb = `/auth/vk/callback?payload=${encodeURIComponent(JSON.stringify({ code: 'c', state, device_id: 'd' }))}`;
  assert.equal((await inj({ url: cb })).headers.location, '/?login=failed');
  const done = await inj({ url: cb, headers: { cookie: `oauth=${state}` } });
  assert.equal(done.headers.location, '/');
  assert.match(m.calls.find((c) => c.url === '/oauth2/auth').raw, /service_token=svc/);
  const cookie = `sid=${done.cookies.find((c) => c.name === 'sid').value}`;
  assert.equal((await inj({ url: cb, headers: { cookie: `oauth=${state}` } })).headers.location, '/?login=failed');

  const a = await inj({ method: 'POST', url: '/api/chat', headers: { cookie }, payload: { text: 'Мой телефон 89161234567', requestId: 'req-12345678' } });
  assert.equal(a.json().conversation.messages[1].content, 'Из резерва');
  const sent = m.calls.find((c) => c.url.startsWith('/yc')).raw;
  assert.ok(!sent.includes('89161234567') && !sent.includes('Анна'));
  const sp = await ctx.db.one('SELECT * FROM spend');
  assert.equal(sp.provider, 'fallback');
  assert.equal(Number(sp.cost_rub), 0.055);

  const p = await inj({ method: 'POST', url: '/api/payments', headers: { cookie }, payload: { plan: 'light', acceptOffer: true, email: 'a@b.ru', requestId: 'pay-12345678' } });
  assert.equal(p.json().url, 'https://yoomoney.ru/pay');
  const created = m.calls.find((c) => c.url === '/v3/payments');
  assert.equal(created.headers['idempotence-key'], p.json().id);
  assert.equal(created.json.save_payment_method, undefined);
  assert.equal(created.json.receipt.customer.email, 'a@b.ru');

  // Поддельное уведомление не включает подписку.
  const hook = { method: 'POST', url: '/api/payments/webhook', payload: { event: 'payment.succeeded', object: { id: 'p1', status: 'succeeded', paid: true } } };
  assert.equal((await inj(hook)).statusCode, 200);
  assert.equal((await ctx.db.all('SELECT 1 FROM subscriptions')).length, 0);
  Object.assign(pays.p1, { status: 'succeeded', paid: true, amount: { value: '1.00', currency: 'RUB' } });
  await inj(hook);
  assert.equal((await ctx.db.all('SELECT 1 FROM subscriptions')).length, 0);
  pays.p1.amount = { value: '500.00', currency: 'RUB' };
  await inj(hook); await inj(hook);
  assert.equal((await ctx.db.all('SELECT 1 FROM subscriptions')).length, 1);

  const pub = (await inj({ url: '/api/config' })).body;
  for (const s of ['mws-key', 'yc-key', 'svc', '"sk"']) assert.ok(!pub.includes(s));
});

test('тело платежа ЮKassa', () => {
  const b = P.paymentBody({ receipts: false }, { id: '1', amountKop: 50000, description: 'd', returnUrl: 'u', saveMethod: true });
  assert.equal(b.save_payment_method, true);
  const r = P.paymentBody({ receipts: false }, { id: '1', amountKop: 50000, description: 'd', methodId: 'pm' });
  assert.equal(r.payment_method_id, 'pm');
  assert.equal(r.confirmation, undefined);
});
