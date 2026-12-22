# Generic Telegram File Sharing Bot (Admin Channel Manager Edition)

## Features
- Admin can set/change or clear the Updates Channel directly from the reply keyboard (`📢 Set Channel`) and store it in Firebase (`botConfig/updatesChannel`), with `UPDATES_CHANNEL` env var as fallback.
- Per-file password lock from `🗂 Manage Files` (`🔓 / 🔒` button).
- Users opening a locked deep link (`https://t.me/<bot>?start=file_<id>`) must enter the password to unlock and receive the file.
- Optional 24/7 self-ping keepalive via `RENDER_EXTERNAL_URL` or `SELF_PING_URL`.
