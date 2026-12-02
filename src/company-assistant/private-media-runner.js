"use strict";

const fs = require("node:fs");
const os = require("node:os");
const express = require("express");
const multer = require("multer");

function createPrivateMediaRunner({ authenticate, isAdmin, media }) {
  const router = express.Router();
  const upload = multer({ dest: os.tmpdir(), limits: { fileSize: 64 * 1024 * 1024,
    files: 1, fields: 1, parts: 3, fieldSize: 128 } }).single("video");
  router.use(authenticate, (req, res, next) => {
    res.set("Cache-Control", "private, no-store");
    if (!isAdmin(req)) return res.status(403).json({ ok: false });
    if (!media.canProduce("video")) return res.status(404).json({ ok: false });
    next();
  });
  const call = (fn, send = (res, value) => res.json({ ok: true, ...value })) => async (req, res) => {
    try { send(res, await fn(req)); }
    catch (error) {
      const status = [400, 403, 404, 409, 413, 422, 503].includes(error.statusCode) ? error.statusCode : 503;
      res.status(status).json({ ok: false, code: /^assistant_[a-z_]+$/.test(error.code || "") ? error.code : "assistant_private_video_unavailable" });
    }
  };
  const claimed = req => ({ requestId: req.params.requestId, claimId: req.get("X-IA4tube-Claim") });
  router.get("/next", call(() => ({ next: media.pendingVideo() })));
  router.post("/:requestId/claim", call(req => ({ job: media.claimVideo({ requestId: req.params.requestId, claimId: req.body?.claimId }) })));
  router.get("/:requestId/input/:name", call(req => media.videoInput({ ...claimed(req), name: req.params.name }), (res, input) => {
    res.set({ "X-IA4tube-Sha256": input.sha256, "X-Content-Type-Options": "nosniff" }).type("png")
      .sendFile(input.file, { cacheControl: false, dotfiles: "deny" }, error => {
        if (error) { if (res.headersSent) res.destroy(); else res.status(404).end(); }
      });
  }));
  router.post("/:requestId/complete", (req, res, next) => upload(req, res, error => {
    if (error) return res.status(error.code === "LIMIT_FILE_SIZE" ? 413 : 400).json({ ok: false });
    next();
  }), call(async req => {
    if (!req.file) throw Object.assign(new Error("Missing video"), { statusCode: 400 });
    try { return await media.completeVideo({ ...claimed(req), file: req.file.path, sha256: req.body?.sha256 }); }
    finally { fs.rmSync(req.file.path, { force: true }); }
  }));
  router.post("/:requestId/attention", call(req => media.markVideoAttention(claimed(req))));
  return router;
}

module.exports = { createPrivateMediaRunner };
