import { Bot, InlineKeyboard } from "grammy";
import { registerFile } from "./services.js";

export function createBot(token) {
  const bot = new Bot(token);

  bot.command("start", async (ctx) => {
    await ctx.reply(
      "👋 به Max Uploader خوش آمدید.\n\nفایل را برای ربات بفرستید تا برای آن کد ۸ رقمی و لینک اختصاصی ساخته شود."
    );
  });

  bot.on(["message:document", "message:video", "message:audio", "message:photo"], async (ctx) => {
    const message = ctx.message;
    const media = message.document ?? message.video ?? message.audio ?? message.photo?.at(-1);
    if (!media) return;
    if (Number(media.file_size ?? 0) > 5 * 1024 ** 3) {
      return ctx.reply("❌ سقف مجاز هر فایل ۵ گیگابایت است.");
    }

    // Password is generated per file and delivered privately to its uploader.
    const password = String(Math.floor(100000 + Math.random() * 900000));
    const name = message.document?.file_name ?? message.video?.file_name ?? message.audio?.file_name ?? "photo";
    const saved = await registerFile({
      ownerTelegramId: ctx.from.id,
      originalName: name,
      mimeType: media.mime_type ?? null,
      sizeBytes: Number(media.file_size ?? 0),
      telegramFileId: media.file_id,
      telegramFileUniqueId: media.file_unique_id,
      password
    });

    const domain = process.env.RAILWAY_PUBLIC_DOMAIN;
    const baseUrl = domain ? `https://${domain}` : null;
    const link = baseUrl ? `${baseUrl}/d/${saved.code}` : `/d/${saved.code}`;
    const keyboard = new InlineKeyboard().text("📋 کپی لینک", "copy_link");
    await ctx.reply(
      `✅ فایل ثبت شد\n\n📄 نام: ${name}\n🔢 کد: ${saved.code}\n🔐 رمز: ${password}\n🔗 لینک: ${link}\n\nفعلاً نسخه تلگرامی فایل ثبت شده است.`,
      { reply_markup: keyboard }
    );
  });

  bot.catch((error) => console.error("[telegram-bot]", error));
  return bot;
}
