#!/bin/sh
set -e
umask 077

case "$INTERNAL_SECRET" in *[!A-Za-z0-9_-]*|"") echo "INTERNAL_SECRET: допустимы только A-Z a-z 0-9 _ -"; exit 1;; esac

# Владелец задаётся до запуска, поэтому интерфейс никогда не открыт без пароля.
N8N_INSTANCE_OWNER_PASSWORD_HASH=$(node -e '
  const fs = require("fs");
  const base = "/usr/local/lib/node_modules/n8n/node_modules/.pnpm/";
  const dir = fs.readdirSync(base).find((d) => d.startsWith("bcryptjs@"));
  const bcrypt = require(base + dir + "/node_modules/bcryptjs");
  const pw = process.env.N8N_OWNER_PASSWORD || "";
  if (pw.length < 8) { console.error("N8N_OWNER_PASSWORD слишком короткий"); process.exit(1); }
  process.stdout.write(bcrypt.hashSync(pw, 10));
')
export N8N_INSTANCE_OWNER_PASSWORD_HASH N8N_INSTANCE_OWNER_MANAGED_BY_ENV=true \
  N8N_INSTANCE_OWNER_EMAIL="$N8N_OWNER_EMAIL" N8N_INSTANCE_OWNER_FIRST_NAME=Admin N8N_INSTANCE_OWNER_LAST_NAME=Owner
unset N8N_OWNER_PASSWORD

# Учётные данные для связи n8n с приложением.
cat > /tmp/creds.json <<EOF
[{"id":"internalAuth0001","name":"Internal app auth","type":"httpHeaderAuth","data":{"name":"X-Internal-Secret","value":"${INTERNAL_SECRET}"}}]
EOF
n8n import:credentials --input=/tmp/creds.json
rm -f /tmp/creds.json
unset INTERNAL_SECRET

# Сценарии из репозитория загружаются при каждом запуске.
n8n import:workflow --separate --input=/workflows
for id in chatWorkflow0001 remindWorkflow01 reportWorkflow01; do
  n8n publish:workflow --id="$id"
done

exec /docker-entrypoint.sh
