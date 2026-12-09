import { Bot, InlineKeyboard } from "grammy";
import fs from "node:fs/promises";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { createWriteStream } from "node:fs";
import { randomUUID } from "node:crypto";
import { createUploadSession, registerFile, listUserFiles, deleteUserFile, claimFirstAdmin, isAdmin, getAdminStats, getPublicBaseUrl, setPublicBaseUrl, getUserStats, revokeDownloadCode, isPremiumUser, setPremiumUser, removePremiumUser, setOwnedFileLimits } from "./services.js";
import { generateFilePassword } from "./security.js";
import { runBackup, restoreLatestBackup } from "./backup.js";

const STORAGE_DIR = path.resolve(process.env.STORAGE_DIR || "/app/storage");
const BOT_API_DOWNLOAD_LIMIT = 20 * 1024 * 1024;

function formatBytes(bytes) {
  const value = Number(bytes || 0);
  if (!value) return "نامشخص";
  const units = ["B", "KB", "MB", "GB", "TB"];
  const index = Math.min(Math.floor(Math.log(value) / Math.log(1024)), units.length - 1);
  return `${(value / 1024 ** index).toFixed(index ? 1 : 0)} ${units[index]}`;
}

export function createBot(token) {
  const bot = new Bot(token);

  bot.command("start", async (ctx) => {
    if (ctx.chat.type !== "private") return ctx.reply("برای امنیت، لطفاً ربات را در گفت‌وگوی خصوصی باز کنید.");
    const keyboard = new InlineKeyboard()
      .text("📤 آپلود از دستگاه", "new_upload").row()
      .text("📁 فایل‌های من", "my_files");
    await ctx.reply("👋 به Max Uploader خوش آمدید.\n\nفایل را همین‌جا ارسال کنید یا برای فایل‌های حجیم از گزینه آپلود مستقیم استفاده کنید.", { reply_markup: keyboard });
  });

  bot.callbackQuery("new_upload", async (ctx) => {
    const token = await createUploadSession(ctx.from.id);
    const base = await getPublicBaseUrl();
    await ctx.answerCallbackQuery();
    if (!base) return ctx.reply("دامنه سرویس هنوز فعال نیست. ابتدا دامنه عمومی را در Railway فعال کنید.");
    await ctx.reply(`لینک یک‌بارمصرف آپلود (۳۰ دقیقه اعتبار):\n${base}/upload/${token}`);
  });

  bot.callbackQuery("my_files", async (ctx) => {
    await ctx.answerCallbackQuery();
    const rows = await listUserFiles(ctx.from.id, 10);
    if (!rows.length) return ctx.reply("هنوز فایلی ثبت نکرده‌اید.");
    const lines = rows.map((row) => `• ${row.original_name}\n  کد: ${row.code ?? "—"} | حجم: ${formatBytes(row.size_bytes)} | دانلود: ${row.download_count ?? 0}`);
    await ctx.reply(`📁 آخرین فایل‌های شما:\n\n${lines.join("\n\n")}\n\nبرای حذف یک فایل: /delete کد۸رقمی`);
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
    const deletedPath = await deleteUserFile(ctx.from.id, code);
    if (deletedPath) await fs.unlink(deletedPath).catch((error) => console.error("[delete-file]", error));
    await ctx.reply(deletedPath ? "فایل حذف و لینک آن غیرفعال شد." : "فایلی با این کد در حساب شما پیدا نشد.");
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
    const keyboard = new InlineKeyboard()
      .text("📊 آمار", "admin_stats").row()
      .text("💾 تهیه بکاپ", "admin_backup").row()
      .text("⚙️ راهنمای تنظیمات", "admin_help");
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
    await ctx.reply("⚙️ تنظیم دامنه: /setdomain https://example.com\n📦 بکاپ دستی: /backup\n♻️ بازیابی: /restore confirm\n👤 بررسی کاربر: /user ID\n⭐ فعال‌سازی ویژه: /premium ID DAYS\n🚫 لغو ویژه: /unpremium ID\n🚫 لغو لینک: /revoke CODE\n📊 گزارش: /admin");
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
    await ctx.reply(`⭐ دسترسی ویژه برای ${id} فعال شد.\\nاعتبار تا: ${new Date(expiresAt).toLocaleString("fa-IR")}`);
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

  bot.command("restore", async (ctx) => {
    if (!(await isAdmin(ctx.from.id))) return ctx.reply("دسترسی ندارید.");
    if (ctx.match.trim().toLowerCase() !== "confirm") {
      return ctx.reply("⚠️ بازیابی، اطلاعات فعلی دیتابیس‌ها و فایل‌ها را با آخرین بکاپ جایگزین می‌کند. اگر مطمئن هستید دستور /restore confirm را ارسال کنید.");
    }
    await ctx.reply("⏳ بازیابی آغاز شد؛ تا پایان عملیات ربات را متوقف نکنید.");
    try {
      const folder = await restoreLatestBackup();
      await ctx.reply(`✅ بازیابی از بکاپ انجام شد.\n${folder}`);
    } catch (error) {
      console.error("[restore]", error);
      await ctx.reply("❌ بازیابی ناموفق بود. گزارش خطا در لاگ سرور ثبت شد.");
    }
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

  bot.on(["message:document", "message:video", "message:audio", "message:photo"], async (ctx) => {
    if (ctx.chat.type !== "private") return ctx.reply("برای حفظ امنیت رمز و لینک، فایل را در گفت‌وگوی خصوصی با ربات ارسال کنید.");
    const message = ctx.message;
    const media = message.document ?? message.video ?? message.audio ?? message.photo?.at(-1);
    if (!media) return;
    const size = Number(media.file_size ?? 0);
    if (size > 5 * 1024 ** 3) return ctx.reply("❌ سقف هر فایل ۵ گیگابایت است.");
    if (!size || size > BOT_API_DOWNLOAD_LIMIT) {
      const token = await createUploadSession(ctx.from.id);
      const base = await getPublicBaseUrl();
      if (!base) return ctx.reply("این فایل برای دریافت مستقیم از Bot API بزرگ است. دامنه عمومی Railway را فعال کنید و سپس /upload را بزنید.");
      return ctx.reply(`این فایل از محدودیت دریافت Bot API بزرگ‌تر است. لطفاً از مسیر آپلود مستقیم استفاده کنید:\n${base}/upload/${token}`);
    }

    const status = await ctx.reply("⏳ در حال دریافت و ذخیره فایل...");
    let diskPath;
    try {
      await fs.mkdir(path.join(STORAGE_DIR, "uploads"), { recursive: true });
      const telegramFile = await ctx.api.getFile(media.file_id);
      if (!telegramFile.file_path) throw new Error("Telegram did not return file_path");
      const response = await fetch(`https://api.telegram.org/file/bot${token}/${telegramFile.file_path}`);
      if (!response.ok || !response.body) throw new Error(`Telegram file download failed: HTTP ${response.status}`);
      diskPath = path.join(STORAGE_DIR, "uploads", `${randomUUID()}.bin`);
      await pipeline(response.body, createWriteStream(diskPath, { flags: "wx" }));
      const password = generateFilePassword();
      const originalName = message.document?.file_name ?? message.video?.file_name ?? message.audio?.file_name ?? "photo";
      const saved = await registerFile({
        ownerTelegramId: ctx.from.id,
        originalName,
        mimeType: media.mime_type ?? null,
        sizeBytes: size,
        telegramFileId: media.file_id,
        telegramFileUniqueId: media.file_unique_id,
        diskPath,
        password
      });
      const base = await getPublicBaseUrl();
      const link = base ? `${base}/d/${saved.code}` : `کد: ${saved.code} (دامنه هنوز تنظیم نشده)`;
      await ctx.api.editMessageText(ctx.chat.id, status.message_id,
        `✅ فایل با موفقیت ذخیره شد\n\n📄 ${originalName}\n📦 ${formatBytes(size)}\n🔢 کد: ${saved.code}\n🔐 رمز: ${password}\n🔗 ${link}`);
    } catch (error) {
      if (diskPath) await fs.unlink(diskPath).catch(() => {});
      console.error("[upload]", error);
      await ctx.api.editMessageText(ctx.chat.id, status.message_id, "❌ ذخیره فایل ناموفق بود. لطفاً دوباره تلاش کنید.");
    }
  });

  bot.catch((error) => console.error("[telegram-bot]", error));
  return bot;
}
