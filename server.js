const express = require("express");
const path = require("path");
const TelegramBot = require("node-telegram-bot-api");

const TOKEN = process.env.BOT_TOKEN;
const DB = (process.env.FIREBASE_DATABASE_URL || "").replace(/\/+$/, "");
const CHANNEL = process.env.UPDATES_CHANNEL || "";
const PORT = process.env.PORT || 3000;

if (!TOKEN || !DB) {
  console.error("Missing BOT_TOKEN or FIREBASE_DATABASE_URL environment variable.");
  process.exit(1);
}

const app = express();
app.get("/", (_req, res) => res.type("html").sendFile(path.join(__dirname, "public", "index.html")));
app.get("/health", (_req, res) => res.json({ status: "web_service_running", note: "This checks the web service, not Telegram polling." }));
app.listen(PORT, () => console.log(`Web status page listening on ${PORT}`));

const bot = new TelegramBot(TOKEN, { polling: true });
const sessions = new Map();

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
async function isAdmin(id) {
  const config = await getData("botConfig");
  return String(config.adminId || "") === String(id);
}
async function claimFirstAdmin(id) {
  const current = await db("botConfig/adminId");
  if (current === null) {
    await db("botConfig/adminId", "PUT", String(id));
    const saved = await db("botConfig/adminId");
    return String(saved) === String(id);
  }
  return String(current) === String(id);
}

// Button labels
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

const MENU_BUTTONS = new Set([
  BTN_BROWSE, BTN_SEARCH, BTN_UPDATES, BTN_ACCOUNT, BTN_ABOUT, BTN_HELP,
  BTN_UPLOAD, BTN_ADD_URL, BTN_MANAGE, BTN_STATS
]);

const userKeyboard = {
  keyboard: [
    [{ text: BTN_BROWSE }, { text: BTN_SEARCH }],
    [{ text: BTN_UPDATES }, { text: BTN_ACCOUNT }],
    [{ text: BTN_ABOUT }, { text: BTN_HELP }]
  ],
  resize_keyboard: true
};

const adminReplyKeyboard = {
  keyboard: [
    [{ text: BTN_BROWSE }, { text: BTN_SEARCH }],
    [{ text: BTN_UPLOAD }, { text: BTN_ADD_URL }],
    [{ text: BTN_MANAGE }, { text: BTN_STATS }],
    [{ text: BTN_UPDATES }, { text: BTN_ACCOUNT }],
    [{ text: BTN_ABOUT }, { text: BTN_HELP }]
  ],
  resize_keyboard: true
};

function getKeyboard(admin) {
  return admin ? adminReplyKeyboard : userKeyboard;
}

function safeName(value) {
  return String(value || "File").replace(/[<>]/g, "").trim().slice(0, 100) || "File";
}

async function sendMainMenu(chatId, fromId) {
  const admin = await isAdmin(fromId);
  await bot.sendMessage(
    chatId,
    admin
      ? "Welcome to the File Sharing Bot.\nAdmin buttons are available in your keyboard below."
      : "Welcome to the File Sharing Bot.\nChoose an option below.",
    { reply_markup: getKeyboard(admin) }
  );
}

async function addFile(data) {
  const id = await db("files", "POST", { ...data, createdAt: Date.now() });
  return id.name;
}

async function getFiles() { return await getData("files"); }

async function sendFileList(chatId, query = "") {
  const files = await getFiles();
  const entries = Object.entries(files).filter(([, f]) =>
    !query || String(f.name || "").toLowerCase().includes(query.toLowerCase())
  ).sort((a, b) => (b[1].createdAt || 0) - (a[1].createdAt || 0));
  if (!entries.length) return bot.sendMessage(chatId, "No files found.");
  for (const [id, f] of entries.slice(0, 30)) {
    const text = `📄 ${safeName(f.name)}\nFile`;
    const keyboard = f.fileId
      ? { inline_keyboard: [[{ text: "⬇️ Get File", callback_data: `get:${id}` }]] }
      : { inline_keyboard: [[{ text: "⬇️ Download File", url: f.url }]] };
    await bot.sendMessage(chatId, text, { reply_markup: keyboard });
  }
}

bot.onText(/^\/start$/, async msg => {
  sessions.delete(msg.from.id);
  try {
    const firstAdmin = await claimFirstAdmin(msg.from.id);
    if (firstAdmin) await bot.sendMessage(msg.chat.id, "Admin access is active for this Telegram account.");
    await sendMainMenu(msg.chat.id, msg.from.id);
  } catch (e) {
    console.error(e);
    bot.sendMessage(msg.chat.id, "Setup error. Check Firebase URL and database rules.");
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

  // Save/update user record
  db(`users/${userId}`, "PUT", {
    id: userId,
    username: msg.from.username || "",
    firstName: msg.from.first_name || ""
  }).catch(e => console.error("User record error:", e.message));

  const text = (msg.text || "").trim();

  // Handle commands separately (onText handles /start and /admin)
  if (text.startsWith("/")) return;

  // Clear any stuck session whenever a keyboard menu button is pressed
  if (MENU_BUTTONS.has(text)) {
    sessions.delete(userId);
  }

  // Handle document upload BEFORE checking text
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

  // Handle active menu buttons
  switch (text) {
    case BTN_BROWSE:
      return sendFileList(chatId);
    case BTN_SEARCH:
      sessions.set(userId, { action: "search" });
      return bot.sendMessage(chatId, "Send the file name or a keyword to search.");
    case BTN_UPDATES:
      return CHANNEL ? bot.sendMessage(chatId, `Updates: ${CHANNEL}`) : bot.sendMessage(chatId, "No updates channel has been configured.");
    case BTN_ACCOUNT:
      return bot.sendMessage(chatId, `Your Telegram ID: ${userId}`);
    case BTN_ABOUT:
      return bot.sendMessage(chatId, "A simple file sharing bot. Files are listed with custom names.");
    case BTN_HELP:
      return bot.sendMessage(chatId, "Use Browse Files to view available files, or Search Files to find one.");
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
        { text: `✏️ ${safeName(f.name)}`, callback_data: `rename:${id}` },
        { text: "🗑 Delete", callback_data: `delete:${id}` }
      ]);
      return bot.sendMessage(chatId, rows.length ? "Select a file to rename or delete:" : "No files saved.", {
        reply_markup: { inline_keyboard: rows }
      });
    }
    case BTN_STATS: {
      if (!(await isAdmin(userId))) return bot.sendMessage(chatId, "Admin access only.");
      const [files, users] = await Promise.all([getFiles(), getData("users")]);
      return bot.sendMessage(chatId, `📊 Statistics\nFiles: ${Object.keys(files).length}\nUsers: ${Object.keys(users).length}`);
    }
  }

  // Handle active input sessions
  const session = sessions.get(userId);
  if (session) {
    if (session.action === "upload_name") {
      const pending = session.data;
      pending.name = safeName(text);
      await addFile(pending);
      sessions.delete(userId);
      return bot.sendMessage(chatId, "File saved successfully.", { reply_markup: adminReplyKeyboard });
    }
    if (session.action === "url_input") {
      const parts = text.split(/\n/);
      const name = safeName(parts.shift());
      const url = parts.join("\n").trim();
      if (!/^https?:\/\/\S+$/i.test(url)) {
        return bot.sendMessage(chatId, "Send the file name on the first line and a public direct URL on the next line.");
      }
      await addFile({ name, url });
      sessions.delete(userId);
      return bot.sendMessage(chatId, "File URL saved.", { reply_markup: adminReplyKeyboard });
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
    if (data.startsWith("get:")) {
      const id = data.slice(4), f = (await getFiles())[id];
      if (!f) return bot.answerCallbackQuery(q.id, { text: "File not found." });
      if (f.fileId) await bot.sendDocument(chatId, f.fileId, { caption: `📄 ${safeName(f.name)}` });
      else if (f.url) await bot.sendMessage(chatId, `📄 ${safeName(f.name)}\n${f.url}`);
      return bot.answerCallbackQuery(q.id);
    }
    if (!(await isAdmin(userId))) return bot.answerCallbackQuery(q.id, { text: "Admin only." });
    if (data.startsWith("rename:")) {
      sessions.set(userId, { action: "rename", fileId: data.slice(7) });
      return bot.sendMessage(chatId, "Send the new display name.");
    }
    if (data.startsWith("delete:")) {
      await db(`files/${data.slice(7)}`, "DELETE");
      return bot.sendMessage(chatId, "File deleted.");
    }
  } catch (e) {
    console.error(e);
    await bot.sendMessage(chatId, "Action failed. Please check bot logs and Firebase configuration.");
  } finally {
    bot.answerCallbackQuery(q.id).catch(() => {});
  }
});

bot.on("polling_error", e => console.error("Telegram polling error:", e.message));
console.log("Telegram bot started.");
