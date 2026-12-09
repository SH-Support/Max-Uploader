import express from "express";
import { getDownloadRecord } from "./services.js";

export function createDownloadServer() {
  const app = express();
  app.disable("x-powered-by");
  app.use(express.urlencoded({ extended: false, limit: "8kb" }));

  app.get("/health", (_req, res) => res.status(200).send("ok"));

  app.get("/d/:code", (req, res) => {
    if (!/^\\d{8}$/.test(req.params.code)) return res.status(404).send("لینک معتبر نیست.");
    res.type("html").send(`<!doctype html>
<html lang="fa" dir="rtl"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>دریافت فایل</title>
<body style="font-family: sans-serif;max-width:440px;margin:12vh auto;padding:24px">
<h2>🔐 دریافت فایل</h2><p>برای دریافت فایل، رمز اختصاصی را وارد کنید.</p>
<form method="post" action="/d/${req.params.code}">
<input name="password" type="password" required autocomplete="current-password" placeholder="رمز فایل" style="box-sizing:border-box;width:100%;padding:12px;margin:12px 0">
<button style="padding:12px 22px">بررسی و دانلود</button></form></body></html>`);
  });

  app.post("/d/:code", async (req, res, next) => {
    try {
      if (!/^\\d{8}$/.test(req.params.code)) return res.status(404).send("لینک معتبر نیست.");
      const record = await getDownloadRecord(req.params.code, req.body.password ?? "");
      if (!record) return res.status(403).send("رمز اشتباه است یا لینک منقضی/غیرفعال شده است.");
      if (record.disk_path) return res.download(record.disk_path, record.original_name);
      if (record.telegram_file_id) {
        return res.status(501).send("این فایل فعلاً فقط در تلگرام ذخیره شده است؛ مسیر دریافت مستقیم در مرحله بعد فعال می‌شود.");
      }
      return res.status(404).send("فایل در دسترس نیست.");
    } catch (error) { next(error); }
  });

  app.use((error, _req, res, _next) => {
    console.error("[download-server]", error);
    res.status(500).send("خطای داخلی سرور");
  });
  return app;
}
