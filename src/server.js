import express from "express";

export function createDownloadServer() {
  const app = express();
  app.disable("x-powered-by");
  app.get("/health", (_req, res) => res.status(200).json({ ok: true, service: "max-uploader", mode: "telegram-only" }));
  app.all("*", (_req, res) => res.status(404).json({ error: "این سرویس فقط از طریق ربات تلگرام قابل استفاده است." }));
  return app;
}
