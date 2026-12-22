const express = require("express");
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
app.get("/", (_req, res) => res.type("html").sendFile(__dirname + "/public/index.html"));
app.get("/health", (_req, res) => res.json({ status: "web_service_running", note: "This checks the web service, not Telegram polling." }));
app.listen(PORT, () => console.log(`Web status page listening on ${PORT}`));

const bot = new TelegramBot(TOKEN, { polling: true });
const sessions = new Map();

async function db(path, method = "GET", body) {
  const response = await fetch(`${DB}/${path}.json`, {
    method,
    headers: { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  if (!response.ok) throw new Error(`Firebase HTTP ${response.status}: ${await response.text()}`);
  return response.status === 204 ? null : response.json();
}
async function getData(path) { return (await db(path)) || {}; }
async function isAdmin(id) {
  const config = await getData("botConfig");
  return String(config.adminId || "") === String(id);
}
async function claimFirstAdmin(id) {
  // First-start claim is convenient, but a public unauthenticated database is not safe for production.
  const current = await db("botConfig/adminId");
  if (current === null) {
    await db("botConfig/adminId", "PUT", String(id));
    const saved = await db("botConfig/adminId");
    return String(saved) === String(id);
  }
  return String(current) === String(id);
}
const userKeyboard = {
  keyboard: [
    [{ text: "📥 Browse Files" }, { text: "🔎 Search Files" }],
    [{ text: "📢 Updates Channel" }, { text: "👤 My Account" }],
    [{ text: "ℹ️ About" }, { text: "🆘 Help" }]
  ],
  resize_keyboard: true
};
const adminKeyboard = {
  inline_keyboard: [
    [{ text: "📤 Upload File", callback_data: "admin_upload" }, { text: "🔗 Add File URL", callback_data: "admin_url" }],
    [{ text: "🗂 Manage Files", callback_data: "admin_manage" }, { text: "📊 Statistics", callback_data: "admin_stats" }]
  ]
};
function adminFileButtons(id) {
  return { inline_keyboard: [[
    { text: "✏️ Rename", callback_data: `rename:${id}` },
    { text: "🗑 Delete", callback_data: `delete:${id}` }
  ]] };
}
function safeName(value) {
  return String(value || "File").replace(/[<>]/g, "").trim().slice(0, 100) || "File";
}
async function sendMainMenu(chatId, fromId) {
  await bot.sendMessage(chatId, "Welcome to the File Sharing Bot.\nChoose an option below.", { reply_markup: userKeyboard });
  if (await isAdmin(fromId)) {
    await bot.sendMessage(chatId, "Admin Control Panel", { reply_markup: adminKeyboard });
  }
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
async function adminPanel(chatId) {
  await bot.sendMessage(chatId, "🛠 Admin Panel", { reply_markup: adminKeyboard });
}
bot.onText(/^\/start$/, async msg => {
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
  if (await isAdmin(msg.from.id)) return adminPanel(msg.chat.id);
  bot.sendMessage(msg.chat.id, "Admin access only.");
});
bot.on("message", async msg => {
  if (!msg.text || msg.text.startsWith("/")) return;
  const chatId = msg.chat.id, userId = msg.from.id;
  const session = sessions.get(userId);
  if (session) {
    if (session.action === "upload_name") {
      const pending = session.data;
      pending.name = safeName(msg.text);
      await addFile(pending);
      sessions.delete(userId);
      return bot.sendMessage(chatId, "File saved successfully.");
    }
    if (session.action === "url_input") {
      const parts = msg.text.split(/\n/);
      const name = safeName(parts.shift());
      const url = (parts.join("\n").trim() || "").trim();
      if (!/^https?:\/\/\S+$/i.test(url)) return bot.sendMessage(chatId, "Send the file name on the first line and a public direct URL on the next line.");
      await addFile({ name, url });
      sessions.delete(userId);
      return bot.sendMessage(chatId, "File URL saved.");
    }
    if (session.action === "search") {
      sessions.delete(userId);
      return sendFileList(chatId, msg.text.trim());
    }
    if (session.action === "rename") {
      await db(`files/${session.fileId}/name`, "PUT", safeName(msg.text));
      sessions.delete(userId);
      return bot.sendMessage(chatId, "File name updated.");
    }
  }
  if (msg.document && await isAdmin(userId)) {
    sessions.set(userId, { action: "upload_name", data: {
      fileId: msg.document.file_id,
      originalName: msg.document.file_name || "file",
      mimeType: msg.document.mime_type || "application/octet-stream",
      size: msg.document.file_size || null
    }});
    return bot.sendMessage(chatId, "Now send the display name for this file.");
  }
  switch (msg.text) {
    case "📥 Browse Files": return sendFileList(chatId);
    case "🔎 Search Files":
      sessions.set(userId, { action: "search" });
      return bot.sendMessage(chatId, "Send the file name or a keyword to search.");
    case "📢 Updates Channel":
      return CHANNEL ? bot.sendMessage(chatId, `Updates: ${CHANNEL}`) : bot.sendMessage(chatId, "No updates channel has been configured.");
    case "👤 My Account":
      return bot.sendMessage(chatId, `Your Telegram ID: ${userId}`);
    case "ℹ️ About":
      return bot.sendMessage(chatId, "A simple file sharing bot. Files are listed with custom names.");
    case "🆘 Help":
      return bot.sendMessage(chatId, "Use Browse Files to view available files, or Search Files to find one.");
    default:
      if (await isAdmin(userId)) return adminPanel(chatId);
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
    if (data === "admin_upload") {
      sessions.set(userId, { action: "await_upload" });
      return bot.sendMessage(chatId, "Send the file here as a Telegram document. Then send its display name.");
    }
    if (data === "admin_url") {
      sessions.set(userId, { action: "url_input" });
      return bot.sendMessage(chatId, "Send two lines:\n1) Display name\n2) Public direct file URL");
    }
    if (data === "admin_manage") {
      const files = await getFiles();
      const rows = Object.entries(files).slice(0, 40).map(([id, f]) => [
        { text: `✏️ ${safeName(f.name)}`, callback_data: `rename:${id}` },
        { text: "🗑 Delete", callback_data: `delete:${id}` }
      ]);
      return bot.sendMessage(chatId, rows.length ? "Select a file to rename or delete:" : "No files saved.", { reply_markup: { inline_keyboard: rows } });
    }
    if (data === "admin_stats") {
      const [files, users] = await Promise.all([getFiles(), getData("users")]);
      return bot.sendMessage(chatId, `📊 Statistics\nFiles: ${Object.keys(files).length}\nUsers: ${Object.keys(users).length}`);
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
    console.error(e);
    await bot.sendMessage(chatId, "Action failed. Please check bot logs and Firebase configuration.");
  } finally {
    bot.answerCallbackQuery(q.id).catch(() => {});
  }
});
bot.on("polling_error", e => console.error("Telegram polling error:", e.message));
bot.on("message", async msg => {
  try {
    if (msg.from) await db(`users/${msg.from.id}`, "PUT", {
      id: msg.from.id, username: msg.from.username || "", firstName: msg.from.first_name || ""
    });
  } catch (e) { console.error("User record error:", e.message); }
});
console.log("Telegram bot started.");
