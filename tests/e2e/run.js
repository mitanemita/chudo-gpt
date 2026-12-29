// Сквозная проверка в браузере на компьютере и телефоне.
// E2E_URL=http://localhost:3000 — проверить уже запущенное демо; иначе поднимается своё.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { chromium, devices } from 'playwright-core';

let ctx, n8n, base = process.env.E2E_URL;
if (!base) {
  const { loadConfig } = await import('../../src/config.js');
  const { createApp } = await import('../../src/app.js');
  const { startLocalN8n } = await import('../../scripts/local-n8n.js');
  const { DB } = await import('../helpers.js');
  const secret = 'e'.repeat(40);
  let internal;
  n8n = await startLocalN8n({ secret, appUrl: () => internal });
  base = 'http://localhost:3100';
  ctx = await createApp(loadConfig({ APP_ENV: 'test', DEMO_MODE: 'true', PORT: '3100', DATABASE_URL: DB, INTERNAL_SECRET: secret, N8N_WEBHOOK_URL: n8n.url, CAPTCHA_ENABLED: 'false', RATE_LIMIT_PER_MINUTE: '10000' }), { demoDelay: 100 });
  internal = await ctx.internal.listen({ host: '127.0.0.1', port: 0 });
  await ctx.app.listen({ host: '127.0.0.1', port: 3100 });
}
const shots = process.env.E2E_SHOTS;
if (shots) fs.mkdirSync(shots, { recursive: true });
const exe = process.env.CHROME_PATH || ['/usr/local/bin/google-chrome', '/usr/bin/google-chrome', '/usr/bin/chromium'].find((p) => fs.existsSync(p));
const browser = await chromium.launch({ executablePath: exe, args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', '--no-sandbox'] });

async function scenario(name, opts) {
  const context = await browser.newContext({ ...opts, locale: 'ru-RU', permissions: ['microphone', 'clipboard-read', 'clipboard-write'] });
  const page = await context.newPage();
  page.setDefaultTimeout(20000);
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => { if (m.type() === 'error' && /Content Security Policy/.test(m.text())) errors.push(m.text()); });
  const b = (n) => page.getByRole('button', { name: n, exact: typeof n === 'string' });
  const nav = (n) => page.locator('#nav').getByRole('link', { name: n, exact: true }).click();
  const see = (t) => page.getByText(t).first().waitFor();
  const answers = (n) => page.locator('.msg.assistant:not(.waiting)').nth(n - 1).waitFor();
  const shot = async (s) => {
    const over = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    assert.ok(over <= 0, `${name}/${s}: горизонтальная прокрутка ${over}px`);
    if (shots) await page.screenshot({ path: `${shots}/${name}-${s}.png`, fullPage: true });
  };
  const captcha = async () => {
    const q = page.locator('label[for=cap]');
    await page.locator('.msg.assistant:not(.waiting), label[for=cap]').first().waitFor();
    if (await q.count()) {
      const [, x, y] = (await q.textContent()).match(/(\d+) \+ (\d+)/);
      await page.fill('#cap', String(+x + +y));
      await b('Подтвердить').click();
    }
  };

  await page.goto(base);
  await see('ДЕМО-РЕЖИМ');
  await b('Войти в демо').click();
  await see('отметьте обе галочки');
  await shot('login');
  await page.check('#c-terms'); await page.check('#c-data');
  await b('Войти в демо').click();
  await see('Сегодня осталось 5 вопросов');
  await shot('home');

  await b('Спросить').click();
  await see('Напишите вопрос.');
  await page.getByRole('button', { name: /Объяснить документ/ }).click();
  await see('доступно на тарифе');

  await b('Похоже ли это на обман').click();
  await page.fill('#q', 'Мне пришло СМС: карта заблокирована, срочно позвоните');
  await b('Спросить').click();
  await answers(1);
  await b('Скопировать').click();
  await b('Скопировано').waitFor();
  await shot('chat');
  await b('Объяснить проще').click();
  await answers(2);
  await b('Новый вопрос').click();

  await b('Сказать голосом').click();
  await b('Закончить запись').waitFor();
  await page.waitForTimeout(1200);
  await b('Закончить запись').click();
  await see('Проверьте текст');
  assert.match(await page.inputValue('#q'), /картошки/);
  await b('Найти в интернете').click();
  await b('Найти ответ').click();
  await captcha();
  await see('Источники');
  await b('Новый вопрос').click();
  await page.fill('#q', 'Ещё вопрос');
  await b('Спросить').click();
  await page.locator('#flash.error').waitFor();

  await nav('История');
  await page.locator('.list a').first().waitFor();
  assert.equal(await page.locator('.list li').count(), 2);
  await shot('history');
  await page.locator('.list a').first().click();
  await see('Источники');
  await nav('История');
  await b('Удалить').first().click();
  await page.getByRole('dialog').getByRole('button', { name: 'Удалить' }).click();
  await see('Разговор удалён');

  await nav('Тариф');
  await shot('plans');
  const pro = page.locator('[data-plan=pro] button');
  await pro.click();
  assert.equal(await page.isChecked('#renew'), false);
  await page.fill('#email', 'test@example.ru');
  await page.check('#offer');
  await b(/Перейти к оплате/).click();
  await b('Отменить оплату').click();
  await see('Оплата не прошла');
  await pro.click();
  await page.check('#offer'); await page.check('#renew');
  await shot('checkout');
  await b(/Перейти к оплате/).click();
  await b('Оплатить (тест)').click();
  await see('Оплата прошла');
  await b('Отключить автопродление').click();
  await see('Автопродление отключено');

  await nav('Вопрос');
  await b('Добавить файл').click();
  const [fc] = await Promise.all([page.waitForEvent('filechooser'), b('Понятно, выбрать').click()]);
  await fc.setFiles({ name: 'dogovor.txt', mimeType: 'text/plain', buffer: Buffer.from('Договор аренды квартиры. '.repeat(3000)) });
  await see('Файл длинный');
  await b('Спросить').click();
  await answers(1);
  await b('Новый вопрос').click();
  await b('Открытка к празднику').click();
  await page.fill('#q', 'Букет тюльпанов');
  await b('Нарисовать').click();
  await see('Изображение создано нейросетью');
  await page.waitForFunction(() => document.querySelector('.msg img')?.naturalWidth > 0);
  await shot('image');

  await nav('Помощь');
  await see('Связаться с человеком');
  await shot('help');
  await nav('Профиль');
  await b('Удалить аккаунт').click();
  await b('Да, удалить').click();
  await see('Аккаунт удалён');
  assert.deepEqual(errors, []);
  await context.close();
  console.log(`ok: ${name}`);
}

try {
  await scenario('desktop', { viewport: { width: 1280, height: 900 } });
  await scenario('mobile', { ...devices['Pixel 5'] });
} finally {
  await browser.close();
  if (ctx) { await n8n.close(); await ctx.close(); }
}
