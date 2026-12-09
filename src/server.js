import express from "express";
import multer from "multer";
import fs from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { consumeUploadSession, isUploadSessionValid, registerFile, getPublicBaseUrl } from "./services.js";

const STORAGE_DIR = path.resolve(process.env.STORAGE_DIR || "/app/storage");
const UPLOAD_DIR = path.join(STORAGE_DIR, "uploads");
const MAX_BROWSER_UPLOAD_BYTES = process.env.TELEGRAM_API_ROOT ? 2000 * 1024 ** 2 : 50 * 1024 ** 2;

function safeFileName(value) {
  const name = path.basename(String(value || "upload.bin").replaceAll("\\", "/"))
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .trim()
    .slice(0, 180);
  return name || "upload.bin";
}

function uploadPage(token) {
  const maxBytes = MAX_BROWSER_UPLOAD_BYTES;
  const maxLabel = process.env.TELEGRAM_API_ROOT ? "۲ گیگابایت" : "۵۰ مگابایت";
  return `<!doctype html>
<html lang="fa" dir="rtl"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>آپلود فایل | Max Uploader</title>
<style>
*{box-sizing:border-box}body{margin:0;min-height:100vh;display:grid;place-items:center;background:#0b1220;color:#e8eefc;font-family:Tahoma,Arial,sans-serif;padding:20px}
main{width:min(100%,520px);background:#121d30;border:1px solid #263752;border-radius:20px;padding:28px;box-shadow:0 20px 70px #0006}
h1{font-size:22px;margin:0 0 12px}p{color:#aab8ce;line-height:1.9;font-size:14px}
input[type=file]{width:100%;padding:14px;border:1px dashed #49617f;border-radius:12px;background:#0b1628;color:#e8eefc;margin:18px 0}
button{width:100%;border:0;border-radius:12px;padding:14px;background:#2585f5;color:white;font-size:16px;font-weight:bold;cursor:pointer}
button:disabled{opacity:.55;cursor:wait}.track{height:9px;background:#263752;border-radius:9px;overflow:hidden;margin-top:20px;display:none}.bar{height:100%;width:0;background:#39c98a;transition:width .15s}
#status{white-space:pre-wrap;overflow-wrap:anywhere;margin-top:16px;color:#d4e0f3}a{color:#70b5ff}
</style></head><body><main>
<h1>📤 آپلود فایل بزرگ</h1>
<p>فایل را از دستگاه خود انتخاب کنید. حداکثر حجم قابل ارسال به تلگرام در این تنظیم: ${maxLabel}. پس از پایان آپلود، کد و لینک دریافت در همین صفحه و گفت‌وگوی ربات نمایش داده می‌شود.</p>
<form id="form"><input type="file" name="file" id="file" required><button id="submit" type="submit">شروع آپلود</button></form>
<div class="track" id="track"><div class="bar" id="bar"></div></div><div id="status" role="status"></div>
<script>
const form=document.getElementById('form'),file=document.getElementById('file'),button=document.getElementById('submit'),status=document.getElementById('status'),track=document.getElementById('track'),bar=document.getElementById('bar');
form.addEventListener('submit',e=>{e.preventDefault();if(!file.files.length)return;const chosen=file.files[0];if(chosen.size>${maxBytes}){status.textContent='حجم فایل بیشتر از سقف مجاز این ربات است.';return;}button.disabled=true;file.disabled=true;track.style.display='block';status.textContent='در حال ارسال فایل...';const data=new FormData();data.append('file',chosen);const xhr=new XMLHttpRequest();xhr.open('POST','/upload/${token}');xhr.upload.onprogress=e=>{if(e.lengthComputable){const p=Math.round(e.loaded/e.total*100);bar.style.width=p+'%';status.textContent='در حال آپلود: '+p+'%';}};xhr.onload=()=>{let result={};try{result=JSON.parse(xhr.responseText)}catch{}if(xhr.status>=200&&xhr.status<300){bar.style.width='100%';status.innerHTML='آپلود با موفقیت انجام شد.<br>کد دریافت: <b>'+result.code+'</b><br>لینک تلگرام: <a href="'+result.deepLink+'">باز کردن لینک دریافت</a>';form.remove();}else{status.textContent=result.error||'آپلود ناموفق بود. لینک ممکن است مصرف شده باشد؛ از ربات لینک تازه بگیرید.';button.disabled=false;file.disabled=false;}};xhr.onerror=()=>{status.textContent='ارتباط قطع شد. اگر آپلود کامل نشده، لینک تازه از ربات دریافت کنید.';button.disabled=false;file.disabled=false;};xhr.send(data);});
</script></main></body></html>`;
}

export function createDownloadServer(bot) {
  const app = express();
  app.disable("x-powered-by");
  app.get("/health", (_req, res) => res.status(200).json({ ok: true, service: "max-uploader", mode: "telegram-with-browser-large-upload" }));

  const upload = multer({
    storage: multer.diskStorage({
      destination: async (_req, _file, callback) => {
        try { await fs.mkdir(UPLOAD_DIR, { recursive: true }); callback(null, UPLOAD_DIR); }
        catch (error) { callback(error); }
      },
      filename: (_req, _file, callback) => callback(null, `browser-${randomUUID()}.upload`)
    }),
    limits: { fileSize: MAX_BROWSER_UPLOAD_BYTES, files: 1, fields: 0 }
  });

  app.get("/upload/:token", async (req, res) => {
    try {
      if (!/^[A-Za-z0-9_-]{32,160}$/.test(req.params.token) || !(await isUploadSessionValid(req.params.token))) {
        return res.status(404).send("این لینک آپلود نامعتبر یا منقضی شده است. از ربات لینک تازه بگیرید.");
      }
      res.set("Cache-Control", "no-store");
      return res.type("html").send(uploadPage(req.params.token));
    } catch (error) {
      console.error("[browser-upload-page]", error);
      return res.status(500).send("خطا در بررسی لینک آپلود.");
    }
  });

  app.post("/upload/:token", async (req, res) => {
    let ownerTelegramId;
    try {
      if (!/^[A-Za-z0-9_-]{32,160}$/.test(req.params.token)) return res.status(404).json({ error: "لینک آپلود نامعتبر است." });
      ownerTelegramId = await consumeUploadSession(req.params.token);
      if (!ownerTelegramId) return res.status(410).json({ error: "این لینک منقضی یا قبلاً استفاده شده است. از ربات لینک تازه بگیرید." });
    } catch (error) {
      console.error("[browser-upload-session]", error);
      return res.status(500).json({ error: "بررسی لینک آپلود ناموفق بود." });
    }

    upload.single("file")(req, res, async (error) => {
      if (error) {
        if (req.file?.path) await fs.unlink(req.file.path).catch(() => {});
        const tooLarge = error instanceof multer.MulterError && error.code === "LIMIT_FILE_SIZE";
        console.error("[browser-upload-multipart]", { code: error.code, message: error.message });
        return res.status(tooLarge ? 413 : 400).json({ error: tooLarge ? "حجم فایل بیشتر از سقف قابل ارسال به تلگرام است." : "دریافت فایل ناموفق بود. از ربات لینک آپلود تازه بگیرید." });
      }
      if (!req.file) return res.status(400).json({ error: "فایلی انتخاب نشده است." });

      try {
        const originalName = safeFileName(req.file.originalname);
        const registered = await registerFile({
          ownerTelegramId,
          originalName,
          mimeType: req.file.mimetype || "application/octet-stream",
          sizeBytes: req.file.size,
          diskPath: req.file.path,
          password: null
        });
        const botInfo = await bot.api.getMe();
        const deepLink = `https://t.me/${botInfo.username}?start=d_${registered.code}`;
        try {
          await bot.api.sendMessage(ownerTelegramId,
            `✅ آپلود مرورگری با موفقیت ثبت شد.\n📄 فایل: ${originalName}\n📦 حجم: ${req.file.size} بایت\n🔢 کد دریافت: ${registered.code}\n🔗 لینک دریافت: ${deepLink}`);
        } catch (notifyError) {
          console.error("[browser-upload-notify]", notifyError.message);
        }
        res.set("Cache-Control", "no-store");
        return res.status(201).json({ ok: true, code: registered.code, deepLink, fileName: originalName });
      } catch (registerError) {
        await fs.unlink(req.file.path).catch(() => {});
        console.error("[browser-upload-register]", registerError);
        return res.status(500).json({ error: "ثبت فایل ناموفق بود. لطفاً از ربات با پشتیبانی تماس بگیرید." });
      }
    });
  });

  app.all("*", (_req, res) => res.status(404).json({ error: "مسیر موردنظر پیدا نشد." }));
  return app;
}
