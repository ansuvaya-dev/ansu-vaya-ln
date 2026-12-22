# Generic Telegram File Sharing Bot

Button-driven Telegram file sharing bot with a 2-column reply keyboard (including admin tools directly in the keyboard), Firebase Realtime Database storage, and a simple Render status page.

## Features
- Generic file handling: documents are not classified by extension or file type.
- Admin can upload a Telegram document and choose a display name.
- Admin can add a public direct file URL.
- Browse and search files.
- Rename and delete files from inline buttons.
- Basic user/file statistics.
- 2-column reply keyboard for both users and admins.
- Clicking any menu button or `/start` / `/admin` automatically cancels any stuck input session.
- `/start` and `/admin` are the only required commands.

## Render setup
1. Create a new **Web Service** from this project repository.
2. Runtime: Node.
3. Build command: `npm install`
4. Start command: `npm start`
5. Add environment variables:
   - `BOT_TOKEN` — token from BotFather
   - `FIREBASE_DATABASE_URL` — your Firebase Realtime Database URL, without a trailing slash
   - `UPDATES_CHANNEL` — optional public channel link, e.g. `https://t.me/yourchannel`
6. Deploy. Open the Render service URL to see the status page.
7. The intended owner should start the bot first. The first Telegram account to run `/start` is assigned as admin. Do not share the bot before the owner has claimed admin access.
