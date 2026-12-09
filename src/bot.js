import { Bot, InlineKeyboard, InputFile, Keyboard } from "grammy";
import fs from "node:fs/promises";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { createWriteStream } from "node:fs";
import { randomUUID } from "node:crypto";
import { createUploadSession, registerFile, listUserFiles, deleteUserFile, claimFirstAdmin, isAdmin, getAdminStats, getPublicBaseUrl, setPublicBaseUrl, getUserStats, revokeDownloadCode, isPremiumUser, setPremiumUser, removePremiumUser, setOwnedFileLimits, getJoinSettings, setJoinChannel, getOwnedFile, getAutoDeleteSeconds, setAutoDeleteSeconds, getDownloadCodeInfo, getDownloadRecord, registerDownloadBundle, getDownloadBundleRecord } from "./services.js";
import { generateFilePassword } from "./security.js";
import { runBackup } from "./backup.js";
import { getObjectReadStream } from "./storage.js";

const STORAGE_DIR = path.resolve(process.env.STORAGE_DIR || "/app/storage");
const BOT_API_DOWNLOAD_LIMIT = process.env.TELEGRAM_API_ROOT ? 2000 * 1024 ** 2 : 20 * 1024 * 1024;
const TELEGRAM_SEND_LIMIT = process.env.TELEGRAM_API_ROOT ? 2000 * 1024 ** 2 : 50 * 1024 * 1024;
const pendingUploads = new Map();
const pendingJoinSetup = new Map();
const filePicker = new Map();
const pendingDownloadPasswords = new Map();

function formatBytes(bytes) {
  const value = Number(bytes || 0);
  if (!value) return "نامشخص";
  const units = ["B", "KB", "MB", "GB", "TB"];
  const index = Math.min(Math.floor(Math.log(value) / Math.log(1024)), units.length - 1);
  return `${(value / 1024 ** index).toFixed(index ? 1 : 0)} ${units[index]}`;
}

export function createBot(token) {
  const bot = new Bot(token, process.env.TELEGRAM_API_ROOT ? { client: { apiRoot: process.env.TELEGRAM_API_ROOT } } : {});

  function mainMenuKeyboard(admin = false) {
    const keyboard = new Keyboard()
      .text("📤 آپلود فایل").text("📁 فایل‌های من").row()
      .text("📊 آمار من").text("💎 حساب ویژه").row()
      .text("⚙️ تنظیمات").text("💬 پشتیبانی");
    if (admin) keyboard.row().text("🛠 مدیریت ربات");
    return keyboard.resized();
  }

  async function returnToMainMenu(ctx, message = "🏠 منوی اصلی") {
    const admin = await isAdmin(ctx.from.id);
    return ctx.reply(message, { reply_markup: mainMenuKeyboard(admin) });
  }

  async function returnToSettings(ctx, message = "⚙️ تنظیمات ربات") {
    const { channel } = await getJoinSettings();
    const autoDeleteSeconds = await getAutoDeleteSeconds();
    const keyboard = new Keyboard()
      .text("📨 انتخاب کانال عضویت").row()
      .text("🔕 غیرفعال‌سازی عضویت").row()
      .text("🧹 تنظیم حذف خودکار پیام‌ها").row()
      .text("🔄 مشاهده وضعیت").row()
      .text("🏠 منوی اصلی").resized();
    return ctx.reply(`${message}

کانال عضویت اجباری: ${channel || "خاموش"}
حذف خودکار فایل دریافتی کاربران: ${autoDeleteSeconds ? autoDeleteSeconds + " ثانیه" : "خاموش"}`, { reply_markup: keyboard });
  }

  async function sendStoredFile(ctx, file) {
    if (file.storage_id && file.object_key) {
      try {
        const body = await getObjectReadStream(file.storage_id, file.object_key);
        return await ctx.api.sendDocument(ctx.chat.id, new InputFile(body, file.original_name), { caption: file.original_name });
      } catch (error) {
        console.error("[object-storage-download]", { storageId: file.storage_id, message: error.message });
        if (!file.telegram_file_id) throw error;
      }
    }
    if (file.disk_path) {
      return ctx.api.sendDocument(ctx.chat.id, new InputFile(file.disk_path, file.original_name), { caption: file.original_name });
    }
    if (file.telegram_file_id) {
      return ctx.api.sendDocument(ctx.chat.id, file.telegram_file_id, { caption: file.original_name });
    }
    throw new Error(`Stored file missing: ${file.original_name}`);
  }

  async function isMember(ctx, channel) {
    try { const member = await ctx.api.getChatMember(channel, ctx.from.id); return ["creator", "administrator", "member"].includes(member.status) || (member.status === "restricted" && member.is_member); } catch (error) { console.error("[join-check]", error.message); return false; }
  }

  bot.use(async (ctx, next) => {
    if (!ctx.from || ctx.chat?.type !== "private" || ctx.from.is_bot) return next();
    if (await isAdmin(ctx.from.id)) return next();
    const { channel } = await getJoinSettings();
    if (!channel) return next();
    const text = ctx.message?.text || "";
    if (text.startsWith("/claimadmin") || text === "🔄 بررسی عضویت") return next();
    if (await isMember(ctx, channel)) return next();
    const username = channel.startsWith("@") ? channel.slice(1) : "";
    const link = username ? `https://t.me/${username}` : "";
    const k = new Keyboard().text("🔄 بررسی عضویت").resized();
    await ctx.reply(`🔒 برای استفاده از ربات ابتدا عضو کانال زیر شوید:\n${link || channel}\n\nپس از عضویت، دکمه «بررسی عضویت» را بزنید.`, { reply_markup: k });
  });

  // Regular users may only enter through a valid download deep link or submit its password.
  bot.use(async (ctx, next) => {
    if (!ctx.from || await isAdmin(ctx.from.id)) return next();
    const text = ctx.message?.text || "";
    if (text === "/start" || text.startsWith("/start ") || text === "🔄 بررسی عضویت" || pendingDownloadPasswords.has(ctx.from.id)) return next();
    if (ctx.callbackQuery) {
      await ctx.answerCallbackQuery({ text: "برای دریافت فایل، لینک اختصاصی را باز کنید." }).catch(() => {});
      return;
    }
    if (ctx.chat?.type === "private") {
      await ctx.reply("برای دریافت فایل، فقط لینک اختصاصی دریافت را باز کنید.", { reply_markup: { remove_keyboard: true } });
    }
  });

  async function deliverDownload(ctx, code, password = null) {
    const bundleFiles = await getDownloadBundleRecord(code, password);
    if (bundleFiles) {
      try {
        const sentMessages = [];
        for (const file of bundleFiles) {
          sentMessages.push(await sendStoredFile(ctx, file));
        }
        if (!(await isAdmin(ctx.from.id))) {
          const deleteAfter = await getAutoDeleteSeconds();
          if (deleteAfter > 0) {
            for (const sent of sentMessages) {
              const timer = setTimeout(() => ctx.api.deleteMessage(ctx.chat.id, sent.message_id).catch(() => {}), deleteAfter * 1000);
              timer.unref?.();
            }
          }
        }
        await ctx.reply(`✅ هر ${bundleFiles.length} فایل مجموعه برای شما ارسال شد.`);
        return true;
      } catch (error) {
        console.error("[deep-link-bundle-download]", error);
        await ctx.reply("❌ ارسال کامل مجموعه ناموفق بود. لطفاً بعداً دوباره تلاش کنید.");
        return false;
      }
    }
    const file = await getDownloadRecord(code, password);
    if (!file) {
      await ctx.reply(password ? "❌ رمز اشتباه است یا لینک دیگر معتبر نیست. دوباره رمز را ارسال کنید." : "❌ لینک نامعتبر، منقضی یا غیرفعال است.");
      return false;
    }
    try {
      let sentFile;
      sentFile = await sendStoredFile(ctx, file);
      if (!(await isAdmin(ctx.from.id))) {
        const deleteAfter = await getAutoDeleteSeconds();
        if (deleteAfter > 0) {
          const timer = setTimeout(() => ctx.api.deleteMessage(ctx.chat.id, sentFile.message_id).catch(() => {}), deleteAfter * 1000);
          timer.unref?.();
        }
      }
      await ctx.reply("✅ فایل برای شما ارسال شد.");
      return true;
    } catch (error) {
      console.error("[deep-link-download]", error);
      await ctx.reply("❌ ارسال فایل ناموفق بود. لطفاً بعداً دوباره تلاش کنید.");
      return false;
    }
  }

  bot.hears("🔄 بررسی عضویت", async (ctx) => {
    const { channel } = await getJoinSettings();
    if (!channel || await isMember(ctx, channel)) {
      return ctx.reply("✅ عضویت تأیید شد. حالا دوباره روی لینک دریافت فایل بزنید.");
    }
    return ctx.reply("❌ هنوز عضویت شما در کانال تأیید نشده است. ابتدا عضو کانال شوید و دوباره بررسی کنید.");
  });

  bot.command("start", async (ctx) => {
    if (ctx.chat.type !== "private") return ctx.reply("برای دریافت فایل، ربات را در گفت‌وگوی خصوصی باز کنید.");
    const payload = String(ctx.match || "").trim();
    const candidateCode = payload.startsWith("d_") ? payload.slice(2) : "";
    const validCode = candidateCode.length === 8 && [...candidateCode].every((char) => char >= "0" && char <= "9");
    if (validCode) {
      const code = candidateCode;
      const info = await getDownloadCodeInfo(code);
      if (!info) return ctx.reply("❌ این لینک نامعتبر، منقضی یا غیرفعال است.", { reply_markup: { remove_keyboard: true } });
      if (info.requiresPassword) {
        pendingDownloadPasswords.set(ctx.from.id, code);
        return ctx.reply("🔐 این فایل رمز دارد. رمز دریافت را ارسال کنید.", { reply_markup: { remove_keyboard: true } });
      }
      return deliverDownload(ctx, code);
    }
    if (!(await isAdmin(ctx.from.id))) {
      return ctx.reply("👋 برای دریافت فایل، لینک اختصاصی دریافت را از فرستنده باز کنید.", { reply_markup: { remove_keyboard: true } });
    }
    const keyboard = new Keyboard()
      .text("📤 آپلود فایل").text("📁 فایل‌های من").row()
      .text("📊 آمار من").text("💎 حساب ویژه").row()
      .text("⚙️ تنظیمات").text("💬 پشتیبانی").row()
      .text("🛠 مدیریت ربات");
    await ctx.reply("👋 پنل مدیریت Max Uploader\n\nبرای آپلود فایل، آن را همین‌جا ارسال کنید.", { reply_markup: keyboard.resized() });
  });

  bot.callbackQuery("new_upload", async (ctx) => { await ctx.answerCallbackQuery(); await ctx.reply("فایل را مستقیماً در همین گفت‌وگوی تلگرام ارسال کنید."); });

  bot.callbackQuery("my_files", async (ctx) => {
    await ctx.answerCallbackQuery();
    const rows = await listUserFiles(ctx.from.id, 10);
    if (!rows.length) return ctx.reply("هنوز فایلی ثبت نکرده‌اید.");
    const lines = rows.map((row) => `• ${row.original_name}\n  کد: ${row.code ?? "—"} | حجم: ${formatBytes(row.size_bytes)} | دانلود: ${row.download_count ?? 0}`);
    await ctx.reply(`📁 آخرین فایل‌های شما:\n\n${lines.join("\n\n")}\n\nبرای حذف یک فایل: /delete کد۸رقمی`);
  });

  bot.callbackQuery("admin_menu", async (ctx) => {
    await ctx.answerCallbackQuery();
    if (!(await isAdmin(ctx.from.id))) return ctx.reply("دسترسی ندارید.");
    const stats = await getAdminStats();
    const keyboard = new InlineKeyboard()
      .text("📊 آمار", "admin_stats").row()
      .text("💾 تهیه بکاپ", "admin_backup").row()
      .text("⚙️ راهنمای تنظیمات", "admin_help");
    await ctx.reply(`🛠 مدیریت Max Uploader\n\n👥 کاربران: ${stats.users}\n📁 فایل‌ها: ${stats.files}\n⬇️ دانلودها: ${stats.downloads}\n💾 فضای مصرفی: ${formatBytes(stats.bytes)}`, { reply_markup: keyboard });
  });

  bot.hears("⚙️ تنظیمات ربات", async (ctx) => {
    if (!(await isAdmin(ctx.from.id))) return ctx.reply("دسترسی ندارید.");
    const { channel } = await getJoinSettings();
    const autoDeleteSeconds = await getAutoDeleteSeconds();
    const k = new Keyboard()
      .text("📨 انتخاب کانال عضویت").row()
      .text("🔕 غیرفعال‌سازی عضویت").row()
      .text("🧹 تنظیم حذف خودکار پیام‌ها").row()
      .text("🔄 مشاهده وضعیت").row()
      .text("🏠 منوی اصلی").resized();
    await ctx.reply(`⚙️ تنظیمات ربات

کانال عضویت اجباری: ${channel || "خاموش"}
حذف خودکار فایل دریافتی کاربران: ${autoDeleteSeconds ? autoDeleteSeconds + " ثانیه" : "خاموش"}

برای تغییر هر گزینه، دکمه مربوطه را انتخاب کنید.`, { reply_markup: k });
  });

  bot.hears("🧹 تنظیم حذف خودکار پیام‌ها", async (ctx) => {
    if (!(await isAdmin(ctx.from.id))) return ctx.reply("دسترسی ندارید.");
    const current = await getAutoDeleteSeconds();
    const k = new Keyboard()
      .text("۵ ثانیه").text("۱۰ ثانیه").row()
      .text("۳۰ ثانیه").text("۶۰ ثانیه").row()
      .text("۱۲۰ ثانیه").row()
      .text("🔕 خاموش کردن حذف خودکار").row()
      .text("↩️ بازگشت به تنظیمات").resized();
    await ctx.reply(`🧹 حذف خودکار پیام‌ها

زمان فعلی: ${current ? current + " ثانیه" : "خاموش"}

این تنظیم فقط فایل ارسالی به کاربری را که آن را دریافت می‌کند، پس از زمان انتخاب‌شده حذف می‌کند. پیام‌های مدیران و فایل‌های ذخیره‌شده حذف نمی‌شوند.`, { reply_markup: k });
  });

  bot.hears(["۵ ثانیه", "۱۰ ثانیه", "۳۰ ثانیه", "۶۰ ثانیه", "۱۲۰ ثانیه"], async (ctx) => {
    if (!(await isAdmin(ctx.from.id))) return ctx.reply("دسترسی ندارید.");
    const secondsByLabel = { "۵ ثانیه": 5, "۱۰ ثانیه": 10, "۳۰ ثانیه": 30, "۶۰ ثانیه": 60, "۱۲۰ ثانیه": 120 };
    const seconds = secondsByLabel[ctx.message.text];
    await setAutoDeleteSeconds(seconds);
    await returnToSettings(ctx, `✅ حذف خودکار روی ${seconds} ثانیه تنظیم شد.`);
  });

  bot.hears("🔕 خاموش کردن حذف خودکار", async (ctx) => {
    if (!(await isAdmin(ctx.from.id))) return ctx.reply("دسترسی ندارید.");
    await setAutoDeleteSeconds(0);
    await returnToSettings(ctx, "✅ حذف خودکار خاموش شد.");
  });

  bot.hears("↩️ بازگشت به تنظیمات", async (ctx) => {
    if (!(await isAdmin(ctx.from.id))) return ctx.reply("دسترسی ندارید.");
    const { channel } = await getJoinSettings();
    const autoDeleteSeconds = await getAutoDeleteSeconds();
    const k = new Keyboard()
      .text("📨 انتخاب کانال عضویت").row()
      .text("🔕 غیرفعال‌سازی عضویت").row()
      .text("🧹 تنظیم حذف خودکار پیام‌ها").row()
      .text("🔄 مشاهده وضعیت").row()
      .text("🏠 منوی اصلی").resized();
    await ctx.reply(`⚙️ تنظیمات ربات

کانال عضویت اجباری: ${channel || "خاموش"}
حذف خودکار فایل دریافتی کاربران: ${autoDeleteSeconds ? autoDeleteSeconds + " ثانیه" : "خاموش"}`, { reply_markup: k });
  });

  bot.hears("📨 انتخاب کانال عضویت", async (ctx) => {
    if (!(await isAdmin(ctx.from.id))) return ctx.reply("دسترسی ندارید.");
    pendingJoinSetup.set(ctx.from.id, { stage: "await_channel" });
    const k = new Keyboard().text("❌ لغو تنظیم کانال").resized();
    await ctx.reply("برای انتخاب کانال، یک پیام یا پست را از همان کانال برای ربات فوروارد کنید. سپس ربات دسترسی مدیریتی خود را بررسی می‌کند.", { reply_markup: k });
  });

  bot.hears("❌ لغو تنظیم کانال", async (ctx) => {
    pendingJoinSetup.delete(ctx.from.id);
    await returnToSettings(ctx, "❌ تنظیم کانال لغو شد.");
  });

  bot.hears("🔕 غیرفعال‌سازی عضویت", async (ctx) => {
    if (!(await isAdmin(ctx.from.id))) return ctx.reply("دسترسی ندارید.");
    await setJoinChannel(null);
    pendingJoinSetup.delete(ctx.from.id);
    const k = new Keyboard().text("📨 انتخاب کانال عضویت").row().text("🏠 منوی اصلی").resized();
    await ctx.reply("✅ عضویت اجباری غیرفعال شد.", { reply_markup: k });
  });

  bot.hears("🔄 مشاهده وضعیت", async (ctx) => {
    if (!(await isAdmin(ctx.from.id))) return ctx.reply("دسترسی ندارید.");
    const { channel } = await getJoinSettings();
    await returnToSettings(ctx, channel ? `✅ عضویت اجباری فعال است.\\nکانال: ${channel}` : "🔕 عضویت اجباری خاموش است.");
  });

  bot.hears("✅ تأیید کانال", async (ctx) => {
    if (!(await isAdmin(ctx.from.id))) return ctx.reply("دسترسی ندارید.");
    const pending = pendingJoinSetup.get(ctx.from.id);
    if (!pending || pending.stage !== "confirm") return ctx.reply("کانالی برای تأیید وجود ندارد.");
    await setJoinChannel(pending.channel);
    pendingJoinSetup.delete(ctx.from.id);
    const k = new Keyboard().text("📨 انتخاب کانال عضویت").row().text("🔕 غیرفعال‌سازی عضویت").row().text("🏠 منوی اصلی").resized();
    await ctx.reply(`✅ کانال عضویت اجباری تنظیم شد.\\nکانال: ${pending.label}`, { reply_markup: k });
  });

  bot.hears("↩️ انتخاب مجدد", async (ctx) => {
    if (!(await isAdmin(ctx.from.id))) return ctx.reply("دسترسی ندارید.");
    pendingJoinSetup.set(ctx.from.id, { stage: "await_channel" });
    await ctx.reply("یک پیام یا پست را از کانال موردنظر فوروارد کنید.");
  });

  bot.on("message", async (ctx, next) => {
    const pending = pendingJoinSetup.get(ctx.from.id);
    if (!pending || pending.stage !== "await_channel") return next();
    const origin = ctx.message?.forward_origin;
    if (origin?.type !== "channel" || !origin.chat?.id) {
      await ctx.reply("❌ پیام فورواردشده از کانال تشخیص داده نشد. لطفاً یک پست را مستقیماً از کانال فوروارد کنید یا تنظیم را لغو کنید.");
      return;
    }
    const channelId = String(origin.chat.id);
    const label = origin.chat.title || origin.chat.username || channelId;
    try {
      const me = await ctx.api.getMe();
      const botMember = await ctx.api.getChatMember(origin.chat.id, me.id);
      if (!["administrator", "creator"].includes(botMember.status)) {
        await ctx.reply("❌ ربات در این کانال ادمین نیست. ابتدا ربات را به کانال اضافه و ادمین کنید، سپس دوباره پیام کانال را فوروارد کنید.");
        return;
      }
      const channelValue = origin.chat.username ? `@${origin.chat.username}` : channelId;
      pendingJoinSetup.set(ctx.from.id, { stage: "confirm", channel: channelValue, label });
      const k = new Keyboard().text("✅ تأیید کانال").row().text("↩️ انتخاب مجدد").text("❌ لغو تنظیم کانال").resized();
      await ctx.reply(`کانال شناسایی شد:

📢 ${label}
🆔 ${channelValue}
🔐 دسترسی ادمین ربات: تأیید شد

برای ذخیره این کانال، دکمه تأیید را بزنید.`, { reply_markup: k });
    } catch (error) {
      console.error("[join-channel-validate]", error);
      await ctx.reply("❌ بررسی دسترسی ربات به کانال انجام نشد. مطمئن شوید ربات عضو و ادمین کانال است.");
    }
  });

  bot.hears("📤 آپلود فایل", async (ctx) => {
    if (!(await isAdmin(ctx.from.id))) return ctx.reply("دسترسی ندارید.");
    pendingUploads.set(ctx.from.id, { files: [], stage: "collecting" });
    const keyboard = new Keyboard().text("❌ لغو مجموعه").resized();
    await ctx.reply("📤 فایل‌ها را یکی‌یکی یا به‌صورت آلبوم ارسال کنید. پس از ارسال همه، دکمه «✅ تأیید فایل‌ها» را بزنید.", { reply_markup: keyboard });
  });
  bot.hears("📁 فایل‌های من", async (ctx) => {
    const rows = await listUserFiles(ctx.from.id, 10);
    if (!rows.length) return ctx.reply("هنوز فایلی ثبت نکرده‌اید.");
    filePicker.set(ctx.from.id, rows.map(row => row.id));
    const k = new Keyboard();
    rows.forEach((row, index) => k.text(`📥 دریافت ${index + 1}`).row());
    k.text("🏠 منوی اصلی").resized();
    const lines = rows.map((row, index) => `${index + 1}. ${row.original_name} — ${formatBytes(row.size_bytes)}`);
    await ctx.reply(`📁 فایل‌های شما\n\n${lines.join("\n")}\n\nبرای دریافت، دکمه شماره فایل را بزنید:`, { reply_markup: k });
  });
  bot.hears(/دریافت\s*([0-9۰-۹٠-٩]+)/u, async (ctx) => {
    if (!(await isAdmin(ctx.from.id))) return ctx.reply("برای دریافت فایل، لینک اختصاصی را باز کنید.");
    const rawNumber = ctx.match[1].replace(/[۰-۹]/g, (digit) => String("۰۱۲۳۴۵۶۷۸۹".indexOf(digit))).replace(/[٠-٩]/g, (digit) => String("٠١٢٣٤٥٦٧٨٩".indexOf(digit)));
    const index = Number(rawNumber) - 1;
    const ids = filePicker.get(ctx.from.id) || [];
    const fileId = ids[index];
    if (!fileId) return ctx.reply("فهرست فایل‌ها منقضی شده است؛ دوباره «📁 فایل‌های من» را باز کنید.");
    const file = await getOwnedFile(ctx.from.id, fileId);
    if (!file) return ctx.reply("این فایل دیگر در دسترس نیست.");
    try {
      await ctx.reply("⏳ در حال آماده‌سازی فایل در تلگرام...");
      await sendStoredFile(ctx, file);
      await returnToMainMenu(ctx, "✅ فایل در همین گفت‌وگوی تلگرام ارسال شد.");
    } catch (error) {
      console.error("[telegram-file-delivery]", error);
      await ctx.reply("❌ ارسال فایل در تلگرام ناموفق بود. ممکن است حجم فایل از محدودیت ارسال Bot API بیشتر باشد.");
    }
  });
  bot.hears("📊 آمار من", async (ctx) => {
    const s = await getUserStats(ctx.from.id);
    await ctx.reply(`📊 آمار حساب شما\nفایل‌ها: ${s.files}\nحجم: ${formatBytes(s.bytes)}\nدانلودها: ${s.downloads}`);
  });
  bot.hears("💎 حساب ویژه", async (ctx) => returnToMainMenu(ctx, await isPremiumUser(ctx.from.id) ? "⭐ حساب شما ویژه است." : "حساب شما عادی است."));
  bot.hears("⚙️ تنظیمات", async (ctx) => returnToMainMenu(ctx, "وضعیت حساب: /premiumstatus"));
  bot.hears("💬 پشتیبانی", async (ctx) => returnToMainMenu(ctx, "برای پشتیبانی با مدیر ربات تماس بگیرید."));
  bot.hears("🏠 منوی اصلی", async (ctx) => {
    const k = new Keyboard().text("📤 آپلود فایل").text("📁 فایل‌های من").row()
      .text("📊 آمار من").text("💎 حساب ویژه").row()
      .text("⚙️ تنظیمات").text("💬 پشتیبانی");
    if (await isAdmin(ctx.from.id)) k.row().text("🛠 مدیریت ربات");
    await ctx.reply("🏠 منوی اصلی", { reply_markup: k.resized() });
  });
  bot.hears("🛠 مدیریت ربات", async (ctx) => {
    if (!(await isAdmin(ctx.from.id))) return ctx.reply("دسترسی ندارید.");
    const s = await getAdminStats();
    const k = new Keyboard().text("📊 آمار کلی").text("💾 تهیه بکاپ").row()
      .text("👥 مدیریت کاربران").text("⭐ کاربران ویژه").row()
      .text("🔗 مدیریت لینک‌ها").text("⚙️ تنظیمات ربات").row()
      .text("🏠 منوی اصلی").resized();
    await ctx.reply(`🛠 مدیریت Max Uploader\nکاربران: ${s.users}\nفایل‌ها: ${s.files}\nدانلودها: ${s.downloads}\nفضا: ${formatBytes(s.bytes)}`, { reply_markup: k });
  });
  bot.hears("📊 آمار کلی", async (ctx) => {
    if (!(await isAdmin(ctx.from.id))) return ctx.reply("دسترسی ندارید.");
    const s = await getAdminStats();
    await ctx.reply(`📊 آمار کلی\nکاربران: ${s.users}\nفایل‌ها: ${s.files}\nدانلودها: ${s.downloads}\nفضا: ${formatBytes(s.bytes)}`);
  });
  bot.hears("💾 تهیه بکاپ", async (ctx) => {
    if (!(await isAdmin(ctx.from.id))) return ctx.reply("دسترسی ندارید.");
    await ctx.reply("⏳ بکاپ آغاز شد...");
    try { const folder = await runBackup(); await ctx.reply(`✅ بکاپ ذخیره شد: ${folder}`); }
    catch (e) { console.error("[backup]", e); await ctx.reply("❌ بکاپ ناموفق بود."); }
  });
  bot.hears(["👥 مدیریت کاربران","⭐ کاربران ویژه","🔗 مدیریت لینک‌ها","⚙️ تنظیمات ربات"], async (ctx) => {
    if (!(await isAdmin(ctx.from.id))) return ctx.reply("دسترسی ندارید.");
    await ctx.reply("دستورات مدیریتی: /user، /premium، /unpremium، /revoke، /setdomain");
  });

  bot.command("upload", async (ctx) => {
    if (ctx.chat.type !== "private") return;
    const token = await createUploadSession(ctx.from.id);
    const base = await getPublicBaseUrl();
    if (!base) return ctx.reply("دامنه عمومی Railway هنوز فعال نشده است.");
    await ctx.reply(`📤 لینک آپلود یک‌بارمصرف (۳۰ دقیقه):\n${base}/upload/${token}`);
  });

  bot.command("myfiles", async (ctx) => {
    const rows = await listUserFiles(ctx.from.id, 10);
    if (!rows.length) return ctx.reply("هنوز فایلی ثبت نکرده‌اید.");
    await ctx.reply(rows.map((row) => `${row.original_name} | ${row.code ?? "—"} | ${formatBytes(row.size_bytes)} | ${row.download_count ?? 0} دانلود`).join("\n"));
  });

  bot.command("delete", async (ctx) => {
    const code = ctx.match.trim();
    if (!/^\d{8}$/.test(code)) return ctx.reply("فرمت: /delete 12345678");
    const deleted = await deleteUserFile(ctx.from.id, code);
    if (deleted?.diskPath) await fs.unlink(deleted.diskPath).catch((error) => console.error("[delete-file]", error));
    await ctx.reply(deleted ? "فایل حذف و لینک آن غیرفعال شد." : "فایلی با این کد در حساب شما پیدا نشد.");
  });

  bot.command("claimadmin", async (ctx) => {
    const supplied = ctx.match.trim();
    try { await ctx.deleteMessage(); } catch {}
    const claimed = await claimFirstAdmin(ctx.from.id, supplied);
    await ctx.reply(claimed ? "✅ دسترسی مدیر اصلی فعال شد." : "❌ کد تأیید نادرست است یا مدیر اصلی قبلاً تعیین شده است.");
  });

  bot.command("admin", async (ctx) => {
    if (!(await isAdmin(ctx.from.id))) return ctx.reply("دسترسی ندارید.");
    const stats = await getAdminStats();
    const keyboard = new Keyboard()
      .text("📊 آمار کلی").text("💾 تهیه بکاپ").row()
      .text("👥 مدیریت کاربران").text("⭐ کاربران ویژه").row()
      .text("🔗 مدیریت لینک‌ها").text("⚙️ تنظیمات ربات").row()
      .text("🏠 منوی اصلی").resized();
    await ctx.reply(`🛠 مدیریت Max Uploader\n\n👥 کاربران: ${stats.users}\n📁 فایل‌ها: ${stats.files}\n⬇️ دانلودها: ${stats.downloads}\n💾 فضای مصرفی: ${formatBytes(stats.bytes)}`, { reply_markup: keyboard });
  });

  bot.callbackQuery("admin_stats", async (ctx) => {
    await ctx.answerCallbackQuery();
    if (!(await isAdmin(ctx.from.id))) return ctx.reply("دسترسی ندارید.");
    const stats = await getAdminStats();
    await ctx.reply(`📊 گزارش سامانه\nکاربران: ${stats.users}\nفایل‌ها: ${stats.files}\nدانلودها: ${stats.downloads}\nفضای مصرفی: ${formatBytes(stats.bytes)}`);
  });

  bot.callbackQuery("admin_backup", async (ctx) => {
    await ctx.answerCallbackQuery();
    if (!(await isAdmin(ctx.from.id))) return ctx.reply("دسترسی ندارید.");
    await ctx.reply("⏳ تهیه بکاپ آغاز شد...");
    try {
      const folder = await runBackup();
      await ctx.reply(`✅ بکاپ ذخیره شد: ${folder}`);
    } catch (error) {
      console.error("[backup]", error);
      await ctx.reply("❌ تهیه بکاپ ناموفق بود؛ لاگ سرور را بررسی کنید.");
    }
  });

  bot.callbackQuery("admin_help", async (ctx) => {
    await ctx.answerCallbackQuery();
    if (!(await isAdmin(ctx.from.id))) return ctx.reply("دسترسی ندارید.");
    await ctx.reply("⚙️ تنظیم دامنه: /setdomain https://example.com\n📦 بکاپ دستی: /backup\n👤 بررسی کاربر: /user ID\n⭐ فعال‌سازی ویژه: /premium ID DAYS\n🚫 لغو ویژه: /unpremium ID\n🚫 لغو لینک: /revoke CODE\n📊 گزارش: /admin");
  });

  bot.command("user", async (ctx) => {
    if (!(await isAdmin(ctx.from.id))) return ctx.reply("دسترسی ندارید.");
    const id = ctx.match.trim();
    if (!/^\d{5,20}$/.test(id)) return ctx.reply("فرمت: /user TELEGRAM_ID");
    const stats = await getUserStats(id);
    await ctx.reply(`👤 گزارش کاربر ${id}\n📁 فایل‌ها: ${stats.files}\n💾 حجم: ${formatBytes(stats.bytes)}\n⬇️ دانلودها: ${stats.downloads}`);
  });

  bot.command("revoke", async (ctx) => {
    if (!(await isAdmin(ctx.from.id))) return ctx.reply("دسترسی ندارید.");
    const code = ctx.match.trim();
    if (!/^\d{8}$/.test(code)) return ctx.reply("فرمت: /revoke 12345678");
    const revoked = await revokeDownloadCode(code);
    await ctx.reply(revoked ? "لینک غیرفعال شد." : "کد فعال پیدا نشد.");
  });

  bot.command("premium", async (ctx) => {
    if (!(await isAdmin(ctx.from.id))) return ctx.reply("دسترسی ندارید.");
    const [id, daysText] = ctx.match.trim().split(/\s+/);
    const days = Number(daysText);
    if (!/^\d{5,20}$/.test(id || "") || !Number.isInteger(days) || days < 1 || days > 3650) {
      return ctx.reply("فرمت: /premium TELEGRAM_ID DAYS");
    }
    const expiresAt = await setPremiumUser(id, days, ctx.from.id);
    await ctx.reply(`⭐ دسترسی ویژه برای ${id} فعال شد.\nاعتبار تا: ${new Date(expiresAt).toLocaleString("fa-IR")}`);
  });

  bot.command("unpremium", async (ctx) => {
    if (!(await isAdmin(ctx.from.id))) return ctx.reply("دسترسی ندارید.");
    const id = ctx.match.trim();
    if (!/^\d{5,20}$/.test(id)) return ctx.reply("فرمت: /unpremium TELEGRAM_ID");
    const removed = await removePremiumUser(id);
    await ctx.reply(removed ? "دسترسی ویژه کاربر لغو شد." : "اشتراک فعالی برای این کاربر ثبت نشده است.");
  });

  bot.command("premiumstatus", async (ctx) => {
    const active = await isPremiumUser(ctx.from.id);
    await ctx.reply(active ? "⭐ حساب شما دارای دسترسی ویژه است." : "حساب شما در سطح عادی است.");
  });

  bot.command("setlimit", async (ctx) => {
    if (!(await isPremiumUser(ctx.from.id))) return ctx.reply("این قابلیت مخصوص کاربران ویژه است.");
    const [code, daysText, maxText] = ctx.match.trim().split(/\s+/);
    const days = Number(daysText);
    const maxDownloads = Number(maxText);
    if (!/^\d{8}$/.test(code || "") || !Number.isInteger(days) || days < 1 || days > 3650 ||
        !Number.isInteger(maxDownloads) || maxDownloads < 1 || maxDownloads > 1000000) {
      return ctx.reply("فرمت: /setlimit CODE DAYS MAX_DOWNLOADS");
    }
    const updated = await setOwnedFileLimits(ctx.from.id, code, days, maxDownloads);
    await ctx.reply(updated ? "✅ تاریخ انقضا و سقف دانلود لینک تنظیم شد." : "فایل متعلق به شما نیست یا کد فعال نیست.");
  });

  bot.command("setdomain", async (ctx) => {
    if (!(await isAdmin(ctx.from.id))) return ctx.reply("دسترسی ندارید.");
    const value = ctx.match.trim().replace(/\/$/, "");
    let parsed;
    try { parsed = new URL(value); } catch { return ctx.reply("آدرس نامعتبر است."); }
    if (parsed.protocol !== "https:" || parsed.pathname !== "/" || parsed.search || parsed.hash) {
      return ctx.reply("دامنه باید به شکل https://example.com باشد.");
    }
    await setPublicBaseUrl(parsed.origin);
    await ctx.reply("✅ دامنه لینک‌ها به‌روزرسانی شد.");
  });

  bot.command("backup", async (ctx) => {
    if (!(await isAdmin(ctx.from.id))) return ctx.reply("دسترسی ندارید.");
    await ctx.reply("⏳ بکاپ دستی آغاز شد...");
    try {
      const folder = await runBackup();
      await ctx.reply(`✅ بکاپ کامل شد.\nمسیر: ${folder}`);
    } catch (error) {
      console.error("[backup]", error);
      await ctx.reply("❌ بکاپ ناموفق بود. گزارش خطا در لاگ سرور ثبت شد.");
    }
  });

  async function promptNextFileName(ctx, batch) {
    if (batch.nameIndex >= batch.files.length) {
      batch.stage = "password";
      const keyboard = new Keyboard().text("🔓 بدون رمز").text("🎲 رمز تصادفی").row().text("✍️ رمز دلخواه").resized();
      return ctx.reply("✅ نام‌گذاری فایل‌ها تمام شد. رمز مشترک برای این مجموعه را انتخاب کنید:", { reply_markup: keyboard });
    }
    const file = batch.files[batch.nameIndex];
    const keyboard = new Keyboard().text("استفاده از نام اصلی").resized();
    return ctx.reply(`📝 نام فایل ${batch.nameIndex + 1} از ${batch.files.length}\nنام فعلی: ${file.originalName}\n\nنام دلخواه را ارسال کنید یا دکمه «استفاده از نام اصلی» را بزنید.`, { reply_markup: keyboard });
  }

  bot.hears("➕ افزودن فایل", async (ctx) => {
    if (!(await isAdmin(ctx.from.id))) return ctx.reply("دسترسی ندارید.");
    const batch = pendingUploads.get(ctx.from.id);
    if (!batch || batch.stage !== "collecting") return ctx.reply("ابتدا «📤 آپلود فایل» را بزنید.");
    return ctx.reply("فایل بعدی را ارسال کنید. پس از ارسال همه فایل‌ها، «✅ تأیید فایل‌ها» را بزنید.");
  });

  bot.hears("❌ لغو مجموعه", async (ctx) => {
    if (!(await isAdmin(ctx.from.id))) return ctx.reply("دسترسی ندارید.");
    const batch = pendingUploads.get(ctx.from.id);
    if (batch?.files) {
      for (const file of batch.files) if (!file.registered) await fs.unlink(file.diskPath).catch(() => {});
    }
    pendingUploads.delete(ctx.from.id);
    return returnToMainMenu(ctx, "❌ مجموعه آپلود لغو شد.");
  });

  bot.hears("✅ تأیید فایل‌ها", async (ctx) => {
    if (!(await isAdmin(ctx.from.id))) return ctx.reply("دسترسی ندارید.");
    const batch = pendingUploads.get(ctx.from.id);
    if (!batch?.files?.length || batch.stage !== "collecting") return ctx.reply("فایلی برای تأیید وجود ندارد.");
    batch.stage = "naming";
    batch.nameIndex = 0;
    return promptNextFileName(ctx, batch);
  });

  bot.hears("استفاده از نام اصلی", async (ctx) => {
    if (!(await isAdmin(ctx.from.id))) return ctx.reply("دسترسی ندارید.");
    const batch = pendingUploads.get(ctx.from.id);
    if (!batch || batch.stage !== "naming") return ctx.reply("در حال حاضر مرحله نام‌گذاری فعال نیست.");
    batch.nameIndex += 1;
    return promptNextFileName(ctx, batch);
  });

  async function finishPendingUpload(ctx, password) {
    const batch = pendingUploads.get(ctx.from.id);
    if (!batch?.files?.length || batch.stage !== "password") return ctx.reply("ابتدا فایل‌ها را ارسال و تأیید کنید.");
    const username = ctx.me.username;
    if (!username) return ctx.reply("نام کاربری ربات در دسترس نیست؛ لینک ساخته نشد.");
    const results = [];
    for (const file of batch.files) {
      if (file.registered) {
        results.push(file.registered);
        continue;
      }
      try {
        const registered = await registerFile({ ownerTelegramId: ctx.from.id, originalName: file.displayName || file.originalName, mimeType: file.mimeType, sizeBytes: file.size, telegramFileId: file.telegramFileId, telegramFileUniqueId: file.telegramFileUniqueId, diskPath: file.diskPath, password });
        file.registered = { ...registered, originalName: file.displayName || file.originalName, size: file.size };
        results.push(file.registered);
      } catch (error) {
        console.error("[register-batch-upload]", error);
        await ctx.reply(`❌ ثبت فایل «${file.displayName || file.originalName}» ناموفق بود. مجموعه حذف نشد؛ دوباره تلاش کنید.`);
        return;
      }
    }
    pendingUploads.delete(ctx.from.id);
    try {
      const bundle = await registerDownloadBundle(results.map((item) => item.code), password);
      await ctx.reply(`🎉 مجموعه فایل‌ها با موفقیت ثبت شد.\n📁 تعداد: ${results.length}\n🔐 رمز مشترک: ${password || "بدون رمز"}\n🔢 کد مشترک: ${bundle.code}\n🔗 لینک دریافت همه فایل‌ها:\nhttps://t.me/${username}?start=d_${bundle.code}\n\nبا باز کردن این یک لینک، تمام فایل‌های مجموعه ارسال می‌شوند.`);
    } catch (error) {
      console.error("[register-upload-bundle]", error);
      await returnToMainMenu(ctx, "⚠️ فایل‌ها ثبت شدند، اما ساخت لینک مشترک ناموفق بود. لطفاً از مدیریت فایل‌ها بررسی کنید.");
    }
  }

  bot.hears("🔓 بدون رمز", async (ctx) => finishPendingUpload(ctx, null));
  bot.hears("🎲 رمز تصادفی", async (ctx) => finishPendingUpload(ctx, generateFilePassword()));
  bot.hears("✍️ رمز دلخواه", async (ctx) => {
    if (!(await isAdmin(ctx.from.id))) return ctx.reply("دسترسی ندارید.");
    const batch = pendingUploads.get(ctx.from.id);
    if (!batch || batch.stage !== "password") return ctx.reply("ابتدا فایل‌ها را تأیید و نام‌گذاری کنید.");
    batch.awaitingPassword = true;
    await ctx.reply("رمز مشترک این مجموعه را بفرستید (حداقل ۴ و حداکثر ۱۲۸ نویسه).");
  });

  bot.on("message:text", async (ctx, next) => {
    const downloadCode = pendingDownloadPasswords.get(ctx.from.id);
    if (downloadCode) {
      const completed = await deliverDownload(ctx, downloadCode, ctx.message.text);
      if (completed) pendingDownloadPasswords.delete(ctx.from.id);
      return;
    }
    if (!(await isAdmin(ctx.from.id))) return next();
    const batch = pendingUploads.get(ctx.from.id);
    if (batch?.stage === "naming") {
      const name = ctx.message.text.trim();
      if (!name || name.length > 180) return ctx.reply("نام فایل باید بین ۱ تا ۱۸۰ نویسه باشد.");
      batch.files[batch.nameIndex].displayName = name;
      batch.nameIndex += 1;
      return promptNextFileName(ctx, batch);
    }
    if (batch?.stage === "password" && batch.awaitingPassword) {
      const password = ctx.message.text;
      if (password.length < 4 || password.length > 128) return ctx.reply("رمز باید بین ۴ تا ۱۲۸ نویسه باشد. دوباره بفرستید.");
      batch.awaitingPassword = false;
      return finishPendingUpload(ctx, password);
    }
    return next();
  });

  bot.on(["message:document", "message:video", "message:audio", "message:photo"], async (ctx) => {
    if (ctx.chat.type !== "private") return ctx.reply("برای حفظ امنیت، فایل را در گفت‌وگوی خصوصی با ربات ارسال کنید.");
    const message = ctx.message;
    const media = message.document ?? message.video ?? message.audio ?? message.photo?.at(-1);
    if (!media) return;
    const size = Number(media.file_size ?? 0);
    if (size > TELEGRAM_SEND_LIMIT) return ctx.reply(process.env.TELEGRAM_API_ROOT ? "❌ حجم فایل از سقف ۲ گیگابایتی ارسال در Local Bot API بیشتر است." : "❌ حجم فایل از سقف ۵۰ مگابایتی ارسال در Bot API استاندارد بیشتر است. برای فایل‌های بزرگ‌تر باید Local Bot API راه‌اندازی شود.");
    if (!size || size > BOT_API_DOWNLOAD_LIMIT) {
      const base = await getPublicBaseUrl();
      if (!base) return ctx.reply("دامنه عمومی آپلود تنظیم نشده است. ابتدا دامنه Railway را فعال کنید.");
      const token = await createUploadSession(ctx.from.id);
      return ctx.reply(`برای این فایل از آپلود مرورگری استفاده کنید:\n${base}/upload/${token}\n\nاین لینک تا ۳۰ دقیقه معتبر است و فقط یک‌بار استفاده می‌شود. سقف هر فایل ۵ گیگابایت است.`);
    }

    const status = await ctx.reply("⏳ در حال دریافت فایل از تلگرام...");
    let diskPath;
    let telegramFile;
    try {
      await fs.mkdir(path.join(STORAGE_DIR, "uploads"), { recursive: true });
      telegramFile = await ctx.api.getFile(media.file_id);
      if (!telegramFile.file_path) throw new Error("Telegram did not return file_path");
      diskPath = path.join(STORAGE_DIR, "uploads", `${randomUUID()}.bin`);
      if (path.isAbsolute(telegramFile.file_path)) {
        // Local Bot API --local returns an absolute path. The bot must share
        // access to the Local Bot API server's filesystem for this to work.
        await fs.copyFile(telegramFile.file_path, diskPath);
      } else {
        const configuredFileBase = process.env.TELEGRAM_FILE_BASE_URL;
        const fileBase = (configuredFileBase
          ? configuredFileBase.replace(/\/$/, "")
          : new URL(process.env.TELEGRAM_API_ROOT || "https://api.telegram.org").origin);
        const response = await fetch(`${fileBase}/file/bot${token}/${telegramFile.file_path}`);
        if (!response.ok || !response.body) throw new Error(`Telegram file download failed: HTTP ${response.status}`);
        await pipeline(response.body, createWriteStream(diskPath, { flags: "wx" }));
      }
      const originalName = message.document?.file_name ?? message.video?.file_name ?? message.audio?.file_name ?? `photo-${Date.now()}.jpg`;
      let batch = pendingUploads.get(ctx.from.id);
      if (batch && batch.stage !== "collecting") {
        await fs.unlink(diskPath).catch(() => {});
        diskPath = null;
        return ctx.reply("ابتدا فرایند مجموعه فعلی را تمام کنید؛ سپس مجموعه جدیدی بسازید.");
      }
      if (!batch) {
        batch = { files: [], stage: "collecting" };
        pendingUploads.set(ctx.from.id, batch);
      }
      batch.files.push({ diskPath, originalName, mimeType: media.mime_type ?? null, size, telegramFileId: media.file_id, telegramFileUniqueId: media.file_unique_id });
      diskPath = null;
      const keyboard = new Keyboard().text("➕ افزودن فایل").text("✅ تأیید فایل‌ها").row().text("❌ لغو مجموعه").resized();
      const names = batch.files.map((file, index) => `${index + 1}. ${file.originalName} — ${formatBytes(file.size)}`);
      await ctx.reply(`✅ فایل به مجموعه اضافه شد.\n\n${names.join("\n")}\n\n📁 تعداد فایل‌ها: ${batch.files.length}\nفایل‌های بعدی را هم بفرستید؛ وقتی تمام شد تأیید کنید.`, { reply_markup: keyboard });
      await ctx.api.deleteMessage(ctx.chat.id, status.message_id).catch(() => {});
    } catch (error) {
      if (diskPath) await fs.unlink(diskPath).catch(() => {});
      console.error("[upload]", { message: error.message, code: error.code, stack: error.stack, filePath: telegramFile?.file_path, apiRootConfigured: Boolean(process.env.TELEGRAM_API_ROOT), fileBaseConfigured: Boolean(process.env.TELEGRAM_FILE_BASE_URL) });
      const reason = error.code === "ENOENT"
        ? "مسیر فایل برگشتی از Local Bot API در فضای فایل ربات در دسترس نیست."
        : error.message?.includes("fetch failed")
          ? "ارتباط با سرور فایل تلگرام برقرار نشد؛ آدرس API را بررسی کنید."
          : "خطای داخلی هنگام دریافت یا ذخیره فایل رخ داد.";
      await ctx.reply(`❌ دریافت فایل ناموفق بود.\\nعلت: ${reason}\\nجزئیات در لاگ Railway ثبت شد.`);
      await ctx.api.deleteMessage(ctx.chat.id, status.message_id).catch(() => {});
    }
  });

  bot.catch((error) => console.error("[telegram-bot]", error));
  return bot;
}
