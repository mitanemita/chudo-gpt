#!/bin/sh
set -e

# Учётные данные для связи n8n с приложением.
umask 077
cat > /tmp/creds.json <<EOF
[{"id":"internalAuth0001","name":"Internal app auth","type":"httpHeaderAuth","data":{"name":"X-Internal-Secret","value":"${INTERNAL_SECRET}"}}]
EOF
n8n import:credentials --input=/tmp/creds.json
rm -f /tmp/creds.json

# Сценарии из репозитория загружаются при каждом запуске.
n8n import:workflow --separate --input=/workflows
for id in chatWorkflow0001 remindWorkflow01 reportWorkflow01; do
  n8n publish:workflow --id="$id"
done

# Создаём владельца, чтобы интерфейс не оставался без пароля.
(
  for i in $(seq 1 60); do
    if wget -q -O /dev/null http://127.0.0.1:5678/healthz/readiness 2>/dev/null; then break; fi
    sleep 2
  done
  node -e '
    const e = process.env;
    fetch("http://127.0.0.1:5678/rest/owner/setup", { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: e.N8N_OWNER_EMAIL, firstName: "Admin", lastName: "Owner", password: e.N8N_OWNER_PASSWORD }) })
      .then((r) => console.log("n8n owner setup:", r.status)).catch(() => console.log("n8n owner setup failed"));
  '
) &

exec /docker-entrypoint.sh
