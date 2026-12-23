const express = require("express");
const path = require("path");
const TelegramBot = require("node-telegram-bot-api");

const TOKEN = process.env.BOT_TOKEN;
const DB = (process.env.FIREBASE_DATABASE_URL || "").replace(/\/+$/, "");
const ENV_CHANNEL = (process.env.UPDATES_CHANNEL || "").trim();
const PORT = process.env.PORT || 3000;
const KEEP_ALIVE_URL = (process.env.SELF_PING_URL || process.env.RENDER_EXTERNAL_URL || "").replace(/\/+$/, "");
let BOT_USERNAME = (process.env.BOT_USERNAME || "").replace(/^@/, "").trim();

if (!TOKEN || !DB) {
  console.error("Missing BOT_TOKEN or FIREBASE_DATABASE_URL environment variable.");
  process.exit(1);
}

const app = express();
app.get("/", (_req, res) => res.type("html").sendFile(path.join(__dirname, "public", "index.html")));
app.get("/health", (_req, res) => res.json({
  status: "web_service_running",
  uptimeSec: Math.floor(process.uptime()),
  note: "This checks the web service, not Telegram polling."
}));
app.listen(PORT, () => console.log(`Web status page listening on ${PORT}`));

if (KEEP_ALIVE_URL) {
  setInterval(() => {
    fetch(`${KEEP_ALIVE_URL}/health`).catch(err => console.error("Keep-alive ping failed:", err.message));
  }, 10 * 60 * 1000);
}

const bot = new TelegramBot(TOKEN, { polling: true });
const sessions = new Map();

bot.getMe()
  .then(me => {
    if (!BOT_USERNAME && me && me.username) {
      BOT_USERNAME = me.username;
      console.log(`Bot username loaded: @${BOT_USERNAME}`);
    }
  })
  .catch(err => console.error("Could not fetch bot username:", err.message));

function makeDeepLink(id) {
  if (!BOT_USERNAME) return null;
  return `https://t.me/${BOT_USERNAME}?start=file_${id}`;
}

function normalizeChannel(input) {
  const raw = String(input || "").trim();
  if (!raw) return "";
  if (raw.startsWith("@")) return `https://t.me/${raw.slice(1)}`;
  if (/^https?:\/\/(t\.me|telegram\.me|telegram\.dog)\/\S+$/i.test(raw)) return raw;
  if (/^[a-zA-Z0-9_]{4,}$/.test(raw)) return `https://t.me/${raw}`;
  return "";
}

async function db(dbPath, method = "GET", body) {
  const response = await fetch(`${DB}/${dbPath}.json`, {
    method,
    headers: { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  if (!response.ok) throw new Error(`Firebase HTTP ${response.status}: ${await response.text()}`);
  return response.status === 204 ? null : response.json();
}
async function getData(dbPath) { return (await db(dbPath)) || {}; }
async function getAdminId() {
  const config = await getData("botConfig");
  return String(config.adminId || "").trim();
}
async function getChannel() {
  const cfg = await getData("botConfig");
  const saved = String(cfg.updatesChannel || "").trim();
  return saved || ENV_CHANNEL;
}
async function isAdmin(id) {
  const adminId = await getAdminId();
  return adminId !== "" && adminId === String(id);
}
async function claimFirstAdmin(id) {
  const current = await db("botConfig/adminId");
  if (current === null || current === "") {
    await db("botConfig/adminId", "PUT", String(id));
    const saved = await db("botConfig/adminId");
    return String(saved) === String(id);
  }
  return String(current) === String(id);
}

// Admin reply keyboard labels
const BTN_BROWSE = "📥 Browse Files";
const BTN_SEARCH = "🔎 Search Files";
const BTN_UPDATES = "📢 Updates Channel";
const BTN_ACCOUNT = "👤 My Account";
const BTN_ABOUT = "ℹ️ About";
const BTN_HELP = "🆘 Help";
const BTN_UPLOAD = "📤 Upload File";
const BTN_ADD_URL = "🔗 Add File URL";
const BTN_MANAGE = "🗂 Manage Files";
const BTN_STATS = "📊 Statistics";
const BTN_SET_CHANNEL = "📢 Set Channel";

const MENU_BUTTONS = new Set([
  BTN_BROWSE, BTN_SEARCH, BTN_UPDATES, BTN_ACCOUNT, BTN_ABOUT, BTN_HELP,
  BTN_UPLOAD, BTN_ADD_URL, BTN_MANAGE, BTN_STATS, BTN_SET_CHANNEL
]);

const adminReplyKeyboard = {
  keyboard: [
    [{ text: BTN_BROWSE }, { text: BTN_SEARCH }],
    [{ text: BTN_UPLOAD }, { text: BTN_ADD_URL }],
    [{ text: BTN_MANAGE }, { text: BTN_STATS }],
    [{ text: BTN_SET_CHANNEL }, { text: BTN_UPDATES }],
    [{ text: BTN_ACCOUNT }, { text: BTN_ABOUT }],
    [{ text: BTN_HELP }]
  ],
  resize_keyboard: true
};

const cancelKeyboard = {
  inline_keyboard: [[{ text: "🏠 HOME", callback_data: "cancel_action" }]]
};

function safeName(value) {
  return String(value || "File").replace(/[<>]/g, "").trim().slice(0, 100) || "File";
}

async function sendWelcomeCard(chatId, msgFrom) {
  const firstName = safeName((msgFrom && msgFrom.first_name) || "User");
  const channel = await getChannel();
  const lines = [
    `🎬 *WELCOME, ${firstName}* 👾!`,
    ``,
    `✨ *Ln File Store* — SECURE CONTENT DELIVERY`,
    `━━━━━━━━━━━━━━━━━━━━`,
    `🔐 *GET CONTENT:* ENTER PASSWORD TO GET YOUR FILE`,
    `📥 *BROWSE FILES:* VIEW AVAILABLE FILES`,
    `🆘 *সাপোর্ট / LIVE SUPPORT:* SEND YOUR MESSAGE OR SCREENSHOT DIRECTLY TO ADMIN`,
    `━━━━━━━━━━━━━━━━━━━━`
  ];

  const rows = [
    [{ text: "🔐 GET CONTENT", callback_data: "user_get_content" }],
    [{ text: "📥 BROWSE FILES", callback_data: "user_browse" }],
    [{ text: "🆘 সাপোর্ট / LIVE SUPPORT", callback_data: "user_support" }],
    [{ text: "ℹ️ HOW TO USE", callback_data: "user_how_to_use" }]
  ];

  if (channel) {
    rows.splice(2, 0, [{ text: "📢 JOIN CHANNEL", url: channel }]);
  }

  await bot.sendMessage(chatId, lines.join("\n"), {
    parse_mode: "Markdown",
    reply_markup: { inline_keyboard: rows }
  });
}

async function sendMainMenu(chatId, fromId, msgFrom) {
  const admin = await isAdmin(fromId);
  if (!admin) {
    // Remove reply keyboard for regular users
    await bot.sendMessage(chatId, "Ln File Store", {
      reply_markup: { remove_keyboard: true }
    });
    await sendWelcomeCard(chatId, msgFrom);
    return;
  }
  await bot.sendMessage(
    chatId,
    "Welcome to *Ln File Store* Admin Panel.",
    { parse_mode: "Markdown", reply_markup: adminReplyKeyboard }
  );
}

async function addFile(data) {
  const res = await db("files", "POST", { ...data, locked: false, password: "", createdAt: Date.now() });
  return res.name;
}

async function getFiles() { return await getData("files"); }

async function sendSingleFile(chatId, f) {
  if (!f) return bot.sendMessage(chatId, "File not found.");
  if (f.fileId) {
    return bot.sendDocument(chatId, f.fileId, { caption: `📄 ${safeName(f.name)}` });
  }
  if (f.url) {
    return bot.sendMessage(chatId, `📄 ${safeName(f.name)}\n${f.url}`, {
      reply_markup: { inline_keyboard: [[{ text: "⬇️ Download File", url: f.url }]] }
    });
  }
  return bot.sendMessage(chatId, "No file or download URL attached.");
}

async function deliverOrLockFile(chatId, userId, id, f) {
  if (!f) return bot.sendMessage(chatId, "Sorry, this file link is invalid or the file was deleted.");
  const admin = await isAdmin(userId);
  if (f.locked && f.password && !admin) {
    sessions.set(userId, { action: "unlock_file", fileId: id, attempts: 0 });
    return bot.sendMessage(
      chatId,
      `🔒 *${safeName(f.name)}* is password-protected.\nSend the password to unlock and receive this file.`,
      { parse_mode: "Markdown", reply_markup: cancelKeyboard }
    );
  }
  return sendSingleFile(chatId, f);
}

async function sendFileList(chatId, query = "") {
  const files = await getFiles();
  const entries = Object.entries(files).filter(([, f]) =>
    !query || String(f.name || "").toLowerCase().includes(query.toLowerCase())
  ).sort((a, b) => (b[1].createdAt || 0) - (a[1].createdAt || 0));
  if (!entries.length) return bot.sendMessage(chatId, "No files found.");
  for (const [id, f] of entries.slice(0, 30)) {
    const link = makeDeepLink(id);
    const lockTag = f.locked ? " 🔒" : "";
    const text = link
      ? `📄 ${safeName(f.name)}${lockTag}\n🔗 ${link}`
      : `📄 ${safeName(f.name)}${lockTag}\nFile`;
    const keyboard = f.locked
      ? { inline_keyboard: [[{ text: "🔐 Unlock File", callback_data: `get:${id}` }]] }
      : (f.fileId
        ? { inline_keyboard: [[{ text: "⬇️ Get File", callback_data: `get:${id}` }]] }
        : { inline_keyboard: [[{ text: "⬇️ Download File", url: f.url }]] });
    await bot.sendMessage(chatId, text, { reply_markup: keyboard }).catch(err => {
      console.error(`Failed to send file card ${id}:`, err.message);
    });
  }
}

async function forwardSupportToAdmin(msg) {
  const adminId = await getAdminId();
  const userId = msg.from.id;
  const username = msg.from.username ? `@${msg.from.username}` : "no username";
  const name = safeName(msg.from.first_name || "User");
  const header = `📩 *Ln File Store Support Request*\nFrom: ${name} (${username})\nID: \`${userId}\``;

  if (!adminId) {
    return bot.sendMessage(msg.chat.id, "Support is temporarily unavailable. Please try again later.");
  }

  if (msg.photo && msg.photo.length) {
    const bestPhoto = msg.photo[msg.photo.length - 1].file_id;
    const cap = `${header}\nMessage: ${safeName(msg.caption || "(photo attached)")}`;
    await bot.sendPhoto(adminId, bestPhoto, { caption: cap, parse_mode: "Markdown" });
  } else {
    const bodyText = `${header}\nMessage:\n${msg.text || "(empty)"}`;
    await bot.sendMessage(adminId, bodyText, { parse_mode: "Markdown" });
  }

  await db(`supportTickets/${Date.now()}_${userId}`, "PUT", {
    userId,
    username,
    name,
    text: msg.text || msg.caption || "",
    createdAt: Date.now()
  }).catch(() => {});

  sessions.delete(userId);
  await bot.sendMessage(msg.chat.id, "✅ Your message has been sent directly to Admin.");
}

bot.onText(/^\/start(?:\s+(.+))?$/, async (msg, match) => {
  const chatId = msg.chat.id;
  const userId = msg.from.id;
  const payload = (match && match[1] ? match[1].trim() : "");
  sessions.delete(userId);

  try {
    const firstAdmin = await claimFirstAdmin(userId);

    db(`users/${userId}`, "PUT", {
      id: userId,
      username: msg.from.username || "",
      firstName: msg.from.first_name || ""
    }).catch(() => {});

    if (payload.startsWith("file_")) {
      const fileId = payload.slice(5);
      const fileData = await db(`files/${fileId}`);
      return await deliverOrLockFile(chatId, userId, fileId, fileData);
    }

    if (firstAdmin && !payload) {
      await bot.sendMessage(chatId, "Admin access is active for this Telegram account.");
    }

    await sendMainMenu(chatId, userId, msg.from);
  } catch (e) {
    console.error("Start error:", e);
    bot.sendMessage(chatId, "Setup error. Check Firebase URL and database rules.");
  }
});

bot.onText(/^\/admin$/, async msg => {
  sessions.delete(msg.from.id);
  if (await isAdmin(msg.from.id)) {
    return bot.sendMessage(msg.chat.id, "🛠 Admin Panel is active in your keyboard.", { reply_markup: adminReplyKeyboard });
  }
  bot.sendMessage(msg.chat.id, "Admin access only.");
});

bot.on("message", async msg => {
  const chatId = msg.chat.id;
  const userId = msg.from && msg.from.id;
  if (!userId) return;

  db(`users/${userId}`, "PUT", {
    id: userId,
    username: msg.from.username || "",
    firstName: msg.from.first_name || ""
  }).catch(e => console.error("User record error:", e.message));

  const text = (msg.text || "").trim();
  if (text.startsWith("/")) return;

  if (MENU_BUTTONS.has(text)) {
    sessions.delete(userId);
  }

  const session = sessions.get(userId);

  // Support relay (text or screenshot/photo)
  if (session && session.action === "support_message") {
    try {
      await forwardSupportToAdmin(msg);
      return;
    } catch (e) {
      console.error("Support relay error:", e);
      return bot.sendMessage(chatId, "Could not send message right now. Please try again later.");
    }
  }

  if (msg.document) {
    if (await isAdmin(userId)) {
      sessions.set(userId, {
        action: "upload_name",
        data: {
          fileId: msg.document.file_id,
          originalName: msg.document.file_name || "file",
          mimeType: msg.document.mime_type || "application/octet-stream",
          size: msg.document.file_size || null
        }
      });
      return bot.sendMessage(chatId, "Now send the display name for this file.");
    }
    return;
  }

  if (!text) return;

  // Admin keyboard commands (and fallback for admin)
  switch (text) {
    case BTN_BROWSE:
      return sendFileList(chatId);
    case BTN_SEARCH:
      sessions.set(userId, { action: "search" });
      return bot.sendMessage(chatId, "Send the file name or a keyword to search.", { reply_markup: cancelKeyboard });
    case BTN_UPDATES: {
      const channel = await getChannel();
      return channel
        ? bot.sendMessage(chatId, `📢 Updates Channel:\n${channel}`, {
            reply_markup: { inline_keyboard: [[{ text: "Join Channel", url: channel }]] }
          })
        : bot.sendMessage(chatId, "No updates channel has been configured yet.");
    }
    case BTN_SET_CHANNEL: {
      if (!(await isAdmin(userId))) return bot.sendMessage(chatId, "Admin access only.");
      const current = await getChannel();
      sessions.set(userId, { action: "set_channel" });
      return bot.sendMessage(
        chatId,
        `Current channel: ${current || "Not set"}\n\nSend the channel username (@channel), t.me link, or send \`clear\` to remove it.`,
        { parse_mode: "Markdown" }
      );
    }
    case BTN_ACCOUNT:
      return bot.sendMessage(chatId, `Your Telegram ID: ${userId}`);
    case BTN_ABOUT:
      return bot.sendMessage(chatId, "Ln File Store — Secure File Delivery");
    case BTN_HELP:
      sessions.set(userId, { action: "support_message" });
      return bot.sendMessage(
        chatId,
        "🆘 Write what you need help with (you can also attach a screenshot). It will go straight to Admin.",
        { reply_markup: cancelKeyboard }
      );
    case BTN_UPLOAD:
      if (!(await isAdmin(userId))) return bot.sendMessage(chatId, "Admin access only.");
      sessions.set(userId, { action: "await_upload" });
      return bot.sendMessage(chatId, "Send the file here as a Telegram document. Then send its display name.");
    case BTN_ADD_URL:
      if (!(await isAdmin(userId))) return bot.sendMessage(chatId, "Admin access only.");
      sessions.set(userId, { action: "url_input" });
      return bot.sendMessage(chatId, "Send two lines:\n1) Display name\n2) Public direct file URL");
    case BTN_MANAGE: {
      if (!(await isAdmin(userId))) return bot.sendMessage(chatId, "Admin access only.");
      const files = await getFiles();
      const rows = Object.entries(files).slice(0, 40).map(([id, f]) => [
        { text: `${f.locked ? "🔒" : "🔓"} ${safeName(f.name)}`, callback_data: `lock:${id}` },
        { text: "✏️ Rename", callback_data: `rename:${id}` },
        { text: "🔗 Link", callback_data: `link:${id}` },
        { text: "🗑 Delete", callback_data: `delete:${id}` }
      ]);
      return bot.sendMessage(chatId, rows.length ? "Tap 🔒/🔓 to lock or unlock with password:" : "No files saved.", {
        reply_markup: { inline_keyboard: rows }
      });
    }
    case BTN_STATS: {
      if (!(await isAdmin(userId))) return bot.sendMessage(chatId, "Admin access only.");
      const [files, users] = await Promise.all([getFiles(), getData("users")]);
      const lockedCount = Object.values(files).filter(f => f && f.locked).length;
      return bot.sendMessage(chatId, `📊 Statistics\nFiles: ${Object.keys(files).length}\nLocked: ${lockedCount}\nUsers: ${Object.keys(users).length}`);
    }
  }

  if (session) {
    if (session.action === "get_content_pass") {
      const files = await getFiles();
      const matched = Object.entries(files).filter(([, f]) =>
        f && f.locked && f.password && String(f.password) === text
      );
      if (!matched.length) {
        session.attempts = (session.attempts || 0) + 1;
        if (session.attempts >= 5) {
          sessions.delete(userId);
          return bot.sendMessage(chatId, "❌ Too many wrong passwords. Tap GET CONTENT to try again.");
        }
        return bot.sendMessage(
          chatId,
          `❌ Wrong password (${session.attempts}/5). Please try again or tap Cancel.`,
          { reply_markup: cancelKeyboard }
        );
      }
      sessions.delete(userId);
      await bot.sendMessage(chatId, "🔓 Unlocked! Sending your file...");
      for (const [, f] of matched) {
        await sendSingleFile(chatId, f);
      }
      return;
    }
    if (session.action === "set_channel") {
      if (!(await isAdmin(userId))) {
        sessions.delete(userId);
        return bot.sendMessage(chatId, "Admin access only.");
      }
      if (text.toLowerCase() === "clear") {
        await db("botConfig/updatesChannel", "PUT", "");
        sessions.delete(userId);
        return bot.sendMessage(chatId, "🗑 Updates channel cleared.", { reply_markup: adminReplyKeyboard });
      }
      const normalized = normalizeChannel(text);
      if (!normalized) {
        return bot.sendMessage(chatId, "Invalid channel. Send `@channelname`, `https://t.me/channelname`, or `clear`.");
      }
      await db("botConfig/updatesChannel", "PUT", normalized);
      sessions.delete(userId);
      return bot.sendMessage(chatId, `✅ Updates channel saved:\n${normalized}`, { reply_markup: adminReplyKeyboard });
    }
    if (session.action === "unlock_file") {
      const f = await db(`files/${session.fileId}`);
      if (!f) {
        sessions.delete(userId);
        return bot.sendMessage(chatId, "File not found.");
      }
      if (!f.locked || text === String(f.password || "")) {
        sessions.delete(userId);
        await bot.sendMessage(chatId, "🔓 Unlocked! Sending your file...");
        return sendSingleFile(chatId, f);
      }
      session.attempts = (session.attempts || 0) + 1;
      if (session.attempts >= 5) {
        sessions.delete(userId);
        return bot.sendMessage(chatId, "Too many wrong passwords. Re-open the link to try again.");
      }
      return bot.sendMessage(
        chatId,
        `❌ Wrong password (${session.attempts}/5). Try again or tap Cancel.`,
        { reply_markup: cancelKeyboard }
      );
    }
    if (session.action === "set_lock_pass") {
      if (!(await isAdmin(userId))) {
        sessions.delete(userId);
        return bot.sendMessage(chatId, "Admin access only.");
      }
      const pass = text.trim();
      if (pass.length < 2) return bot.sendMessage(chatId, "Password must be at least 2 characters.");
      await db(`files/${session.fileId}`, "PATCH", { locked: true, password: pass });
      sessions.delete(userId);
      const link = makeDeepLink(session.fileId);
      return bot.sendMessage(
        chatId,
        `🔒 File locked with password.\n🔑 Pass: ${pass}${link ? `\n🔗 ${link}` : ""}`,
        { reply_markup: adminReplyKeyboard }
      );
    }
    if (session.action === "upload_name") {
      const pending = session.data;
      pending.name = safeName(text);
      const id = await addFile(pending);
      sessions.delete(userId);
      const link = makeDeepLink(id);
      const reply = link
        ? `✅ File saved successfully!\n\n📄 ${pending.name}\n🔗 Share Link:\n${link}`
        : `✅ File saved successfully!\n\nID: ${id}`;
      return bot.sendMessage(chatId, reply, { reply_markup: adminReplyKeyboard });
    }
    if (session.action === "url_input") {
      const parts = text.split(/\n/);
      const name = safeName(parts.shift());
      const url = parts.join("\n").trim();
      if (!/^https?:\/\/\S+$/i.test(url)) {
        return bot.sendMessage(chatId, "Send the file name on the first line and a public direct URL on the next line.");
      }
      const id = await addFile({ name, url });
      sessions.delete(userId);
      const link = makeDeepLink(id);
      const reply = link
        ? `✅ File URL saved!\n\n📄 ${name}\n🔗 Share Link:\n${link}`
        : `✅ File URL saved!\n\nID: ${id}`;
      return bot.sendMessage(chatId, reply, { reply_markup: adminReplyKeyboard });
    }
    if (session.action === "search") {
      sessions.delete(userId);
      return sendFileList(chatId, text);
    }
    if (session.action === "rename") {
      await db(`files/${session.fileId}/name`, "PUT", safeName(text));
      sessions.delete(userId);
      return bot.sendMessage(chatId, "File name updated.", { reply_markup: adminReplyKeyboard });
    }
  }
});

bot.on("callback_query", async q => {
  const chatId = q.message.chat.id, userId = q.from.id, data = q.data || "";
  try {
    if (data === "cancel_action") {
      sessions.delete(userId);
      await bot.answerCallbackQuery(q.id, { text: "Home" });
      return sendMainMenu(chatId, userId, q.from);
    }
    if (data === "user_get_content") {
      sessions.set(userId, { action: "get_content_pass", attempts: 0 });
      await bot.answerCallbackQuery(q.id);
      const promptText = [
        "🔐🔑 *Enter Access Code*",
        "",
        "TYPE THE PASSWORD TO ACCESS YOUR CONTENT:"
      ].join("\n");
      return bot.sendMessage(
        chatId,
        promptText,
        {
          parse_mode: "Markdown",
          reply_markup: {
            inline_keyboard: [[{ text: "🏠 HOME", callback_data: "cancel_action" }]]
          }
        }
      );
    }
    if (data === "user_browse") {
      await bot.answerCallbackQuery(q.id);
      return sendFileList(chatId);
    }
    if (data === "user_support") {
      sessions.set(userId, { action: "support_message" });
      await bot.answerCallbackQuery(q.id);
      return bot.sendMessage(
        chatId,
        "🆘 Write what you need help with (you can also attach a screenshot). It will go straight to Admin.\n\nTap Cancel below if you changed your mind.",
        { reply_markup: cancelKeyboard }
      );
    }
    if (data === "user_how_to_use") {
      await bot.answerCallbackQuery(q.id);
      const howText = [
        `✨ *Ln File Store — How To Use*`,
        `━━━━━━━━━━━━━━━━━━━━`,
        `1️⃣ *GET CONTENT:* Tap *GET CONTENT* and enter your password to receive your file immediately.`,
        `2️⃣ *BROWSE FILES:* Tap *BROWSE FILES* to view available files.`,
        `3️⃣ *Direct Support:* Tap *সাপোর্ট / LIVE SUPPORT* and write your message (or attach a screenshot) — it goes straight to Admin.`,
        `━━━━━━━━━━━━━━━━━━━━`
      ].join("\n");
      return bot.sendMessage(chatId, howText, { parse_mode: "Markdown" });
    }
    if (data.startsWith("get:")) {
      const id = data.slice(4);
      const f = (await getFiles())[id];
      await deliverOrLockFile(chatId, userId, id, f);
      return bot.answerCallbackQuery(q.id);
    }
    if (!(await isAdmin(userId))) return bot.answerCallbackQuery(q.id, { text: "Admin only." });
    if (data.startsWith("lock:")) {
      const id = data.slice(5);
      const f = (await getFiles())[id];
      if (!f) return bot.sendMessage(chatId, "File not found.");
      if (f.locked) {
        await db(`files/${id}`, "PATCH", { locked: false, password: "" });
        return bot.sendMessage(chatId, `🔓 Unlocked *${safeName(f.name)}*. Anyone can access it without a password.`, { parse_mode: "Markdown" });
      }
      sessions.set(userId, { action: "set_lock_pass", fileId: id });
      return bot.sendMessage(chatId, `🔒 Send the password to lock *${safeName(f.name)}*:`, { parse_mode: "Markdown" });
    }
    if (data.startsWith("link:")) {
      const id = data.slice(5);
      const f = (await getFiles())[id];
      if (!f) return bot.sendMessage(chatId, "File not found.");
      const link = makeDeepLink(id);
      const lockStatus = f.locked ? `🔒 Locked (Pass: ${f.password || ""})` : "🔓 Unlocked";
      return bot.sendMessage(chatId, link ? `📄 ${safeName(f.name)}\n${lockStatus}\n🔗 ${link}` : "Bot username not ready yet. Set BOT_USERNAME env variable.");
    }
    if (data.startsWith("rename:")) {
      sessions.set(userId, { action: "rename", fileId: data.slice(7) });
      return bot.sendMessage(chatId, "Send the new display name.");
    }
    if (data.startsWith("delete:")) {
      await db(`files/${data.slice(7)}`, "DELETE");
      return bot.sendMessage(chatId, "File deleted.");
    }
  } catch (e) {
    console.error("Callback error:", e);
    await bot.sendMessage(chatId, "Action failed. Please check bot logs and Firebase configuration.");
  } finally {
    bot.answerCallbackQuery(q.id).catch(() => {});
  }
});

bot.on("polling_error", e => console.error("Telegram polling error:", e.message));
console.log("Telegram bot started.");
