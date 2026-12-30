# MRCY External — VPS Deployment (Production)

## 1. Recommended VPS specifications

| Resource | Minimum | Recommended |
|---|---|---|
| OS | Ubuntu 22.04 LTS | **Ubuntu 24.04 LTS** |
| CPU | 1 vCPU | **2 vCPU** |
| RAM | 1 GB | **2–4 GB** |
| Disk | 20 GB SSD | **40 GB SSD** (IPAs + `.3105` files + backups) |
| Bandwidth | 1 TB+ | 2 TB+ (IPA downloads) |
| Network | Public IPv4 | Public IPv4 + IPv6 |

Any provider works: Hetzner (CX22), DigitalOcean, Contabo, Vultr, Oracle Free Tier.
You also need a **domain** (e.g. `mrcyexternal.com`) with an **A record** pointing to the VPS IP.

## 2. Architecture

```
 iPhone app (MRCY External IPA)
      │  HTTPS  (license activate/verify, content JSON, file downloads)
      ▼
 Nginx  :443  (Let's Encrypt SSL, large-body proxy, TLS termination)
      │  http://127.0.0.1:8787
      ▼
 Node backend  (systemd: mrcy-backend, zero npm deps)
      ├── /admin            → Admin Dashboard (web UI: Keys / Content / IPA Distribution)
      ├── /api/v1/*         → public API (licenses, content, ipas, health)
      ├── /download/ipa/<g> → IPA streaming (Range/resume, large files)
      ├── /files/<name>     → .3105 feature package downloads
      └── /                 → public IPA download page (Free Fire Normal + Free Fire MAX)
 Database: JSON store  /opt/mrcy-backend/data/db.json
 Files:                  /opt/mrcy-backend/data/files/
 Backups:                /var/backups/mrcy  (daily cron, 7 copies)
 Security: UFW firewall, fail2ban, systemd sandboxing, non-root user `mrcy`
 Logs: journald (journalctl -u mrcy-backend) + /var/log/nginx/mrcy-*.log
```

No GitHub Actions / no tunnels needed at runtime — everything is served by the VPS.

## 3. Deploy in 4 steps

1. **DNS:** add an `A` record `mrcyexternal.com` → `YOUR_VPS_IP` (wait 1–5 min).
2. **SSH into the VPS** (Ubuntu 24.04) as root or a sudo user.
3. Copy the `3105-patches` project (or just `backend/` + `deploy/`) to the VPS, e.g.:
   ```bash
   scp -r backend deploy root@YOUR_VPS_IP:/root/mrcy/
   ```
   (or `git clone https://github.com/mrcyzia-hub/3105-patches.git`)
4. Run the one-shot installer:
   ```bash
   cd /root/mrcy
   bash deploy/install.sh mrcyexternal.com admin@mrcyexternal.com
   ```
   It installs Node 20, Nginx, Certbot SSL, UFW, fail2ban, systemd service, cron backups,
   generates a strong admin password, and prints the final URLs.

> To carry over existing keys/content/IPAs, copy `backend/data/` to `/opt/mrcy-backend/data/`
> before or after install (install.sh never overwrites an existing `db.json`).

## 4. Connect the iOS app

Update `backend-url.json` (repo root) to:
```json
{ "url": "https://mrcyexternal.com" }
```
The app reads it automatically on next launch (no rebuild). Or set `MercyBackendURL` in
`Info.plist` for a hard-wired URL.

## 5. Admin Dashboard usage

- **License Keys:** generate (count + duration days), disable/enable, reset device, delete.
- **Content Manager:** per game (Free Fire Normal / Free Fire MAX) + section (Aimbot / Hologram / Mode Skin):
  add / edit / delete features, upload `.3105` files, toggle visibility.
- **IPA Distribution:** upload/replace the IPA for Free Fire Normal and Free Fire MAX
  (streamed upload, supports large files); public download page at `https://your-domain.com/`.

App sync: launches + every 20 s + pull-to-refresh fetch `/api/v1/content`, so dashboard
changes (add/edit/delete/toggle/upload) go live automatically. License state is verified on
every launch; expired or disabled keys are rejected immediately.

## 6. Operations

```bash
# service + logs
systemctl status mrcy-backend
journalctl -u mrcy-backend -f
tail -f /var/log/nginx/mrcy-error.log /var/log/nginx/mrcy-access.log

# manual backup / restore
/usr/local/bin/mrcy-backup.sh
tar xzf /var/backups/mrcy/mrcy-data-<stamp>.tar.gz -C /opt/mrcy-backend

# password / restart
cat /opt/mrcy-backend/.admin_password
systemctl restart mrcy-backend

# SSL renewal (certbot timer is automatic)
certbot renew --dry-run
```
