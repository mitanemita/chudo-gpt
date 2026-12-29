import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { loadConfig, loadPlans } from '../src/config.js';
import { ENV_SPEC } from '../src/env-spec.js';
import { maskPii, mskDayStart } from '../src/util.js';
import { buildSearchQuery, parseSearchXml } from '../src/providers.js';
import { WORKFLOWS } from '../n8n/build.js';
import { REAL_ENV, DB } from './helpers.js';

test('боевая конфигурация собирается из основных ключей', () => {
  const c = loadConfig(REAL_ENV);
  assert.equal(c.llm.primary.baseUrl, 'https://gpt.mwsapis.ru/projects/proj/openai/v1');
  assert.equal(c.llm.primary.reasoningEffort, 'none');
  assert.equal(c.llm.fallback.model, 'gpt://b1gtest/deepseek-v4.1-flash');
  assert.equal(c.image.model, 'art://b1gtest/aliceai-image-art-3.0');
  assert.equal(c.demo, false);
});

test('демо-режим нельзя включить в production', () => {
  const d = { DEMO_MODE: 'true', DATABASE_URL: DB };
  assert.throws(() => loadConfig(d), /DEMO_MODE/);
  assert.throws(() => loadConfig({ ...d, APP_ENV: 'production' }), /DEMO_MODE/);
  assert.throws(() => loadConfig({ ...d, APP_ENV: 'development', PUBLIC_URL: 'https://example.ru' }), /localhost/);
  assert.throws(() => loadConfig({ ...d, APP_ENV: 'development', YOOKASSA_SECRET_KEY: 'x' }), /ключами/);
  assert.equal(loadConfig({ ...d, APP_ENV: 'development' }).demo, true);
});

test('запрещённые поставщики и модели отклоняются', () => {
  const bad = (o) => assert.throws(() => loadConfig({ ...REAL_ENV, ...o }));
  bad({ LLM_BASE_URL: 'https://openrouter.ai/api/v1', ALLOWED_PROVIDER_HOSTS: 'openrouter.ai,gpt.mwsapis.ru,ai.api.cloud.yandex.net,searchapi.api.cloud.yandex.net' });
  bad({ LLM_BASE_URL: 'https://api.openai.com/v1' });
  bad({ LLM_BASE_URL: 'https://unknown.example/v1' });
  bad({ LLM_MODEL: 'openai/gpt-5' });
  bad({ LLM_MODEL: 'claude-x' });
  bad({ ALLOWED_MODELS: 'other' });
  bad({ PUBLIC_URL: 'http://example.ru' });
  bad({ APP_SECRET: 'short' });
});

test('лимиты по умолчанию и переопределение', () => {
  const p = loadPlans('config/plans.json').plans;
  assert.deepEqual(p.free.limits.question, [3, 5, 150]);
  assert.deepEqual(p.light.limits.question, [10, 20, 200]);
  assert.deepEqual(p.pro.limits.question, [35, 80, 1200]);
  assert.deepEqual(p.pro.limits.photo, [10, 20, 200]);
  assert.deepEqual(p.pro.limits.file, [3, 5, 50]);
  const o = loadPlans('config/plans.json', 'free.question=4/6/none,light.search=off', 'light=600').plans;
  assert.deepEqual(o.free.limits.question, [4, 6, null]);
  assert.equal(o.light.limits.search, null);
  assert.equal(o.light.priceRub, 600);
  assert.throws(() => loadPlans('config/plans.json', 'free.image=1/1/1'));
  assert.throws(() => loadPlans('config/plans.json', 'free.question=x'));
});

test('маскировка личных данных и поисковый запрос', () => {
  const m = maskPii('Карта 4276 3800 1234 5678, тел +7 (916) 123-45-67, сумма 1500 руб в 2026');
  assert.ok(!/4276|916/.test(m));
  assert.match(m, /1500 руб в 2026/);
  const q = buildSearchQuery('погода ivan@mail.ru 89161234567 ' + 'слово '.repeat(100));
  assert.ok(!q.includes('@') && !q.includes('8916'));
  assert.ok(q.length <= 400 && q.split(' ').length <= 40);
});

test('полночь по Москве', () => {
  assert.equal(mskDayStart(new Date('2026-12-10T21:30:00Z')).toISOString(), '2026-12-10T21:00:00.000Z');
});

test('разбор XML поиска сохраняет порядок и отбрасывает опасные ссылки', () => {
  const xml = '<r><doc id="1"><url>https://b.ru/?a=1&amp;b=2</url><title>Б <hlword>два</hlword></title><passages><passage>текст</passage></passages></doc><doc><url>javascript:alert(1)</url></doc><doc><url>https://a.ru/</url><title>А</title></doc></r>';
  const r = parseSearchXml(xml);
  assert.deepEqual(r.map((x) => x.url), ['https://b.ru/?a=1&b=2', 'https://a.ru/']);
  assert.equal(r[0].title, 'Б два');
  assert.deepEqual(parseSearchXml('<error code="15">none</error>'), []);
});

test('каждая переменная описана в README и .env.example', () => {
  const readme = fs.readFileSync('README.md', 'utf8');
  const ex = fs.readFileSync('.env.example', 'utf8');
  for (const k of Object.keys(ENV_SPEC)) {
    assert.ok(readme.includes(`\`${k}\``), `README: ${k}`);
    assert.ok(new RegExp(`^#? ?${k}=`, 'm').test(ex), `.env.example: ${k}`);
  }
});

test('сценарии n8n собраны из исходников и не хранят историю', () => {
  for (const [k, w] of Object.entries(WORKFLOWS)) {
    assert.deepEqual(JSON.parse(fs.readFileSync(`n8n/workflows/${k}.json`, 'utf8')), w);
    assert.equal(w.settings.saveDataSuccessExecution, 'none');
  }
});

test('название бренда задано в одном месте', () => {
  const files = ['src', 'src/parser', 'public', 'legal', 'n8n/src', 'config'].flatMap((d) => fs.readdirSync(d).filter((f) => fs.statSync(`${d}/${f}`).isFile()).map((f) => `${d}/${f}`));
  assert.deepEqual(files.filter((f) => fs.readFileSync(f, 'utf8').includes(ENV_SPEC.APP_NAME.def)), ['src/env-spec.js']);
});
