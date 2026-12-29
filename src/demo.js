// Заглушки демо-режима. Подключаются только при DEMO_MODE=true вне production.
import crypto from 'node:crypto';
import sharp from 'sharp';
import { ProviderError, hasImages, paymentBody } from './providers.js';
import { escapeHtml, hmac, safeEqual } from './util.js';

const ANSWERS = {
  greeting: 'Вот тёплый вариант поздравления:\n\nС днём рождения! От всей души желаю вам крепкого здоровья, спокойных дней и радостных встреч с близкими. Пусть дома всегда будет уютно, а рядом будут люди, на которых можно положиться. Счастья вам и долгих лет!',
  explain: 'Если сказать простыми словами, речь идёт о том, что сложное понятие можно разложить на несколько понятных шагов.\n\n1. Сначала определим, о чём идёт речь.\n2. Затем посмотрим, как это касается вас.\n3. В конце решим, нужно ли что-то делать.\n\nНапишите, какая часть осталась непонятной, и я объясню её подробнее.',
  appeal: 'Вот черновик вежливого обращения:\n\nЗдравствуйте! Прошу вас разобраться в ситуации, которую я описываю ниже. [Коротко опишите, что и когда произошло.] Буду благодарен за ответ в установленный срок.\n\nС уважением, [ваше имя].\n\nЭто помощь с текстом. По юридическим вопросам лучше обратиться к юристу.',
  cook: 'Предлагаю приготовить овощное рагу с картофелем.\n\n1. Нарежьте картофель, морковь и лук.\n2. Обжарьте лук с морковью 5 минут.\n3. Добавьте картофель и полстакана воды.\n4. Тушите под крышкой 25 минут, в конце посолите.\n\nПолучится сытно и недорого.',
  garden: 'На даче сейчас главное — беречь растения от холода.\n\n1. Проверьте, укрыты ли многолетники.\n2. После сильного снегопада стряхните снег с веток.\n3. Составьте список семян на весну.\n\nРасскажите, что именно вы выращиваете, и я подскажу точнее.',
  scam: 'Будьте осторожны: такие сообщения часто присылают мошенники.\n\n1. Не называйте никому коды из СМС и данные карты.\n2. Не переходите по ссылкам из сообщения.\n3. Положите трубку и сами позвоните по номеру с обратной стороны карты или на официальном сайте.\n\nЕсли вы уже передали данные, сразу позвоните в банк.',
  phone: 'Давайте попробуем по шагам.\n\n1. Откройте на телефоне «Настройки» — значок шестерёнки.\n2. Нажмите на строку поиска вверху и введите, что хотите найти.\n3. Выберите нужный пункт из списка.\n\nЕсли не получится, напишите марку телефона и что вы видите на экране.',
  document: 'Это пример ответа по документу. В настоящем режиме здесь будет пересказ вашего файла простыми словами: о чём документ, какие в нём сроки и суммы и на что обратить внимание.',
  photo: 'Это пример ответа по фотографии. В настоящем режиме здесь будет описание того, что изображено или написано на снимке.',
  simpler: 'Если совсем коротко: начните с самого простого шага и не торопитесь. Если что-то непонятно, спросите меня ещё раз.',
  general: 'Хороший вопрос. Я отвечаю в демонстрационном режиме, поэтому показываю только пример.\n\nКогда будет подключена настоящая нейросеть, здесь появится короткий и понятный ответ именно на ваш вопрос.',
};

const textOf = (c) => (Array.isArray(c) ? c.filter((x) => x.type === 'text').map((x) => x.text).join('\n') : c);

export function demoLlm(name, p, state) {
  return {
    name, model: p.model, supportsImages: true,
    cost: (i, o) => (i * p.priceIn + o * p.priceOut) / 1e6,
    async chat({ messages, scenario }) {
      if (state.failAll || (name === 'primary' && state.failPrimary)) throw new ProviderError(name, 503);
      if (state.delayMs) await new Promise((r) => setTimeout(r, state.delayMs));
      const last = textOf(messages.at(-1).content);
      let text = ANSWERS[scenario] || ANSWERS.general;
      if (hasImages(messages) && scenario !== 'document') text = ANSWERS.photo;
      if (last.includes('<search_results>')) text = 'По данным из интернета (это демонстрационный пример): полезную информацию лучше сверять на официальных сайтах. Ниже я оставил ссылки на источники.';
      const chars = messages.reduce((n, m) => n + textOf(m.content).length, 0);
      return { text, tokensIn: Math.ceil(chars / 2.5), tokensOut: Math.ceil(text.length / 2.5), reasoning: 0 };
    },
  };
}

export const demoAsr = (state) => ({
  model: 'demo-asr',
  async transcribe() {
    if (state.failAll) throw new ProviderError('asr', 503);
    return 'Что приготовить на ужин из картошки и капусты?';
  },
});

export const demoSearch = (state) => ({
  model: 'demo-search',
  async search() {
    if (state.failAll) throw new ProviderError('search', 503);
    return [
      { title: 'Портал государственных услуг', url: 'https://www.gosuslugi.ru/', snippet: 'Демонстрационный результат поиска.' },
      { title: 'Банк России', url: 'https://www.cbr.ru/', snippet: 'Демонстрационный результат поиска.' },
    ];
  },
});

export const demoImage = (state) => ({
  model: 'demo-image',
  async generate(prompt) {
    if (state.failAll) throw new ProviderError('image', 503);
    const hue = crypto.createHash('md5').update(prompt).digest()[0];
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="768" height="768">
      <defs><linearGradient id="g" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="hsl(${hue},70%,70%)"/><stop offset="1" stop-color="#fde7c8"/></linearGradient></defs>
      <rect width="768" height="768" fill="url(#g)"/><circle cx="560" cy="220" r="90" fill="#ffd166"/>
      <path d="M0 560 Q200 420 400 540 T768 500 V768 H0Z" fill="#5b8c5a"/><path d="M0 640 Q300 560 768 650 V768 H0Z" fill="#3f6f4a"/>
      <text x="384" y="720" font-size="34" text-anchor="middle" fill="#fff" font-family="sans-serif">${escapeHtml('Пример картинки')}</text></svg>`;
    return sharp(Buffer.from(svg)).png().toBuffer();
  },
});

export function demoPayments(db, cfg) {
  const load = async (id) => {
    const r = await db.one('SELECT body FROM demo_payments WHERE id=$1', [id]);
    if (!r) throw new ProviderError('yookassa', 404);
    return r.body;
  };
  const save = (o) => db.query('INSERT INTO demo_payments VALUES ($1,$2) ON CONFLICT (id) DO UPDATE SET body=$2', [o.id, o]);
  const succeed = (o) => {
    o.status = 'succeeded';
    o.paid = true;
    o.payment_method = o.payment_method || { id: `pm-${o.id}`, type: 'bank_card', saved: !!o.save };
  };
  return {
    async create(args) {
      const id = `demo-${args.id}`;
      const existing = await db.one('SELECT body FROM demo_payments WHERE id=$1', [id]);
      if (existing) return existing.body;
      const b = paymentBody(cfg.pay, args);
      const o = { id, status: 'pending', paid: false, test: true, amount: b.amount, metadata: b.metadata, description: b.description, save: !!b.save_payment_method, returnUrl: args.returnUrl };
      if (b.payment_method_id) {
        o.payment_method = { id: b.payment_method_id, type: 'bank_card', saved: true };
        succeed(o);
      } else o.confirmation = { type: 'redirect', confirmation_url: `${cfg.publicUrl}/demo/pay/${id}` };
      await save(o);
      return o;
    },
    get: load,
    async getRefund(id) { return load(id); },
    async settle(id, ok) {
      const o = await load(id);
      if (o.status === 'pending') {
        if (ok) succeed(o); else o.status = 'canceled';
        await save(o);
      }
      return o;
    },
    async refund(id) {
      const o = await load(id);
      o.refunded_amount = o.amount;
      await save(o);
      const r = { id: `refund-${id}`, payment_id: id, status: 'succeeded', amount: o.amount };
      await save(r);
      return r;
    },
  };
}

export function demoCaptcha(secret) {
  return {
    kind: 'demo',
    challenge() {
      const a = 2 + crypto.randomInt(8);
      const b = 1 + crypto.randomInt(9);
      const exp = Date.now() + 10 * 60e3;
      return { question: `Сколько будет ${a} + ${b}?`, challenge: `${exp}:${hmac(secret, `${exp}:${a + b}`)}` };
    },
    async verify(tok) {
      if (typeof tok !== 'string') return false;
      const [exp, sig, ans] = tok.split(':');
      return Number(exp) > Date.now() && safeEqual(sig || '', hmac(secret, `${exp}:${String(ans).trim()}`));
    },
  };
}
