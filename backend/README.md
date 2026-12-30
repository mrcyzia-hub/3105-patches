# MRCY External — Backend (Admin Dashboard + License Key System)

Zero-dependency Node.js backend for the MRCY External app.

## Run
    cd backend
    node server.js            (default port 8787)
    http://localhost:8787/admin

Default admin password: mrcy-admin  (override with ADMIN_PASSWORD env var)

## What it does
- License keys: generate (count + duration days), list, disable/enable, reset device, delete.
  The app must activate/verify a key before entering the main panel; expired or disabled keys stop working.
- Content: per-game (Free Fire Normal / Free Fire MAX) x per-section (Aimbot / Hologram / Mode Skin)
  features. Add / edit / delete, replace files, and toggle visibility (ON/OFF). The app live-syncs every 20s.
- Files are stored in data/files, database in data/db.json.

## Connect the app
The app resolves the backend base URL in this order:
1. Info.plist key MercyBackendURL (non-empty)
2. backend-url.json in the GitHub repo (raw): {"url": "https://your-public-url"}
3. last working URL
4. http://127.0.0.1:8787

For phones, expose the server with a tunnel / VPS (HTTPS) and put that URL in backend-url.json.