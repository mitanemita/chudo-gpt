import sharp from 'sharp';
import { runIsolated } from './parser/runner.js';
import { buildSearchQuery, ProviderError } from './providers.js';
import { SCENARIOS } from './scenarios.js';
import { AppError, DAY, HOUR, cleanText, fmtDate, isUuid, maskPii, token } from './util.js';

const PROMPT_RESERVE = 450; // токены под инструкцию, которую добавляет n8n
const IMAGE_TOKENS = 1024;

const PARSE_ERRORS = {
  bad_type: { photo: 'Подойдёт фотография в формате JPG, PNG или WEBP.', file: 'Подойдёт файл PDF, DOCX или TXT.' },
  corrupt: 'Не удалось открыть файл. Возможно, он повреждён.',
  encrypted: 'Файл защищён паролем. Снимите пароль и попробуйте снова.',
  empty: 'В файле не нашлось текста.',
  too_complex: 'Файл слишком сложный для обработки. Попробуйте загрузить его часть.',
  busy: 'Сейчас обрабатывается много файлов. Попробуйте через минуту.',
  unavailable: 'Обработка файлов временно недоступна.',
};

const unavailable = () => new AppError(503, 'model_unavailable', 'Помощник сейчас не отвечает. Вопрос не списан. Попробуйте ещё раз через минуту.');
const stripTags = (s) => s.replace(/<(\/?\s*(?:document|search_results))/gi, '‹$1');

export function wavSeconds(buf) {
  if (buf.length < 44 || buf.toString('latin1', 0, 4) !== 'RIFF' || buf.toString('latin1', 8, 16) !== 'WAVEfmt ' || buf.toString('latin1', 36, 40) !== 'data') return null;
  const fmt = buf.readUInt16LE(20), ch = buf.readUInt16LE(22), rate = buf.readUInt32LE(24), bits = buf.readUInt16LE(34);
  if (fmt !== 1 || ch !== 1 || bits !== 16 || rate < 8000 || rate > 48000) return null;
  return (buf.length - 44) / (rate * 2);
}

export function createChat({ db, cfg, limits, providers, now, log, onSpend }) {
  const tickets = new Map();
  const failures = new Map();
  const { tariffs } = cfg;

  // ---- шлюз к моделям для n8n ----
  async function callModel(which, { ticket, system }) {
    const job = tickets.get(ticket);
    const llm = providers.llm[which];
    if (!job || !llm || job.tried.has(which) || job.done) return { ok: false };
    job.tried.add(which);
    if (typeof system !== 'string' || !system || system.length > 4000) return { ok: false };
    if (job.images.length && !llm.supportsImages) return { ok: false };
    let user = job.question;
    if (job.document) user += `\n\n<document>\n${job.document}\n</document>`;
    if (job.sources) user += `\n\n<search_results>\n${job.sources.map((s, i) => `[${i + 1}] ${s.title} (${s.url})\n${s.snippet}`).join('\n\n')}\n</search_results>`;
    const content = job.images.length
      ? [{ type: 'text', text: user }, ...job.images.map((b) => ({ type: 'image_url', image_url: { url: `data:image/jpeg;base64,${b}` } }))]
      : user;
    const msgs = [{ role: 'system', content: system }, ...job.history, { role: 'user', content }];
    try {
      const r = await llm.chat({ messages: msgs, maxTokens: job.maxTokens, scenario: job.scenario });
      job.done = true;
      job.answer = r.text;
      await spend({ plan: job.plan, kind: job.kind, provider: which, model: llm.model, tokensIn: r.tokensIn, tokensOut: r.tokensOut, reasoning: r.reasoning, cost: llm.cost(r.tokensIn, r.tokensOut) });
      return { ok: true, provider: which };
    } catch (e) {
      log(`model ${which} failed`, e.status || e.name);
      return { ok: false };
    }
  }

  async function spend(s) {
    await limits.recordSpend(s);
    await onSpend?.().catch(() => {});
  }

  async function askWorkflow(data) {
    const ticket = token(18);
    const job = { ...data, tried: new Set(), done: false };
    tickets.set(ticket, job);
    try {
      const res = await fetch(`${cfg.n8nUrl}/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Internal-Secret': cfg.internalSecret },
        body: JSON.stringify({ scenario: job.scenario, hasSearch: !!job.sources, ticket, appName: cfg.appName, today: `${fmtDate(now())} ${now().getUTCFullYear()}`, hasFallback: !!providers.llm.fallback }),
        signal: AbortSignal.timeout(cfg.llm.primary.timeoutMs * 2 + 15000),
      });
      const out = await res.json();
      const answer = cleanText(job.answer).slice(0, 20000);
      if (!res.ok || !out?.ok || !answer) throw unavailable();
      return answer;
    } catch (e) {
      if (!(e instanceof AppError)) log('n8n failed', e.name);
      throw unavailable();
    } finally {
      tickets.delete(ticket);
    }
  }

  // ---- проверка «я не робот» ----
  function captchaCheck(user, captchaToken, ip) {
    return async (t, ent, at) => {
      if (!cfg.captcha || ent.planId !== 'free') return;
      if (user.captcha_passed_at && at - user.captcha_passed_at < DAY) return;
      const burst = (await t.one('SELECT count(*)::int AS n FROM requests WHERE user_id=$1 AND created_at>$2', [user.id, new Date(at - 120e3)])).n;
      let suspicious = burst >= cfg.captcha.burst;
      if (!suspicious && user.signup_ip_hash && at - user.created_at < DAY) {
        const { n } = await t.one('SELECT count(*)::int AS n FROM users WHERE signup_ip_hash=$1 AND created_at>$2 AND created_at<=$3', [user.signup_ip_hash, new Date(at - DAY), user.created_at]);
        suspicious = n > cfg.captcha.accountsPerIp;
      }
      if (!suspicious) return;
      if (captchaToken && (await providers.captcha.verify(captchaToken, ip))) {
        await t.query('UPDATE users SET captcha_passed_at=$2 WHERE id=$1', [user.id, at]);
        return;
      }
      throw new AppError(428, 'captcha', 'Пожалуйста, подтвердите, что вы не робот.', { captcha: { kind: providers.captcha.kind, ...(providers.captcha.challenge?.() || { sitekey: cfg.captcha.clientKey }) } });
    };
  }

  // ---- история ----
  async function ownConversation(user, id) {
    const c = isUuid(id) ? await db.one('SELECT * FROM conversations WHERE id=$1 AND user_id=$2', [id, user.id]) : null;
    if (!c) throw new AppError(404, 'not_found', 'Разговор не найден.');
    return c;
  }
  const view = (m) => ({ id: String(m.id), role: m.role, content: m.content, ...m.meta, imageUrl: m.has_image ? `/api/messages/${m.id}/image` : undefined });

  async function getConversation(user, id) {
    const c = await ownConversation(user, id);
    const msgs = await db.all('SELECT id, role, content, meta, image IS NOT NULL AS has_image FROM messages WHERE conversation_id=$1 ORDER BY id', [c.id]);
    const att = await db.one('SELECT id, kind, name, data FROM attachments WHERE conversation_id=$1 AND expires_at>$2 ORDER BY expires_at DESC LIMIT 1', [c.id, now()]);
    return { id: c.id, title: c.title, scenario: c.scenario, messages: msgs.map(view), attachment: att ? attView(att) : null };
  }

  async function save(user, res, conv, scenario, question, qMeta, answer, aMeta, { image = null, attachmentId = null } = {}) {
    return db.tx(async (t) => {
      const at = now();
      let id = conv?.id;
      if (id) {
        const r = await t.query('UPDATE conversations SET updated_at=$2 WHERE id=$1', [id, at]);
        if (!r.rowCount) id = null;
      }
      if (!id) id = (await t.one('INSERT INTO conversations (user_id,title,scenario,created_at,updated_at) VALUES ($1,$2,$3,$4,$4) RETURNING id', [user.id, question.replace(/\s+/g, ' ').slice(0, 80), scenario, at])).id;
      await t.query(`INSERT INTO messages (conversation_id,role,content,meta,created_at) VALUES ($1,'user',$2,$3,$4)`, [id, question, qMeta, at]);
      await t.query(`INSERT INTO messages (conversation_id,role,content,meta,image,created_at) VALUES ($1,'assistant',$2,$3,$4,$5)`, [id, answer, aMeta, image, at]);
      if (attachmentId) await t.query('UPDATE attachments SET conversation_id=$2 WHERE id=$1', [attachmentId, id]);
      await limits.commit(t, res, id);
      return id;
    });
  }

  async function withReservation(user, requestId, counters, opts, fn) {
    if (typeof requestId !== 'string' || !/^[\w-]{8,64}$/.test(requestId)) throw new AppError(400, 'bad_request', 'Обновите страницу и попробуйте снова.');
    // Неудачные попытки не списываются, поэтому ограничиваем их число.
    const fails = (failures.get(user.id) || []).filter((t) => now() - t < HOUR);
    if (fails.length >= 15) throw new AppError(429, 'too_many_failures', 'Слишком много неудачных попыток. Попробуйте через час.');
    const res = await limits.reserve(user, requestId, counters, opts);
    if (res.duplicate) {
      if (!res.duplicate.conversation_id) throw new AppError(409, 'duplicate', 'Этот запрос уже выполнен.');
      return { conversation: await getConversation(user, res.duplicate.conversation_id), usage: await limits.summary(user) };
    }
    try {
      return await fn(res);
    } catch (e) {
      await limits.release(res);
      if (failures.size > 10000) failures.clear();
      failures.set(user.id, [...fails, now().getTime()]);
      throw e;
    }
  }

  // ---- вопрос ----
  async function ask(user, body, ip) {
    const conv = body.conversationId ? await ownConversation(user, body.conversationId) : null;
    const simpler = body.mode === 'simpler';
    if (simpler && !conv) throw new AppError(400, 'bad_request', 'Сначала задайте вопрос.');
    let att = null;
    if (body.attachmentId && !simpler) {
      att = isUuid(body.attachmentId) ? await db.one('SELECT * FROM attachments WHERE id=$1 AND user_id=$2 AND expires_at>$3', [body.attachmentId, user.id, now()]) : null;
      if (!att) throw new AppError(410, 'attachment_expired', 'Время хранения вложения истекло. Добавьте его ещё раз.');
    }
    const search = body.search === true && !simpler;
    if (search && att) throw new AppError(400, 'bad_request', 'Поиск в интернете нельзя совместить с вложением.');
    let scenario = conv?.scenario || 'general';
    if (!conv && SCENARIOS.some((s) => s.id === body.scenario && s.needs !== 'image')) scenario = body.scenario;
    if (att && scenario === 'general') scenario = att.kind === 'photo' ? 'photo' : 'document';

    let question = simpler ? 'Объясните, пожалуйста, проще.' : cleanText(body.text);
    if (!question && att) question = att.kind === 'photo' ? 'Что на этом фото?' : 'Объясните этот документ.';
    if (!question) throw new AppError(400, 'empty', 'Напишите вопрос.');
    const query = search ? buildSearchQuery(question) : '';
    if (search && query.length < 2) throw new AppError(400, 'empty', 'Напишите, что найти в интернете.');

    const kind = att ? att.kind : 'question';
    const check = captchaCheck(user, body.captchaToken, ip);
    return withReservation(user, body.requestId, search ? ['question', 'search'] : [kind], {
      check: async (t, ent, at) => {
        if (question.length > ent.plan.maxInputChars) throw new AppError(400, 'too_long', `Вопрос слишком длинный. Сократите его до ${ent.plan.maxInputChars} знаков.`);
        await check(t, ent, at);
      },
    }, async (res) => {
      const { ent } = res;
      const [inCap, outCap] = ent.plan.tokens[kind];
      const images = (att?.data.images || []).slice(0, Math.max(1, Math.floor((inCap - PROMPT_RESERVE - 500) / IMAGE_TOKENS)));
      const cpt = tariffs.charsPerToken;
      let room = Math.floor((inCap - PROMPT_RESERVE - images.length * IMAGE_TOKENS) * cpt);
      const q = maskPii(question).slice(0, Math.max(500, Math.floor(room * (att ? 0.3 : 0.8))));
      room -= q.length;
      const document = att?.data.text ? stripTags(maskPii(att.data.text)).slice(0, Math.max(0, Math.floor(room * 0.9))) : undefined;
      room -= document?.length || 0;

      const history = [];
      if (conv) {
        const prev = await db.all('SELECT role, content FROM messages WHERE conversation_id=$1 ORDER BY id DESC LIMIT 10', [conv.id]);
        for (const m of prev) {
          if (room < 100) break;
          const content = maskPii(m.content).slice(0, room);
          room -= content.length;
          history.unshift({ role: m.role, content });
        }
        while (history[0]?.role === 'assistant' && history.length > 1) history.shift();
        if (history[0]?.role === 'assistant') history.unshift({ role: 'user', content: '(начало разговора)' });
      }

      let sources;
      if (search) {
        try { sources = await providers.search.search(query); } catch (e) {
          log('search failed', e.status);
          throw new AppError(503, 'search_unavailable', 'Поиск сейчас недоступен. Ничего не списано. Попробуйте позже или задайте вопрос без поиска.');
        }
        await spend({ plan: ent.planId, kind: 'search', provider: 'search', model: providers.search.model, cost: cfg.search.price });
        if (!sources.length) throw new AppError(404, 'nothing_found', 'В интернете ничего не нашлось. Ничего не списано. Попробуйте спросить другими словами.');
        const per = Math.floor((tariffs.searchExtraInputTokens * cpt) / sources.length);
        sources = sources.map((s) => ({ url: s.url, title: stripTags(s.title), snippet: stripTags(s.snippet).slice(0, Math.max(0, per - s.title.length - s.url.length)) }));
      }

      const mode = simpler ? 'simpler' : scenario;
      const answer = await askWorkflow({ images, maxTokens: outCap, plan: ent.planId, kind, scenario: mode, question: q, history, document, sources });
      const id = await save(user, res, conv, scenario, question, att ? { attachment: { kind: att.kind, name: att.name } } : {}, answer,
        sources ? { sources: sources.map(({ title, url }) => ({ title, url })) } : {}, { attachmentId: att?.id });
      return { conversation: await getConversation(user, id), usage: await limits.summary(user) };
    });
  }

  // ---- вложения ----
  function attView(a) {
    const d = a.data;
    let notice = '';
    if (d.truncated) {
      if (d.percent) notice = `Файл длинный. Я прочитаю только начало — примерно ${d.percent}% текста${d.pages > d.readPages ? ` первых ${d.readPages} страниц` : ''}.`;
      else notice = `Файл длинный. Я прочитаю первые ${d.readPages} из ${d.pages} страниц.`;
    }
    return { id: a.id, kind: a.kind, name: a.name, notice };
  }

  let parsing = 0;
  async function parse(buf, opts) {
    if (cfg.files.parserUrl) {
      try {
        const r = await fetch(`${cfg.files.parserUrl}/parse`, { method: 'POST', body: buf, headers: { 'x-parse-opts': Buffer.from(JSON.stringify(opts)).toString('base64') }, signal: AbortSignal.timeout(opts.timeoutMs + 5000) });
        return await r.json();
      } catch { return { ok: false, code: 'unavailable' }; }
    }
    if (parsing >= 2) return { ok: false, code: 'busy' };
    parsing++;
    try { return await runIsolated(buf, opts); } finally { parsing--; }
  }

  async function precheckUpload(user, kind) {
    if (!['photo', 'file'].includes(kind)) throw new AppError(400, 'bad_request', 'Неизвестный тип вложения.');
    const at = now();
    const ent = await limits.entitlement(db, user.id, at);
    limits.assertEnabled(ent, kind);
    const s = await limits.state(db, user, ent, kind, at);
    if (s.blocked) throw new AppError(429, 'limit', s.text, { counter: kind, window: s.blocked });
    return ent;
  }

  async function upload(user, ent, kind, filename, buf) {
    const name = cleanText(String(filename || '')).replace(/[\\/]/g, '_').slice(-100) || (kind === 'photo' ? 'Фото' : 'Файл');
    const cap = ent.plan.tokens[kind][0];
    const r = await parse(buf, {
      kind, name, maxSide: cfg.files.photoMaxSide, maxTextPages: cfg.files.maxTextPages,
      maxScanPages: Math.max(1, Math.min(cfg.files.maxScanPages, Math.floor((cap - PROMPT_RESERVE - 500) / IMAGE_TOKENS))),
      maxChars: Math.floor((cap - PROMPT_RESERVE) * tariffs.charsPerToken * 0.8), timeoutMs: cfg.files.timeoutMs,
    });
    if (!r.ok) {
      const m = PARSE_ERRORS[r.code] || PARSE_ERRORS.corrupt;
      throw new AppError(['busy', 'unavailable'].includes(r.code) ? 503 : 422, `file_${r.code}`, typeof m === 'string' ? m : m[kind]);
    }
    const { ok, ...data } = r;
    await db.query('DELETE FROM attachments WHERE user_id=$1 AND conversation_id IS NULL', [user.id]);
    const a = await db.one('INSERT INTO attachments (user_id,kind,name,data,expires_at) VALUES ($1,$2,$3,$4,$5) RETURNING *', [user.id, kind, name, data, new Date(now().getTime() + cfg.files.ttlMinutes * 60e3)]);
    return attView(a);
  }

  // ---- голос ----
  async function transcribe(user, buf, requestId, captchaToken, ip) {
    if (!cfg.voice) throw new AppError(403, 'not_in_plan', 'Голосовой ввод сейчас недоступен.');
    const sec = Buffer.isBuffer(buf) ? wavSeconds(buf) : null;
    if (sec === null) throw new AppError(415, 'bad_audio', 'Не удалось прочитать запись. Попробуйте ещё раз.');
    if (sec < 0.3) throw new AppError(400, 'too_short', 'Запись слишком короткая. Попробуйте ещё раз.');
    if (sec > cfg.voice.maxSeconds + 1) throw new AppError(413, 'too_long', `Запись длиннее ${cfg.voice.maxSeconds} секунд.`);
    return withReservation(user, requestId, ['voice'], { check: captchaCheck(user, captchaToken, ip) }, async (res) => {
      let text;
      try { text = await providers.asr.transcribe(buf); } catch (e) {
        log('asr failed', e.status);
        throw new AppError(503, 'voice_unavailable', 'Не получилось распознать речь. Попытка не списана. Попробуйте ещё раз или напишите вопрос.');
      }
      await spend({ plan: res.ent.planId, kind: 'voice', provider: 'asr', model: providers.asr.model, cost: (sec / 60) * cfg.voice.pricePerMin });
      text = cleanText(text);
      if (!text) throw new AppError(422, 'no_speech', 'Я не расслышал. Попробуйте сказать ещё раз.');
      await limits.commit(db, res);
      return { text, usage: await limits.summary(user) };
    });
  }

  // ---- картинки ----
  async function draw(user, body) {
    const prompt = cleanText(body.prompt);
    const conv = body.conversationId ? await ownConversation(user, body.conversationId) : null;
    return withReservation(user, body.requestId, ['image'], {
      check: async () => {
        if (prompt.length < 3) throw new AppError(400, 'empty', 'Опишите, что нарисовать.');
        if (prompt.length > cfg.image.maxPrompt) throw new AppError(400, 'too_long', `Описание слишком длинное. Сократите его до ${cfg.image.maxPrompt} знаков.`);
      },
    }, async (res) => {
      let img;
      try {
        const raw = await providers.image.generate(maskPii(prompt).slice(0, cfg.image.maxPrompt));
        await spend({ plan: res.ent.planId, kind: 'image', provider: 'image', model: providers.image.model, cost: cfg.image.price });
        img = await sharp(raw, { limitInputPixels: 40e6 }).jpeg({ quality: 88 }).toBuffer();
      } catch (e) {
        log('image failed', e instanceof ProviderError ? e.status : 'decode');
        throw new AppError(503, 'image_unavailable', 'Не получилось нарисовать картинку. Попытка не списана. Попробуйте изменить описание или повторить позже.');
      }
      const id = await save(user, res, conv, 'postcard', prompt, {}, 'Вот ваша картинка.', { generated: true }, { image: img });
      return { conversation: await getConversation(user, id), usage: await limits.summary(user) };
    });
  }

  return { ask, upload, precheckUpload, transcribe, draw, getConversation, ownConversation, callModel };
}
