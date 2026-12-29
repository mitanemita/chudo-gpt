import { maskPii } from './util.js';

export class ProviderError extends Error {
  constructor(provider, status) {
    super(`${provider} failed: ${status}`);
    this.provider = provider;
    this.status = status;
  }
}

async function call(name, url, opts, timeoutMs) {
  let res;
  try {
    // redirect: 'error' не даёт увести ключ и данные на другой хост.
    res = await fetch(url, { ...opts, redirect: 'error', signal: AbortSignal.timeout(timeoutMs) });
  } catch (e) {
    throw new ProviderError(name, e.name === 'TimeoutError' ? 'timeout' : 'network');
  }
  if (!res.ok) {
    await res.body?.cancel().catch(() => {});
    throw new ProviderError(name, res.status);
  }
  try { return await res.json(); } catch { throw new ProviderError(name, 'bad_json'); }
}

const auth = (p) => ({ Authorization: `${p.authScheme} ${p.apiKey}` });
const jsonPost = (headers, body) => ({ method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });

export function hasImages(messages) {
  return messages.some((m) => Array.isArray(m.content) && m.content.some((c) => c.type === 'image_url'));
}

/** OpenAI-совместимый адаптер чата. */
export function createLlm(name, p) {
  return {
    name, model: p.model, supportsImages: p.supportsImages,
    cost: (i, o) => (i * p.priceIn + o * p.priceOut) / 1e6,
    async chat({ messages, maxTokens }) {
      const body = { model: p.model, messages, [p.maxTokensParam]: maxTokens, stream: false };
      if (p.reasoningEffort) body.reasoning_effort = p.reasoningEffort;
      const data = await call(name, `${p.baseUrl}/chat/completions`, jsonPost({ ...p.headers, ...auth(p) }, body), p.timeoutMs);
      let text = data?.choices?.[0]?.message?.content;
      if (Array.isArray(text)) text = text.filter((c) => c.type === 'text').map((c) => c.text).join('');
      if (typeof text !== 'string') throw new ProviderError(name, 'empty');
      text = text.replace(/<think>[\s\S]*?<\/think>/g, '').trim();
      if (!text) throw new ProviderError(name, 'empty');
      const u = data.usage || {};
      return {
        text,
        tokensIn: Number(u.prompt_tokens) || 0,
        tokensOut: Number(u.completion_tokens) || 0,
        reasoning: Number(u.completion_tokens_details?.reasoning_tokens) || 0,
      };
    },
  };
}

export function createAsr(p) {
  return {
    model: p.model,
    async transcribe(wav) {
      const form = new FormData();
      form.append('file', new Blob([wav], { type: 'audio/wav' }), 'voice.wav');
      form.append('model', p.model);
      form.append('language', 'ru');
      form.append('response_format', 'json');
      const data = await call('asr', `${p.baseUrl}/audio/transcriptions`, { method: 'POST', headers: auth(p), body: form }, 45000);
      if (typeof data?.text !== 'string') throw new ProviderError('asr', 'bad_response');
      return data.text.trim();
    },
  };
}

export function createImageGen(p) {
  return {
    model: p.model,
    async generate(prompt) {
      // Без автоматических повторов: каждая генерация платная.
      const data = await call('image', `${p.baseUrl}/images/generations`, jsonPost({ 'x-data-logging-enabled': 'false', ...auth(p) }, { model: p.model, prompt, size: p.size }), p.timeoutMs);
      const b64 = data?.data?.[0]?.b64_json;
      if (typeof b64 !== 'string' || !b64) throw new ProviderError('image', 'empty');
      return Buffer.from(b64, 'base64');
    },
  };
}

export function buildSearchQuery(text) {
  const cleaned = maskPii(text.slice(0, 2000), { email: true }).replace(/\[(номер карты|телефон) скрыт\]/g, ' ');
  return cleaned.split(/\s+/).filter(Boolean).slice(0, 40).join(' ').slice(0, 400).trim();
}

const ENT = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
function xmlText(s) {
  return s
    .replace(/<[^<>]*>/g, '')
    .replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (m, e) => {
      if (e[0] !== '#') return ENT[e] ?? m;
      const cp = e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
    })
    .replace(/\s+/g, ' ')
    .trim();
}
const tag = (s, t) => s.match(new RegExp(`<${t}(?:\\s[^>]*)?>([\\s\\S]*?)</${t}>`))?.[1] ?? '';

export function safeUrl(u) {
  try {
    const x = new URL(u);
    return ['http:', 'https:'].includes(x.protocol) ? x.href : null;
  } catch { return null; }
}

/** Разбор XML без исполнения DTD и внешних сущностей. Порядок результатов сохраняется. */
export function parseSearchXml(xml) {
  const err = xml.match(/<error[^>]*code="(\d+)"/);
  if (err) {
    if (err[1] === '15') return [];
    throw new ProviderError('search', `xml_${err[1]}`);
  }
  const out = [];
  for (const m of xml.matchAll(/<doc(?:\s[^>]*)?>([\s\S]*?)<\/doc>/g)) {
    const d = m[1];
    const url = safeUrl(xmlText(tag(d, 'url')));
    if (!url) continue;
    const passages = [...d.matchAll(/<passage>([\s\S]*?)<\/passage>/g)].map((x) => xmlText(x[1]));
    out.push({
      url,
      title: xmlText(tag(d, 'title')).slice(0, 200) || new URL(url).hostname,
      snippet: (passages.join(' ') || xmlText(tag(d, 'headline'))).slice(0, 600),
    });
  }
  return out;
}

export function createSearch(p) {
  let next = 0;
  let waiting = 0;
  return {
    model: 'yandex-search-v2',
    async search(query) {
      if (waiting > 20) throw new ProviderError('search', 'queue_full');
      const start = Math.max(Date.now(), next);
      next = start + p.minIntervalMs;
      waiting++;
      if (start > Date.now()) await new Promise((r) => setTimeout(r, start - Date.now()));
      waiting--;
      const data = await call('search', p.url, jsonPost({ Authorization: `Api-Key ${p.apiKey}` }, {
        query: { searchType: 'SEARCH_TYPE_RU', queryText: query, familyMode: 'FAMILY_MODE_STRICT' },
        groupSpec: { groupMode: 'GROUP_MODE_DEEP', groupsOnPage: String(p.results), docsInGroup: '1' },
        region: '225',
        folderId: p.folderId,
        responseFormat: 'FORMAT_XML',
      }), 15000);
      if (typeof data?.rawData !== 'string') throw new ProviderError('search', 'bad_response');
      return parseSearchXml(Buffer.from(data.rawData, 'base64').toString('utf8')).slice(0, p.results);
    },
  };
}

export function createVk(v) {
  const post = (path, params) => call('vkid', `${v.baseUrl}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(params).toString(),
  }, 15000);
  return {
    authorizeUrl({ state, challenge, provider }) {
      const q = new URLSearchParams({ response_type: 'code', client_id: v.clientId, redirect_uri: v.redirectUri, state, code_challenge: challenge, code_challenge_method: 'S256' });
      if (provider && provider !== 'vkid') q.set('provider', provider);
      return `${v.baseUrl}/authorize?${q}`;
    },
    async exchange({ code, verifier, deviceId, state }) {
      const params = { grant_type: 'authorization_code', code, code_verifier: verifier, client_id: v.clientId, device_id: deviceId, redirect_uri: v.redirectUri, state };
      if (v.serviceToken) params.service_token = v.serviceToken;
      const t = await post('/oauth2/auth', params);
      if (!t?.access_token || (t.state && t.state !== state)) throw new ProviderError('vkid', 'bad_token');
      const info = await post('/oauth2/user_info', { client_id: v.clientId, access_token: t.access_token });
      const id = info?.user?.user_id;
      if (!id || (t.user_id && String(t.user_id) !== String(id))) throw new ProviderError('vkid', 'bad_user');
      // Токен VK дальше не нужен.
      post('/oauth2/logout', { client_id: v.clientId, access_token: t.access_token }).catch(() => {});
      return { id: String(id), name: String(info.user.first_name || '').slice(0, 60) };
    },
  };
}

export const money = (kop) => ({ value: (kop / 100).toFixed(2), currency: 'RUB' });
export const toKop = (a) => (a && a.currency === 'RUB' && /^\d+(\.\d{1,2})?$/.test(String(a.value)) ? Math.round(Number(a.value) * 100) : NaN);

export function paymentBody(p, { id, amountKop, description, returnUrl, saveMethod, methodId, email }) {
  const body = { amount: money(amountKop), capture: true, description, metadata: { payment_id: id } };
  if (methodId) body.payment_method_id = methodId;
  else {
    body.confirmation = { type: 'redirect', return_url: returnUrl };
    if (saveMethod) body.save_payment_method = true;
  }
  if (p.receipts && email) {
    body.receipt = {
      customer: { email },
      items: [{ description, quantity: '1.00', amount: money(amountKop), vat_code: p.vatCode, payment_mode: 'full_payment', payment_subject: 'service' }],
    };
  }
  return body;
}

export function createYooKassa(p) {
  const headers = { Authorization: `Basic ${Buffer.from(`${p.shopId}:${p.secretKey}`).toString('base64')}` };
  return {
    create: (args) => call('yookassa', `${p.apiUrl}/payments`, jsonPost({ ...headers, 'Idempotence-Key': args.id }, paymentBody(p, args)), 20000),
    get: (id) => call('yookassa', `${p.apiUrl}/payments/${encodeURIComponent(id)}`, { headers }, 15000),
    getRefund: (id) => call('yookassa', `${p.apiUrl}/refunds/${encodeURIComponent(id)}`, { headers }, 15000),
  };
}

export function createCaptcha(c) {
  return {
    kind: 'smartcaptcha',
    async verify(tok, ip) {
      if (typeof tok !== 'string' || !tok || tok.length > 4000) return false;
      try {
        const r = await call('captcha', 'https://smartcaptcha.yandexcloud.net/validate', {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({ secret: c.serverKey, token: tok, ip }).toString(),
        }, 8000);
        return r?.status === 'ok';
      } catch (e) {
        // По рекомендации Yandex недоступность сервиса не блокирует пользователей.
        return e.status === 'timeout' || e.status === 'network' || e.status >= 500;
      }
    },
  };
}
