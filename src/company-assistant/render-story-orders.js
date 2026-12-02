"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const billing = require("../billing/billing.service");
const planning = require("../company-monthly-planning/planning.service");
const { admissionOrderId, canonicalJson, hash, UUID } = require("../company-edit-calendar/admission-contract");
const { buildWelcomeArtPrompt } = require("./welcome-art-prompt");
const { createRenderStoryImage } = require("./render-story-image");

const INTERNAL_VERSIONS = new Set(["121", "122", "123", "124", "125", "126", "127", "128", "129", "130", "131"]);
const TEST_ACCOUNT = "6c011b41a3266eee2344ac3e509e4eb7bbcda70f6106e14f3c178f2ef5956410";
const QUEUED = "render_story_queued";

const testAccount = owner => typeof owner === "string" && hash("ia4tube-render-story-v1:" + owner) === TEST_ACCOUNT;
const storyImage = item => item?.kind === "image" && item?.destination === "story";

function unavailable() {
  return Object.assign(new Error("Cloud Story order preserved"), { code: "assistant_render_story_preserved" });
}

function createRenderStoryOrders({ root, apiKey, ordersDir, calendar, readClient, modelId,
  clock = Date.now, createImage = createRenderStoryImage }) {
  const image = createImage({ root, apiKey });

  function paidCapacity(owner) {
    // Use the same paid-plan predicate that ordinary admission uses to decide
    // whether it needs to consider a free image. Leave a margin before expiry.
    const client = readClient(owner);
    const through = new Date(clock() + 5 * 60 * 1000);
    if (client?.ativo !== true || !billing.hasAvailablePlanArt(client, through)) return 0;
    return billing.getMediaQuotaStatus(client, through).monthly.image.remaining;
  }

  function selects(owner, androidVersion, items) {
    return Boolean(apiKey && testAccount(owner) && INTERNAL_VERSIONS.has(androidVersion) &&
      items.length && items.every(storyImage) && paidCapacity(owner) >= items.length);
  }

  function verifyAdmission(result, expected, ids) {
    const value = result?.admission;
    if (result?.ok !== true || value?.schemaVersion !== 1 || !UUID.test(value.admissionId || "") ||
        !["reserved", "bound"].includes(value.state) || value.editOrderId !== expected.editOrderId ||
        value.requestHash !== expected.requestHash || value.contextHash !== hash(expected.ticket) ||
        value.mediaKind !== "image" || value.quantity !== 1 || value.imageBenefit ||
        value.planningId !== ids.planningId || value.pedidoId !== ids.pedidoId) throw unavailable();
    return value;
  }

  async function submit({ owner, row, clientRequest, photos, logo }) {
    if (!testAccount(owner) || !storyImage(row) || !UUID.test(row.requestId) || !apiKey) throw unavailable();
    const prompt = buildWelcomeArtPrompt({ clientRequest, item: row, photoCount: photos.length });
    const sourceDigest = hash(canonicalJson({ logo: hash(logo), photos: photos.map(hash) }));
    const requestHash = hash(canonicalJson({ sourceDigest, prompt, requestId: row.requestId,
      title: row.title, caption: row.caption, date: row.date, time: row.time, recipe: "render_story_sunburst_low_v1" }));
    const orderId = admissionOrderId(row.ticket);
    const id = row.requestId.replaceAll("-", "");
    const ids = { planningId: "pm_edit_" + id, pedidoId: "edit_" + id };
    const orderInput = { ticket: row.ticket, editOrderId: orderId, title: row.title, caption: row.caption,
      durationSeconds: null, mediaKind: "image" };
    const admission = { schemaVersion: 1, ...orderInput, requestHash, quantity: 1,
      selection: { modelId, modelVersion: 1, sourceDigest } };
    let prior = null;
    try {
      prior = calendar.admissionStatus(orderId, { requestHash, contextHash: hash(row.ticket), mediaKind: "image" });
    } catch (error) {
      if (error?.statusCode !== 404) throw error;
    }
    if (prior) verifyAdmission(prior, admission, ids);
    else {
      if (!(paidCapacity(owner) >= 1)) throw unavailable();
      verifyAdmission(await calendar.admit(admission), admission, ids);
    }
    const reservation = readClient(owner)?.planejamento_mensal_reservas?.[ids.planningId];
    if (!reservation || Number(reservation.quantidade_reservada) !== 1 ||
        Number(reservation.artes_gratis_consumidas || 0) !== 0) throw unavailable();

    const master = await image.produce({ requestId: row.requestId, prompt, photos, logo });
    const inputHash = hash("render-story-v1\n" + requestHash);
    const bound = await calendar.bind({ ...orderInput, inputHash });
    if (bound?.ok !== true || bound.editOrderId !== orderId ||
        bound.planningId !== ids.planningId || bound.pedidoId !== ids.pedidoId) throw unavailable();
    const found = planning.findPlanningArtOrder({ pedidosDir: ordersDir, pedidoId: ids.pedidoId });
    if (!found || found.pedido.whatsapp !== owner || found.pedido.edit_calendar?.inputHash !== inputHash) throw unavailable();

    // Preserve the producer's immutable copy. The existing delivery writer
    // consumes its input and accepts an exact replay after a lost receipt.
    const delivery = path.join(path.dirname(master), `delivery-${randomUUID()}.png`);
    try {
      fs.copyFileSync(master, delivery, fs.constants.COPYFILE_EXCL);
      const result = planning.savePlanningArtResult({
        pedidosDir: ordersDir, pedidoId: ids.pedidoId, resultadoPath: delivery,
        resultadoMime: "image/png", descricaoInstagram: row.caption,
        apiInfo: { producer: "render_story_internal", model: "gpt-image-2.5-sunburst", quality: "low" },
      });
      if (result.pedido_id !== ids.pedidoId || result.planejamento_id !== ids.planningId ||
          result.status !== "pronto") throw unavailable();
    } finally {
      if (fs.existsSync(delivery)) fs.unlinkSync(delivery);
    }
    return { orderId, ...ids };
  }
  return Object.freeze({ selects, submit });
}

module.exports = { createRenderStoryOrders, QUEUED };
