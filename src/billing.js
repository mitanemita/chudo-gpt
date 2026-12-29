import { ProviderError, safeUrl, toKop } from './providers.js';
import { AppError, DAY, HOUR, fmtDate, fmtRub, isEmail, isUuid } from './util.js';

export function autoRenewText(amountKop, days) {
  return `Продлевать автоматически каждые ${days} дней за ${fmtRub(amountKop)}. Я согласен на автоматическое списание этой суммы с сохранённого способа оплаты. Отключить можно в любой момент в разделе «Тариф».`;
}

export function createBilling({ db, cfg, gateway, now, notify, log }) {
  const { tariffs, pay } = cfg;
  const periodMs = tariffs.periodDays * DAY;
  const planName = (id) => tariffs.plans[id].name;
  const describe = (id) => `Доступ к сервису «${cfg.appName}», тариф «${planName(id)}», ${tariffs.periodDays} дней`.slice(0, 128);

  const consent = (q, user, kind, details) => q.query(
    'INSERT INTO consents (user_id,subject_key,kind,version,details,created_at) VALUES ($1,$2,$3,$4,$5,$6)',
    [user.id, user.subject_key, kind, cfg.termsVersion, details, now()],
  );

  async function send(p, extra = {}) {
    const o = await gateway.create({
      id: p.id, amountKop: p.amount_kop, description: describe(p.plan),
      returnUrl: `${cfg.publicUrl}/?payment=${p.id}#/plans`, saveMethod: p.save_method, email: p.email, ...extra,
    });
    const link = o.confirmation?.confirmation_url ? safeUrl(o.confirmation.confirmation_url) : null;
    await db.query('UPDATE payments SET provider_id=$2, confirmation_url=$3 WHERE id=$1', [p.id, o.id, link]);
    return { o, link };
  }

  async function checkout(user, { plan, acceptOffer, autoRenew, email, requestId }, meta = {}) {
    if (!['light', 'pro'].includes(plan)) throw new AppError(400, 'bad_plan', 'Выберите тариф.');
    if (acceptOffer !== true) throw new AppError(400, 'offer_required', 'Чтобы оплатить, отметьте согласие с условиями оферты.');
    const renew = autoRenew === true && pay.autoRenew;
    const mail = typeof email === 'string' && email.trim() ? email.trim() : user.email;
    if (pay.receipts && !isEmail(mail)) throw new AppError(400, 'email_required', 'Укажите электронную почту — на неё придёт чек.');
    const amount = Math.round(tariffs.plans[plan].priceRub * 100);

    const p = await db.tx(async (t) => {
      await t.lockUser(user.id);
      const prev = await t.one('SELECT * FROM payments WHERE user_id=$1 AND request_id=$2', [user.id, requestId]);
      if (prev) return prev;
      const at = now();
      const subs = await t.all(`SELECT * FROM subscriptions WHERE user_id=$1 AND status='active' AND ends_at>$2 ORDER BY starts_at`, [user.id, at]);
      const current = subs.find((s) => s.starts_at <= at);
      if (current?.plan === 'pro' && plan === 'light') {
        throw new AppError(409, 'downgrade', `Перейти на тариф «${planName('light')}» можно после ${fmtDate(subs.at(-1).ends_at)}, когда закончится текущий тариф.`);
      }
      if (subs.some((s) => s.starts_at > at)) throw new AppError(409, 'already_paid', 'Следующий период уже оплачен.');
      if (await t.one(`SELECT 1 FROM payments WHERE user_id=$1 AND kind='renewal' AND status='pending'`, [user.id])) {
        throw new AppError(409, 'renewing', 'Сейчас проходит автоматическое продление. Подождите несколько минут.');
      }
      const { n } = await t.one(`SELECT count(*)::int AS n FROM payments WHERE user_id=$1 AND created_at>$2`, [user.id, new Date(at - HOUR)]);
      if (n >= 10) throw new AppError(429, 'too_many', 'Слишком много попыток оплаты. Попробуйте через час.');
      const row = await t.one(
        'INSERT INTO payments (user_id,plan,amount_kop,save_method,email,request_id,created_at) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *',
        [user.id, plan, amount, renew, isEmail(mail) ? mail : null, requestId, at],
      );
      if (isEmail(mail)) await t.query('UPDATE users SET email=$2 WHERE id=$1', [user.id, mail]);
      await consent(t, user, 'offer', { paymentId: row.id, plan, amountKop: amount, ...meta });
      if (renew) await consent(t, user, 'auto_renew', { paymentId: row.id, plan, amountKop: amount, periodDays: tariffs.periodDays, text: autoRenewText(amount, tariffs.periodDays), ...meta });
      return row;
    });
    if (p.confirmation_url) return { id: p.id, url: p.confirmation_url };
    if (p.status !== 'pending') throw new AppError(409, 'payment_closed', 'Этот платёж уже завершён. Обновите страницу.');
    try {
      const { link } = await send(p);
      if (!link) throw new ProviderError('yookassa', 'no_link');
      return { id: p.id, url: link };
    } catch (e) {
      log('payment create failed', e.status);
      await db.query(`UPDATE payments SET status='canceled' WHERE id=$1 AND provider_id IS NULL`, [p.id]);
      throw new AppError(502, 'payment_unavailable', 'Не удалось открыть страницу оплаты. Деньги не списаны. Попробуйте ещё раз через минуту.');
    }
  }

  /** Применяет состояние платежа, полученное напрямую от платёжного сервиса. Идемпотентно. */
  async function apply(o) {
    let p = await db.one('SELECT * FROM payments WHERE provider_id=$1', [o.id]);
    if (!p && isUuid(o.metadata?.payment_id)) p = await db.one('SELECT * FROM payments WHERE id=$1 AND provider_id IS NULL', [o.metadata.payment_id]);
    if (!p) return null;
    if (toKop(o.amount) !== p.amount_kop || (o.metadata?.payment_id && o.metadata.payment_id !== p.id)) {
      log('payment mismatch', p.id);
      return null;
    }
    if (o.test && !pay.allowTest) { log('test payment rejected', p.id); return null; }

    const after = [];
    const result = await db.tx(async (t) => {
      if (p.user_id) await t.lockUser(p.user_id);
      const cur = await t.one('SELECT * FROM payments WHERE id=$1 FOR UPDATE', [p.id]);
      const at = now();
      if (!cur.provider_id) await t.query('UPDATE payments SET provider_id=$2 WHERE id=$1', [cur.id, o.id]);

      if (o.status === 'canceled' && cur.status === 'pending') {
        await t.query(`UPDATE payments SET status='canceled' WHERE id=$1`, [cur.id]);
        cur.status = 'canceled';
        if (cur.kind === 'renewal' && cur.user_id) {
          await t.query('UPDATE subscriptions SET auto_renew=false, payment_method_id=NULL WHERE id=$1', [cur.renewal_of]);
          after.push(`Не удалось автоматически продлить тариф «${planName(cur.plan)}». Деньги не списаны, автопродление отключено. Вы можете оплатить подписку вручную в разделе «Тариф».`);
        }
      }

      if (o.status === 'succeeded' && o.paid === true && (cur.status === 'pending' || cur.status === 'canceled')) {
        await t.query(`UPDATE payments SET status='succeeded', paid_at=$2 WHERE id=$1`, [cur.id, at]);
        cur.status = 'succeeded';
        if (cur.user_id) {
          const subs = await t.all(`SELECT * FROM subscriptions WHERE user_id=$1 AND status='active' AND ends_at>$2 ORDER BY starts_at`, [cur.user_id, at]);
          let start = at;
          let method = cur.save_method && o.payment_method?.saved && o.payment_method.id ? o.payment_method.id : null;
          const last = subs.at(-1);
          if (cur.kind === 'renewal') {
            const prev = await t.one('SELECT * FROM subscriptions WHERE id=$1', [cur.renewal_of]);
            // Если клиент отказался, пока шло списание, дальше не продлеваем.
            method = prev?.auto_renew ? prev.payment_method_id : null;
            if (prev && prev.ends_at > at) start = prev.ends_at;
          } else if (last && last.plan === 'pro' && cur.plan === 'light') {
            start = last.ends_at;
          } else if (last && last.plan === cur.plan) {
            start = last.ends_at;
          } else if (last && cur.plan === 'pro') {
            // Переход на старший тариф действует сразу; остаток младшего переносится после него.
            const shift = periodMs;
            for (const s of subs) {
              const from = s.starts_at < at ? at : s.starts_at;
              await t.query('UPDATE subscriptions SET starts_at=$2, ends_at=$3 WHERE id=$1', [s.id, new Date(from.getTime() + shift), new Date(s.ends_at.getTime() + shift)]);
            }
          }
          const hasLater = subs.some((s) => s.ends_at > start && !(cur.plan === 'pro' && s.plan === 'light' && cur.kind !== 'renewal'));
          if (hasLater) method = null;
          await t.query('UPDATE subscriptions SET auto_renew=false, payment_method_id=NULL WHERE user_id=$1', [cur.user_id]);
          const later = await t.one(`SELECT 1 FROM subscriptions WHERE user_id=$1 AND status='active' AND starts_at>=$2`, [cur.user_id, new Date(start.getTime() + periodMs)]);
          if (later) method = null;
          await t.query(
            `INSERT INTO subscriptions (user_id,plan,payment_id,starts_at,ends_at,auto_renew,payment_method_id,renew_amount_kop) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
            [cur.user_id, cur.plan, cur.id, start, new Date(start.getTime() + periodMs), !!method, method, method ? cur.amount_kop : null],
          );
          if (cur.kind === 'renewal') after.push(`Тариф «${planName(cur.plan)}» продлён до ${fmtDate(new Date(start.getTime() + periodMs))}. Списано ${fmtRub(cur.amount_kop)}.`);
          else if (cur.save_method && !method) after.push('Оплата прошла, но автопродление не включилось. Продлить подписку можно будет вручную.');
        } else log('payment for deleted user', cur.id);
      }

      const refunded = o.refunded_amount ? toKop(o.refunded_amount) : 0;
      if (refunded > cur.refunded_kop && cur.status === 'succeeded') {
        await t.query('UPDATE payments SET refunded_kop=$2 WHERE id=$1', [cur.id, refunded]);
        if (refunded >= cur.amount_kop) {
          await t.query(`UPDATE payments SET status='refunded' WHERE id=$1`, [cur.id]);
          const gone = await t.one(`UPDATE subscriptions SET status='refunded', auto_renew=false, payment_method_id=NULL WHERE payment_id=$1 RETURNING *`, [cur.id]);
          // Следующие оплаченные периоды сдвигаются на освободившееся место.
          if (gone && gone.ends_at > at) {
            const gap = gone.ends_at - Math.max(gone.starts_at, at);
            await t.query(`UPDATE subscriptions SET starts_at=starts_at-($3*interval '1 millisecond'), ends_at=ends_at-($3*interval '1 millisecond') WHERE user_id=$1 AND status='active' AND starts_at>=$2`, [gone.user_id, gone.ends_at, gap]);
          }
          cur.status = 'refunded';
        } else {
          await t.query('UPDATE subscriptions SET auto_renew=false, payment_method_id=NULL WHERE payment_id=$1', [cur.id]);
        }
      }
      return cur;
    });
    for (const text of after) await notify(p.user_id, `${cfg.appName}: подписка`, text).catch(() => log('notify failed'));
    return result;
  }

  const sync = async (providerId) => apply(await gateway.get(providerId));

  async function webhook(body) {
    const id = body?.object?.id;
    if (typeof id !== 'string' || !/^[\w-]{1,80}$/.test(id)) return;
    // Содержимому уведомления не доверяем: состояние запрашиваем у ЮKassa сами.
    if (body.event === 'refund.succeeded') {
      const r = await gateway.getRefund(id);
      if (r.status === 'succeeded' && r.payment_id) await sync(r.payment_id);
    } else if (['payment.succeeded', 'payment.canceled'].includes(body.event)) {
      await sync(id);
    }
  }

  async function status(user, id) {
    if (!isUuid(id)) throw new AppError(404, 'not_found', 'Платёж не найден.');
    let p = await db.one('SELECT * FROM payments WHERE id=$1 AND user_id=$2', [id, user.id]);
    if (!p) throw new AppError(404, 'not_found', 'Платёж не найден.');
    if (p.status === 'pending' && p.provider_id) {
      try { p = (await sync(p.provider_id)) || p; } catch (e) { log('payment sync failed', e.status); }
    }
    return { id: p.id, status: p.status, plan: p.plan };
  }

  async function cancelAutoRenew(user, meta = {}) {
    return db.tx(async (t) => {
      await t.lockUser(user.id);
      const off = await t.all('UPDATE subscriptions SET auto_renew=false, payment_method_id=NULL WHERE user_id=$1 AND auto_renew RETURNING id', [user.id]);
      const pend = await t.all(`UPDATE payments SET save_method=false WHERE user_id=$1 AND status='pending' AND save_method RETURNING id`, [user.id]);
      if (off.length || pend.length) await consent(t, user, 'auto_renew_cancel', { subscriptions: off.map((s) => s.id), ...meta });
      const charging = await t.one(`SELECT 1 FROM payments WHERE user_id=$1 AND kind='renewal' AND status='pending'`, [user.id]);
      return { ok: true, charging: !!charging };
    });
  }

  async function chargeRenewal(p, methodId) {
    try {
      const { o } = await send(p, { methodId });
      await apply(o);
    } catch (e) {
      log('renewal failed', e.status);
      // Сетевые ошибки и 5xx повторяем позже с тем же ключом идемпотентности.
      if (e.status >= 400 && e.status < 500 && e.status !== 429) {
        await apply({ id: `failed-${p.id}`, status: 'canceled', amount: { value: (p.amount_kop / 100).toFixed(2), currency: 'RUB' }, metadata: { payment_id: p.id } });
      }
    }
  }

  async function renewDue() {
    if (!pay.autoRenew) return;
    const at = now();
    // Списываем только после того, как напоминание отправлено хотя бы за 12 часов.
    const notice = Math.min(12, cfg.pay.renewReminderHours / 2) * HOUR;
    const due = await db.all(
      `SELECT s.id, s.user_id FROM subscriptions s WHERE s.auto_renew AND s.status='active' AND s.ends_at<=$1 AND s.ends_at>$2 AND s.reminded_at<=$3
         AND NOT EXISTS (SELECT 1 FROM payments p WHERE p.renewal_of=s.id)`,
      [new Date(at.getTime() + pay.renewHoursBefore * HOUR), new Date(at - 2 * DAY), new Date(at - notice)],
    );
    for (const d of due) {
      const job = await db.tx(async (t) => {
        await t.lockUser(d.user_id);
        const s = await t.one(`SELECT s.*, p.email FROM subscriptions s LEFT JOIN payments p ON p.id=s.payment_id WHERE s.id=$1 AND s.auto_renew AND s.status='active'`, [d.id]);
        if (!s?.payment_method_id) return null;
        const p = await t.one(
          `INSERT INTO payments (user_id,plan,amount_kop,kind,renewal_of,email,created_at) VALUES ($1,$2,$3,'renewal',$4,$5,$6) ON CONFLICT DO NOTHING RETURNING *`,
          [s.user_id, s.plan, s.renew_amount_kop, s.id, s.email, at],
        );
        return p && { p, method: s.payment_method_id };
      });
      if (job) await chargeRenewal(job.p, job.method);
    }
  }

  async function reconcile() {
    const at = now();
    const rows = await db.all(`SELECT * FROM payments WHERE status='pending' AND created_at<$1 ORDER BY created_at LIMIT 200`, [new Date(at - 60e3)]);
    for (const p of rows) {
      try {
        if (p.provider_id) {
          const r = await sync(p.provider_id);
          if ((!r || r.status === 'pending') && at - p.created_at > 3 * DAY) await db.query(`UPDATE payments SET status='canceled' WHERE id=$1 AND status='pending'`, [p.id]);
        } else if (p.kind === 'renewal') {
          const s = await db.one('SELECT * FROM subscriptions WHERE id=$1', [p.renewal_of]);
          if (s?.auto_renew && s.payment_method_id && at - p.created_at < 20 * HOUR) await chargeRenewal(p, s.payment_method_id);
          else await db.query(`UPDATE payments SET status='canceled' WHERE id=$1 AND status='pending'`, [p.id]);
        } else if (at - p.created_at > HOUR) {
          await db.query(`UPDATE payments SET status='canceled' WHERE id=$1 AND status='pending'`, [p.id]);
        }
      } catch (e) { log('reconcile failed', e.status); }
    }
  }

  async function overview(user) {
    const at = now();
    const subs = await db.all(`SELECT * FROM subscriptions WHERE user_id=$1 AND status='active' AND ends_at>$2 ORDER BY starts_at`, [user.id, new Date(at - 2 * DAY)]);
    const live = subs.filter((s) => s.ends_at > at);
    const renewing = subs.find((s) => s.auto_renew);
    const payments = await db.all(`SELECT id, plan, amount_kop, status, kind, created_at FROM payments WHERE user_id=$1 AND status IN ('succeeded','refunded') ORDER BY created_at DESC LIMIT 12`, [user.id]);
    return {
      subscriptions: live.map((s) => ({ plan: s.plan, planName: planName(s.plan), startsAt: s.starts_at, endsAt: s.ends_at, current: s.starts_at <= at })),
      autoRenew: renewing ? { amount: fmtRub(renewing.renew_amount_kop), date: renewing.ends_at } : null,
      payments: payments.map((p) => ({ id: p.id, planName: planName(p.plan), amount: fmtRub(p.amount_kop), status: p.status, date: p.created_at })),
    };
  }

  return { checkout, apply, sync, webhook, status, cancelAutoRenew, renewDue, reconcile, overview };
}
