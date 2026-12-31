#!/usr/bin/env bash
# MRCY External — VPS bootstrap (Ubuntu 22.04 / 24.04)
# Usage:  sudo bash install.sh your-domain.com admin@your-domain.com
set -euo pipefail

DOMAIN="${1:?Usage: install.sh <domain> <email>}"
EMAIL="${2:?Usage: install.sh <domain> <email>}"
APP_DIR="/opt/mrcy-backend"
BACKUP_DIR="/var/backups/mrcy"
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
SRC_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"

echo "==> Installing packages"
export DEBIAN_FRONTEND=noninteractive
apt-get update -y
apt-get install -y curl ca-certificates gnupg nginx certbot python3-certbot-nginx ufw fail2ban rsync tar cron

if ! command -v node >/dev/null 2>&1; then
  echo "==> Installing Node.js"
  (curl -fsSL https://deb.nodesource.com/setup_20.x | bash - && apt-get install -y nodejs) || apt-get install -y nodejs
fi
node -v

echo "==> Creating service user + directories"
id -u mrcy >/dev/null 2>&1 || useradd --system --home "$APP_DIR" --shell /usr/sbin/nologin mrcy
mkdir -p "$APP_DIR/public" "$APP_DIR/data/files" "$BACKUP_DIR"
if [ -f "$APP_DIR/data/db.json" ]; then
  cp "$APP_DIR/data/db.json" "$APP_DIR/data/db.json.pre-install"
fi
cp "$SRC_DIR/backend/server.js" "$APP_DIR/server.js"
cp "$SRC_DIR/backend/public/admin.html" "$APP_DIR/public/admin.html"
[ -f "$APP_DIR/data/db.json" ] || echo '{}' > "$APP_DIR/data/db.json"
chown -R mrcy:mrcy "$APP_DIR" "$BACKUP_DIR"
chmod 750 "$APP_DIR" "$APP_DIR/data" "$BACKUP_DIR"

echo "==> systemd service"
cat > /etc/systemd/system/mrcy-backend.service <<UNIT
[Unit]
Description=MRCY External Backend (Admin Dashboard + License + Content + IPA)
After=network.target

[Service]
Type=simple
User=mrcy
Group=mrcy
WorkingDirectory=$APP_DIR
Environment=NODE_ENV=production
Environment=PORT=8787
Environment=ADMIN_PASSWORD=CHANGE_ME_ADMIN_PASSWORD
ExecStart=/usr/bin/node $APP_DIR/server.js
Restart=always
RestartSec=3
StandardOutput=journal
StandardError=journal
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=full
ReadWritePaths=$APP_DIR $BACKUP_DIR

[Install]
WantedBy=multi-user.target
UNIT
# keep existing admin password across re-runs
if [ -f "$APP_DIR/.admin_password" ]; then
  PASS="$(cat "$APP_DIR/.admin_password")"
else
  PASS="$(head -c 200 /dev/urandom | base64 | tr -dc 'A-Za-z0-9' | cut -c1-16)"
  echo "$PASS" > "$APP_DIR/.admin_password"
  chown mrcy:mrcy "$APP_DIR/.admin_password"
  chmod 600 "$APP_DIR/.admin_password"
fi
sed -i "s|ADMIN_PASSWORD=CHANGE_ME_ADMIN_PASSWORD|ADMIN_PASSWORD=$PASS|" /etc/systemd/system/mrcy-backend.service
systemctl daemon-reload
systemctl enable --now mrcy-backend
sleep 1
systemctl --no-pager --full status mrcy-backend | head -n 12 || true

echo "==> Nginx reverse proxy"
cat > /etc/nginx/sites-available/mrcy <<NGINX
server {
    listen 80;
    listen [::]:80;
    server_name $DOMAIN;

    client_max_body_size 4096m;
    proxy_read_timeout 3600s;
    proxy_send_timeout 3600s;
    send_timeout 3600s;

    access_log /var/log/nginx/mrcy-access.log;
    error_log  /var/log/nginx/mrcy-error.log;

    location / {
        proxy_pass http://127.0.0.1:8787;
        proxy_http_version 1.1;
        proxy_set_header Host \$host;
        proxy_set_header X-Real-IP \$remote_addr;
        proxy_set_header X-Forwarded-For \$proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto \$scheme;
        proxy_request_buffering off;
        proxy_buffering off;
    }
}
NGINX
ln -sf /etc/nginx/sites-available/mrcy /etc/nginx/sites-enabled/mrcy
rm -f /etc/nginx/sites-enabled/default
nginx -t
systemctl reload nginx

echo "==> SSL certificate (Let's Encrypt)"
certbot --nginx -d "$DOMAIN" --non-interactive --agree-tos -m "$EMAIL" --redirect || \
  echo "WARN: certbot failed — check DNS A record for $DOMAIN then run: certbot --nginx -d $DOMAIN"

echo "==> Firewall + fail2ban"
ufw allow OpenSSH
ufw allow 'Nginx Full'
ufw --force enable
systemctl enable --now fail2ban

echo "==> Automatic daily backups (02:30, 7 days retention)"
cat > /usr/local/bin/mrcy-backup.sh <<'BACKUP'
#!/usr/bin/env bash
set -euo pipefail
STAMP="$(date +%Y%m%d-%H%M%S)"
mkdir -p /var/backups/mrcy
tar czf "/var/backups/mrcy/mrcy-data-$STAMP.tar.gz" -C /opt/mrcy-backend data
ls -1t /var/backups/mrcy/mrcy-data-*.tar.gz | tail -n +8 | xargs -r rm -f
BACKUP
chmod +x /usr/local/bin/mrcy-backup.sh
( crontab -l 2>/dev/null | grep -v 'mrcy-backup.sh' ; echo "30 2 * * * /usr/local/bin/mrcy-backup.sh >> /var/log/mrcy-backup.log 2>&1" ) | crontab -

echo
echo "================================================================"
echo " DONE.  URL:       https://$DOMAIN"
echo " Admin panel:      https://$DOMAIN/admin"
echo " Public IPA page:  https://$DOMAIN/"
echo " API health:       https://$DOMAIN/api/v1/health"
echo " Admin password:   $PASS   (saved in $APP_DIR/.admin_password)"
echo " Logs:             journalctl -u mrcy-backend -f   |   /var/log/nginx/mrcy-error.log"
echo " Backups:          /var/backups/mrcy  (daily cron 02:30, last 7 kept)"
echo "================================================================"
