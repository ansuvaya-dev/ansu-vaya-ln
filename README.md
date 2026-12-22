# Generic Telegram File Sharing Bot (Force-Join + Styled Welcome Edition)

## Features
- Styled user welcome card on `/start` with inline buttons: **Get Content**, **Support / Live Support**, and **How To Use**.
- Force-join channel verification: if a channel is set (`📢 Set Channel` or `UPDATES_CHANNEL`), users must join the channel and click **Verify & Unlock** before accessing files or deep links.
- Per-file password lock from `🗂 Manage Files` (`🔓 / 🔒`), plus deep links (`https://t.me/<bot>?start=file_<id>`).
- Optional support handle via `SUPPORT_URL` env var (defaults to `@web_and_bot_support`).
- Optional 24/7 self-ping keepalive via `RENDER_EXTERNAL_URL` or `SELF_PING_URL`.

## Important Note on Force-Join Verification
For `getChatMember` to verify channel membership, the bot **must be an administrator** in the target channel (for private channels, also set `CHANNEL_CHAT_ID` like `-1001234567890`).
