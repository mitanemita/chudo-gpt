import fs from 'node:fs';
import { ENV_GROUPS } from '../src/env-spec.js';

const root = (f) => new URL(`../${f}`, import.meta.url);
const q = (v) => (/[\s#"'{]/.test(v) ? `'${v}'` : v);
let ex = '# Настройки сервера. Скопируйте в .env (scripts/init-env.sh сделает это и создаст пароли).\n# Закомментированные строки используют значение по умолчанию.\n';
let md = '';
for (const [group, vars] of ENV_GROUPS) {
  ex += `\n# ===== ${group} =====\n`;
  md += `\n### ${group}\n\n| Переменная | По умолчанию | Описание |\n|---|---|---|\n`;
  for (const [k, def, example, desc] of vars) {
    ex += `# ${desc.replaceAll('`', '')}\n${example ? `${k}=${q(example)}` : def ? `# ${k}=${q(def)}` : `${k}=`}\n`;
    md += `| \`${k}\` | ${def ? `\`${def}\`` : '—'} | ${desc.replaceAll('|', '\\|')} |\n`;
  }
}
fs.writeFileSync(root('.env.example'), ex);
const readme = fs.readFileSync(root('README.md'), 'utf8');
fs.writeFileSync(root('README.md'), readme.replace(/<!-- ENV:BEGIN -->[\s\S]*<!-- ENV:END -->/, () => `<!-- ENV:BEGIN -->\n${md}\n<!-- ENV:END -->`));
