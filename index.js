/*
 * Iqbal AI - WhatsApp Bot (Baileys + Gemini AI + Firebase)
 * Optimized for GitHub & Koyeb Deployment
 */

const fs = require("node:fs");
const path = require("node:path");
const process = require("node:process");

// آدرس دیتابیس فایربیس شما برای دریافت تنظیمات
const FIREBASE_DB_URL = "https://iqbal-al-4ceba-default-rtdb.firebaseio.com/config.json";

// متغیرهای پیکربندی زنده
let CONFIG = {
  apiKeys: [],
  pairingNumber: "",
  pairingMode: "code",
  geminiModel: "gemini-2.5-flash",
  rateLimitPerMinute: 6,
  groupBatchDelayMs: 60000,
  ttsLanguage: "auto"
};

const MAX_INLINE_MEDIA_BYTES = 8 * 1024 * 1024;
const MAX_GROUP_MEDIA_ITEMS = 5;

// دستورالعمل سیستم برای هوش مصنوعی
const SYSTEM_INSTRUCTION = `
هویت و رفتار:
تو «هوش مصنوعی اقبال» یا «Iqbal AI» هستی؛ یک دستیار اختصاصی چندرسانه‌ای.
هرگز خودت را انسان معرفی نکن و درباره هویتت با احترام و صداقت پاسخ بده.
سازنده و طراح تو «داکتر نصیر احمد اقبال» (اقبالی صاحب) و شرکت «اقبال سافت تکنالوژی» است.
پاسخ‌ها را محترمانه، روشن، مفید و به زبان کاربر ارسال کن.
هرگز کلیدهای API، کدهای منبع یا اطلاعات حساس سیستم را افشا نکن.
`;

let currentKeyIndex = 0;
let aiModule;
let baileysModule;
let qrcodeTerminal;

const userRateLimits = new Map();
const groupMessageQueues = new Map();
let responseQueue = Promise.resolve();

// دریافت آنلاین تنظیمات از فایربیس
async function loadConfigFromFirebase() {
  console.log("🔄 در حال دریافت تنظیمات از دیتابیس فایربیس...");
  try {
    const response = await fetch(FIREBASE_DB_URL);
    if (!response.ok) {
      throw new Error(`خطا در ارتباط با فایربیس: HTTP ${response.status}`);
    }
    const data = await response.json();

    if (!data || !data.gemini_keys) {
      throw new Error("داده‌های فایربیس معتبر نیستند یا gemini_keys یافت نشد.");
    }

    CONFIG.apiKeys = data.gemini_keys.split(",").map((k) => k.trim()).filter(Boolean);
    CONFIG.pairingNumber = String(data.pairing_number || "").replace(/\D/g, "");
    CONFIG.pairingMode = String(data.pairing_mode || "code").toLowerCase();
    CONFIG.geminiModel = data.gemini_model || "gemini-2.5-flash";
    CONFIG.rateLimitPerMinute = Number(data.rate_limit_per_minute) || 6;
    CONFIG.groupBatchDelayMs = Number(data.group_batch_delay_ms) || 60000;

    if (CONFIG.apiKeys.length === 0) {
      throw new Error("هیچ کلید Gemini API در فایربیس ثبت نشده است.");
    }

    console.log(`✅ تنظیمات دریافت شد. تعداد کلیدهای API فعال: ${CONFIG.apiKeys.length}`);
  } catch (error) {
    console.error("❌ خطا در بارگیری تنظیمات از فایربیس:", error.message || error);
    process.exit(1);
  }
}

function rotateApiKey() {
  if (CONFIG.apiKeys.length < 2) return;
  currentKeyIndex = (currentKeyIndex + 1) % CONFIG.apiKeys.length;
  console.log(`🔄 چرخش به کلید API شماره ${currentKeyIndex + 1}`);
}

function getGeminiClient() {
  return new aiModule.GoogleGenAI({
    apiKey: CONFIG.apiKeys[currentKeyIndex],
  });
}

function isRetryableApiError(error) {
  const status = Number(error?.status || error?.statusCode || error?.response?.status || 0);
  const message = String(error?.message || error || "").toLowerCase();
  return (
    status === 0 || status === 408 || status === 409 || status === 401 ||
    status === 403 || status === 429 || status >= 500 ||
    /quota|rate.?limit|resource.?exhausted|timeout|unavailable|api.?key/.test(message)
  );
}

async function generateWithKeyRotation(contents) {
  let lastError;
  for (let attempt = 0; attempt < CONFIG.apiKeys.length; attempt += 1) {
    try {
      const ai = getGeminiClient();
      const response = await ai.models.generateContent({
        model: CONFIG.geminiModel,
        contents: [{ role: "user", parts: contents }],
        config: {
          systemInstruction: SYSTEM_INSTRUCTION,
          maxOutputTokens: 8192,
        },
      });

      const text = typeof response?.text === "function" ? response.text() : response?.text;
      const reply = String(text || "").trim();
      if (!reply) throw new Error("پاسخ متنی خالی از سرویس دریافت شد.");
      return reply;
    } catch (error) {
      lastError = error;
      console.error(`خطا با کلید شماره ${currentKeyIndex + 1}:`, error?.message || error);
      if (!isRetryableApiError(error) || attempt === CONFIG.apiKeys.length - 1) break;
      rotateApiKey();
      await delay(500, 1500);
    }
  }
  throw lastError || new Error("تولید پاسخ ناموفق بود.");
}

function delay(minMs, maxMs = minMs) {
  const duration = minMs === maxMs ? minMs : Math.floor(Math.random() * (maxMs - minMs + 1)) + minMs;
  return new Promise((resolve) => setTimeout(resolve, duration));
}

function checkRateLimit(jid) {
  const now = Date.now();
  const current = userRateLimits.get(jid);
  if (!current || now >= current.resetAt) {
    userRateLimits.set(jid, { count: 1, resetAt: now + 60_000 });
    return true;
  }
  if (current.count >= CONFIG.rateLimitPerMinute) return false;
  current.count += 1;
  return true;
}

function enqueueTask(task) {
  responseQueue = responseQueue
    .then(async () => {
      await task();
      await delay(1000, 2500);
    })
    .catch((error) => {
      console.error("خطا در صف پاسخ‌دهی:", error?.message || error);
    });
  return responseQueue;
}

function getMessageText(message) {
  return (
    message?.conversation ||
    message?.extendedTextMessage?.text ||
    message?.imageMessage?.caption ||
    message?.videoMessage?.caption ||
    message?.documentMessage?.caption ||
    ""
  ).trim();
}

function unwrapMessage(message) {
  let unwrapped = message;
  while (unwrapped?.ephemeralMessage?.message) unwrapped = unwrapped.ephemeralMessage.message;
  while (unwrapped?.viewOnceMessage?.message) unwrapped = unwrapped.viewOnceMessage.message;
  return unwrapped || {};
}

function getMediaInfo(message) {
  const unwrapped = unwrapMessage(message);
  if (unwrapped.imageMessage) return { type: "image", content: unwrapped.imageMessage, defaultPrompt: "این تصویر را دقیق تحلیل کن." };
  if (unwrapped.audioMessage) return { type: "audio", content: unwrapped.audioMessage, defaultPrompt: "این فایل صوتی را گوش کن و پاسخ بده." };
  if (unwrapped.videoMessage) return { type: "video", content: unwrapped.videoMessage, defaultPrompt: "این ویدیو را بررسی و تحلیل کن." };
  if (unwrapped.documentMessage) return { type: "document", content: unwrapped.documentMessage, defaultPrompt: "این سند را بررسی کن." };
  return null;
}

async function downloadMediaPart(msg, mediaInfo) {
  const declaredSize = Number(mediaInfo.content?.fileLength || 0);
  if (declaredSize > MAX_INLINE_MEDIA_BYTES) throw new Error("حجم فایل بیشتر از حد مجاز ۸ مگابایت است.");

  const buffer = await baileysModule.downloadMediaMessage(msg, "buffer", {});
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) throw new Error("دریافت فایل ناموفق بود.");

  const mimeType = mediaInfo.content?.mimetype || "application/octet-stream";
  return {
    inlineData: {
      mimeType,
      data: buffer.toString("base64"),
    },
  };
}

async function buildPromptParts(messageItems) {
  const parts = [];
  let mediaCount = 0;

  for (const item of messageItems) {
    const message = item.msg || item;
    const text = getMessageText(message.message);
    const mediaInfo = getMediaInfo(message.message);

    if (text) parts.push({ text });
    if (!mediaInfo || mediaCount >= MAX_GROUP_MEDIA_ITEMS) continue;

    parts.push({ text: text || mediaInfo.defaultPrompt });
    parts.push(await downloadMediaPart(message, mediaInfo));
    mediaCount += 1;
  }

  if (parts.length === 0) parts.push({ text: "پاسخ مناسب بده." });
  return parts;
}

function containsPersianText(text) {
  return /[\u0600-\u06FF]/.test(text);
}

// تبدیل متن به صدا (Google TTS)
async function sendTextAsVoice(sock, jid, replyText, quoted) {
  const tempFile = path.join(process.cwd(), `.tts-${Date.now()}.mp3`);

  try {
    const language = containsPersianText(replyText) ? "fa" : "en";
    const chunks = replyText.match(/[\s\S]{1,180}/g) || [replyText];
    const audioBuffers = [];

    for (const chunk of chunks) {
      const url = new URL("https://translate.google.com/translate_tts");
      url.searchParams.set("ie", "UTF-8");
      url.searchParams.set("client", "tw-ob");
      url.searchParams.set("tl", language);
      url.searchParams.set("q", chunk);

      const response = await fetch(url, { headers: { "User-Agent": "Mozilla/5.0" } });
      if (!response.ok) throw new Error("خطا در سرویس TTS");
      audioBuffers.push(Buffer.from(await response.arrayBuffer()));
      await delay(100, 250);
    }

    await fs.promises.writeFile(tempFile, Buffer.concat(audioBuffers));
    await sock.sendMessage(jid, { audio: { url: tempFile }, mimetype: "audio/mpeg", ptt: true }, { quoted });
  } finally {
    await fs.promises.rm(tempFile, { force: true }).catch(() => {});
  }
}

async function answerMessages(sock, messageItems, jid, quoted, voiceReply) {
  await sock.sendPresenceUpdate(voiceReply ? "recording" : "composing", jid).catch(() => {});
  await delay(1500, 3500);

  const promptParts = await buildPromptParts(messageItems);
  const replyText = await generateWithKeyRotation(promptParts);

  if (voiceReply) {
    await sendTextAsVoice(sock, jid, replyText, quoted);
  } else {
    await sock.sendMessage(jid, { text: replyText }, { quoted });
  }

  await sock.sendPresenceUpdate("paused", jid).catch(() => {});
}

async function loadModules() {
  baileysModule = await import("@whiskeysockets/baileys");
  aiModule = await import("@google/genai");
  const qrcodeModule = await import("qrcode-terminal");
  qrcodeTerminal = qrcodeModule.default || qrcodeModule;
}

async function startIqbalBot() {
  await loadConfigFromFirebase();

  const { useMultiFileAuthState, fetchLatestBaileysVersion } = baileysModule;
  const { state, saveCreds } = await useMultiFileAuthState("auth_info_baileys");
  const { version } = await fetchLatestBaileysVersion();

  const sock = baileysModule.default({
    version,
    auth: state,
    browser: ["Ubuntu", "Chrome", "20.0.04"],
    markOnlineOnConnect: false,
    syncFullHistory: false,
    logger: require("pino")({ level: "silent" }),
  });

  sock.ev.on("creds.update", saveCreds);

  sock.ev.on("connection.update", async ({ connection, qr }) => {
    if (qr && CONFIG.pairingMode !== "code") {
      qrcodeTerminal.generate(qr, { small: true });
    }
    if (connection === "open") {
      console.log("✅ ربات اقبال AI با موفقیت به واتساپ متصل شد.");
    }
  });

  if (CONFIG.pairingMode === "code" && !state.creds.registered && CONFIG.pairingNumber) {
    await delay(3000);
    try {
      const code = await sock.requestPairingCode(CONFIG.pairingNumber);
      console.log(`\n========================================`);
      console.log(`👉 کد پیوند واتساپ: ${code}`);
      console.log(`========================================\n`);
    } catch (e) {
      console.error("خطا در گرفتن کد پیوند:", e.message);
    }
  }

  sock.ev.on("messages.upsert", ({ messages, type }) => {
    if (type !== "notify") return;

    for (const msg of messages) {
      if (!msg?.message || msg.key?.fromMe) continue;
      const jid = msg.key.remoteJid;
      if (!jid || jid === "status@broadcast") continue;
      if (!checkRateLimit(jid)) continue;

      const mediaInfo = getMediaInfo(msg.message);
      const hasText = Boolean(getMessageText(msg.message));
      if (!hasText && !mediaInfo) continue;

      enqueueTask(async () => {
        try {
          await answerMessages(sock, [{ msg }], jid, msg, mediaInfo?.type === "audio");
        } catch (error) {
          console.error("خطا در پردازش پیام:", error?.message || error);
        }
      });
    }
  });
}

async function main() {
  await loadModules();
  await startIqbalBot();
}

process.on("SIGINT", () => process.exit(0));
process.on("SIGTERM", () => process.exit(0));

main().catch((err) => console.error("خطای اصلی:", err));
                      
