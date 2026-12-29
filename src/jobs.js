import nodemailer from 'nodemailer';
import { DAY, HOUR, fmtDate, fmtRub, fmtTime, isUuid, mskDateKey, mskDayStart } from './util.js';

export function createMailer(cfg, log) {
  const outbox = [];
  const transport = cfg.smtp && nodemailer.createTransport({
    host: cfg.smtp.host, port: cfg.smtp.port, secure: cfg.smtp.secure, requireTLS: !cfg.smtp.secure && cfg.prod,
    auth: cfg.smtp.user ? { user: cfg.smtp.user, pass: cfg.smtp.password } : undefined,
    connectionTimeout: 10000, socketTimeout: 20000,
  });
  return {
    outbox,
    async send(to, subject, text) {
      if (!to) return false;
      if (!transport) {
        if (cfg.demo) { outbox.push({ to, subject, text }); if (outbox.length > 50) outbox.shift(); return true; }
        return false;
      }
      try {
        await transport.sendMail({ from: { name: cfg.appName, address: cfg.smtp.from }, to, subject: subject.replace(/[\r\n]/g, ' '), text });
        return true;
      } catch (e) { log('smtp failed', e.code); return false; }
    },
  };
}

export function createJobs({ db, cfg, limits, billing, mailer, now, log }) {
  const owner = cfg.reportEmail || (cfg.demo ? 'owner@example.ru' : '');

  async function notify(userId, subject, text, emailText = text) {
    const u = await db.one('SELECT email FROM users WHERE id=$1', [userId]);
    if (!u) return;
    await db.query('INSERT INTO notifications (user_id,text,created_at) VALUES ($1,$2,$3)', [userId, text, now()]);
    await mailer.send(u.email, subject, emailText);
  }

  async function alert(key, text) {
    const r = await db.query('INSERT INTO alerts (key,text,created_at) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING', [key, text, now()]);
    if (r.rowCount) {
      log('alert', key);
      await mailer.send(owner, `${cfg.appName}: предупреждение`, text);
    }
  }

  let lastCheck = 0;
  async function checkBudget(force = false) {
    if (!force && Date.now() - lastCheck < 15000) return;
    lastCheck = Date.now();
    const at = now();
    const day = mskDateKey(at);
    const s = await limits.spendToday(db, at);
    const { daily, alertPercent } = cfg.budget;
    if (s.total >= (daily * alertPercent) / 100) await alert(`budget:${day}`, `Израсходовано ${s.total.toFixed(0)} ₽ из дневного потолка ${daily} ₽.`);
    if (s.total >= daily) await alert(`budget-stop:${day}`, `Достигнут дневной потолок расходов ${daily} ₽. Ответы приостановлены до полуночи.`);
    if (s.free >= (await limits.freeDailyBudget(db, at))) await alert(`free-stop:${day}`, 'Исчерпан дневной бюджет бесплатного тарифа. Бесплатные вопросы приостановлены до полуночи.');
  }

  async function dueReminders() {
    const at = now();
    const rows = await db.all(
      `SELECT * FROM subscriptions s WHERE status='active' AND reminded_at IS NULL AND ends_at>$1
         AND ((auto_renew AND ends_at<=$2) OR (NOT auto_renew AND ends_at<=$3))
         AND NOT EXISTS (SELECT 1 FROM subscriptions n WHERE n.user_id=s.user_id AND n.status='active' AND n.starts_at>=s.ends_at)
       LIMIT 500`,
      [at, new Date(at.getTime() + (cfg.pay.renewReminderHours + cfg.pay.renewHoursBefore) * HOUR), new Date(at.getTime() + cfg.pay.reminderDays * DAY)],
    );
    return {
      appName: cfg.appName, url: cfg.publicUrl,
      items: rows.map((s) => {
        const charge = new Date(s.ends_at.getTime() - cfg.pay.renewHoursBefore * HOUR);
        return { id: s.id, autoRenew: s.auto_renew, planName: cfg.tariffs.plans[s.plan].name, amount: s.auto_renew ? fmtRub(s.renew_amount_kop) : '', endDate: fmtDate(s.ends_at), chargeDate: `${fmtDate(charge)} около ${fmtTime(charge)}`, periodDays: cfg.tariffs.periodDays };
      }),
    };
  }

  async function deliverReminders(items) {
    let sent = 0;
    for (const i of Array.isArray(items) ? items : []) {
      if (!isUuid(i.subscriptionId) || typeof i.text !== 'string') continue;
      const s = await db.one('UPDATE subscriptions SET reminded_at=$2 WHERE id=$1 AND reminded_at IS NULL RETURNING user_id', [i.subscriptionId, now()]);
      if (!s) continue;
      await notify(s.user_id, String(i.subject || cfg.appName), i.text, String(i.emailText || i.text));
      sent++;
    }
    return { sent };
  }

  async function reportData() {
    const to = mskDayStart(now());
    const from = new Date(to - DAY);
    const r = [from, to];
    const u = await db.one('SELECT count(*)::int AS total, count(*) FILTER (WHERE created_at>=$1 AND created_at<$2)::int AS new FROM users', r);
    const subs = await db.one(`SELECT count(DISTINCT user_id)::int AS n FROM subscriptions WHERE status='active' AND starts_at<=$1 AND ends_at>$1`, [now()]);
    const p = await db.one(`SELECT count(*) FILTER (WHERE paid_at>=$1 AND paid_at<$2)::int AS n,
        coalesce(sum(amount_kop) FILTER (WHERE paid_at>=$1 AND paid_at<$2),0)::float/100 AS revenue,
        coalesce(sum(refunded_kop) FILTER (WHERE paid_at>=$1 AND paid_at<$2),0)::float/100 AS refunds,
        count(*) FILTER (WHERE kind='renewal' AND paid_at>=$1 AND paid_at<$2)::int AS renewals,
        count(*) FILTER (WHERE kind='renewal' AND status='canceled' AND created_at>=$1 AND created_at<$2)::int AS failed FROM payments`, r);
    const s = await db.one(`SELECT coalesce(sum(cost_rub),0)::float AS cost, coalesce(sum(cost_rub) FILTER (WHERE plan='free'),0)::float AS free,
        coalesce(sum(tokens_in),0)::int AS i, coalesce(sum(tokens_out),0)::int AS o, coalesce(sum(tokens_reasoning),0)::int AS rs,
        count(*) FILTER (WHERE provider='fallback')::int AS fb FROM spend WHERE created_at>=$1 AND created_at<$2`, r);
    const byKind = await db.all('SELECT kind, count(*)::int AS count, sum(cost_rub)::float AS cost FROM spend WHERE created_at>=$1 AND created_at<$2 GROUP BY kind ORDER BY kind', r);
    const alerts = await db.all('SELECT text FROM alerts WHERE created_at>=$1 AND created_at<$2', r);
    return { appName: cfg.appName, date: fmtDate(from), newUsers: u.new, totalUsers: u.total, activeSubs: subs.n, payments: p.n, revenue: p.revenue, refunds: p.refunds, renewals: p.renewals, failedRenewals: p.failed, cost: s.cost, freeCost: s.free, tokensIn: s.i, tokensOut: s.o, tokensReasoning: s.rs, fallbackCalls: s.fb, byKind, alerts: alerts.map((a) => a.text) };
  }

  async function cleanup() {
    const at = now();
    await db.query('DELETE FROM sessions WHERE expires_at<$1', [at]);
    await db.query('DELETE FROM oauth_states WHERE expires_at<$1', [at]);
    await db.query('DELETE FROM attachments WHERE expires_at<$1', [at]);
    await db.query('DELETE FROM conversations WHERE updated_at<$1', [new Date(at - cfg.retentionDays * DAY)]);
    await db.query('DELETE FROM notifications WHERE created_at<$1', [new Date(at - cfg.retentionDays * DAY)]);
    await db.query(`DELETE FROM requests WHERE status='done' AND created_at<$1`, [new Date(at - 2 * DAY)]);
    await db.query('DELETE FROM usage_events WHERE created_at<$1', [new Date(at - 70 * DAY)]);
    await db.query('UPDATE users SET signup_ip_hash=NULL WHERE signup_ip_hash IS NOT NULL AND created_at<$1', [new Date(at - 2 * DAY)]);
  }

  let running = false;
  async function tick() {
    if (running) return;
    running = true;
    for (const [name, fn] of [['reconcile', billing.reconcile], ['renew', billing.renewDue], ['cleanup', cleanup], ['budget', () => checkBudget(true)]]) {
      try { await fn(); } catch (e) { log(`job ${name} failed`, e.code || e.name); }
    }
    running = false;
  }

  return { notify, checkBudget, dueReminders, deliverReminders, reportData, sendReport: (subject, text) => mailer.send(owner, String(subject), String(text)), tick, cleanup };
}
