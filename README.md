# Generic Telegram File Sharing Bot

Button-driven Telegram file sharing bot with a 2-column user keyboard, inline admin panel, Firebase Realtime Database storage, and a simple Render status page.

## Features
- Generic file handling: documents are not classified by extension or file type.
- Admin can upload a Telegram document and choose a display name.
- Admin can add a public direct file URL.
- Browse and search files.
- Rename and delete files from inline buttons.
- Basic user/file statistics.
- 2-column reply keyboard.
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

## Firebase security warning
This starter uses Firebase's unauthenticated REST endpoint because only a database URL was requested. That requires database rules to permit these reads/writes, which can expose or allow modification of your data. **Do not use permissive public rules for a real/private production bot.** Use Firebase Authentication plus restricted rules or a trusted backend credential before storing real user data. A database URL is not a secret or an authentication method.

## File URL note
For URL entries, send the display name on line 1 and a publicly reachable direct file URL on line 2. The URL should point to a file you own or are authorized to distribute. Some hosts block direct downloads or require cookies/login; those links may not work in Telegram.

## Important
- Share only files you own or have permission to distribute. Do not use this bot to distribute harmful, illegal, or unauthorized content.
- Telegram document upload size and delivery limits depend on Telegram's current platform limits.
- The `/health` endpoint and home page confirm only that the web process is responding; they do not guarantee the Telegram bot is connected.
- The first-admin claim is a simple starter mechanism, not a hardened multi-admin security system. Secure the database and set a trusted admin ID before production use.
