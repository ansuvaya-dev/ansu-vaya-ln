# Generic Telegram File Sharing Bot (User Card + Admin Panel Edition)

## Features
- Force-join channel membership check removed so users never hit `Action failed` on join verification.
- Styled user welcome card on `/start` with inline buttons (**Get Content**, **Support / Live Support**, **How To Use**).
- Admin panel reply keyboard kept as before (**Upload File**, **Add File URL**, **Manage Files**, **Statistics**, **Set Channel**, **Updates Channel**).
- Per-file password lock from **Manage Files** (`🔓 / 🔒`), plus deep links (`https://t.me/<bot>?start=file_<id>`).
- Optional 24/7 self-ping keepalive on `/health`.
