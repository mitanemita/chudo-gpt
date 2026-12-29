import fs from 'node:fs';
import path from 'node:path';
import { escapeHtml as e } from './util.js';

export const LEGAL = { offer: 'Оферта', privacy: 'Политика обработки персональных данных', consent: 'Согласие на обработку персональных данных', autorenew: 'Условия автопродления', refund: 'Правила возврата', rules: 'Правила использования' };

export function layout(cfg, title, body) {
  const banner = cfg.demo ? '<div class="demo-banner">ДЕМО-РЕЖИМ: ответы, вход и оплата ненастоящие</div>' : '';
  return `<!doctype html><html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${e(title)} — ${e(cfg.appName)}</title><link rel="icon" href="/favicon.svg"><link rel="stylesheet" href="/style.css"></head><body>${banner}<main class="doc"><p><a href="/">← Вернуться в ${e(cfg.appName)}</a></p>${body}</main></body></html>`;
}

export function legalPage(cfg, slug) {
  if (!Object.hasOwn(LEGAL, slug)) return null;
  const file = path.join(cfg.legalDir, `${slug}.md`);
  if (!fs.existsSync(file)) return null;
  const vars = { APP_NAME: cfg.appName, SELLER_NAME: cfg.seller.name, SELLER_INN: cfg.seller.inn, SELLER_OGRN: cfg.seller.ogrn, SUPPORT_EMAIL: cfg.support.email, SITE: cfg.publicUrl, RETENTION_DAYS: cfg.retentionDays, PERIOD_DAYS: cfg.tariffs.periodDays, VERSION: cfg.termsVersion };
  const text = fs.readFileSync(file, 'utf8').replace(/\{\{(\w+)\}\}/g, (m, k) => vars[k] ?? m);
  const html = text.trim().split(/\n\s*\n/).map((b) => {
    b = b.trim();
    if (b.startsWith('## ')) return `<h2>${e(b.slice(3))}</h2>`;
    if (b.startsWith('# ')) return `<h1>${e(b.slice(2))}</h1>`;
    if (b.startsWith('> ')) return `<p class="notice">${e(b.slice(2))}</p>`;
    return `<p>${e(b)}</p>`;
  }).join('\n');
  return layout(cfg, LEGAL[slug], html);
}
