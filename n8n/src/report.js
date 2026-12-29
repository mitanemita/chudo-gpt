// Составляет ежедневный отчёт владельцу.
function composeReport(r) {
  const rub = (n) => `${Number(n || 0).toFixed(2)} ₽`;
  const lines = [
    `Отчёт «${r.appName}» за ${r.date}`,
    '',
    `Новых пользователей: ${r.newUsers} (всего ${r.totalUsers})`,
    `Активных подписок: ${r.activeSubs}`,
    `Оплат: ${r.payments} на ${rub(r.revenue)}, из них автопродлений: ${r.renewals}`,
    `Неудачных автопродлений: ${r.failedRenewals}`,
    `Возвраты: ${rub(r.refunds)}`,
    `Расход на нейросети: ${rub(r.cost)} (бесплатный тариф: ${rub(r.freeCost)})`,
    `Токены: вход ${r.tokensIn}, выход ${r.tokensOut}, рассуждения ${r.tokensReasoning}`,
    `Ответов через резервную модель: ${r.fallbackCalls}`,
    '',
    'По видам:',
    ...(r.byKind || []).map((k) => `  ${k.kind}: ${k.count} — ${rub(k.cost)}`),
  ];
  if (r.alerts && r.alerts.length) lines.push('', 'Предупреждения:', ...r.alerts.map((a) => `  ${a}`));
  return { subject: `${r.appName}: отчёт за ${r.date}`, text: lines.join('\n') };
}
