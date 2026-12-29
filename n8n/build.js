// Собирает JSON-сценарии n8n из кода в n8n/src.
import fs from 'node:fs';
import crypto from 'node:crypto';
import { pathToFileURL } from 'node:url';

const src = (f) => fs.readFileSync(new URL(`./src/${f}`, import.meta.url), 'utf8');
const APP = 'http://app:3001';
const cred = { httpHeaderAuth: { id: 'internalAuth0001', name: 'Internal app auth' } };
const uid = (s) => {
  const h = crypto.createHash('md5').update(s).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
};

function workflow(id, name, nodes, links) {
  const connections = {};
  for (const [from, to, out = 0] of links) {
    connections[from] ??= { main: [] };
    while (connections[from].main.length <= out) connections[from].main.push([]);
    connections[from].main[out].push({ node: to, type: 'main', index: 0 });
  }
  return {
    id, name, active: true,
    nodes: nodes.map((n, i) => ({ id: uid(id + n.name), position: [i * 240, 0], ...n })),
    connections,
    settings: { executionOrder: 'v1', saveDataErrorExecution: 'none', saveDataSuccessExecution: 'none', saveManualExecutions: false, saveExecutionProgress: false, timezone: 'Europe/Moscow' },
  };
}
const code = (name, jsCode) => ({ name, type: 'n8n-nodes-base.code', typeVersion: 2, parameters: { jsCode } });
const http = (name, method, path, body, extra = {}) => ({
  name, type: 'n8n-nodes-base.httpRequest', typeVersion: 4.2, credentials: cred,
  parameters: {
    method, url: APP + path, authentication: 'genericCredentialType', genericAuthType: 'httpHeaderAuth',
    ...(body ? { sendBody: true, specifyBody: 'json', jsonBody: body } : {}),
    options: { timeout: 180000 },
  },
  ...extra,
});
const webhook = (path) => ({ name: 'Webhook', type: 'n8n-nodes-base.webhook', typeVersion: 2, webhookId: uid(path), credentials: cred, parameters: { httpMethod: 'POST', path, authentication: 'headerAuth', responseMode: 'lastNode', options: {} } });
const schedule = (rule) => ({ name: 'Schedule', type: 'n8n-nodes-base.scheduleTrigger', typeVersion: 1.2, parameters: { rule: { interval: [rule] } } });

const chat = workflow('chatWorkflow0001', 'Ответ помощника', [
  webhook('chat'),
  code('Prepare', `${src('prepare.js')}\nreturn [{ json: prepare($input.first().json.body) }];`),
  http('Primary model', 'POST', '/internal/model/primary', '={{ JSON.stringify($json) }}', { onError: 'continueRegularOutput' }),
  { name: 'Need fallback', type: 'n8n-nodes-base.if', typeVersion: 1, parameters: { conditions: { boolean: [{ value1: "={{ !$json.ok && $('Prepare').first().json.hasFallback }}", value2: true }] } } },
  http('Fallback model', 'POST', '/internal/model/fallback', "={{ JSON.stringify($('Prepare').first().json) }}", { onError: 'continueRegularOutput' }),
  code('Result', 'const r = $input.first().json;\nreturn [{ json: r.ok ? { ok: true, provider: r.provider } : { ok: false } }];'),
], [['Webhook', 'Prepare'], ['Prepare', 'Primary model'], ['Primary model', 'Need fallback'], ['Need fallback', 'Fallback model', 0], ['Need fallback', 'Result', 1], ['Fallback model', 'Result']]);

const reminders = workflow('remindWorkflow01', 'Напоминания о подписке', [
  schedule({ field: 'hours', hoursInterval: 1 }),
  webhook('reminders'),
  http('Load due', 'GET', '/internal/reminders'),
  code('Compose', `${src('reminders.js')}\nreturn [{ json: { items: composeReminders($input.first().json) } }];`),
  http('Deliver', 'POST', '/internal/reminders/deliver', '={{ JSON.stringify($json) }}'),
], [['Schedule', 'Load due'], ['Webhook', 'Load due'], ['Load due', 'Compose'], ['Compose', 'Deliver']]);

const report = workflow('reportWorkflow01', 'Ежедневный отчёт', [
  schedule({ field: 'cronExpression', expression: '0 9 * * *' }),
  webhook('report'),
  http('Load stats', 'GET', '/internal/report'),
  code('Compose', `${src('report.js')}\nreturn [{ json: composeReport($input.first().json) }];`),
  http('Send', 'POST', '/internal/report/send', '={{ JSON.stringify($json) }}'),
], [['Schedule', 'Load stats'], ['Webhook', 'Load stats'], ['Load stats', 'Compose'], ['Compose', 'Send']]);

export const WORKFLOWS = { chat, reminders, report };

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  for (const [k, w] of Object.entries(WORKFLOWS)) fs.writeFileSync(new URL(`./workflows/${k}.json`, import.meta.url), JSON.stringify(w, null, 2) + '\n');
}
