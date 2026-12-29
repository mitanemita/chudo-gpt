'use strict';
(() => {
  const main = document.getElementById('main');
  const nav = document.getElementById('nav');
  const S = { cfg: null, me: { user: null }, conv: null, scenario: null, text: '', att: null, search: false, draw: false, busy: false, flash: null, checkout: null, rec: null, uploadOk: false };

  // ---------- помощники ----------
  function h(tag, attrs, ...kids) {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v === null || v === undefined || v === false) continue;
      if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
      else if (k === 'class') el.className = v;
      else if (k === 'checked' || k === 'value' || k === 'disabled') el[k] = v;
      else el.setAttribute(k, v === true ? '' : v);
    }
    for (const c of kids.flat(Infinity)) if (c !== null && c !== undefined && c !== false) el.append(c);
    return el;
  }
  const btn = (label, onclick, cls = '', extra = {}) => h('button', { type: 'button', class: `btn ${cls}`, onclick, ...extra }, label);
  const link = (label, href, cls = '') => h('a', { href, class: `btn ${cls}` }, label);
  const doc = (slug, label) => h('a', { href: `/legal/${slug}`, target: '_blank', rel: 'noopener' }, label);
  const rid = () => Array.from(crypto.getRandomValues(new Uint8Array(12)), (b) => b.toString(16).padStart(2, '0')).join('');
  const date = (d) => new Date(d).toLocaleDateString('ru-RU', { day: 'numeric', month: 'long', timeZone: 'Europe/Moscow' });
  const num = (n) => n.toLocaleString('ru-RU');

  async function api(path, { method = 'GET', json, body, headers = {} } = {}) {
    let res;
    try {
      res = await fetch(path, { method, credentials: 'same-origin', headers: json ? { 'Content-Type': 'application/json', ...headers } : headers, body: json ? JSON.stringify(json) : body });
    } catch {
      throw Object.assign(new Error('Нет связи с интернетом. Проверьте подключение и попробуйте ещё раз.'), { code: 'network' });
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      if (res.status === 401 && S.me.user) { S.me = { user: null }; reset(); render(); }
      throw Object.assign(new Error(data.message || 'Что-то пошло не так. Попробуйте ещё раз.'), { code: data.error, data });
    }
    return data;
  }
  const refresh = async () => { S.me = await api('/api/me'); };
  const flash = (text, kind = '', extra) => { S.flash = text ? { text, kind, extra } : null; };
  const flashEl = () => S.flash && h('div', { class: `notice ${S.flash.kind}`, role: S.flash.kind === 'error' ? 'alert' : 'status', id: 'flash' }, h('p', {}, S.flash.text), S.flash.extra);

  function reset() { stopRec(true); Object.assign(S, { conv: null, scenario: null, text: '', att: null, search: false, draw: false, retry: null }); }

  // ---------- окна ----------
  function modal(build) {
    return new Promise((resolve) => {
      const root = document.getElementById('modal');
      const prev = document.activeElement;
      const done = (v) => { root.replaceChildren(); document.removeEventListener('keydown', esc); prev?.focus?.(); resolve(v); };
      const esc = (e) => { if (e.key === 'Escape') done(null); };
      document.addEventListener('keydown', esc);
      const d = h('div', { class: 'dialog', role: 'dialog', 'aria-modal': 'true' }, build(done));
      root.replaceChildren(h('div', { class: 'overlay' }, d));
      (d.querySelector('input, button') || d).focus();
    });
  }
  const confirmBox = (title, text, yes, cls = 'danger') => modal((done) => [
    h('h2', {}, title), h('p', {}, text),
    h('div', { class: 'row full' }, btn(yes, () => done(true), cls), btn('Отмена', () => done(false))),
  ]);

  function captchaBox(c) {
    return modal((done) => {
      if (c.kind === 'demo') {
        const inp = h('input', { type: 'text', id: 'cap', inputmode: 'numeric', autocomplete: 'off' });
        const ok = () => done(`${c.challenge}:${inp.value}`);
        inp.addEventListener('keydown', (e) => e.key === 'Enter' && ok());
        return [h('h2', {}, 'Небольшая проверка'), h('label', { class: 'field', for: 'cap' }, c.question), inp, h('p'), h('div', { class: 'row' }, btn('Подтвердить', ok, 'primary'), btn('Отмена', () => done(null)))];
      }
      const box = h('div', { id: 'capbox' });
      const mount = () => window.smartCaptcha.render('capbox', { sitekey: c.sitekey, hl: 'ru', callback: (t) => done(t) });
      if (window.smartCaptcha) setTimeout(mount);
      else {
        window.onCapLoad = mount;
        document.head.append(h('script', { src: 'https://smartcaptcha.yandexcloud.net/captcha.js?render=onload&onload=onCapLoad' }));
      }
      return [h('h2', {}, 'Подтвердите, что вы не робот'), box, h('p'), btn('Отмена', () => done(null))];
    });
  }
  async function withCaptcha(fn) {
    try { return await fn(undefined); } catch (e) {
      if (e.code !== 'captcha') throw e;
      const t = await captchaBox(e.data.captcha);
      if (!t) throw new Error('Проверка не пройдена. Вопрос не отправлен.');
      return fn(t);
    }
  }

  // ---------- маршруты ----------
  const route = () => (location.hash.replace(/^#\/?/, '') || 'chat').split('/');
  function go(r) { if (location.hash === `#/${r}`) render(); else location.hash = `#/${r}`; }
  window.addEventListener('hashchange', () => {
    if (!S.keepFlash) flash(null);
    S.keepFlash = false; S.checkout = null; stopRec(true);
    render(); window.scrollTo(0, 0);
  });

  function renderNav() {
    const [r] = route();
    const items = S.me.user ? [['', 'Вопрос'], ['history', 'История'], ['plans', 'Тариф'], ['profile', 'Профиль'], ['help', 'Помощь']] : [['', 'Главная'], ['plans', 'Тарифы'], ['help', 'Помощь']];
    nav.replaceChildren(...items.map(([id, t]) => h('a', { href: `#/${id}`, class: id === 'help' ? 'help' : null, 'aria-current': (id || 'chat') === r ? 'page' : null }, t)));
  }

  let renderSeq = 0;
  async function render() {
    const seq = ++renderSeq;
    renderNav();
    const [r] = route();
    let view;
    try {
      if (r === 'plans') view = plansView();
      else if (r === 'help') view = helpView();
      else if (!S.me.user) view = loginView();
      else if (r === 'history') view = await historyView();
      else if (r === 'profile') view = profileView();
      else view = chatView();
    } catch (e) { view = h('div', { class: 'notice error' }, e.message); }
    if (seq !== renderSeq) return;
    const notes = (S.me.notifications || []).map((n) => h('div', { class: 'notice' }, h('p', {}, n.text), btn('Понятно', async () => { await api('/api/notifications/read', { method: 'POST' }); S.me.notifications = []; render(); }, 'small')));
    main.replaceChildren(...notes, view);
  }

  // ---------- вход ----------
  function loginView() {
    const free = S.cfg.plans.find((p) => p.id === 'free');
    const perDay = free.limits.question[1];
    const c1 = h('input', { type: 'checkbox', id: 'c-terms', checked: !!S.c1, onchange: (e) => (S.c1 = e.target.checked) });
    const c2 = h('input', { type: 'checkbox', id: 'c-data', checked: !!S.c2, onchange: (e) => (S.c2 = e.target.checked) });
    const start = async (provider) => {
      if (!c1.checked || !c2.checked) { flash('Чтобы войти, отметьте обе галочки.', 'error'); return render(); }
      try {
        const r = await api('/api/auth/start', { method: 'POST', json: { provider, acceptTerms: true, acceptData: true } });
        if (S.cfg.demo) { flash(null); await refresh(); go(''); } else location.assign(r.url);
      } catch (e) { flash(e.message, 'error'); render(); }
    };
    const names = { vkid: 'Войти через ВКонтакте', ok_ru: 'Войти через Одноклассники', mail_ru: 'Войти через Mail' };
    return h('div', { class: 'hero' },
      h('section', {},
        h('h1', {}, 'Помощник, который отвечает простыми словами'),
        h('ul', { class: 'ticks' },
          h('li', {}, 'Напишет поздравление или вежливое письмо'),
          h('li', {}, 'Подскажет, что приготовить и как настроить телефон'),
          h('li', {}, 'Поможет распознать подозрительное сообщение'),
          free.limits.voice && h('li', {}, 'Вопрос можно задать голосом')),
        perDay && h('p', {}, h('strong', {}, `Бесплатно — до ${perDay} вопросов в день.`)),
        h('p', { class: 'muted small-text' }, 'Отвечает нейросеть, она может ошибаться.')),
      h('section', { class: 'card' },
        h('h2', {}, 'Вход'),
        flashEl(),
        h('label', { class: 'check' }, c1, h('span', {}, 'Принимаю ', doc('offer', 'условия оферты'), ' и ', doc('rules', 'правила'))),
        h('label', { class: 'check' }, c2, h('span', {}, 'Даю ', doc('consent', 'согласие на обработку персональных данных'))),
        h('div', { class: 'stack' }, S.cfg.demo
          ? btn('Войти в демо', () => start('vkid'), 'primary')
          : S.cfg.loginProviders.map((p, i) => btn(names[p], () => start(p), i ? '' : 'blue')))));
  }

  // ---------- чат ----------
  function inline(s) {
    return s.split(/(\*\*[^*]+\*\*)/g).map((p) => (p.startsWith('**') && p.endsWith('**') && p.length > 4 ? h('strong', {}, p.slice(2, -2)) : p));
  }
  function rich(text) {
    const out = [];
    let list = null, para = [];
    const flush = () => { if (para.length) out.push(h('p', {}, para.flatMap((l, i) => (i ? [h('br'), ...inline(l)] : inline(l))))); para = []; };
    for (const raw of text.split('\n')) {
      const line = raw.trim();
      const ol = line.match(/^\d{1,2}[.)]\s+(.*)/), ul = line.match(/^[-*•]\s+(.*)/);
      if (ol || ul) {
        flush();
        const t = ol ? 'ol' : 'ul';
        if (!list || list.localName !== t) { list = h(t); out.push(list); }
        list.append(h('li', {}, inline((ol || ul)[1])));
      } else if (!line) { flush(); list = null; } else {
        list = null;
        const hd = line.match(/^#{1,6}\s+(.*)/);
        if (hd) { flush(); out.push(h('p', {}, h('strong', {}, hd[1].replace(/\*\*/g, '')))); } else para.push(line);
      }
    }
    flush();
    return out;
  }

  async function copy(text, b) {
    try { await navigator.clipboard.writeText(text); } catch {
      const t = h('textarea', { class: 'sr' }); t.value = text; document.body.append(t); t.select(); document.execCommand('copy'); t.remove();
    }
    b.textContent = 'Скопировано';
    setTimeout(() => (b.textContent = 'Скопировать'), 2000);
  }

  function msgEl(m, last) {
    const safe = (u) => /^https?:\/\//i.test(u);
    return h('article', { class: `msg ${m.role}` },
      h('div', { class: 'who' }, m.role === 'user' ? 'Вы' : 'Помощник'),
      m.attachment && h('p', { class: 'small-text' }, `${m.attachment.kind === 'photo' ? 'Фото' : 'Файл'}: ${m.attachment.name}`),
      m.role === 'user' ? h('p', {}, m.content) : rich(m.content),
      m.imageUrl && [h('img', { src: m.imageUrl, alt: 'Картинка, созданная нейросетью' }), h('p', { class: 'small-text muted' }, 'Изображение создано нейросетью')],
      m.sources && h('div', { class: 'sources' }, h('strong', {}, 'Источники'), h('ol', {}, m.sources.filter((s) => safe(s.url)).map((s) => h('li', {}, h('a', { href: s.url, target: '_blank', rel: 'noopener noreferrer nofollow' }, s.title))))),
      m.role === 'assistant' && h('div', { class: 'row full' },
        m.imageUrl ? h('a', { class: 'btn small', href: `${m.imageUrl}?download=1`, download: 'kartinka.jpg' }, 'Сохранить картинку') : btn('Скопировать', (e) => copy(m.content, e.currentTarget), 'small'),
        last && !m.imageUrl && btn('Объяснить проще', () => send({ mode: 'simpler' }), 'small', { disabled: S.busy }),
        last && btn('Новый вопрос', () => { reset(); flash(null); render(); window.scrollTo(0, 0); }, 'small', { disabled: S.busy })));
  }

  function fail(e) {
    const upsell = ['limit', 'not_in_plan', 'free_budget'].includes(e.code) && S.me.usage?.plan !== 'pro';
    flash(e.message, 'error', upsell ? link('Посмотреть тарифы', '#/plans', 'small') : null);
  }

  async function send(opts = {}) {
    if (S.busy) return;
    const text = S.text.trim();
    if (!opts.mode && !text && !S.att) { flash(S.draw ? 'Опишите, что нарисовать.' : 'Напишите вопрос.', 'error'); return render(); }
    const payload = opts.mode ? { mode: opts.mode, conversationId: S.conv.id }
      : S.draw ? { prompt: text, conversationId: S.conv?.id }
      : { text, conversationId: S.conv?.id, scenario: S.scenario?.id, attachmentId: S.att?.id, search: S.search && !S.att };
    const path = S.draw && !opts.mode ? '/api/images' : '/api/chat';
    const key = path + JSON.stringify(payload);
    const requestId = S.retry?.key === key ? S.retry.id : rid();
    S.retry = { key, id: requestId };
    S.busy = true; S.pending = opts.mode ? 'Объясните, пожалуйста, проще.' : text; flash(null);
    await render();
    document.getElementById('waiting')?.scrollIntoView({ block: 'center' });
    try {
      const r = await withCaptcha((captchaToken) => api(path, { method: 'POST', json: { ...payload, requestId, captchaToken } }));
      S.retry = null;
      S.conv = r.conversation; S.me.usage = r.usage;
      if (!opts.mode) { S.text = ''; S.search = false; S.att = r.conversation.attachment; }
    } catch (e) {
      if (e.code !== 'network' && e.code !== 'in_progress') S.retry = null;
      if (e.code === 'attachment_expired') S.att = null;
      fail(e);
      if (e.code === 'limit') await refresh().catch(() => {});
    }
    S.busy = false;
    await render();
    const target = document.getElementById('flash') || [...document.querySelectorAll('.msg.assistant')].pop();
    target?.scrollIntoView({ block: 'start', behavior: 'instant' });
  }

  function pickScenario(s) {
    if (s.needs && !S.me.usage.counters[s.needs]) {
      const pro = S.cfg.plans.find((p) => p.id === 'pro');
      flash(`«${s.title}» доступно на тарифе «${pro.name}».`, '', link('Посмотреть тарифы', '#/plans', 'small primary'));
      render(); window.scrollTo(0, 0); return;
    }
    flash(null); S.scenario = s; S.draw = s.needs === 'image'; S.search = false;
    render().then(() => { if (s.needs === 'photo' || s.needs === 'file') choose(s.needs); else document.getElementById('q')?.focus(); });
  }

  async function choose(kind) {
    if (!S.uploadOk) {
      const ok = await confirmBox('Перед загрузкой', 'Не загружайте паспорта, банковские карты, фотографии других людей и документы с чужими личными данными.', 'Понятно, выбрать', 'primary');
      if (!ok) return;
      S.uploadOk = true;
    }
    const inp = h('input', { type: 'file', id: 'file-input', hidden: true, accept: kind === 'photo' ? 'image/jpeg,image/png,image/webp' : '.pdf,.docx,.txt,application/pdf,text/plain,application/vnd.openxmlformats-officedocument.wordprocessingml.document' });
    document.getElementById('file-input')?.remove();
    document.body.append(inp);
    inp.addEventListener('change', async () => {
      const f = inp.files[0]; inp.remove();
      if (!f) return;
      const max = kind === 'photo' ? S.cfg.photoMaxMb : S.cfg.fileMaxMb;
      if (f.size > max * 1048576) { flash(`Файл больше ${max} МБ. Выберите файл поменьше.`, 'error'); return render(); }
      S.busy = true; S.pending = null; S.busyText = 'Читаем файл…'; flash(null); render();
      try {
        const fd = new FormData(); fd.append('file', f);
        S.att = await api(`/api/attachments?kind=${kind}`, { method: 'POST', body: fd });
        S.search = false; S.draw = false;
      } catch (e) { fail(e); }
      S.busy = false; S.busyText = null; render();
    });
    inp.click();
  }

  // ---------- голос ----------
  function toWav(chunks, rate) {
    const total = chunks.reduce((n, c) => n + c.length, 0);
    const pcm = new Float32Array(total);
    let o = 0; for (const c of chunks) { pcm.set(c, o); o += c.length; }
    const ratio = rate / 16000, n = Math.min(Math.floor(total / ratio), S.cfg.voiceMaxSeconds * 16000);
    const v = new DataView(new ArrayBuffer(44 + n * 2));
    const str = (p, s) => [...s].forEach((ch, i) => v.setUint8(p + i, ch.charCodeAt(0)));
    str(0, 'RIFF'); v.setUint32(4, 36 + n * 2, true); str(8, 'WAVEfmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
    v.setUint32(24, 16000, true); v.setUint32(28, 32000, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true); str(36, 'data'); v.setUint32(40, n * 2, true);
    for (let i = 0; i < n; i++) {
      const a = Math.floor(i * ratio), b = Math.max(a + 1, Math.floor((i + 1) * ratio));
      let sum = 0; for (let j = a; j < b; j++) sum += pcm[j] || 0;
      v.setInt16(44 + i * 2, Math.max(-1, Math.min(1, sum / (b - a))) * 32767, true);
    }
    return new Blob([v], { type: 'audio/wav' });
  }

  async function startRec() {
    const AC = window.AudioContext || window.webkitAudioContext;
    const noMic = 'Не удалось включить микрофон. Разрешите доступ к микрофону в браузере или напишите вопрос текстом. Если сайт открыт внутри приложения, попробуйте открыть его в обычном браузере.';
    if (!navigator.mediaDevices?.getUserMedia || !AC) { flash(noMic, 'error'); return render(); }
    const ctx = new AC();
    let stream;
    try { stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true } }); } catch { ctx.close(); flash(noMic, 'error'); return render(); }
    await ctx.resume();
    const src = ctx.createMediaStreamSource(stream), proc = ctx.createScriptProcessor(4096, 1, 1), chunks = [];
    proc.onaudioprocess = (e) => chunks.push(new Float32Array(e.inputBuffer.getChannelData(0)));
    src.connect(proc); proc.connect(ctx.destination);
    const started = Date.now();
    const timer = setInterval(() => {
      const left = S.cfg.voiceMaxSeconds - Math.floor((Date.now() - started) / 1000);
      const el = document.getElementById('rec-left');
      if (el) el.textContent = `Говорите… осталось ${Math.max(0, left)} сек.`;
      if (left <= 0) stopRec();
    }, 250);
    S.rec = { ctx, stream, proc, chunks, timer };
    flash(null); render();
  }

  async function stopRec(cancel) {
    const r = S.rec;
    if (!r) return;
    S.rec = null; clearInterval(r.timer); r.proc.disconnect(); r.stream.getTracks().forEach((t) => t.stop());
    const rate = r.ctx.sampleRate; r.ctx.close();
    if (cancel) return;
    const wav = toWav(r.chunks, rate), id = rid();
    S.busy = true; S.pending = null; S.busyText = 'Распознаём речь…'; render();
    try {
      const res = await withCaptcha((t) => api('/api/voice', { method: 'POST', body: wav, headers: { 'Content-Type': 'audio/wav', 'X-Request-Id': id, ...(t ? { 'X-Captcha-Token': t } : {}) } }));
      S.text = S.text.trim() ? `${S.text.trim()} ${res.text}` : res.text;
      S.me.usage = res.usage;
      flash('Проверьте текст и при необходимости поправьте его.', 'ok');
    } catch (e) { fail(e); }
    S.busy = false; S.busyText = null; render();
  }

  function chatView() {
    const u = S.me.usage, c = u.counters;
    const active = S.draw ? c.image : S.att ? c[S.att.kind] : c.question;
    const msgs = S.conv ? S.conv.messages : [];
    const ta = h('textarea', { id: 'q', maxlength: S.draw ? S.cfg.imageMaxPrompt : u.maxInputChars, placeholder: (!S.conv && S.scenario?.hint) || (S.draw ? 'Опишите, что нарисовать' : 'Напишите вопрос'), disabled: S.busy, oninput: (e) => (S.text = e.target.value) });
    ta.value = S.text;
    const off = S.busy || !!S.rec;
    const toggle = (on, label, fn) => btn(on ? `✓ ${label}` : label, fn, '', { 'aria-pressed': String(on), disabled: off });
    return h('div', {},
      h('div', { class: 'usage' }, h('span', { id: 'usage' }, (active || c.question).text), h('a', { href: '#/plans' }, `Тариф: ${u.planName}`)),
      u.paused && h('div', { class: 'notice error' }, u.paused),
      !S.conv && h('h1', {}, S.scenario ? S.scenario.title : S.me.user.name && !S.cfg.demo ? `${S.me.user.name}, чем помочь?` : 'Чем вам помочь?'),
      (msgs.length > 0 || (S.busy && S.pending !== null)) && h('div', { class: 'msgs', 'aria-live': 'polite' },
        msgs.map((m, i) => msgEl(m, i === msgs.length - 1 && !S.busy)),
        S.busy && S.pending !== null && [S.pending && msgEl({ role: 'user', content: S.pending }), h('div', { class: 'msg assistant waiting', id: 'waiting' }, S.draw ? 'Рисую картинку… Это может занять до минуты.' : 'Готовлю ответ…')]),
      flashEl(),
      h('section', { class: 'card composer' },
        S.scenario && !S.conv && h('div', {}, btn('← Другая тема', () => { reset(); flash(null); render(); }, 'small', { disabled: off })),
        S.att && h('div', { class: 'chip' },
          h('div', {}, h('strong', {}, `${S.att.kind === 'photo' ? 'Фото' : 'Файл'}: ${S.att.name}`),
            S.att.notice && h('div', {}, S.att.notice),
            S.conv && h('div', { class: 'small-text' }, 'Следующий вопрос будет по этому вложению и спишется из его лимита.')),
          btn('Убрать', () => { api(`/api/attachments/${S.att.id}`, { method: 'DELETE' }).catch(() => {}); S.att = null; render(); }, 'small', { disabled: off })),
        h('div', {}, h('label', { class: 'field', for: 'q' }, S.draw ? 'Что нарисовать?' : S.conv ? 'Уточните или спросите ещё' : 'Ваш вопрос'), ta),
        S.rec && h('div', { class: 'notice', id: 'rec-left', role: 'status' }, 'Говорите…'),
        S.busyText && h('div', { class: 'waiting', role: 'status' }, S.busyText),
        S.search && c.search && h('div', { class: 'small-text' }, `Поиск включён. Спишется один поиск и один вопрос. ${c.search.text.replace(/\.$/, '')}.`),
        h('div', { class: 'row' },
          btn(S.draw ? 'Нарисовать' : S.search ? 'Найти ответ' : 'Спросить', () => send(), 'primary send', { disabled: off }),
          c.voice && (S.rec ? btn('Закончить запись', () => stopRec(), 'rec') : btn('Сказать голосом', startRec, '', { disabled: off }))),
        h('div', { class: 'row' },
          c.search && !S.att && !S.draw && toggle(S.search, 'Найти в интернете', () => { S.search = !S.search; render(); }),
          c.photo && !S.draw && btn('Добавить фото', () => choose('photo'), '', { disabled: off }),
          c.file && !S.draw && btn('Добавить файл', () => choose('file'), '', { disabled: off }),
          c.image && !S.att && toggle(S.draw, 'Нарисовать картинку', () => { S.draw = !S.draw; S.search = false; if (!S.draw && S.scenario?.needs === 'image') S.scenario = null; render(); })),
        h('p', { class: 'muted small-text' }, 'Отвечает нейросеть, она может ошибаться. Не вводите пароли, коды из СМС и данные карт.')),
      !S.conv && !S.scenario && !S.busy && [h('h2', {}, 'Или выберите тему'),
        h('div', { class: 'scenarios' }, S.cfg.scenarios.map((s) => btn(h('span', {}, s.title, s.needs && !c[s.needs] && h('span', { class: 'tag' }, `В тарифе «${S.cfg.plans.find((p) => p.id === 'pro').name}»`)), () => pickScenario(s))))]);
  }

  // ---------- история ----------
  async function historyView() {
    const { items } = await api('/api/conversations');
    const open = async (e, id) => {
      e.preventDefault();
      try { const conv = await api(`/api/conversations/${id}`); reset(); S.conv = conv; S.att = conv.attachment; go(''); } catch (err) { flash(err.message, 'error'); render(); }
    };
    const del = async (it) => {
      if (!(await confirmBox('Удалить разговор?', `«${it.title}» будет удалён насовсем.`, 'Удалить'))) return;
      await api(`/api/conversations/${it.id}`, { method: 'DELETE' });
      if (S.conv?.id === it.id) reset();
      flash('Разговор удалён.', 'ok'); render();
    };
    return h('div', {}, h('h1', {}, 'История разговоров'), flashEl(),
      items.length ? [
        h('ul', { class: 'list' }, items.map((it) => h('li', {}, h('a', { class: 'item', href: '#/', onclick: (e) => open(e, it.id) }, it.title, h('div', { class: 'muted small-text' }, date(it.updatedAt))), btn('Удалить', () => del(it), 'small danger')))),
        btn('Удалить всю историю', async () => {
          if (!(await confirmBox('Удалить всю историю?', 'Все разговоры будут удалены насовсем.', 'Удалить всё'))) return;
          await api('/api/conversations', { method: 'DELETE' }); reset(); flash('История удалена.', 'ok'); render();
        }, 'danger'),
      ] : h('div', { class: 'card' }, h('p', {}, 'Здесь появятся ваши разговоры.'), link('Задать вопрос', '#/', 'primary')),
      h('p', { class: 'muted small-text' }, `Разговоры хранятся ${S.cfg.retentionDays} дней.`));
  }

  // ---------- тарифы ----------
  const NAMES = { question: 'Вопросы', voice: 'Голосовой ввод', search: 'Поиск в интернете', photo: 'Фото', file: 'Файлы', image: 'Картинки' };
  const limText = ([w, d, m]) => [m !== null && `${num(m)} за ${S.cfg.periodDays} дней`, d !== null && `до ${num(d)} в день`, w !== null && `до ${num(w)} за ${S.cfg.windowHours} ч`].filter(Boolean).join(', ');

  async function cancelRenew() {
    try {
      const r = await api('/api/subscription/cancel', { method: 'POST' });
      await refresh();
      flash(r.charging ? 'Автопродление отключено. Одно списание уже было начато — если оно пройдёт, напишите в поддержку.' : 'Автопродление отключено. Больше списаний не будет.', 'ok');
    } catch (e) { flash(e.message, 'error'); }
    render(); window.scrollTo(0, 0);
  }

  function checkoutView(p) {
    const f = S.checkout;
    const pay = async (e) => {
      if (!f.offer) { flash('Отметьте согласие с условиями оферты.', 'error'); return render(); }
      e.currentTarget.disabled = true;
      try {
        const r = await api('/api/payments', { method: 'POST', json: { plan: p.id, acceptOffer: true, autoRenew: f.renew, email: f.email, requestId: f.id } });
        location.assign(r.url);
      } catch (err) { f.id = rid(); flash(err.message, 'error'); render(); }
    };
    const change = (k) => (e) => { f[k] = e.target.type === 'checkbox' ? e.target.checked : e.target.value; f.id = rid(); };
    const cur = S.me.billing.subscriptions.find((s) => s.current);
    return h('div', { class: 'card' }, h('h1', {}, `Тариф «${p.name}»`),
      h('p', { class: 'price' }, p.priceText, h('span', {}, ` за ${S.cfg.periodDays} дней`)),
      cur && cur.plan === p.id && h('p', { class: 'notice' }, `Новый период начнётся ${date(cur.endsAt)}, когда закончится текущий.`),
      cur && cur.plan !== p.id && h('p', { class: 'notice' }, `Новый тариф включится сразу. Оставшиеся дни тарифа «${cur.planName}» сохранятся и продолжатся после него.`),
      flashEl(),
      S.cfg.needEmail && h('div', {}, h('label', { class: 'field', for: 'email' }, 'Электронная почта для чека'), h('input', { type: 'email', id: 'email', autocomplete: 'email', value: f.email, oninput: change('email') }), h('p')),
      h('label', { class: 'check' }, h('input', { type: 'checkbox', id: 'offer', checked: f.offer, onchange: change('offer') }), h('span', {}, 'Принимаю условия ', doc('offer', 'оферты'))),
      p.autoRenewText && h('label', { class: 'check' }, h('input', { type: 'checkbox', id: 'renew', checked: f.renew, onchange: change('renew') }), h('span', {}, p.autoRenewText, ' ', doc('autorenew', 'Подробнее'))),
      h('p', { class: 'muted small-text' }, 'Без галочки автопродления это разовая оплата: через ' + S.cfg.periodDays + ' дней подписка просто закончится.'),
      h('div', { class: 'row full' }, btn(`Перейти к оплате ${p.priceText}`, pay, 'primary'), btn('Назад', () => { S.checkout = null; flash(null); render(); })));
  }

  function plansView() {
    if (S.checkout) return checkoutView(S.cfg.plans.find((p) => p.id === S.checkout.plan));
    const b = S.me.billing, u = S.me.usage;
    const cur = b?.subscriptions.find((s) => s.current);
    const next = b?.subscriptions.filter((s) => !s.current) || [];
    return h('div', {}, h('h1', {}, 'Тарифы'), flashEl(),
      u && h('section', { class: 'card' },
        h('h2', {}, `Сейчас у вас тариф «${u.planName}»`),
        cur && h('p', {}, `Действует до ${date(cur.endsAt)}.`),
        next.map((s) => h('p', {}, `Далее: «${s.planName}» с ${date(s.startsAt)} до ${date(s.endsAt)}.`)),
        h('ul', { class: 'ticks' }, Object.entries(u.counters).map(([k, v]) => h('li', {}, `${NAMES[k]}: ${v.text}`))),
        b.autoRenew ? [h('p', {}, `Автопродление включено: ${date(b.autoRenew.date)} спишется ${b.autoRenew.amount}.`), btn('Отключить автопродление', cancelRenew, 'danger')]
          : cur && h('p', { class: 'muted' }, 'Автопродление выключено. Автоматических списаний не будет.')),
      h('div', { class: 'plans' }, S.cfg.plans.map((p) => {
        const isCur = u?.plan === p.id;
        let action = null;
        if (!u) action = link(p.price ? 'Войти и выбрать' : 'Начать бесплатно', '#/', p.price ? 'primary' : '');
        else if (p.price && !next.length && !(cur?.plan === 'pro' && p.id === 'light')) {
          action = btn(isCur ? 'Продлить' : `Выбрать за ${p.priceText}`, () => { S.checkout = { plan: p.id, offer: false, renew: false, email: S.me.user.email, id: rid() }; flash(null); render(); window.scrollTo(0, 0); }, isCur ? '' : 'primary');
        }
        return h('section', { class: `card plan${isCur ? ' current' : ''}`, 'data-plan': p.id },
          h('h2', {}, p.name), h('p', { class: 'price' }, p.priceText, p.price ? h('span', {}, ` / ${S.cfg.periodDays} дней`) : null),
          h('ul', {}, Object.entries(p.limits).map(([k, l]) => h('li', {}, h('strong', {}, `${NAMES[k]}: `), limText(l)))),
          isCur && h('p', {}, h('strong', {}, 'Ваш тариф')), action);
      })),
      h('p'), h('p', { class: 'muted small-text' }, 'Дневной лимит обновляется в полночь по Москве. Неиспользованные вопросы не переносятся. Поиск в интернете расходует ещё и один вопрос. ', doc('refund', 'Правила возврата')));
  }

  async function checkPayment(id) {
    for (let i = 0; i < 10; i++) {
      let r;
      try { r = await api(`/api/payments/${encodeURIComponent(id)}`); } catch (e) { if (e.code === 'not_found') return; }
      if (r?.status === 'succeeded') { await refresh(); flash('Оплата прошла. Тариф подключён!', 'ok', link('Задать вопрос', '#/', 'small primary')); return render(); }
      if (r && r.status !== 'pending') { flash('Оплата не прошла. Деньги не списаны. Можно попробовать ещё раз.', 'error'); return render(); }
      if (i === 0) { flash('Проверяем оплату… Это может занять минуту.'); render(); }
      await new Promise((ok) => setTimeout(ok, 3000));
    }
    flash('Банк пока не подтвердил оплату. Тариф включится автоматически, как только придёт подтверждение.'); render();
  }

  // ---------- профиль и помощь ----------
  function profileView() {
    return h('div', {}, h('h1', {}, 'Профиль'), flashEl(),
      h('section', { class: 'card' }, h('p', {}, `Вы вошли как ${S.me.user.name || 'пользователь'}.`),
        btn('Выйти', async () => { await api('/api/auth/logout', { method: 'POST' }); S.me = { user: null }; S.c1 = S.c2 = false; reset(); go(''); })),
      S.me.billing.payments.length > 0 && h('section', { class: 'card' }, h('h2', {}, 'Мои оплаты'),
        h('ul', { class: 'ticks' }, S.me.billing.payments.map((p) => h('li', {}, `${date(p.date)} — «${p.planName}», ${p.amount}${p.status === 'refunded' ? ' (возврат)' : ''}`)))),
      S.cfg.demo && h('section', { class: 'card' }, h('h2', {}, 'Для проверки демо'), h('p', {}, 'Переключить тариф и сбросить лимиты:'),
        h('div', { class: 'row' }, S.cfg.plans.map((p) => btn(p.name, async () => { await api('/api/demo/plan', { method: 'POST', json: { plan: p.id } }); await refresh(); reset(); flash(`Включён тариф «${p.name}».`, 'ok'); render(); }, 'small')))),
      h('section', { class: 'card' }, h('h2', {}, 'Удаление аккаунта'),
        h('p', {}, 'Будут удалены все разговоры, автопродление отключится, оплаченный период пропадёт.'),
        btn('Удалить аккаунт', async () => {
          if (!(await confirmBox('Удалить аккаунт насовсем?', 'Восстановить разговоры и подписку будет нельзя.', 'Да, удалить'))) return;
          try { await api('/api/account', { method: 'DELETE' }); S.me = { user: null }; S.c1 = S.c2 = false; reset(); flash('Аккаунт удалён.', 'ok'); S.keepFlash = true; go(''); } catch (e) { flash(e.message, 'error'); render(); }
        }, 'danger')));
  }

  function helpView() {
    const s = S.cfg.support, c = S.cfg.seller;
    return h('div', {}, h('h1', {}, 'Помощь'),
      h('section', { class: 'card' }, h('h2', {}, 'Связаться с человеком'), h('p', {}, `Мы отвечаем ${s.hours}.`),
        h('div', { class: 'row full' }, s.url && link('Написать в поддержку', s.url, 'primary'), link(`Написать на ${s.email}`, `mailto:${s.email}`, s.url ? '' : 'primary'), s.phone && link(`Позвонить ${s.phone}`, `tel:${s.phone.replace(/[^\d+]/g, '')}`))),
      h('section', { class: 'card' }, h('h2', {}, 'Как пользоваться'),
        h('ol', { class: 'ticks' }, h('li', {}, 'Напишите вопрос своими словами или выберите тему.'), h('li', {}, 'Нажмите «Спросить».'), h('li', {}, 'Если ответ непонятен, нажмите «Объяснить проще».')),
        h('p', {}, 'Отключить автопродление можно одной кнопкой в разделе «Тариф».')),
      h('section', { class: 'card' }, h('h2', {}, 'О сервисе'), h('p', {}, S.cfg.disclosure),
        S.cfg.plans.some((p) => p.limits.image) && h('p', {}, 'Картинки создаёт модель Яндекса.'),
        h('p', {}, 'Ответы носят справочный характер. По вопросам здоровья обращайтесь к врачу, при опасности звоните 112.'),
        h('p', { class: 'small-text muted' }, `${c.name}, ИНН ${c.inn}, ОГРН ${c.ogrn}${c.address ? `, ${c.address}` : ''}`)));
  }

  async function init() {
    try { [S.cfg, S.me] = await Promise.all([api('/api/config'), api('/api/me')]); } catch (e) {
      main.replaceChildren(h('div', { class: 'notice error' }, h('p', {}, e.message), btn('Попробовать снова', () => location.reload())));
      return;
    }
    const c = S.cfg.seller;
    document.getElementById('footer').replaceChildren(
      h('div', { class: 'links' }, S.cfg.legal.map((l) => h('a', { href: `/legal/${l.slug}` }, l.title))),
      h('div', {}, `${c.name} · ИНН ${c.inn} · ОГРН ${c.ogrn} · ${S.cfg.support.email}`));
    const q = new URLSearchParams(location.search);
    if (q.get('login') === 'failed') flash('Не получилось войти. Попробуйте ещё раз.', 'error');
    const payId = q.get('payment');
    if (location.search) history.replaceState(null, '', `/${location.hash}`);
    await render();
    if (payId && S.me.user) checkPayment(payId);
  }
  init();
})();
