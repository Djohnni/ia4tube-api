"use strict";
const express = require("express"), multer = require("multer");
function createAssistantRouter({ authenticate, service }) {
  const router = express.Router();
  router.use(authenticate, (_req, res, next) => { res.set("Cache-Control", "private, no-store"); next(); });
  const call = (fn, send = (res, value) => res.json(value)) => async (req, res) => { try { send(res, await fn(req)); } catch (e) {
    const status = [400,401,402,403,404,409,413,422,429,503].includes(e.statusCode) ? e.statusCode : 503;
    res.status(status).json({ ok: false, code: /^assistant_[a-z_]+$/.test(e.code || "") ? e.code : "assistant_unavailable" });
  } };
  router.get("/", call(req => service.state(req.user, { androidVersion: req.get("X-IA4tube-Android-Version") })));
  router.get("/resultados", call(req => service.resultImages(req.user, req.get("X-IA4tube-Android-Version"))));
  router.get("/resultados/:pedidoId/miniatura", call(req => service.resultThumbnail(req.user,
    req.get("X-IA4tube-Android-Version"), req.params.pedidoId),
    (res, image) => res.set("X-Content-Type-Options", "nosniff").type("jpeg").send(image)));
  for (const [route, kind, mime, suffix] of [["imagem", "image", "image/png", "png"], ["video", "video", "video/mp4", "mp4"]]) {
    router.get(`/resultados/:pedidoId/${route}`, call(req => service.resultDownload(req.user,
      req.get("X-IA4tube-Android-Version"), req.params.pedidoId, kind), (res, file) => {
      res.set("X-Content-Type-Options", "nosniff").attachment(`iA4tube-${route}.${suffix}`).type(mime).sendFile(file, {
        cacheControl: false, dotfiles: "deny"
      }, error => { if (error) { if (res.headersSent) res.destroy(); else res.status(404).end(); } });
    }));
  }
  router.post("/messages", call(req => service.message(req.user, req.body, { androidVersion: req.get("X-IA4tube-Android-Version") })));
  router.post("/confirm", call(req => service.confirm(req.user, req.body, {
    androidVersion: req.get("X-IA4tube-Android-Version")
  })));
  router.post("/report", call(req => service.report(req.user, req.body)));
  router.get("/preview", call(req => service.preview(req.user)));
  router.post("/preview", call(req => service.startPreview(req.user, req.body)));
  router.post("/preview/downloaded", call(req => service.previewDownloaded(req.user)));
  router.get("/preview/image", (req, res) => {
    try {
      const image = service.previewImage(req.user);
      res.set("X-Content-Type-Options", "nosniff").attachment("iA4tube-arte-gratis.png");
      image.on("error", () => {
        if (res.headersSent) res.destroy();
        else res.status(404).end();
      });
      res.on("close", () => image.destroy());
      image.pipe(res);
    } catch {
      res.status(404).json({ ok: false, code: "assistant_preview_not_ready" });
    }
  });
  const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5*1024*1024, files:1, fields:2, parts:3, fieldSize:200 } }).single("image");
  router.post("/photos", (req,res,next) => upload(req,res,e => e ? res.status(400).json({ok:false,code:"assistant_photo_invalid"}) : next()),
    call(async req => { try { return await service.upload(req.user, req.body.id, req.file?.buffer, req.file?.originalname); } finally { if(req.file)req.file.buffer=undefined; } }));
  router.get("/photos/:id", async (req,res) => { try { res.set("X-Content-Type-Options","nosniff").type("png").send(service.photo(req.user,req.params.id)); }
    catch { res.status(404).json({ok:false,code:"assistant_photo_not_found"}); } });
  return router;
}
module.exports = { createAssistantRouter };
