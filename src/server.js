import express from "express";
import multer from "multer";
import rateLimit from "express-rate-limit";
import path from "node:path";
import fs from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { getDownloadRecord, consumeUploadSession, registerFile, getPublicBaseUrl, isUploadSessionValid } from "./services.js";
import { generateFilePassword } from "./security.js";

const STORAGE_DIR = path.resolve(process.env.STORAGE_DIR || "/app/storage");
const MAX_FILE_SIZE = 5 * 1024 ** 3;

const upload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => {
      fs.mkdir(path.join(STORAGE_DIR, "uploads"), { recursive: true })
        .then(() => cb(null, path.join(STORAGE_DIR, "uploads")))
        .catch(cb);
    },
    filename: (_req, _file, cb) => cb(null, `${randomUUID()}.upload`)
  }),
  limits: { fileSize: MAX_FILE_SIZE, files: 1, fields: 2 }
});

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]);
}

export function createDownloadServer() {
  const app = express();
  app.disable("x-powered-by");
  app.set("trust proxy", 1);
  app.use(express.urlencoded({ extended: false, limit: "8kb" }));

  const passwordLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 30, standardHeaders: true, legacyHeaders: false });
  const uploadLimiter = rateLimit({ windowMs: 60 * 60 * 1000, limit: 8, standardHeaders: true, legacyHeaders: false });

  app.get("/health", (_req, res) => res.status(200).json({ ok: true, service: "max-uploader" }));

  app.get("/upload/:token", async (req, res, next) => {
    try {
      if (!(await isUploadSessionValid(req.params.token))) return res.status(410).send("لینک آپلود منقضی یا استفاده شده است.");
    } catch (error) { return next(error); }
    res.type("html").send(`<!doctype html><html lang="fa" dir="rtl"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>آپلود فایل</title>
    <body style="font-family:Tahoma,sans-serif;max-width:520px;margin:10vh auto;padding:24px;background:#101827;color:#f8fafc">
    <h2>📤 آپلود فایل تا ۵ گیگابایت</h2><p>این لینک یک‌بارمصرف است و تا ۳۰ دقیقه اعتبار دارد.</p>
    <form id="uploadForm" method="post" enctype="multipart/form-data" action="/upload/${encodeURIComponent(req.params.token)}">
    <input type="file" name="file" required style="display:block;margin:24px 0">
    <button id="submitButton" style="padding:12px 24px">شروع آپلود</button></form>
    <p id="status"></p><progress id="progress" value="0" max="100" style="width:100%;display:none"></progress>
    <script>
    const form=document.getElementById("uploadForm");
    const button=document.getElementById("submitButton");
    const progress=document.getElementById("progress");
    const status=document.getElementById("status");
    form.addEventListener("submit",event=>{
      event.preventDefault();
      if(!form.file.files.length)return;
      button.disabled=true;progress.style.display="block";status.textContent="در حال ارسال فایل...";
      const xhr=new XMLHttpRequest();xhr.open("POST",form.action);
      xhr.upload.onprogress=e=>{if(e.lengthComputable){progress.value=Math.round(e.loaded/e.total*100);status.textContent="در حال آپلود: "+progress.value+"%";}};
      xhr.onload=()=>{document.open();document.write(xhr.responseText);document.close();};
      xhr.onerror=()=>{button.disabled=false;status.textContent="ارتباط قطع شد. برای تلاش دوباره یک لینک آپلود جدید از ربات بگیرید.";};
      xhr.send(new FormData(form));
    });
    </script></body></html>`);
  });

  app.post("/upload/:token", uploadLimiter, async (req, res, next) => {
    let ownerTelegramId;
    try {
      ownerTelegramId = await consumeUploadSession(req.params.token);
    } catch (error) { return next(error); }
    if (!ownerTelegramId) return res.status(410).send("لینک آپلود منقضی یا قبلاً استفاده شده است.");

    upload.single("file")(req, res, async (error) => {
      if (error) return next(error);
      if (!req.file) return res.status(400).send("فایلی انتخاب نشده است.");
      try {
        const password = generateFilePassword();
        const saved = await registerFile({
          ownerTelegramId,
          originalName: req.file.originalname,
          mimeType: req.file.mimetype,
          sizeBytes: req.file.size,
          diskPath: req.file.path,
          password
        });
        const base = await getPublicBaseUrl();
        const downloadLink = base ? `${base}/d/${saved.code}` : "دامنه عمومی تنظیم نشده است";
        res.type("html").send(`<!doctype html><html lang="fa" dir="rtl"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
        <body style="font-family:Tahoma,sans-serif;max-width:520px;margin:10vh auto;padding:24px"><h2>✅ آپلود کامل شد</h2>
        <p>کد: <b>${saved.code}</b></p><p>رمز: <b>${password ? escapeHtml(password) : "بدون رمز"}</b></p><p>لینک: <a href="${escapeHtml(downloadLink)}">${escapeHtml(downloadLink)}</a></p><p>این اطلاعات را ذخیره کنید؛ رمز دوباره نمایش داده نمی‌شود.</p></body></html>`);
      } catch (caught) {
        await fs.unlink(req.file.path).catch(() => {});
        next(caught);
      }
    });
  });

  app.get("/d/:code", (req, res) => {
    if (!/^\d{8}$/.test(req.params.code)) return res.status(404).send("لینک معتبر نیست.");
    res.type("html").send(`<!doctype html><html lang="fa" dir="rtl"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
    <title>دریافت فایل</title><body style="font-family:Tahoma,sans-serif;max-width:440px;margin:12vh auto;padding:24px">
    <h2>🔐 دریافت فایل</h2><p>رمز اختصاصی فایل را وارد کنید.</p>
    <form method="post" action="/d/${req.params.code}"><input name="password" type="password" autocomplete="current-password" placeholder="رمز فایل" style="box-sizing:border-box;width:100%;padding:12px;margin:12px 0">
    <button style="padding:12px 22px">بررسی و دانلود</button></form></body></html>`);
  });

  app.post("/d/:code", passwordLimiter, async (req, res, next) => {
    try {
      if (!/^\d{8}$/.test(req.params.code)) return res.status(404).send("لینک معتبر نیست.");
      const record = await getDownloadRecord(req.params.code, req.body.password ?? "");
      if (!record) return res.status(403).send("رمز اشتباه است یا لینک منقضی، حذف یا غیرفعال شده است.");
      const resolved = path.resolve(record.disk_path);
      if (!resolved.startsWith(STORAGE_DIR + path.sep)) return res.status(500).send("مسیر ذخیره‌سازی نامعتبر است.");
      await fs.access(resolved);
      return res.download(resolved, record.original_name);
    } catch (error) {
      if (error.code === "ENOENT") return res.status(404).send("فایل روی فضای ذخیره‌سازی پیدا نشد.");
      next(error);
    }
  });

  app.use((error, _req, res, _next) => {
    console.error("[http]", error);
    if (error instanceof multer.MulterError && error.code === "LIMIT_FILE_SIZE") {
      return res.status(413).send("حجم فایل از سقف ۵ گیگابایت بیشتر است.");
    }
    res.status(500).send("خطای داخلی سرور");
  });
  return app;
}
