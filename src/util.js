import crypto from 'node:crypto';

export class AppError extends Error {
  constructor(status, code, message, extra = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}

export const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');
export const hmac = (key, s) => crypto.createHmac('sha256', key).update(s).digest('hex');
export const token = (n = 32) => crypto.randomBytes(n).toString('base64url');
export const safeEqual = (a, b) => crypto.timingSafeEqual(Buffer.from(sha256(String(a))), Buffer.from(sha256(String(b))));
export const isUuid = (s) => typeof s === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s);
export const isEmail = (s) => typeof s === 'string' && s.length <= 254 && /^[^\s@<>"',;]+@[^\s@<>"',;]+\.[^\s@<>"',;]{2,}$/.test(s);
export const cleanText = (s) => (typeof s === 'string' ? s.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '').trim() : '');
export const escapeHtml = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

// Москва живёт в UTC+3 без перехода на летнее время.
const MSK = 3 * 3600e3;
export const HOUR = 3600e3;
export const DAY = 24 * HOUR;
export const mskDayStart = (d) => new Date(Math.floor((d.getTime() + MSK) / DAY) * DAY - MSK);
export function mskMonthStart(d, shift = 0) {
  const m = new Date(d.getTime() + MSK);
  return new Date(Date.UTC(m.getUTCFullYear(), m.getUTCMonth() + shift, 1) - MSK);
}
export const mskDateKey = (d) => new Date(d.getTime() + MSK).toISOString().slice(0, 10);
export const fmtTime = (d) => new Intl.DateTimeFormat('ru-RU', { timeZone: 'Europe/Moscow', hour: '2-digit', minute: '2-digit' }).format(d);
export const fmtDate = (d) => new Intl.DateTimeFormat('ru-RU', { timeZone: 'Europe/Moscow', day: 'numeric', month: 'long' }).format(d);
export const fmtRub = (kop) => `${new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 2 }).format(kop / 100)} ₽`;

export function plural(n, [one, few, many]) {
  const a = Math.abs(n) % 100;
  const b = a % 10;
  if (a > 10 && a < 20) return many;
  if (b === 1) return one;
  if (b >= 2 && b <= 4) return few;
  return many;
}

function luhn(digits) {
  let sum = 0;
  for (let i = 0; i < digits.length; i++) {
    let d = Number(digits[digits.length - 1 - i]);
    if (i % 2) { d *= 2; if (d > 9) d -= 9; }
    sum += d;
  }
  return sum % 10 === 0;
}

/** Скрывает номера карт и телефонов (и почту, если нужно) перед отправкой поставщику. */
export function maskPii(text, { email = false } = {}) {
  let out = text.replace(/(?<!\d)\d(?:[ -]?\d){12,18}(?!\d)/g, (m) => {
    const digits = m.replace(/\D/g, '');
    return digits.length >= 16 || luhn(digits) ? '[номер карты скрыт]' : m;
  });
  out = out.replace(/(?<![\d\w])(?:\+7|8|7)[\s(-]*\d{3}[\s)-]*\d{3}[\s-]*\d{2}[\s-]*\d{2}(?!\d)/g, '[телефон скрыт]');
  out = out.replace(/(?<![\d\w])9\d{2}[\s-]?\d{3}[\s-]?\d{2}[\s-]?\d{2}(?!\d)/g, '[телефон скрыт]');
  if (email) out = out.replace(/[^\s@]+@[^\s@]+\.[^\s@]+/g, '');
  return out;
}
