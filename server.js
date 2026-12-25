const express = require("express");
const path = require("path");
const crypto = require("crypto");
const TelegramBot = require("node-telegram-bot-api");

const TOKEN = process.env.BOT_TOKEN;
const DB = (process.env.FIREBASE_DATABASE_URL || "").replace(/\/+$/, "");
const ENV_CHANNEL = (process.env.UPDATES_CHANNEL || "").trim();
const RAW_MINI_APP_URL = (process.env.MINI_APP_URL || "").trim();
const FALLBACK_APP_URL = (process.env.RENDER_EXTERNAL_URL || process.env.SELF_PING_URL || "").replace(/\/+$/, "");
const MINI_APP_URL = /^https:\/\//i.test(RAW_MINI_APP_URL)
  ? RAW_MINI_APP_URL
  : (/^https:\/\//i.test(FALLBACK_APP_URL) ? FALLBACK_APP_URL : "");
const PORT = process.env.PORT || 3000;
const KEEP_ALIVE_URL = (process.env.SELF_PING_URL || process.env.RENDER_EXTERNAL_URL || "").replace(/\/+$/, "");
let BOT_USERNAME = (process.env.BOT_USERNAME || "").replace(/^@/, "").trim();

if (!TOKEN || !DB) {
  console.error("Missing BOT_TOKEN or FIREBASE_DATABASE_URL environment variable.");
  process.exit(1);
}

// Consistent Unicode Bold Italic Sans-Serif font (preserves uppercase & lowercase)
const FONT_UPPER = "𝘼𝘽𝘾𝘿𝙀𝙁𝙂𝙃𝙄𝙅𝙆𝙇𝙈𝙉𝙊𝙋𝙌𝙍𝙎𝙏𝙐𝙑𝙒𝙓𝙔𝙕";
const FONT_LOWER = "𝙖𝙗𝙘𝙙𝙚𝙛𝙜𝙝𝙞𝙟𝙠𝙡𝙢𝙣𝙤𝙥𝙦𝙧𝙨𝙩𝙪𝙫𝙬𝙭𝙮𝙯";

function toFont(str) {
  let out = "";
  for (const ch of String(str || "")) {
    const code = ch.charCodeAt(0);
    if (code >= 65 && code <= 90) {
      out += Array.from(FONT_UPPER)[code - 65];
    } else if (code >= 97 && code <= 122) {
      out += Array.from(FONT_LOWER)[code - 97];
    } else {
      out += ch;
    }
  }
  return out;
}

const app = express();
app.use(express.json({ limit: "1mb" }));
app.get("/", (_req, res) => res.type("html").sendFile(path.join(__dirname, "public", "index.html")));
app.get("/health", (_req, res) => res.json({
  status: "web_service_running",
  uptimeSec: Math.floor(process.uptime()),
  note: "This checks the web service, not Telegram polling."
}));
app.get("/api/user-profile", async (req, res) => {
  try {
    const id = String(req.query.id || "").replace(/[^0-9]/g, "");
    if (!id) return res.status(400).json({ error: "missing id" });
    const [uData, cfgData] = await Promise.all([
      db(`users/${id}`).catch(() => null),
      getData("botConfig").catch(() => ({}))
    ]);
    let tgChat = null;
    if (!uData || (!uData.firstName && !uData.username)) {
      try {
        tgChat = await bot.getChat(Number(id));
      } catch (_) {}
    }
    const firstName = (uData && uData.firstName) || (tgChat && tgChat.first_name) || "";
    const lastName = (uData && uData.lastName) || (tgChat && tgChat.last_name) || "";
    const username = (uData && uData.username) || (tgChat && tgChat.username) || "";
    let photoUrl = (uData && uData.photoUrl) || "";
    if (!photoUrl) {
      photoUrl = await fetchUserPhotoDataUrl(id);
    }
    const mergedUser = Object.assign({}, uData || {}, {
      id: Number(id),
      firstName,
      lastName,
      username,
      photoUrl
    });
    if (firstName || username || photoUrl) {
      db(`users/${id}`, "PATCH", {
        id: Number(id),
        firstName,
        lastName,
        username,
        photoUrl,
        lastSeenAt: Date.now()
      }).catch(() => {});
    }
    const adminId = String((cfgData && cfgData.adminId) || "").trim();
    res.json({
      user: mergedUser,
      isOwner: Boolean(adminId && adminId === id)
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.get("/api/users", async (req, res) => {
  try {
    const adminId = String(req.query.adminId || "").replace(/[^0-9]/g, "");
    const cfgAdmin = await getAdminId();
    if (!cfgAdmin || adminId !== cfgAdmin) {
      return res.status(403).json({ error: "forbidden" });
    }
    const users = await getData("users");
    res.json({ users });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post("/api/sync-account", async (req, res) => {
  try {
    const userId = String((req.body && req.body.userId) || "").replace(/[^0-9]/g, "");
    const rawUser = String((req.body && req.body.username) || "").trim().replace(/^@+/, "");
    if (!userId) return res.status(400).json({ error: "Missing Telegram ID" });
    if (rawUser && !/^[a-zA-Z0-9_]{3,32}$/.test(rawUser)) {
      return res.status(400).json({ error: "Invalid username format" });
    }
    const existing = (await db(`users/${userId}`).catch(() => null)) || {};
    const patch = {
      id: Number(userId),
      username: rawUser || existing.username || "",
      syncedAt: Date.now(),
      lastSeenAt: Date.now()
    };
    await db(`users/${userId}`, "PATCH", patch);
    const botMsg = (await db(`botMessages/${userId}`).catch(() => null)) || {};
    const lastText = botMsg.text || existing.lastBotMsg || "";
    const lastAt = botMsg.createdAt || existing.lastBotMsgAt || null;
    const hasMessagedBot = Boolean(lastText || existing.hasMessagedBot || existing.firstSeenAt);
    res.json({
      ok: true,
      userId: Number(userId),
      username: patch.username,
      hasMessagedBot,
      lastBotMsg: lastText,
      lastBotMsgAt: lastAt
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.get("/api/sync-status", async (req, res) => {
  try {
    const userId = String(req.query.id || "").replace(/[^0-9]/g, "");
    if (!userId) return res.status(400).json({ error: "Missing id" });
    const [existing, botMsg] = await Promise.all([
      db(`users/${userId}`).catch(() => null),
      db(`botMessages/${userId}`).catch(() => null)
    ]);
    const u = existing || {};
    const m = botMsg || {};
    const lastText = m.text || u.lastBotMsg || "";
    const lastAt = m.createdAt || u.lastBotMsgAt || null;
    res.json({
      ok: true,
      userId: Number(userId),
      username: u.username || "",
      hasMessagedBot: Boolean(lastText || u.hasMessagedBot || u.firstSeenAt),
      lastBotMsg: lastText,
      lastBotMsgAt: lastAt
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post("/api/deliver-file", async (req, res) => {
  try {
    const userId = String((req.body && req.body.userId) || "").replace(/[^0-9]/g, "");
    const fileId = String((req.body && req.body.fileId) || "").trim();
    const pass = String((req.body && req.body.password) || "");
    if (!userId || !fileId) return res.status(400).json({ error: "Missing userId or fileId" });
    const f = await db(`files/${fileId}`);
    if (!f) return res.status(404).json({ error: "File not found" });
    if (isFileExpired(f)) return res.status(403).json({ error: "File expired" });
    if (f.locked && String(f.password || "") !== pass) {
      return res.status(403).json({ error: "Invalid password" });
    }
    await sendSingleFile(userId, f, userId, fileId);
    res.json({ ok: true, delivered: true });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

app.post("/api/check-username", async (req, res) => {
  try {
    const rawUser = String((req.body && req.body.username) || "").trim().replace(/^@+/, "");
    if (!/^[a-zA-Z0-9_]{3,32}$/.test(rawUser)) {
      return res.status(400).json({ ok: false, error: "Invalid username format" });
    }
    const lower = rawUser.toLowerCase();
    const [users, botMsgs] = await Promise.all([
      getData("users").catch(() => ({})),
      getData("botMessages").catch(() => ({}))
    ]);
    let matchedUser = null;
    for (const u of Object.values(users || {})) {
      if (u && String(u.username || "").toLowerCase() === lower) {
        matchedUser = u;
        break;
      }
    }
    let matchedMsg = null;
    if (matchedUser && matchedUser.id && botMsgs && botMsgs[String(matchedUser.id)]) {
      matchedMsg = botMsgs[String(matchedUser.id)];
    } else {
      for (const m of Object.values(botMsgs || {})) {
        if (m && String(m.username || "").toLowerCase() === lower) {
          matchedMsg = m;
          break;
        }
      }
    }
    const uid = (matchedUser && matchedUser.id) || (matchedMsg && matchedMsg.userId) || null;
    const lastText = (matchedMsg && matchedMsg.text) || (matchedUser && matchedUser.lastBotMsg) || "";
    const lastAt = (matchedMsg && matchedMsg.createdAt) || (matchedUser && matchedUser.lastBotMsgAt) || null;
    const startedBot = Boolean(
      (matchedMsg && matchedMsg.startedBot) ||
      (matchedUser && (matchedUser.hasStartedBot || matchedUser.firstSeenAt)) ||
      String(lastText || "").toLowerCase().startsWith("/start")
    );
    const hasMessagedBot = Boolean(lastText || startedBot || (matchedUser && matchedUser.hasMessagedBot));
    res.json({
      ok: true,
      username: rawUser,
      firstName: (matchedUser && matchedUser.firstName) || (matchedMsg && matchedMsg.firstName) || "",
      userId: uid,
      startedBot,
      hasMessagedBot,
      lastBotMsg: lastText,
      lastBotMsgAt: lastAt
    });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

app.post("/api/deliver-by-username", async (req, res) => {
  try {
    const rawUser = String((req.body && req.body.username) || "").trim().replace(/^@+/, "");
    const pass = String((req.body && req.body.password) || "").trim();
    if (!rawUser || !pass) {
      return res.status(400).json({ ok: false, error: "Username and password required" });
    }
    const lower = rawUser.toLowerCase();
    const [users, botMsgs, files] = await Promise.all([
      getData("users").catch(() => ({})),
      getData("botMessages").catch(() => ({})),
      getFiles().catch(() => ({}))
    ]);
    let targetUserId = null;
    for (const u of Object.values(users || {})) {
      if (u && String(u.username || "").toLowerCase() === lower && u.id) {
        targetUserId = String(u.id);
        break;
      }
    }
    if (!targetUserId) {
      for (const m of Object.values(botMsgs || {})) {
        if (m && String(m.username || "").toLowerCase() === lower && m.userId) {
          targetUserId = String(m.userId);
          break;
        }
      }
    }
    if (!targetUserId) {
      return res.status(404).json({ ok: false, error: "Username has not messaged the bot yet" });
    }
    const matched = Object.entries(files || {}).find(([, f]) =>
      f && f.locked && String(f.password || "") === pass
    );
    if (!matched) {
      return res.status(404).json({ ok: false, error: "Invalid password" });
    }
    const syncMsg = botMsgs && botMsgs[targetUserId];
    const syncUser = users && users[targetUserId];
    const syncedInDb = Boolean(
      (syncMsg && (syncMsg.startedBot || syncMsg.text)) ||
      (syncUser && (syncUser.hasStartedBot || syncUser.hasMessagedBot || syncUser.firstSeenAt))
    );
    if (!syncedInDb) {
      return res.status(409).json({ ok: false, error: "DB sync pending: user has not sent /start to bot yet" });
    }
    const [fileId, f] = matched;
    if (isFileExpired(f)) {
      return res.status(403).json({ ok: false, error: "File expired" });
    }
    await sendSingleFile(targetUserId, f, targetUserId, fileId);
    res.json({ ok: true, delivered: true, syncedInDb: true, userId: Number(targetUserId), fileName: f.name || fileId });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

app.listen(PORT, () => console.log(`Web status page listening on ${PORT}`));

if (KEEP_ALIVE_URL) {
  setInterval(() => {
    fetch(`${KEEP_ALIVE_URL}/health`).catch(err => console.error("Keep-alive ping failed:", err.message));
  }, 10 * 60 * 1000);
}

const bot = new TelegramBot(TOKEN, {
  polling: {
    interval: 300,
    autoStart: true,
    params: { timeout: 10 }
  }
});
bot.deleteWebHook({ drop_pending_updates: false }).catch(() => {});
// Graceful shutdown so Render deploys stop the old instance's polling immediately
process.on("SIGTERM", () => {
  bot.stopPolling().finally(() => process.exit(0));
});
process.on("SIGINT", () => {
  bot.stopPolling().finally(() => process.exit(0));
});
const sessions = new Map();
const recentUpdates = new Map();
const inFlight = new Set();

function isDuplicate(key, ttlMs = 60000) {
  const now = Date.now();
  if (recentUpdates.size > 1000) {
    for (const [k, ts] of recentUpdates.entries()) {
      if (now - ts > ttlMs) recentUpdates.delete(k);
    }
  }
  const prev = recentUpdates.get(key);
  if (prev && (now - prev) < ttlMs) return true;
  recentUpdates.set(key, now);
  return false;
}

async function claimGlobalOnce(key) {
  const safeKey = String(key).replace(/[.#$[\]/]/g, "_");
  const now = Date.now();
  try {
    const existing = await db(`processedEvents/${safeKey}`);
    if (existing && (now - Number(existing)) < 120000) return false;
    await db(`processedEvents/${safeKey}`, "PUT", now);
    return true;
  } catch (_) {
    // Fallback to local dedup if Firebase is temporarily slow
    return true;
  }
}

async function runExclusive(key, fn) {
  if (inFlight.has(key) || isDuplicate(key)) return;
  inFlight.add(key);
  try {
    const ok = await claimGlobalOnce(key);
    if (!ok) return;
    return await fn();
  } finally {
    inFlight.delete(key);
  }
}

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

// Expiry helpers (uses YYYY-MM-DD, expires at end of that day +06:00 Bangladesh time)
function parseExpiryDate(input) {
  const raw = String(input || "").trim();
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(raw);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const dateObj = new Date(`${raw}T23:59:59+06:00`);
  if (
    Number.isNaN(dateObj.getTime()) ||
    month < 1 || month > 12 ||
    day < 1 || day > 31
  ) {
    return null;
  }
  return { expiresDate: raw, expiresAt: dateObj.getTime() };
}

function isFileExpired(f) {
  if (!f || !f.expiresAt) return false;
  return Date.now() >= Number(f.expiresAt);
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
async function isOwner(id) {
  const adminId = await getAdminId();
  return adminId !== "" && adminId === String(id);
}
async function isSubAdmin(id) {
  const val = await db(`subAdmins/${String(id)}`);
  return Boolean(val && val.active);
}
async function isAdmin(id) {
  if (await isOwner(id)) return true;
  return await isSubAdmin(id);
}
async function getRole(id) {
  if (await isOwner(id)) return "owner";
  if (await isSubAdmin(id)) return "subadmin";
  return "user";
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

// Admin reply keyboard labels (all using the exact same font)
const BTN_BROWSE = `📥 ${toFont("Browse Files")}`;
const BTN_SEARCH = `🔎 ${toFont("Search Files")}`;
const BTN_UPDATES = `📢 ${toFont("Updates Channel")}`;
const BTN_ACCOUNT = `👤 ${toFont("My Account")}`;
const BTN_ABOUT = `ℹ️ ${toFont("About")}`;
const BTN_HELP = `🆘 ${toFont("Help")}`;
const BTN_UPLOAD = `📤 ${toFont("Upload File")}`;
const BTN_ADD_URL = `🔗 ${toFont("Add File URL")}`;
const BTN_MANAGE = `🗂 ${toFont("Manage Files")}`;
const BTN_STATS = `📊 ${toFont("Statistics")}`;
const BTN_SET_CHANNEL = `📢 ${toFont("Set Channel")}`;
const BTN_ADD_SUBADMIN = `➕ ${toFont("Add Sub-Admin")}`;
const BTN_DEL_SUBADMIN = `➖ ${toFont("Del Sub-Admin")}`;
const BTN_REPLY = `✉️ ${toFont("Reply User")}`;
const BTN_TICKETS = `📩 ${toFont("Support Inbox")}`;

const MENU_BUTTONS = new Set([
  BTN_BROWSE, BTN_SEARCH, BTN_UPDATES, BTN_ACCOUNT, BTN_ABOUT, BTN_HELP,
  BTN_UPLOAD, BTN_ADD_URL, BTN_MANAGE, BTN_STATS, BTN_SET_CHANNEL,
  BTN_ADD_SUBADMIN, BTN_DEL_SUBADMIN, BTN_REPLY, BTN_TICKETS
]);

const adminReplyKeyboard = {
  keyboard: [
    [{ text: BTN_BROWSE }, { text: BTN_SEARCH }],
    [{ text: BTN_UPLOAD }, { text: BTN_ADD_URL }],
    [{ text: BTN_MANAGE }, { text: BTN_STATS }],
    [{ text: BTN_ADD_SUBADMIN }, { text: BTN_DEL_SUBADMIN }],
    [{ text: BTN_SET_CHANNEL }, { text: BTN_TICKETS }],
    [{ text: BTN_REPLY }],
    [{ text: BTN_UPDATES }, { text: BTN_ACCOUNT }],
    [{ text: BTN_ABOUT }, { text: BTN_HELP }]
  ],
  resize_keyboard: true
};

const subAdminReplyKeyboard = {
  keyboard: [
    [{ text: BTN_UPLOAD }, { text: BTN_ADD_URL }],
    [{ text: BTN_MANAGE }, { text: BTN_BROWSE }],
    [{ text: BTN_SEARCH }, { text: BTN_ACCOUNT }]
  ],
  resize_keyboard: true
};

const cancelKeyboard = {
  inline_keyboard: [[{ text: `🏠 ${toFont("Home")}`, callback_data: "cancel_action" }]]
};

function safeName(value) {
  return String(value || "File").replace(/[<>]/g, "").trim().slice(0, 100) || "File";
}

async function sendWelcomeCard(chatId, msgFrom) {
  const firstName = toFont(safeName((msgFrom && msgFrom.first_name) || "User"));
  const channel = await getChannel();
  const lines = [
    `🎬 ${toFont("WELCOME")}, ${firstName} 👾!`,
    ``,
    `✨ ${toFont("Ln File Store")} — ${toFont("Secure Content Delivery")}`,
    `━━━━━━━━━━━━━━━━━━━━`,
    `🔐 ${toFont("Get Content")}: ${toFont("Enter Password To Get Your File")}`,
    `🆘 সাপোর্ট / ${toFont("Live Support")}: ${toFont("Send Your Message Or Screenshot Directly To Admin")}`,
    `━━━━━━━━━━━━━━━━━━━━`
  ];

  const rows = [
    [{ text: `🔐 ${toFont("Get Content")}`, callback_data: "user_get_content" }],
    [{ text: `🆘 সাপোর্ট / ${toFont("Live Support")}`, callback_data: "user_support" }],
    [{ text: `ℹ️ ${toFont("How To Use")}`, callback_data: "user_how_to_use" }]
  ];

  if (MINI_APP_URL) {
    rows.unshift([{ text: `🚀 ${toFont("Open App")}`, web_app: { url: MINI_APP_URL } }]);
  }

  if (channel) {
    rows.splice(MINI_APP_URL ? 2 : 1, 0, [{ text: `📢 ${toFont("Join Channel")}`, url: channel }]);
  }

  await bot.sendMessage(chatId, lines.join("\n"), {
    reply_markup: { inline_keyboard: rows }
  });
}

async function sendMainMenu(chatId, fromId, msgFrom, showAdminActive = false) {
  const role = await getRole(fromId);
  if (role === "user") {
    await bot.sendMessage(chatId, toFont("Ln File Store"), {
      reply_markup: { remove_keyboard: true }
    });
    await sendWelcomeCard(chatId, msgFrom);
    return;
  }
  if (role === "subadmin") {
    const subText = `🛡 ${toFont("File Manager Panel")}\n${toFont("You can upload/add files, set passwords, expiry, rename, link, and delete files.")}`;
    await bot.sendMessage(chatId, subText, { reply_markup: subAdminReplyKeyboard });
    if (MINI_APP_URL) {
      await bot.sendMessage(chatId, `📱 ${toFont("Mini App")}`, {
        reply_markup: { inline_keyboard: [[{ text: `🚀 ${toFont("Open App")}`, web_app: { url: MINI_APP_URL } }]] }
      });
    }
    return;
  }
  const text = showAdminActive
    ? `✅ ${toFont("Admin access is active for this account.")}\n\n${toFont("Welcome to")} ${toFont("Ln File Store")} ${toFont("Admin Panel")}.`
    : `${toFont("Welcome to")} ${toFont("Ln File Store")} ${toFont("Admin Panel")}.`;
  await bot.sendMessage(chatId, text, { reply_markup: adminReplyKeyboard });
  if (MINI_APP_URL) {
    await bot.sendMessage(chatId, `📱 ${toFont("Mini App")}`, {
      reply_markup: {
        inline_keyboard: [[{ text: `🚀 ${toFont("Open App")}`, web_app: { url: MINI_APP_URL } }]]
      }
    });
  }
}

async function addFile(data) {
  const res = await db("files", "POST", {
    ...data,
    locked: false,
    password: "",
    expiresDate: "",
    expiresAt: null,
    createdAt: Date.now()
  });
  return res.name;
}

async function getFiles() { return await getData("files"); }


const avatarCache = new Map();
async function fetchUserPhotoDataUrl(userId) {
  const key = String(userId);
  const cached = avatarCache.get(key);
  if (cached && (Date.now() - cached.ts) < 6 * 3600 * 1000) return cached.url;
  try {
    const photos = await bot.getUserProfilePhotos(Number(userId), { limit: 1 });
    if (!photos || !photos.total_count || !photos.photos || !photos.photos[0] || !photos.photos[0].length) {
      return "";
    }
    const sizes = photos.photos[0];
    const best = sizes[sizes.length - 1];
    const fileLink = await bot.getFileLink(best.file_id);
    const resp = await fetch(fileLink);
    if (!resp.ok) return "";
    const buf = Buffer.from(await resp.arrayBuffer());
    const mime = resp.headers.get("content-type") || "image/jpeg";
    const dataUrl = `data:${mime};base64,${buf.toString("base64")}`;
    avatarCache.set(key, { url: dataUrl, ts: Date.now() });
    return dataUrl;
  } catch (_) {
    return "";
  }
}

async function recordUserProfile(msgFrom, incrementFiles = false) {
  if (!msgFrom || !msgFrom.id) return;
  const uid = String(msgFrom.id);
  const existing = (await db(`users/${uid}`)) || {};
  const photoUrl = existing.photoUrl || (await fetchUserPhotoDataUrl(uid));
  const filesReceived = Number(existing.filesReceived || 0) + (incrementFiles ? 1 : 0);
  const now = Date.now();
  await db(`users/${uid}`, "PUT", {
    id: msgFrom.id,
    username: msgFrom.username || "",
    firstName: msgFrom.first_name || "",
    lastName: msgFrom.last_name || "",
    photoUrl: photoUrl || "",
    filesReceived,
    firstSeenAt: existing.firstSeenAt || now,
    lastSeenAt: now
  }).catch(() => {});
}

async function recordFileClaim(userId, fileId, fileName) {
  const uid = String(userId);
  const existing = (await db(`users/${uid}`)) || {};
  const filesReceived = Number(existing.filesReceived || 0) + 1;
  await db(`users/${uid}`, "PATCH", {
    filesReceived,
    lastFileAt: Date.now(),
    lastFileName: safeName(fileName || fileId)
  }).catch(() => {});
  await db(`userClaims/${uid}/${Date.now()}_${fileId}`, "PUT", {
    fileId,
    fileName: safeName(fileName || fileId),
    claimedAt: Date.now()
  }).catch(() => {});
}

async function sendSingleFile(chatId, f, userId = null, fileId = "") {
  if (!f) return bot.sendMessage(chatId, toFont("File not found."));
  if (userId) {
    recordFileClaim(userId, fileId || "file", f.name).catch(() => {});
  }
  if (f.fileId) {
    return bot.sendDocument(chatId, f.fileId, { caption: `📄 ${toFont(safeName(f.name))}` });
  }
  if (f.url) {
    return bot.sendMessage(chatId, `📄 ${toFont(safeName(f.name))}\n${f.url}`, {
      reply_markup: { inline_keyboard: [[{ text: `⬇️ ${toFont("Download File")}`, url: f.url }]] }
    });
  }
  return bot.sendMessage(chatId, toFont("No file or download URL attached."));
}

async function deliverOrLockFile(chatId, userId, id, f) {
  if (!f) return bot.sendMessage(chatId, toFont("Sorry, this file link is invalid or the file was deleted."));
  const admin = await isAdmin(userId);
  if (!admin && isFileExpired(f)) {
    return bot.sendMessage(chatId, `⛔ ${toFont("This file has expired.")}`);
  }
  const hasPassword = Boolean(f.password && String(f.password).trim() !== "");
  // Always require password for deep-link / file delivery when locked or password-set (even for admins, so testing matches users)
  if (f.locked || hasPassword) {
    sessions.set(userId, { action: "unlock_file", fileId: id, attempts: 0 });
    return bot.sendMessage(
      chatId,
      `🔒 ${toFont(safeName(f.name))} ${toFont("is password-protected.")}\n${toFont("Send the password to unlock and receive this file.")}`,
      { reply_markup: cancelKeyboard }
    );
  }
  return sendSingleFile(chatId, f, userId, id);
}

async function sendFileList(chatId, query = "") {
  const files = await getFiles();
  const entries = Object.entries(files).filter(([, f]) =>
    !query || String(f.name || "").toLowerCase().includes(query.toLowerCase())
  ).sort((a, b) => (b[1].createdAt || 0) - (a[1].createdAt || 0));
  if (!entries.length) return bot.sendMessage(chatId, toFont("No files found."));
  for (const [id, f] of entries.slice(0, 30)) {
    const link = makeDeepLink(id);
    const lockTag = f.locked ? " 🔒" : "";
    const expTag = f.expiresDate
      ? (isFileExpired(f) ? ` ⛔ (${toFont("Expired")} ${f.expiresDate})` : ` ⏳ (${f.expiresDate})`)
      : "";
    const text = link
      ? `📄 ${toFont(safeName(f.name))}${lockTag}${expTag}\n🔗 ${link}`
      : `📄 ${toFont(safeName(f.name))}${lockTag}${expTag}\n${toFont("File")}`;
    const keyboard = f.locked
      ? { inline_keyboard: [[{ text: `🔐 ${toFont("Unlock File")}`, callback_data: `get:${id}` }]] }
      : (f.fileId
        ? { inline_keyboard: [[{ text: `⬇️ ${toFont("Get File")}`, callback_data: `get:${id}` }]] }
        : { inline_keyboard: [[{ text: `⬇️ ${toFont("Download File")}`, url: f.url }]] });
    await bot.sendMessage(chatId, text, { reply_markup: keyboard }).catch(err => {
      console.error(`Failed to send file card ${id}:`, err.message);
    });
  }
}

async function forwardSupportToAdmin(msg) {
  const adminId = await getAdminId();
  const userId = msg.from.id;
  const username = msg.from.username ? `@${msg.from.username}` : toFont("no username");
  const name = toFont(safeName(msg.from.first_name || "User"));
  const header = `📩 ${toFont("Ln File Store Support Request")}\n${toFont("From")}: ${name} (${username})\n${toFont("ID")}: ${userId}`;

  if (!adminId) {
    return bot.sendMessage(msg.chat.id, toFont("Support is temporarily unavailable. Please try again later."));
  }

  if (msg.photo && msg.photo.length) {
    const bestPhoto = msg.photo[msg.photo.length - 1].file_id;
    const cap = `${header}\n${toFont("Message")}: ${safeName(msg.caption || toFont("(photo attached)"))}`;
    await bot.sendPhoto(adminId, bestPhoto, { caption: cap });
  } else {
    const bodyText = `${header}\n${toFont("Message")}:\n${msg.text || toFont("(empty)")}`;
    await bot.sendMessage(adminId, bodyText);
  }

  const ticketObj = {
    userId,
    username,
    name,
    text: msg.text || msg.caption || "",
    createdAt: Date.now()
  };
  await db(`supportTickets/${Date.now()}_${userId}`, "PUT", ticketObj).catch(() => {});
  await db("botConfig/lastSupportUserId", "PUT", String(userId)).catch(() => {});

  sessions.delete(userId);
  await bot.sendMessage(msg.chat.id, `✅ ${toFont("Your message has been sent directly to Admin.")}`);
}

const lastStartAt = new Map();

bot.onText(/^\/start(?:\s+(.+))?$/, async (msg, match) => {
  const chatId = msg.chat.id;
  const userId = msg.from && msg.from.id;
  if (!userId) return;
  const payload = (match && match[1] ? match[1].trim() : "");
  const now = Date.now();
  const prevStart = lastStartAt.get(`${chatId}:${userId}:${payload}`) || 0;
  if (now - prevStart < 2500) return;
  lastStartAt.set(`${chatId}:${userId}:${payload}`, now);

  const key = `start:${chatId}:${msg.message_id}`;
  await runExclusive(key, async () => {
    sessions.delete(userId);

    try {
      const firstAdmin = await claimFirstAdmin(userId);

      recordUserProfile(msg.from, false).catch(() => {});
      db(`botMessages/${userId}`, "PUT", {
        userId: Number(userId),
        username: msg.from.username || "",
        firstName: msg.from.first_name || "",
        text: payload ? `/start ${payload}` : "/start",
        startedBot: true,
        createdAt: Date.now()
      }).catch(() => {});
      db(`users/${userId}`, "PATCH", {
        hasMessagedBot: true,
        hasStartedBot: true,
        lastBotMsg: payload ? `/start ${payload}` : "/start",
        lastBotMsgAt: Date.now()
      }).catch(() => {});

      if (payload.startsWith("ul_")) {
        const token = payload.slice(3);
        const ticket = await db(`unlockTickets/${token}`);
        if (!ticket || !ticket.fileId) {
          return bot.sendMessage(chatId, toFont("Invalid or expired unlock request. Re-enter password in Mini App."));
        }
        if (ticket.userId && String(ticket.userId) !== String(userId)) {
          return bot.sendMessage(chatId, toFont("This unlock link belongs to another account."));
        }
        if (ticket.expiresAt && Date.now() > Number(ticket.expiresAt)) {
          await db(`unlockTickets/${token}`, "DELETE").catch(() => {});
          return bot.sendMessage(chatId, toFont("Unlock link expired. Please enter password again in the Mini App."));
        }
        const fileData = await db(`files/${ticket.fileId}`);
        await db(`unlockTickets/${token}`, "DELETE").catch(() => {});
        if (!fileData) {
          return bot.sendMessage(chatId, toFont("File not found."));
        }
        if (isFileExpired(fileData)) {
          return bot.sendMessage(chatId, `⛔ ${toFont("This file has expired.")}`);
        }
        await bot.sendMessage(chatId, `🔓 ${toFont("Unlocked! Sending your file...")}`);
        return await sendSingleFile(chatId, fileData, userId, ticket.fileId);
      }

      if (payload.startsWith("file_")) {
        const fileId = payload.slice(5);
        const fileData = await db(`files/${fileId}`);
        return await deliverOrLockFile(chatId, userId, fileId, fileData);
      }

      await sendMainMenu(chatId, userId, msg.from, firstAdmin && !payload);
    } catch (e) {
      console.error("Start error:", e);
      bot.sendMessage(chatId, toFont("Setup error. Check Firebase URL and database rules."));
    }
  });
});

bot.onText(/^\/admin$/, async msg => {
  await runExclusive(`cmd:admin:${msg.chat.id}:${msg.message_id}`, async () => {
  sessions.delete(msg.from.id);
  const role = await getRole(msg.from.id);
  if (role === "owner") {
    return bot.sendMessage(msg.chat.id, `🛠 ${toFont("Admin Panel is active in your keyboard.")}`, { reply_markup: adminReplyKeyboard });
  }
  if (role === "subadmin") {
    return bot.sendMessage(msg.chat.id, `🛡 ${toFont("File Manager Panel is active.")}`, { reply_markup: subAdminReplyKeyboard });
  }
  bot.sendMessage(msg.chat.id, toFont("Admin access only."));
  });
});

bot.onText(/^\/addadmin(?:\s+(\d+))?$/, async (msg, match) => {
  if (!(await isOwner(msg.from.id))) {
    return bot.sendMessage(msg.chat.id, toFont("Owner access only."));
  }
  const targetId = match && match[1];
  if (!targetId) {
    return bot.sendMessage(msg.chat.id, `${toFont("Usage")}: /addadmin <telegram_user_id>`);
  }
  await db(`subAdmins/${targetId}`, "PUT", {
    id: String(targetId),
    active: true,
    addedBy: String(msg.from.id),
    addedAt: Date.now()
  });
  await bot.sendMessage(msg.chat.id, `✅ ${toFont("File Manager added")}: ${targetId}`);
  bot.sendMessage(targetId, `🛡 ${toFont("You have been granted File Manager access (upload, lock/password, manage files only).")}`).catch(() => {});
});

bot.onText(/^\/removeadmin(?:\s+(\d+))?$/, async (msg, match) => {
  if (!(await isOwner(msg.from.id))) {
    return bot.sendMessage(msg.chat.id, toFont("Owner access only."));
  }
  const targetId = match && match[1];
  if (!targetId) {
    return bot.sendMessage(msg.chat.id, `${toFont("Usage")}: /removeadmin <telegram_user_id>`);
  }
  if (String(targetId) === String(msg.from.id)) {
    await db("botConfig/adminId", "PUT", "");
    return bot.sendMessage(msg.chat.id, `🗑 ${toFont("Owner ID cleared. Next /start claims owner.")}`, { reply_markup: { remove_keyboard: true } });
  }
  await db(`subAdmins/${targetId}`, "DELETE");
  await bot.sendMessage(msg.chat.id, `🗑 ${toFont("File Manager removed")}: ${targetId}`);
});

bot.onText(/^\/resetowner$/, async msg => {
  if (!(await isOwner(msg.from.id))) {
    return bot.sendMessage(msg.chat.id, toFont("Owner access only."));
  }
  await db("botConfig/adminId", "PUT", "");
  await bot.sendMessage(msg.chat.id, `♻️ ${toFont("Owner reset. Send /start to claim again.")}`, { reply_markup: { remove_keyboard: true } });
});

bot.onText(/^\/admins$/, async msg => {
  if (!(await isOwner(msg.from.id))) {
    return bot.sendMessage(msg.chat.id, toFont("Owner access only."));
  }
  const subs = await getData("subAdmins");
  const activeIds = Object.entries(subs).filter(([, v]) => v && v.active).map(([k]) => k);
  if (!activeIds.length) {
    return bot.sendMessage(msg.chat.id, toFont("No File Managers added yet."));
  }
  await bot.sendMessage(msg.chat.id, `🛡 ${toFont("File Managers")} (file & password only):\n` + activeIds.join("\n"));
});

bot.on("message", async msg => {
  const chatId = msg.chat.id;
  const userId = msg.from && msg.from.id;
  if (!userId) return;
  if (isDuplicate(`msg:${chatId}:${msg.message_id}`)) return;
  if (!(await claimGlobalOnce(`msg:${chatId}:${msg.message_id}`))) return;

  recordUserProfile(msg.from, false).catch(e => console.error("User record error:", e.message));
  if (msg.text && !msg.text.startsWith("/")) {
    const cleanTxt = String(msg.text).trim().slice(0, 300);
    db(`botMessages/${userId}`, "PUT", {
      userId: Number(userId),
      username: msg.from.username || "",
      text: cleanTxt,
      createdAt: Date.now()
    }).catch(() => {});
    db(`users/${userId}`, "PATCH", {
      hasMessagedBot: true,
      lastBotMsg: cleanTxt,
      lastBotMsgAt: Date.now()
    }).catch(() => {});
  }

  if (msg.web_app_data && msg.web_app_data.data) {
    try {
      const payload = JSON.parse(msg.web_app_data.data);
      if (payload && payload.type === "support") {
        await forwardSupportToAdmin({
          chat: msg.chat,
          from: msg.from,
          text: payload.text || "(Mini App support message)"
        });
        return;
      }
    } catch (_) {}
  }

  const text = (msg.text || "").trim();
  if (text.startsWith("/")) return;

  if (MENU_BUTTONS.has(text)) {
    sessions.delete(userId);
  }

  const session = sessions.get(userId);

  if (session && session.action === "support_message") {
    try {
      await forwardSupportToAdmin(msg);
      return;
    } catch (e) {
      console.error("Support relay error:", e);
      return bot.sendMessage(chatId, toFont("Could not send message right now. Please try again later."));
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
      return bot.sendMessage(chatId, toFont("Now send the display name for this file."));
    }
    return;
  }

  if (!text) return;

  switch (text) {
    case BTN_BROWSE:
      return sendFileList(chatId);
    case BTN_SEARCH:
      sessions.set(userId, { action: "search" });
      return bot.sendMessage(chatId, toFont("Send the file name or a keyword to search."), { reply_markup: cancelKeyboard });
    case BTN_UPDATES: {
      const channel = await getChannel();
      return channel
        ? bot.sendMessage(chatId, `📢 ${toFont("Updates Channel")}:\n${channel}`, {
            reply_markup: { inline_keyboard: [[{ text: toFont("Join Channel"), url: channel }]] }
          })
        : bot.sendMessage(chatId, toFont("No updates channel has been configured yet."));
    }
    case BTN_SET_CHANNEL: {
      if (!(await isOwner(userId))) return bot.sendMessage(chatId, toFont("Owner access only. File Managers cannot change channel."));
      const current = await getChannel();
      sessions.set(userId, { action: "set_channel" });
      return bot.sendMessage(
        chatId,
        `${toFont("Current channel")}: ${current || toFont("Not set")}\n\n${toFont("Send the channel username (@channel), t.me link, or send")} clear ${toFont("to remove it.")}`
      );
    }
    case BTN_ADD_SUBADMIN: {
      if (!(await isOwner(userId))) return bot.sendMessage(chatId, toFont("Owner access only."));
      sessions.set(userId, { action: "add_subadmin" });
      return bot.sendMessage(
        chatId,
        `➕ ${toFont("Send the Telegram User ID to add as Sub-Admin (File Manager).")}`,
        { reply_markup: cancelKeyboard }
      );
    }
    case BTN_DEL_SUBADMIN: {
      if (!(await isOwner(userId))) return bot.sendMessage(chatId, toFont("Owner access only."));
      const subs = await getData("subAdmins");
      const activeIds = Object.entries(subs).filter(([, v]) => v && v.active).map(([k]) => k);
      sessions.set(userId, { action: "del_subadmin" });
      const listTxt = activeIds.length ? activeIds.join(", ") : toFont("none");
      return bot.sendMessage(
        chatId,
        `➖ ${toFont("Send the Telegram User ID to remove from Sub-Admin.")}\n${toFont("Active")}: ${listTxt}`,
        { reply_markup: cancelKeyboard }
      );
    }
    case BTN_ACCOUNT:
      return bot.sendMessage(chatId, `${toFont("Your Telegram ID")}: ${userId}`);
    case BTN_ABOUT:
      return bot.sendMessage(chatId, `${toFont("Ln File Store")} — ${toFont("Secure File Delivery")}`);
    case BTN_TICKETS: {
      if (!(await isOwner(userId))) return bot.sendMessage(chatId, toFont("Owner access only."));
      const tickets = await getData("supportTickets");
      const items = Object.entries(tickets || {})
        .map(([k, v]) => ({ key: k, ...(v || {}) }))
        .filter(t => t && (t.userId || t.text || t.hasPhoto))
        .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
        .slice(0, 10);
      if (!items.length) {
        return bot.sendMessage(chatId, toFont("No support tickets found."), { reply_markup: adminReplyKeyboard });
      }
      const lines = items.map((t, i) => {
        const who = `${safeName(t.name || "User")} (${t.username || "no username"})`;
        const msg = safeName((t.text || (t.hasPhoto ? "[Photo]" : "")).slice(0, 90));
        return `${i + 1}. ${who} — ID: ${t.userId || "?"}\n   ${msg}`;
      });
      const kbRows = items.slice(0, 5).map(t => ([
        { text: `✉️ Reply ${t.userId || ""}`, callback_data: `reply_uid:${t.userId || ""}` }
      ]));
      return bot.sendMessage(
        chatId,
        `📩 ${toFont("Recent Support Tickets")}:\n\n` + lines.join("\n\n"),
        { reply_markup: { inline_keyboard: kbRows } }
      );
    }
    case BTN_REPLY: {
      if (!(await isOwner(userId))) return bot.sendMessage(chatId, toFont("Owner access only."));
      const cfg = await getData("botConfig");
      const lastUid = String(cfg.lastSupportUserId || "").replace(/[^0-9]/g, "");
      sessions.set(userId, { action: "reply_user_id", defaultUserId: lastUid });
      const hint = lastUid
        ? `
${toFont("Last support user")}: ${lastUid} (${toFont("send")} last ${toFont("to use")})`
        : "";
      return bot.sendMessage(
        chatId,
        `✉️ ${toFont("Send the Telegram User ID to reply to.")}${hint}`,
        { reply_markup: cancelKeyboard }
      );
    }
    case BTN_HELP:
      sessions.set(userId, { action: "support_message" });
      return bot.sendMessage(
        chatId,
        `🆘 ${toFont("Write what you need help with (you can also attach a screenshot). It will go straight to Admin.")}`,
        { reply_markup: cancelKeyboard }
      );
    case BTN_UPLOAD:
      if (!(await isAdmin(userId))) return bot.sendMessage(chatId, toFont("Admin access only."));
      sessions.set(userId, { action: "await_upload" });
      return bot.sendMessage(chatId, toFont("Send the file here as a Telegram document. Then send its display name."));
    case BTN_ADD_URL:
      if (!(await isAdmin(userId))) return bot.sendMessage(chatId, toFont("Admin access only."));
      sessions.set(userId, { action: "url_input" });
      return bot.sendMessage(chatId, `${toFont("Send two lines:")}\n1) ${toFont("Display name")}\n2) ${toFont("Public direct file URL")}`);
    case BTN_MANAGE: {
      if (!(await isAdmin(userId))) return bot.sendMessage(chatId, toFont("Admin access only."));
      const files = await getFiles();
      const rows = Object.entries(files).slice(0, 40).map(([id, f]) => {
        const expIcon = f.expiresDate ? (isFileExpired(f) ? "⛔" : "⏳") : "📅";
        return [
          { text: `${f.locked ? "🔒" : "🔓"} ${toFont(safeName(f.name))}`, callback_data: `lock:${id}` },
          { text: `${expIcon} ${toFont("Expire")}`, callback_data: `expire:${id}` },
          { text: `✏️ ${toFont("Rename")}`, callback_data: `rename:${id}` },
          { text: `🔗 ${toFont("Link")}`, callback_data: `link:${id}` },
          { text: `🗑 ${toFont("Delete")}`, callback_data: `delete:${id}` }
        ];
      });
      return bot.sendMessage(
        chatId,
        rows.length ? toFont("Tap lock to set password, or Expire to set auto-expiry date:") : toFont("No files saved."),
        { reply_markup: { inline_keyboard: rows } }
      );
    }
    case BTN_STATS: {
      if (!(await isOwner(userId))) return bot.sendMessage(chatId, toFont("Owner access only."));
      const [files, users] = await Promise.all([getFiles(), getData("users")]);
      const vals = Object.values(files).filter(Boolean);
      const lockedCount = vals.filter(f => f.locked).length;
      const expiredCount = vals.filter(f => isFileExpired(f)).length;
      return bot.sendMessage(
        chatId,
        `📊 ${toFont("Statistics")}\n${toFont("Files")}: ${vals.length}\n${toFont("Locked")}: ${lockedCount}\n${toFont("Expired")}: ${expiredCount}\n${toFont("Users")}: ${Object.keys(users).length}`
      );
    }
  }

  if (session) {
    if (session.action === "get_content_pass") {
      const files = await getFiles();
      const matchedAll = Object.entries(files).filter(([, f]) =>
        f && f.locked && f.password && String(f.password) === text
      );
      if (!matchedAll.length) {
        session.attempts = (session.attempts || 0) + 1;
        if (session.attempts >= 5) {
          sessions.delete(userId);
          return bot.sendMessage(chatId, `❌ ${toFont("Too many wrong passwords. Tap Get Content to try again.")}`);
        }
        return bot.sendMessage(
          chatId,
          `❌ ${toFont("Wrong password")} (${session.attempts}/5). ${toFont("Please try again or tap Home.")}`,
          { reply_markup: cancelKeyboard }
        );
      }
      const admin = await isAdmin(userId);
      const activeFiles = matchedAll.filter(([, f]) => admin || !isFileExpired(f));
      sessions.delete(userId);
      if (!activeFiles.length) {
        return bot.sendMessage(chatId, `⛔ ${toFont("This file has expired.")}`);
      }
      await bot.sendMessage(chatId, `🔓 ${toFont("Unlocked! Sending your file...")}`);
      for (const [, f] of activeFiles) {
        await sendSingleFile(chatId, f);
      }
      return;
    }
    if (session.action === "set_expire") {
      if (!(await isAdmin(userId))) {
        sessions.delete(userId);
        return bot.sendMessage(chatId, toFont("Admin access only."));
      }
      if (text.toLowerCase() === "clear") {
        await db(`files/${session.fileId}`, "PATCH", { expiresDate: "", expiresAt: null });
        sessions.delete(userId);
        return bot.sendMessage(chatId, `✅ ${toFont("Expiry date removed.")}`, { reply_markup: adminReplyKeyboard });
      }
      const parsed = parseExpiryDate(text);
      if (!parsed) {
        return bot.sendMessage(
          chatId,
          `${toFont("Invalid date format. Send as")} YYYY-MM-DD (${toFont("example")}: 2026-12-31) ${toFont("or")} clear.`,
          { reply_markup: cancelKeyboard }
        );
      }
      await db(`files/${session.fileId}`, "PATCH", parsed);
      sessions.delete(userId);
      return bot.sendMessage(
        chatId,
        `⏳ ${toFont("Expiry date saved:")} ${parsed.expiresDate}\n${toFont("The file will auto-expire after that day.")}`,
        { reply_markup: adminReplyKeyboard }
      );
    }
    if (session.action === "add_subadmin") {
      if (!(await isOwner(userId))) {
        sessions.delete(userId);
        return bot.sendMessage(chatId, toFont("Owner access only."));
      }
      const targetId = text.replace(/[^0-9]/g, "");
      if (!targetId) {
        return bot.sendMessage(chatId, toFont("Send a valid numeric Telegram User ID."), { reply_markup: cancelKeyboard });
      }
      await db(`subAdmins/${targetId}`, "PUT", {
        id: String(targetId),
        active: true,
        addedBy: String(userId),
        addedAt: Date.now()
      });
      sessions.delete(userId);
      bot.sendMessage(targetId, `🛡 ${toFont("You have been granted File Manager access (upload, lock/password, manage files only).")}`).catch(() => {});
      return bot.sendMessage(chatId, `✅ ${toFont("File Manager added")}: ${targetId}`, { reply_markup: adminReplyKeyboard });
    }
    if (session.action === "del_subadmin") {
      if (!(await isOwner(userId))) {
        sessions.delete(userId);
        return bot.sendMessage(chatId, toFont("Owner access only."));
      }
      const targetId = text.replace(/[^0-9]/g, "");
      if (!targetId) {
        return bot.sendMessage(chatId, toFont("Send a valid numeric Telegram User ID."), { reply_markup: cancelKeyboard });
      }
      if (targetId === String(userId)) {
        await db("botConfig/adminId", "PUT", "");
        sessions.delete(userId);
        return bot.sendMessage(chatId, `🗑 ${toFont("Owner ID cleared. Next /start claims owner.")}`, { reply_markup: { remove_keyboard: true } });
      }
      await db(`subAdmins/${targetId}`, "DELETE");
      sessions.delete(userId);
      return bot.sendMessage(chatId, `🗑 ${toFont("File Manager removed")}: ${targetId}`, { reply_markup: adminReplyKeyboard });
    }
    if (session.action === "set_channel") {
      if (!(await isOwner(userId))) {
        sessions.delete(userId);
        return bot.sendMessage(chatId, toFont("Admin access only."));
      }
      if (text.toLowerCase() === "clear") {
        await db("botConfig/updatesChannel", "PUT", "");
        sessions.delete(userId);
        return bot.sendMessage(chatId, `🗑 ${toFont("Updates channel cleared.")}`, { reply_markup: adminReplyKeyboard });
      }
      const normalized = normalizeChannel(text);
      if (!normalized) {
        return bot.sendMessage(chatId, `${toFont("Invalid channel. Send")} @channelname, https://t.me/channelname, ${toFont("or")} clear.`);
      }
      await db("botConfig/updatesChannel", "PUT", normalized);
      sessions.delete(userId);
      return bot.sendMessage(chatId, `✅ ${toFont("Updates channel saved")}:\n${normalized}`, { reply_markup: adminReplyKeyboard });
    }
    if (session.action === "unlock_file") {
      const f = await db(`files/${session.fileId}`);
      if (!f) {
        sessions.delete(userId);
        return bot.sendMessage(chatId, toFont("File not found."));
      }
      if (isFileExpired(f)) {
        sessions.delete(userId);
        return bot.sendMessage(chatId, `⛔ ${toFont("This file has expired.")}`);
      }
      const hasPassword = Boolean(f.password && String(f.password).trim() !== "");
      if ((!f.locked && !hasPassword) || (hasPassword && text === String(f.password || ""))) {
        sessions.delete(userId);
        await bot.sendMessage(chatId, `🔓 ${toFont("Unlocked! Sending your file...")}`);
        return sendSingleFile(chatId, f);
      }
      session.attempts = (session.attempts || 0) + 1;
      if (session.attempts >= 5) {
        sessions.delete(userId);
        return bot.sendMessage(chatId, toFont("Too many wrong passwords. Re-open the link to try again."));
      }
      return bot.sendMessage(
        chatId,
        `❌ ${toFont("Wrong password")} (${session.attempts}/5). ${toFont("Try again or tap Home.")}`,
        { reply_markup: cancelKeyboard }
      );
    }
    if (session.action === "set_lock_pass") {
      if (!(await isAdmin(userId))) {
        sessions.delete(userId);
        return bot.sendMessage(chatId, toFont("Admin access only."));
      }
      const pass = text.trim();
      if (pass.length < 2) return bot.sendMessage(chatId, toFont("Password must be at least 2 characters."));
      await db(`files/${session.fileId}`, "PATCH", { locked: true, password: pass });
      sessions.delete(userId);
      const link = makeDeepLink(session.fileId);
      return bot.sendMessage(
        chatId,
        `🔒 ${toFont("File locked with password.")}\n🔑 ${toFont("Pass")}: ${pass}${link ? `\n🔗 ${link}` : ""}`,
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
        ? `✅ ${toFont("File saved successfully!")}\n\n📄 ${toFont(pending.name)}\n🔗 ${toFont("Share Link")}:\n${link}`
        : `✅ ${toFont("File saved successfully!")}\n\n${toFont("ID")}: ${id}`;
      const kb = (await isOwner(userId)) ? adminReplyKeyboard : subAdminReplyKeyboard;
      return bot.sendMessage(chatId, reply, { reply_markup: kb });
    }
    if (session.action === "url_input") {
      const parts = text.split(/\n/);
      const name = safeName(parts.shift());
      const url = parts.join("\n").trim();
      if (!/^https?:\/\/\S+$/i.test(url)) {
        return bot.sendMessage(chatId, toFont("Send the file name on the first line and a public direct URL on the next line."));
      }
      const id = await addFile({ name, url });
      sessions.delete(userId);
      const link = makeDeepLink(id);
      const reply = link
        ? `✅ ${toFont("File URL saved!")}\n\n📄 ${toFont(name)}\n🔗 ${toFont("Share Link")}:\n${link}`
        : `✅ ${toFont("File URL saved!")}\n\n${toFont("ID")}: ${id}`;
      const kb = (await isOwner(userId)) ? adminReplyKeyboard : subAdminReplyKeyboard;
      return bot.sendMessage(chatId, reply, { reply_markup: kb });
    }
    if (session.action === "search") {
      sessions.delete(userId);
      return sendFileList(chatId, text);
    }
    if (session.action === "reply_user_id") {
      if (!(await isOwner(userId))) {
        sessions.delete(userId);
        return bot.sendMessage(chatId, toFont("Owner access only."));
      }
      const targetId = text.toLowerCase() === "last"
        ? String(session.defaultUserId || "").replace(/[^0-9]/g, "")
        : text.replace(/[^0-9]/g, "");
      if (!targetId) {
        return bot.sendMessage(chatId, toFont("Send a valid numeric Telegram User ID (or last)."), { reply_markup: cancelKeyboard });
      }
      sessions.set(userId, { action: "reply_user_msg", targetUserId: targetId });
      return bot.sendMessage(
        chatId,
        `✉️ ${toFont("Now send the reply message for User ID")} ${targetId}:`,
        { reply_markup: cancelKeyboard }
      );
    }
    if (session.action === "reply_user_msg") {
      if (!(await isOwner(userId))) {
        sessions.delete(userId);
        return bot.sendMessage(chatId, toFont("Owner access only."));
      }
      const targetId = String(session.targetUserId || "");
      sessions.delete(userId);
      try {
        await bot.sendMessage(targetId, `📩 ${toFont("Admin Reply")}:

${text}`);
        await db(`supportReplies/${Date.now()}_${targetId}`, "PUT", {
          toUserId: targetId,
          byOwnerId: String(userId),
          text,
          sentAt: Date.now()
        }).catch(() => {});
        return bot.sendMessage(chatId, `✅ ${toFont("Reply sent to")} ${targetId}.`, { reply_markup: adminReplyKeyboard });
      } catch (e) {
        return bot.sendMessage(chatId, `❌ ${toFont("Failed to send reply")}: ${safeName(e.message)}`, { reply_markup: adminReplyKeyboard });
      }
    }
    if (session.action === "rename") {
      await db(`files/${session.fileId}/name`, "PUT", safeName(text));
      sessions.delete(userId);
      const kb = (await isOwner(userId)) ? adminReplyKeyboard : subAdminReplyKeyboard;
      return bot.sendMessage(chatId, toFont("File name updated."), { reply_markup: kb });
    }
  }
});

bot.on("callback_query", async q => {
  if (isDuplicate(`cb:${q.id}`)) return;
  if (!(await claimGlobalOnce(`cb:${q.id}`))) return;
  const chatId = q.message.chat.id, userId = q.from.id, data = q.data || "";
  try {
    if (data === "cancel_action") {
      sessions.delete(userId);
      await bot.answerCallbackQuery(q.id, { text: toFont("Home") });
      return sendMainMenu(chatId, userId, q.from);
    }
    if (data === "user_get_content") {
      await bot.answerCallbackQuery(q.id);
      const existing = sessions.get(userId);
      const now = Date.now();
      if (existing && existing.action === "get_content_pass" && existing.promptedAt && (now - existing.promptedAt) < 2500) {
        return;
      }
      sessions.set(userId, { action: "get_content_pass", attempts: 0, promptedAt: now });
      const promptText = [
        `🔐🔑 ${toFont("Enter Access Code")}`,
        "",
        `${toFont("Type The Password To Access Your Content")}:`
      ].join("\n");
      return bot.sendMessage(
        chatId,
        promptText,
        {
          reply_markup: {
            inline_keyboard: [[{ text: `🏠 ${toFont("Home")}`, callback_data: "cancel_action" }]]
          }
        }
      );
    }
    if (data === "user_browse") {
      if (!(await isAdmin(userId))) {
        return bot.answerCallbackQuery(q.id, { text: toFont("Password required.") });
      }
      await bot.answerCallbackQuery(q.id);
      return sendFileList(chatId);
    }
    if (data === "user_support") {
      sessions.set(userId, { action: "support_message" });
      await bot.answerCallbackQuery(q.id);
      return bot.sendMessage(
        chatId,
        `🆘 ${toFont("Write what you need help with (you can also attach a screenshot). It will go straight to Admin.")}\n\n${toFont("Tap Home below if you changed your mind.")}`,
        { reply_markup: cancelKeyboard }
      );
    }
    if (data === "user_how_to_use") {
      await bot.answerCallbackQuery(q.id);
      const howText = [
        `✨ ${toFont("Ln File Store")} — ${toFont("How To Use")}`,
        `━━━━━━━━━━━━━━━━━━━━`,
        `1️⃣ ${toFont("Get Content")}: ${toFont("Tap Get Content and enter your password to receive your file immediately.")}`,
        `2️⃣ ${toFont("Direct Support")}: ${toFont("Tap")} সাপোর্ট / ${toFont("Live Support")} ${toFont("and write your message (or attach a screenshot) — it goes straight to Admin.")}`,
        `━━━━━━━━━━━━━━━━━━━━`
      ].join("\n");
      return bot.sendMessage(chatId, howText);
    }
    if (data.startsWith("get:")) {
      const id = data.slice(4);
      const f = (await getFiles())[id];
      await deliverOrLockFile(chatId, userId, id, f);
      return bot.answerCallbackQuery(q.id);
    }
    if (!(await isAdmin(userId))) return bot.answerCallbackQuery(q.id, { text: toFont("Admin only.") });
    if (data.startsWith("reply_uid:")) {
      if (!(await isOwner(userId))) return bot.answerCallbackQuery(q.id, { text: toFont("Owner only.") });
      const targetId = data.slice(10).replace(/[^0-9]/g, "");
      if (!targetId) return bot.answerCallbackQuery(q.id, { text: "Invalid ID" });
      sessions.set(userId, { action: "reply_user_msg", targetUserId: targetId });
      await bot.sendMessage(
        chatId,
        `✉️ ${toFont("Now send the reply message for User ID")} ${targetId}:`,
        { reply_markup: cancelKeyboard }
      );
      return bot.answerCallbackQuery(q.id);
    }
    if (data.startsWith("lock:")) {
      const id = data.slice(5);
      const f = (await getFiles())[id];
      if (!f) return bot.sendMessage(chatId, toFont("File not found."));
      if (f.locked) {
        await db(`files/${id}`, "PATCH", { locked: false, password: "" });
        return bot.sendMessage(chatId, `🔓 ${toFont("Unlocked")} ${toFont(safeName(f.name))}. ${toFont("Anyone can access it without a password.")}`);
      }
      sessions.set(userId, { action: "set_lock_pass", fileId: id });
      return bot.sendMessage(chatId, `🔒 ${toFont("Send the password to lock")} ${toFont(safeName(f.name))}:`);
    }
    if (data.startsWith("expire:")) {
      const id = data.slice(7);
      const f = (await getFiles())[id];
      if (!f) return bot.sendMessage(chatId, toFont("File not found."));
      sessions.set(userId, { action: "set_expire", fileId: id });
      const current = f.expiresDate ? `\n${toFont("Current")}: ${f.expiresDate}` : "";
      return bot.sendMessage(
        chatId,
        `⏳ ${toFont("Set auto-expiry date for")} ${toFont(safeName(f.name))}${current}\n\n${toFont("Send date as")} YYYY-MM-DD (${toFont("example")}: 2026-12-31) ${toFont("or send")} clear ${toFont("to remove.")}`,
        { reply_markup: cancelKeyboard }
      );
    }
    if (data.startsWith("link:")) {
      const id = data.slice(5);
      const f = (await getFiles())[id];
      if (!f) return bot.sendMessage(chatId, toFont("File not found."));
      const link = makeDeepLink(id);
      const lockStatus = f.locked ? `🔒 ${toFont("Locked")} (${toFont("Pass")}: ${f.password || ""})` : `🔓 ${toFont("Unlocked")}`;
      const expStatus = f.expiresDate
        ? `\n⏳ ${toFont("Expires")}: ${f.expiresDate}${isFileExpired(f) ? ` (${toFont("Expired")})` : ""}`
        : "";
      return bot.sendMessage(
        chatId,
        link
          ? `📄 ${toFont(safeName(f.name))}\n${lockStatus}${expStatus}\n🔗 ${link}`
          : toFont("Bot username not ready yet. Set BOT_USERNAME env variable.")
      );
    }
    if (data.startsWith("rename:")) {
      sessions.set(userId, { action: "rename", fileId: data.slice(7) });
      return bot.sendMessage(chatId, toFont("Send the new display name."));
    }
    if (data.startsWith("delete:")) {
      await db(`files/${data.slice(7)}`, "DELETE");
      return bot.sendMessage(chatId, toFont("File deleted."));
    }
  } catch (e) {
    console.error("Callback error:", e);
    await bot.sendMessage(chatId, toFont("Action failed. Please check bot logs and Firebase configuration."));
  } finally {
    bot.answerCallbackQuery(q.id).catch(() => {});
  }
});


bot.onText(/^\/users$/, async msg => {
  if (!(await isOwner(msg.from.id))) {
    return bot.sendMessage(msg.chat.id, toFont("Owner access only."));
  }
  const users = await getData("users");
  const list = Object.values(users).filter(Boolean).sort((a, b) => (b.lastSeenAt || 0) - (a.lastSeenAt || 0));
  if (!list.length) return bot.sendMessage(msg.chat.id, toFont("No users recorded yet."));
  const lines = list.slice(0, 20).map((u, i) => {
    const fullName = [u.firstName, u.lastName].filter(Boolean).join(" ") || "User";
    const uname = u.username ? `@${u.username}` : "no username";
    const cnt = Number(u.filesReceived || 0);
    return `${i + 1}. ${safeName(fullName)} (${uname}) — ID: ${u.id} | Files: ${cnt}`;
  });
  await bot.sendMessage(msg.chat.id, `👥 ${toFont("Users & File Claims")}:\n` + lines.join("\n"));
});

bot.on("polling_error", e => console.error("Telegram polling error:", e.message));

setInterval(async () => {
  try {
    const adminId = await getAdminId();
    if (!adminId) return;
    const tickets = await getData("supportTickets");
    for (const [key, t] of Object.entries(tickets)) {
      if (!t || t.relayed || t.source !== "mini_app") continue;
      const line = [
        `📩 ${toFont("Mini App Support Request")}`,
        `${toFont("From")}: ${toFont(safeName(t.name || "User"))} (${t.username || toFont("no username")})`,
        `${toFont("ID")}: ${t.userId || ""}`,
        t.text ? `${toFont("Message")}:\n${t.text}` : "",
        t.hasPhoto ? `🖼 ${toFont("Screenshot attached in Mini App")}` : ""
      ].filter(Boolean).join("\n");
      await bot.sendMessage(adminId, line);
      if (t.userId) {
        await db("botConfig/lastSupportUserId", "PUT", String(t.userId)).catch(() => {});
      }
      await db(`supportTickets/${key}`, "PATCH", { relayed: true, relayedAt: Date.now() });
    }
  } catch (_) {}
}, 15000);
console.log("Telegram bot started. MINI_APP_URL:", MINI_APP_URL || "(not set)");
