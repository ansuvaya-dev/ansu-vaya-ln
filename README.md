# Generic Telegram File Sharing Bot (Final Render Edition)

## Features
- Styled user welcome card on `/start` with inline buttons (**Get Content**, **Support / Live Support**, **How To Use**).
- Force-join channel verification: if a channel is set (`📢 Set Channel` or `UPDATES_CHANNEL`), users must join and tap **Verify & Unlock** before accessing files or deep links.
- Per-file password lock from `🗂 Manage Files` (`🔓 / 🔒`), plus deep links (`https://t.me/<bot>?start=file_<id>`).
- Admin buttons inside the reply keyboard (`📤 Upload File`, `🔗 Add File URL`, `🗂 Manage Files`, `📊 Statistics`, `📢 Set Channel`).
- Optional 24/7 self-ping keepalive on `/health` (pair with UptimeRobot for free-tier reliability).

## Render Deploy Steps
1. Extract this ZIP so `server.js`, `package.json`, `render.yaml`, and `public/index.html` are at the repository root.
2. Push to your GitHub repository and create a new **Web Service** on Render (or use `render.yaml` Blueprint).
3. Build command: `npm install` | Start command: `npm start`.
4. Add `BOT_TOKEN` and `FIREBASE_DATABASE_URL` (plus optional `CHANNEL_CHAT_ID` for private channels).
5. Claim admin access first by sending `/start` from the owner Telegram account.
