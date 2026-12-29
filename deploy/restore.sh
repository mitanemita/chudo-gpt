#!/bin/bash
# Восстановление: docker compose exec backup bash /restore.sh /backups/<файл> [база]
# Без второго аргумента восстанавливает в проверочную базу app_restore_check.
set -euo pipefail
file="$1"; target="${2:-app_restore_check}"
if [ "$target" = "app_restore_check" ]; then
  dropdb --if-exists "$target"; createdb "$target"
fi
openssl enc -d -aes-256-cbc -pbkdf2 -iter 200000 -pass env:BACKUP_PASSPHRASE -in "$file" | pg_restore --clean --if-exists --no-owner -d "$target"
psql -d "$target" -c "SELECT count(*) AS users FROM users;"
