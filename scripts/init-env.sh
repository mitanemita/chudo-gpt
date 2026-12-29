#!/bin/sh
# Создаёт .env и заполняет внутренние пароли случайными значениями.
set -e
cd "$(dirname "$0")/.."
[ -e .env ] && { echo ".env уже существует"; exit 1; }
umask 077
cp .env.example .env
for k in APP_SECRET INTERNAL_SECRET POSTGRES_PASSWORD APP_DB_PASSWORD N8N_DB_PASSWORD BACKUP_PASSPHRASE N8N_ENCRYPTION_KEY N8N_OWNER_PASSWORD; do
  sed -i "s|^$k=.*|$k=Aa1$(openssl rand -hex 24)|" .env
done
echo "Создан .env. Заполните домен, реквизиты и ключи поставщиков."
