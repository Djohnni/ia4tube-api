"use strict";

const fs = require("node:fs");
const path = require("node:path");
const sharp = require("sharp");
const orders = require("../orders/order.storage");
const { admissionOrderId, UUID } = require("../company-edit-calendar/admission-contract");

const ORDER_ID = /^edit_[a-f0-9]{32}$/;
const OWNER_DIR = /^[a-z0-9_+-]{1,128}$/i;
const MONTH_DIR = /^\d{4}-(?:0[1-9]|1[0-2])$/;
const MAX_IMAGE_BYTES = 32 * 1024 * 1024;
const WAITING_AGE_MS = 24 * 60 * 60 * 1000;
const TERMINAL = new Set(["erro", "cancelado", "excluido", "falhou", "needs_attention"]);
const MISSING = Object.freeze({ status: "missing" });
const UNAVAILABLE = Object.freeze({ status: "unavailable" });

function fail() {
  throw Object.assign(new Error("Assistant result unavailable"), { code: "assistant_result_unavailable", statusCode: 404 });
}

function identify(item) {
  if (item.kind !== "image" || !UUID.test(item.requestId || "")) return null;
  const contextId = item.requestId.toLowerCase();
  const id = contextId.replaceAll("-", "");
  const pedidoId = "edit_" + id, planningId = "pm_edit_" + id;
  const { ticket, receipt } = item;
  let editOrderId = receipt?.orderId;
  if (ticket !== undefined) {
    if (typeof ticket !== "string" || ticket.split(".")[0] !== contextId) return null;
    try { editOrderId = admissionOrderId(ticket); } catch { return null; }
  }
  if (!UUID.test(editOrderId || "") || (receipt && (receipt.orderId !== editOrderId ||
      receipt.planningId !== planningId || receipt.pedidoId !== pedidoId))) return null;
  return { contextId, editOrderId, pedidoId, planningId };
}

function lstat(file) {
  return fs.lstatSync(file, { throwIfNoEntry: false });
}

// The ordinary order lookup walks owner/month/order. Inspect every directory
// before descending here because this endpoint accepts remote media requests.
function scopedOrderBase(ownerDir, pedidoId) {
  for (const entry of fs.readdirSync(ownerDir, { withFileTypes: true })) {
    if (!MONTH_DIR.test(entry.name) || !entry.isDirectory()) continue;
    const base = path.join(ownerDir, entry.name, pedidoId);
    const stat = lstat(base);
    if (stat) return stat.isDirectory() ? base : null;
  }
  return null;
}

function createAssistantResultResolver({ ordersDir, canDownload }) {
  const orderRoot = path.resolve(ordersDir);
  return (owner, client, identity) => {
    if (!OWNER_DIR.test(owner) || !ORDER_ID.test(identity.pedidoId)) return UNAVAILABLE;
    try {
      const ownerDir = path.join(orderRoot, owner);
      if (!lstat(orderRoot)?.isDirectory() || !lstat(ownerDir)?.isDirectory()) return MISSING;
      const base = scopedOrderBase(ownerDir, identity.pedidoId);
      if (!base) return MISSING;

      // Check the path components before reading any order or media content.
      const orderFile = lstat(orders.getOrderJsonPath(base));
      const statusFile = lstat(orders.getStatusPath(base));
      if (!orderFile?.isFile() || orderFile.size > 1024 * 1024 ||
          (statusFile && (!statusFile.isFile() || statusFile.size > 1024))) return UNAVAILABLE;
      const pedido = orders.readOrder(base);
      const marker = pedido?.edit_calendar;
      const planningId = pedido?.planejamento_id || pedido?.planejamento_mensal?.planejamento_id;
      if (!pedido || pedido.id !== identity.pedidoId || pedido.whatsapp !== owner ||
          planningId !== identity.planningId || marker?.kind !== "edit_calendar_v1" ||
          marker.contextId !== identity.contextId || marker.editOrderId !== identity.editOrderId ||
          (marker.mediaKind && marker.mediaKind !== "image") || pedido.resultado_mime === "video/mp4" ||
          pedido.pagamento_pendente === true || pedido.pode_baixar === false || !canDownload(client, pedido)) return UNAVAILABLE;
      const status = orders.readStatus(base, pedido.status || "novo");
      if (TERMINAL.has(status)) return UNAVAILABLE;
      if (status !== "pronto") return { status: "waiting" };
      const file = path.join(base, "resultado_final.png");
      const stat = lstat(file);
      if (pedido.resultado_mime !== "image/png" || !stat?.isFile() || stat.size < 1 || stat.size > MAX_IMAGE_BYTES)
        return UNAVAILABLE;
      return { status: "ready", file, version: `${stat.size}:${stat.mtimeMs}` };
    } catch { return UNAVAILABLE; }
  };
}

function createAssistantResults({ resolveImage, clock }) {
  function resolved(owner, client, item) {
    const identity = identify(item);
    const result = identity ? resolveImage(owner, client, identity) : item.ticket || item.receipt ? UNAVAILABLE : MISSING;
    return { identity, result };
  }

  function list(owner, client, campaigns, { includeProcessing = false } = {}) {
    const images = [];
    const processing = [];
    const now = clock();
    for (const campaign of campaigns) {
      const recent = Number.isFinite(campaign.createdAt) && campaign.createdAt >= now - WAITING_AGE_MS;
      const imageItems = campaign.items.filter(item => item.kind === "image");
      let campaignWaiting = false;
      for (const item of imageItems) {
        const { identity, result } = resolved(owner, client, item);
        if (result.status === "ready") images.push({ campaignId: campaign.id, pedidoId: identity.pedidoId, version: result.version });
        else if (recent && campaign.status !== "needs_attention" && ["missing", "waiting"].includes(result.status)) campaignWaiting = true;
      }
      if (campaignWaiting) processing.push({ campaignId: campaign.id,
        elapsedMs: Math.max(0, now - campaign.createdAt), imageCount: imageItems.length });
    }
    return { ok: true, images, waiting: processing.length > 0, ...(includeProcessing ? { processing } : {}) };
  }

  async function thumbnail(owner, client, campaigns, pedidoId) {
    if (!ORDER_ID.test(pedidoId || "")) fail();
    const item = campaigns.flatMap(campaign => campaign.items).find(value => identify(value)?.pedidoId === pedidoId);
    if (!item) fail();
    const { result } = resolved(owner, client, item);
    if (result.status !== "ready") fail();
    try {
      const handle = await fs.promises.open(result.file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
      try {
        const stat = await handle.stat();
        if (!stat.isFile() || stat.size < 1 || stat.size > MAX_IMAGE_BYTES) fail();
        const bytes = Buffer.allocUnsafe(stat.size);
        for (let offset = 0; offset < bytes.length;) {
          const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
          if (!bytesRead) fail();
          offset += bytesRead;
        }
        if ((await handle.stat()).size !== stat.size) fail();
        const image = sharp(bytes, { limitInputPixels: 12_000_000, failOn: "error" });
        const metadata = await image.metadata();
        if (metadata.format !== "png" || (metadata.pages ?? 1) !== 1) fail();
        return await image.resize(420, 600, { fit: "inside", withoutEnlargement: true })
          .flatten({ background: "#ffffff" }).jpeg({ quality: 82 }).toBuffer();
      } finally { await handle.close(); }
    } catch { fail(); }
  }

  return Object.freeze({ list, thumbnail });
}

module.exports = { createAssistantResultResolver, createAssistantResults };
