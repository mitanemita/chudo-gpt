// Составляет тексты напоминаний о подписке.
function composeReminders(data) {
  return (data.items || []).map((s) => {
    const text = s.autoRenew
      ? `Напоминаем: ${s.chargeDate} с вашей карты спишется ${s.amount} за продление тарифа «${s.planName}» на ${s.periodDays} дней. Отключить автопродление можно в разделе «Тариф».`
      : `Тариф «${s.planName}» действует до ${s.endDate}. Чтобы продолжить пользоваться им, продлите подписку в разделе «Тариф». Сами мы деньги не спишем.`;
    return {
      subscriptionId: s.id,
      subject: s.autoRenew ? `${data.appName}: скоро автопродление` : `${data.appName}: подписка скоро закончится`,
      text,
      emailText: `Здравствуйте!\n\n${text}\n\n${data.url}/#/plans`,
    };
  });
}
