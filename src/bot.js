import { Bot } from "grammy";
import { registerFile } from "./services.js";
import { generateFilePassword } from "./security.js";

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

    const password = generateFilePassword();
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
    const link = baseUrl ? `${baseUrl}/d/${saved.code}` : `دامنه هنوز به سرویس متصل نشده؛ کد: ${saved.code}`;
    await ctx.reply(
      `✅ فایل ثبت شد\n\n📄 نام: ${name}\n🔢 کد: ${saved.code}\n🔐 رمز: ${password}\n🔗 لینک: ${link}\n\n⚠️ در این مرحله اطلاعات فایل ثبت می‌شود؛ دانلود مستقیم و ذخیره‌سازی روی دیسک در مرحله بعد تکمیل می‌شود.`
    );
  });

  bot.catch((error) => console.error("[telegram-bot]", error));
  return bot;
}
