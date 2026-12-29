import { AppError, DAY, HOUR, fmtDate, fmtTime, mskDateKey, mskDayStart, mskMonthStart, plural } from './util.js';
import { COUNTERS } from './config.js';

const WORDS = {
  question: { forms: ['вопрос', 'вопроса', 'вопросов'], next: 'Следующий вопрос можно задать', name: 'вопросов' },
  voice: { forms: ['голосовая запись', 'голосовые записи', 'голосовых записей'], next: 'Следующую запись можно сделать', name: 'голосовых записей' },
  search: { forms: ['поиск', 'поиска', 'поисков'], next: 'Следующий поиск можно сделать', name: 'поисков в интернете' },
  photo: { forms: ['фото', 'фото', 'фото'], next: 'Следующее фото можно добавить', name: 'фото' },
  file: { forms: ['файл', 'файла', 'файлов'], next: 'Следующий вопрос по файлу можно задать', name: 'вопросов по файлам' },
  image: { forms: ['картинка', 'картинки', 'картинок'], next: 'Следующую картинку можно создать', name: 'картинок' },
};
const FEMININE = new Set(['voice', 'image']);

export function createLimits({ db, cfg, now }) {
  const { tariffs } = cfg;
  const windowMs = tariffs.windowHours * HOUR;

  async function entitlement(q, userId, at = now()) {
    const sub = await q.one(
      `SELECT * FROM subscriptions WHERE user_id=$1 AND status='active' AND starts_at<=$2 AND ends_at>$2 ORDER BY starts_at DESC LIMIT 1`,
      [userId, at],
    );
    if (sub) return { planId: sub.plan, plan: tariffs.plans[sub.plan], sub, periodKey: sub.id, periodEnd: sub.ends_at };
    return { planId: 'free', plan: tariffs.plans.free, sub: null, periodKey: `free:${mskDateKey(mskMonthStart(at))}`, periodEnd: mskMonthStart(at, 1) };
  }

  function enabled(ent, counter) {
    if (!ent.plan.limits[counter]) return false;
    if (counter === 'voice') return !!cfg.voice;
    if (counter === 'search') return !!cfg.search;
    if (counter === 'image') return !!cfg.image && ent.planId === 'pro';
    if (counter === 'photo') return cfg.llm.primary.supportsImages || !!cfg.llm.fallback?.supportsImages;
    return true;
  }

  function assertEnabled(ent, counter) {
    if (enabled(ent, counter)) return;
    const where = `на тарифе «${tariffs.plans.pro.name}»`;
    const msg = {
      photo: `Фото можно добавлять ${where}.`,
      file: `Файлы можно добавлять ${where}.`,
      image: `Рисовать картинки можно ${where}.`,
    }[counter];
    throw new AppError(403, 'not_in_plan', msg && !ent.plan.limits[counter] ? msg : 'Эта возможность сейчас недоступна.');
  }

  async function state(q, user, ent, counter, at) {
    const [l5, ld, lm] = ent.plan.limits[counter];
    const dayStart = mskDayStart(at);
    const r = await q.one(
      `SELECT count(*)::int AS month,
              count(*) FILTER (WHERE created_at >= $4)::int AS day,
              max(window_start) AS ws
         FROM usage_events WHERE subject_key=$1 AND counter=$2 AND period_key=$3`,
      [user.subject_key, counter, ent.periodKey, dayStart],
    );
    let ws = r.ws && at - r.ws < windowMs ? r.ws : null;
    let used5 = 0;
    if (ws) {
      used5 = (await q.one(`SELECT count(*)::int AS n FROM usage_events WHERE subject_key=$1 AND counter=$2 AND period_key=$3 AND window_start=$4`, [user.subject_key, counter, ent.periodKey, ws])).n;
    }
    const left = (lim, used) => (lim === null ? null : Math.max(0, lim - used));
    const s = {
      window: { limit: l5, left: left(l5, used5), resetAt: ws ? new Date(ws.getTime() + windowMs) : null },
      day: { limit: ld, left: left(ld, r.day), resetAt: new Date(dayStart.getTime() + DAY) },
      month: { limit: lm, left: left(lm, r.month), resetAt: ent.periodEnd },
    };
    s.blocked = ['month', 'day', 'window'].find((k) => s[k].left === 0) || null;
    s.text = describe(counter, s, ent, at);
    return { ...s, windowStart: ws };
  }

  function describe(counter, s, ent, at) {
    const w = WORDS[counter];
    const when = (d) => (mskDateKey(d) === mskDateKey(at) ? `в ${fmtTime(d)}` : `завтра в ${fmtTime(d)}`);
    if (s.blocked === 'month') {
      return ent.sub
        ? `Лимит ${w.name} на этот период закончился. Период действует до ${fmtDate(ent.periodEnd)}.`
        : `Лимит ${w.name} на этот месяц закончился. Он обновится ${fmtDate(ent.periodEnd)}.`;
    }
    if (s.blocked === 'day') return `Лимит ${w.name} на сегодня закончился. ${w.next} завтра после полуночи по Москве.`;
    if (s.blocked === 'window') return `${w.next} ${when(s.window.resetAt)} по Москве.`;
    const count = (n) => `${n === 1 || (n % 10 === 1 && n % 100 !== 11) ? (FEMININE.has(counter) ? 'осталась' : 'остался') : 'осталось'} ${n} ${plural(n, w.forms)}`;
    const cap = (t) => t[0].toUpperCase() + t.slice(1);
    const { window: win, day, month } = s;
    if (win.left !== null && win.resetAt && (day.left === null || win.left < day.left) && (month.left === null || win.left < month.left)) {
      return cap(`сейчас ${count(win.left)}. Новые добавятся ${when(win.resetAt)}`);
    }
    if (month.left !== null && (ent.sub ? day.left === null || month.left <= day.left || counter === 'question' : day.left === null || month.left < day.left)) {
      return cap(`${count(month.left)} до ${fmtDate(ent.periodEnd)}`);
    }
    if (day.left !== null) return `Сегодня ${count(day.left)}`;
    if (win.left !== null) return cap(`${count(win.left)} за ${tariffs.windowHours} ч`);
    return 'Доступно';
  }

  async function spendToday(q, at) {
    const r = await q.one(
      `SELECT coalesce(sum(cost_rub),0)::float AS total, coalesce(sum(cost_rub) FILTER (WHERE plan='free'),0)::float AS free FROM spend WHERE created_at >= $1`,
      [mskDayStart(at)],
    );
    return r;
  }

  async function freeDailyBudget(q, at) {
    const { n } = await q.one(`SELECT count(DISTINCT user_id)::int AS n FROM subscriptions WHERE status='active' AND starts_at<=$1 AND ends_at>$1`, [at]);
    return (cfg.budget.freeReserve + cfg.budget.freePerSubscriber * n) / 30;
  }

  async function budgetBlock(q, ent, at) {
    const spent = await spendToday(q, at);
    if (spent.total >= cfg.budget.daily) return { code: 'budget', message: 'Сегодня к помощнику обратилось очень много людей. Пожалуйста, попробуйте завтра.' };
    if (ent.planId === 'free' && spent.free >= (await freeDailyBudget(q, at))) {
      return { code: 'free_budget', message: 'Бесплатные вопросы на сегодня закончились. Попробуйте завтра или выберите платный тариф.' };
    }
    return null;
  }

  async function summary(user) {
    const at = now();
    const ent = await entitlement(db, user.id, at);
    const counters = {};
    for (const c of COUNTERS) {
      if (!enabled(ent, c)) continue;
      const { windowStart, ...s } = await state(db, user, ent, c, at);
      counters[c] = s;
    }
    const budget = await budgetBlock(db, ent, at);
    return { plan: ent.planId, planName: ent.plan.name, maxInputChars: ent.plan.maxInputChars, counters, paused: budget?.message || null };
  }

  /** Атомарно резервирует лимит. Возвращает { id, ent } или { duplicate }. */
  async function reserve(user, requestId, counters, { check } = {}) {
    return db.tx(async (t) => {
      await t.lockUser(user.subject_key);
      const at = now();
      const prev = await t.one('SELECT * FROM requests WHERE user_id=$1 AND request_id=$2', [user.id, requestId]);
      if (prev?.status === 'done') return { duplicate: prev };
      if (prev) throw new AppError(409, 'in_progress', 'Этот вопрос уже обрабатывается. Подождите немного.');
      // Зависший запрос после перезапуска сервера.
      const stale = await t.all(`DELETE FROM requests WHERE user_id=$1 AND status='pending' AND created_at < $2 RETURNING event_ids`, [user.id, new Date(at - 10 * 60e3)]);
      for (const s of stale) await t.query('DELETE FROM usage_events WHERE id = ANY($1)', [s.event_ids]);
      if (await t.one(`SELECT 1 FROM requests WHERE user_id=$1 AND status='pending'`, [user.id])) {
        throw new AppError(409, 'in_progress', 'Помощник ещё отвечает на предыдущий вопрос. Подождите немного.');
      }
      const ent = await entitlement(t, user.id, at);
      const list = typeof counters === 'function' ? counters(ent) : counters;
      for (const c of list) assertEnabled(ent, c);
      const b = await budgetBlock(t, ent, at);
      if (b) throw new AppError(503, b.code, b.message);
      const ids = [];
      for (const c of list) {
        const s = await state(t, user, ent, c, at);
        if (s.blocked) throw new AppError(429, 'limit', s.text, { counter: c, window: s.blocked });
      }
      if (check) await check(t, ent, at);
      for (const c of list) {
        const s = await state(t, user, ent, c, at);
        const e = await t.one('INSERT INTO usage_events (subject_key,counter,period_key,window_start,created_at) VALUES ($1,$2,$3,$4,$5) RETURNING id', [user.subject_key, c, ent.periodKey, s.windowStart || at, at]);
        ids.push(e.id);
      }
      const r = await t.one('INSERT INTO requests (user_id,request_id,event_ids,created_at) VALUES ($1,$2,$3,$4) RETURNING id', [user.id, requestId, ids, at]);
      return { id: r.id, ent, eventIds: ids };
    });
  }

  const commit = async (q, res, conversationId = null) => {
    const r = await q.query(`UPDATE requests SET status='done', conversation_id=$2 WHERE id=$1`, [res.id, conversationId]);
    if (!r.rowCount) throw new AppError(503, 'expired', 'Ответ занял слишком много времени. Попробуйте ещё раз.');
  };
  const release = (res) => db.tx(async (t) => {
    await t.query('DELETE FROM usage_events WHERE id = ANY($1)', [res.eventIds]);
    await t.query('DELETE FROM requests WHERE id=$1', [res.id]);
  });

  async function recordSpend({ plan, kind, provider, model, tokensIn = 0, tokensOut = 0, reasoning = 0, cost }) {
    await db.query('INSERT INTO spend (plan,kind,provider,model,tokens_in,tokens_out,tokens_reasoning,cost_rub,created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)', [plan, kind, provider, model, tokensIn, tokensOut, reasoning, cost, now()]);
  }

  return { entitlement, enabled, assertEnabled, summary, reserve, commit, release, recordSpend, spendToday, freeDailyBudget, state };
}
