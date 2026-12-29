#!/bin/bash
# Ежедневная зашифрованная копия базы приложения.
set -euo pipefail
umask 077
[ "${#BACKUP_PASSPHRASE}" -ge 16 ] || { echo "BACKUP_PASSPHRASE короче 16 символов"; exit 1; }

backup() {
  local f="/backups/app-$(date +%Y%m%d-%H%M%S).dump.enc"
  pg_dump -Fc app | openssl enc -aes-256-cbc -pbkdf2 -iter 200000 -salt -pass env:BACKUP_PASSPHRASE -out "$f.tmp" || { rm -f "$f.tmp"; return 1; }
  mv "$f.tmp" "$f"
  find /backups -name 'app-*.dump.enc' -mtime +"${BACKUP_KEEP_DAYS:-14}" -delete
  echo "backup ok: $f"
}

if [ "${1:-}" = "now" ]; then backup; exit; fi
sleep 60
while true; do
  backup || echo "BACKUP FAILED"
  sleep 86400
done
