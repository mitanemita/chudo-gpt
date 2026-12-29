import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { ENV_SPEC } from './env-spec.js';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const COUNTERS = ['question', 'voice', 'search', 'photo', 'file', 'image'];
export const PLAN_IDS = ['free', 'light', 'pro'];

// Поставщики, которые не обслуживают Россию, и агрегаторы закрытых моделей.
const BLOCKED_HOSTS = ['openrouter.ai', 'openai.com', 'openai.azure.com', 'anthropic.com', 'googleapis.com', 'x.ai', 'perplexity.ai', 'groq.com', 'together.xyz', 'together.ai'];
const BLOCKED_MODELS = /(^|[/:._-])(gpt-(?!oss)[0-9o]|chatgpt|claude|gemini|grok)/i;
const LOCAL_HOSTS = ['localhost', '127.0.0.1', '[::1]'];

function fail(msg) { throw new Error(`Ошибка настройки: ${msg}`); }

export function loadPlans(file, limitsOverride = '', pricesOverride = '') {
  const cfg = JSON.parse(fs.readFileSync(path.resolve(ROOT, file), 'utf8'));
  const list = (s) => s.split(',').map((x) => x.trim()).filter(Boolean);
  for (const item of list(limitsOverride)) {
    const m = item.match(/^(\w+)\.(\w+)=(.+)$/);
    if (!m || !cfg.plans[m[1]] || !COUNTERS.includes(m[2])) fail(`LIMITS_OVERRIDE: не понял «${item}»`);
    cfg.plans[m[1]].limits[m[2]] = m[3] === 'off' ? null : m[3].split('/').map((v) => (v === 'none' ? null : Number(v)));
  }
  for (const item of list(pricesOverride)) {
    const [id, v] = item.split('=');
    if (!cfg.plans[id] || id === 'free') fail(`PRICES_OVERRIDE: не понял «${item}»`);
    cfg.plans[id].priceRub = Number(v);
  }
  for (const k of ['periodDays', 'windowHours', 'charsPerToken']) if (!(cfg[k] > 0)) fail(`plans.${k}`);
  for (const id of PLAN_IDS) {
    const p = cfg.plans[id];
    if (!p) fail(`нет тарифа ${id}`);
    if (id !== 'free' && !(p.priceRub >= 1)) fail(`цена тарифа ${id}`);
    if (!(p.maxInputChars > 0)) fail(`${id}.maxInputChars`);
    for (const c of COUNTERS) {
      const l = p.limits[c] ?? null;
      p.limits[c] = l;
      if (l === null) continue;
      if (!Array.isArray(l) || l.length !== 3 || l.some((v) => v !== null && !(Number.isInteger(v) && v >= 0))) fail(`лимит ${id}.${c}`);
      if (c === 'image' && id !== 'pro') fail('создание картинок разрешено только на тарифе pro');
    }
    for (const c of ['question', 'photo', 'file']) {
      if (!p.limits[c]) continue;
      const t = p.tokens[c];
      if (!Array.isArray(t) || !(t[0] >= 800) || !(t[1] > 0)) fail(`токены ${id}.${c}`);
    }
    if (!p.limits.question) fail(`${id}: нужны лимиты вопросов`);
  }
  return cfg;
}

export function loadConfig(env = process.env) {
  const get = (name) => {
    if (!ENV_SPEC[name]) throw new Error(`Неизвестная переменная ${name}`);
    const v = env[name];
    return v === undefined || v === '' ? ENV_SPEC[name].def : String(v).trim();
  };
  const bool = (n) => {
    const v = get(n).toLowerCase();
    if (['true', '1', 'yes'].includes(v)) return true;
    if (['false', '0', 'no'].includes(v)) return false;
    return fail(`${n} должно быть true или false`);
  };
  const num = (n, min = 0) => {
    const v = Number(get(n));
    if (!Number.isFinite(v) || v < min) fail(`${n} должно быть числом не меньше ${min}`);
    return v;
  };
  const list = (n) => get(n).split(',').map((s) => s.trim()).filter(Boolean);
  const need = (n) => get(n) || fail(`не задана переменная ${n}`);
  const json = (n) => {
    if (!get(n)) return {};
    try { return JSON.parse(get(n)); } catch { return fail(`${n}: неверный JSON`); }
  };
  const url = (n, v = get(n)) => {
    let u;
    try { u = new URL(v); } catch { return fail(`${n}: неверный адрес`); }
    if (!['http:', 'https:'].includes(u.protocol)) fail(`${n}: нужен http(s)`);
    return v.replace(/\/+$/, '');
  };

  const appEnv = get('APP_ENV');
  if (!['production', 'development', 'test'].includes(appEnv)) fail('APP_ENV');
  const prod = appEnv === 'production';
  const demo = bool('DEMO_MODE');

  if (demo && prod) fail('DEMO_MODE нельзя включить в production');
  const publicUrl = url('PUBLIC_URL', demo ? get('PUBLIC_URL') || `http://localhost:${get('PORT')}` : need('PUBLIC_URL'));
  const pub = new URL(publicUrl);
  if (prod && pub.protocol !== 'https:') fail('PUBLIC_URL в production должен начинаться с https://');
  if (demo) {
    if (!LOCAL_HOSTS.includes(pub.hostname)) fail('DEMO_MODE разрешён только для localhost');
    for (const n of ['YOOKASSA_SHOP_ID', 'YOOKASSA_SECRET_KEY', 'VKID_CLIENT_ID', 'VKID_SERVICE_TOKEN']) {
      if (get(n)) fail(`DEMO_MODE нельзя совмещать с настоящими ключами (${n})`);
    }
  }

  const secret = (n) => {
    const v = get(n);
    if (!v && demo) return crypto.randomBytes(32).toString('hex');
    if (v.length < 32) fail(`${n} должен быть не короче 32 символов`);
    if (prod && /change|example|demo/i.test(v)) fail(`${n}: замените пример на случайный секрет`);
    return v;
  };
  const req = (n, demoValue = '') => (demo ? get(n) || demoValue : need(n));

  const allowedHosts = list('ALLOWED_PROVIDER_HOSTS').map((h) => h.toLowerCase());
  const allowedModels = list('ALLOWED_MODELS');

  const checkHost = (n, v) => {
    const clean = url(n, v);
    const u = new URL(clean);
    const host = u.hostname.toLowerCase();
    if (BLOCKED_HOSTS.some((b) => host === b || host.endsWith(`.${b}`))) fail(`${n}: поставщик ${host} запрещён`);
    if (!allowedHosts.includes(host)) fail(`${n}: хоста ${host} нет в ALLOWED_PROVIDER_HOSTS`);
    if (prod && u.protocol !== 'https:') fail(`${n}: нужен https`);
    return clean;
  };
  const checkModel = (n, m) => {
    if (!m) fail(`не задана переменная ${n}`);
    if (BLOCKED_MODELS.test(m)) fail(`${n}: модель ${m} запрещена`);
    if (allowedModels.length && !allowedModels.includes(m)) fail(`${n}: модели ${m} нет в ALLOWED_MODELS`);
    return m;
  };
  const external = (n) => {
    const v = url(n);
    if (prod && !v.startsWith('https://')) fail(`${n}: нужен https`);
    return v;
  };

  const mwsProject = get('MWS_PROJECT');
  const mwsBase = mwsProject ? `https://gpt.mwsapis.ru/projects/${encodeURIComponent(mwsProject)}/openai/v1` : '';
  const mwsKey = get('MWS_API_KEY');
  const ycKey = get('YC_API_KEY');
  const ycFolder = get('YC_FOLDER_ID');

  // В демо-режиме каждый поставщик подменяется заглушкой, если для него не задан настоящий ключ.
  const provider = (prefix, defaults) => {
    const key = get(`${prefix}_API_KEY`) || defaults.key;
    if (demo && !key) return { mock: true, model: `demo-${prefix.toLowerCase()}` };
    if (!key) fail(`не задан ключ ${prefix}_API_KEY`);
    const base = get(`${prefix}_BASE_URL`) || defaults.base;
    if (!base) fail(`не задан ${prefix}_BASE_URL или MWS_PROJECT`);
    return {
      mock: false,
      baseUrl: checkHost(`${prefix}_BASE_URL`, base),
      apiKey: key,
      authScheme: get(`${prefix}_AUTH_SCHEME`),
      model: checkModel(`${prefix}_MODEL`, get(`${prefix}_MODEL`) || defaults.model),
    };
  };
  const llm = (prefix, defaults) => {
    const p = provider(prefix, defaults);
    const param = get(`${prefix}_MAX_TOKENS_PARAM`);
    if (!['max_tokens', 'max_completion_tokens'].includes(param)) fail(`${prefix}_MAX_TOKENS_PARAM`);
    const effort = get(`${prefix}_REASONING_EFFORT`);
    return {
      ...p,
      reasoningEffort: effort === 'omit' ? null : effort,
      maxTokensParam: param,
      supportsImages: p.mock ? true : bool(`${prefix}_SUPPORTS_IMAGES`),
      headers: json(`${prefix}_EXTRA_HEADERS`),
      priceIn: num(`${prefix}_PRICE_IN_RUB`),
      priceOut: num(`${prefix}_PRICE_OUT_RUB`),
      timeoutMs: num('LLM_TIMEOUT_MS', 100),
    };
  };

  const primary = llm('LLM', { key: mwsKey, base: mwsBase, model: get('MWS_CHAT_DEPLOYMENT') });
  const fallback = bool('LLM_FALLBACK_ENABLED')
    ? llm('LLM_FALLBACK', { key: ycKey, model: ycFolder && `gpt://${ycFolder}/deepseek-v4.1-flash` })
    : null;

  const voice = bool('VOICE_ENABLED')
    ? { ...provider('ASR', { key: mwsKey, base: mwsBase, model: get('MWS_ASR_DEPLOYMENT') }), pricePerMin: num('ASR_PRICE_PER_MIN_RUB'), maxSeconds: num('VOICE_MAX_SECONDS', 1) }
    : null;

  let search = null;
  if (bool('SEARCH_ENABLED')) {
    const key = get('SEARCH_API_KEY') || ycKey;
    const folder = get('SEARCH_FOLDER_ID') || ycFolder;
    const common = { results: num('SEARCH_RESULTS', 1), price: num('SEARCH_PRICE_RUB'), minIntervalMs: num('SEARCH_MIN_INTERVAL_MS') };
    if (demo && !key) search = { mock: true, ...common, minIntervalMs: 0 };
    else {
      if (!key || !folder) fail('для поиска нужны SEARCH_API_KEY и SEARCH_FOLDER_ID (или YC_API_KEY и YC_FOLDER_ID)');
      search = { mock: false, url: checkHost('SEARCH_URL', get('SEARCH_URL')), apiKey: key, folderId: folder, ...common };
    }
  }

  const image = bool('IMAGE_ENABLED')
    ? {
        ...provider('IMAGE', { key: ycKey, model: ycFolder && `art://${ycFolder}/aliceai-image-art-3.0` }),
        size: get('IMAGE_SIZE'), price: num('IMAGE_PRICE_RUB'), maxPrompt: num('IMAGE_MAX_PROMPT_CHARS', 10), timeoutMs: num('IMAGE_TIMEOUT_MS', 100),
      }
    : null;

  const parserUrl = get('PARSER_URL');
  if (prod && !parserUrl) fail('не задана переменная PARSER_URL');

  const vkProviders = list('VKID_PROVIDERS');
  if (!vkProviders.length || vkProviders.some((p) => !['vkid', 'ok_ru', 'mail_ru'].includes(p))) fail('VKID_PROVIDERS');

  const captcha = bool('CAPTCHA_ENABLED')
    ? { clientKey: req('SMARTCAPTCHA_CLIENT_KEY'), serverKey: req('SMARTCAPTCHA_SERVER_KEY'), accountsPerIp: num('CAPTCHA_ACCOUNTS_PER_IP', 1), burst: num('CAPTCHA_FREE_BURST', 1) }
    : null;

  const supportUrl = get('SUPPORT_URL') ? url('SUPPORT_URL') : '';
  const smtpHost = get('SMTP_HOST');

  return {
    appEnv, prod, demo,
    appName: get('APP_NAME'),
    publicUrl, origin: pub.origin, secureCookies: pub.protocol === 'https:',
    host: get('HOST'), port: num('PORT'),
    internalHost: get('INTERNAL_HOST'), internalPort: num('INTERNAL_PORT'),
    trustProxy: bool('TRUST_PROXY'),
    appSecret: secret('APP_SECRET'), internalSecret: secret('INTERNAL_SECRET'),
    sessionDays: num('SESSION_DAYS', 1),
    retentionDays: num('HISTORY_RETENTION_DAYS', 1),
    termsVersion: get('TERMS_VERSION'),
    legalDir: path.resolve(ROOT, get('LEGAL_DIR')),
    modelDisclosure: get('MODEL_DISCLOSURE'),
    support: { email: req('SUPPORT_EMAIL', 'help@example.ru'), phone: get('SUPPORT_PHONE'), url: supportUrl, hours: get('SUPPORT_HOURS') },
    seller: { name: req('SELLER_NAME', 'ИП Демо Демонстрационный'), inn: req('SELLER_INN', '000000000000'), ogrn: req('SELLER_OGRN', '000000000000000'), address: get('SELLER_ADDRESS') },
    databaseUrl: need('DATABASE_URL'), dbPoolSize: num('DB_POOL_SIZE', 2),
    tariffs: loadPlans(get('PLANS_FILE'), get('LIMITS_OVERRIDE'), get('PRICES_OVERRIDE')),
    budget: { daily: num('DAILY_BUDGET_RUB'), alertPercent: num('BUDGET_ALERT_PERCENT'), freeReserve: num('FREE_BUDGET_RESERVE_RUB'), freePerSubscriber: num('FREE_BUDGET_PER_SUBSCRIBER_RUB') },
    llm: { primary, fallback },
    voice, search, image,
    files: {
      parserUrl: parserUrl ? url('PARSER_URL') : '',
      photoMaxBytes: num('PHOTO_MAX_MB', 0.1) * 1048576,
      photoMaxSide: num('PHOTO_MAX_SIDE', 256),
      fileMaxBytes: num('FILE_MAX_MB', 0.1) * 1048576,
      maxTextPages: num('FILE_MAX_TEXT_PAGES', 1),
      maxScanPages: num('FILE_MAX_SCAN_PAGES', 1),
      ttlMinutes: num('ATTACHMENT_TTL_MINUTES', 1),
      timeoutMs: num('PARSER_TIMEOUT_MS', 1000),
    },
    vk: { clientId: req('VKID_CLIENT_ID'), serviceToken: get('VKID_SERVICE_TOKEN'), baseUrl: external('VKID_BASE_URL'), providers: vkProviders, redirectUri: `${publicUrl}/auth/vk/callback` },
    pay: {
      shopId: req('YOOKASSA_SHOP_ID'), secretKey: req('YOOKASSA_SECRET_KEY'), apiUrl: external('YOOKASSA_API_URL'),
      receipts: bool('YOOKASSA_RECEIPTS'), vatCode: num('YOOKASSA_VAT_CODE', 1), allowTest: !prod || bool('YOOKASSA_ALLOW_TEST'),
      autoRenew: bool('AUTO_RENEW_ENABLED'), renewHoursBefore: num('AUTO_RENEW_HOURS_BEFORE'), reminderDays: num('REMINDER_DAYS_BEFORE', 1), renewReminderHours: num('RENEW_REMINDER_HOURS', 1),
    },
    jobsIntervalMs: num('JOBS_INTERVAL_MS', 1000),
    rateLimit: num('RATE_LIMIT_PER_MINUTE', 1),
    captcha,
    n8nUrl: url('N8N_WEBHOOK_URL'),
    smtp: smtpHost ? { host: smtpHost, port: num('SMTP_PORT', 1), secure: bool('SMTP_SECURE'), user: get('SMTP_USER'), password: get('SMTP_PASSWORD'), from: get('SMTP_FROM') || get('SMTP_USER') } : null,
    reportEmail: get('REPORT_EMAIL'),
  };
}
