"use strict";

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const express = require("express");
const sharp = require("sharp");
const { createProductionSession } = require("../src/social/production-session");
const { createAssistantRouter } = require("../src/company-assistant/router");
const { createAssistantService } = require("../src/company-assistant/service");
const { createAssistantResultResolver } = require("../src/company-assistant/results");
const { admissionOrderId } = require("../src/company-edit-calendar/admission-contract");
const orders = require("../src/orders/order.storage");

test("authenticated internal chat lists only its visible finished downloadable images and serves a private thumbnail", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ia4tube-chat-results-"));
  const chatDir = path.join(root, "assistant"), ordersDir = path.join(root, "pedidos");
  const owner = "synthetic-owner", other = "synthetic-other";
  const clients = { [owner]: { ativo: true }, [other]: { ativo: true } };
  const clock = () => Date.parse("2026-12-02T12:00:00Z");
  const session = createProductionSession({ secret: "synthetic-assistant-results-test-key-only-123", readClients: () => clients });
  const master = await sharp({ create: { width: 1152, height: 1440, channels: 3, background: "#103b32" } }).png().toBuffer();
  let observed = 0;
  const service = createAssistantService({
    root: chatDir, readClient: login => clients[login], calendar: { availability: async () => ({ availability: {} }) },
    observeConnection: async () => { observed++; }, profile: { get: () => ({}) }, clock,
    resultResolver: createAssistantResultResolver({ ordersDir,
      canDownload: (client, pedido) => client?.conta_finalizada !== false && pedido.hidden !== true })
  });
  const app = express();
  app.use("/empresa/assistente", createAssistantRouter({ authenticate: session.authenticate, service }));
  const server = app.listen(0, "127.0.0.1");
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(root, { recursive: true, force: true });
  });
  await new Promise((resolve, reject) => { server.once("listening", resolve); server.once("error", reject); });
  const prefix = `http://127.0.0.1:${server.address().port}/empresa/assistente`;
  function get(route, login = owner, version = "125") {
    const headers = {};
    if (login) headers.Authorization = `Bearer ${session.sign(login)}`;
    if (version) headers["X-IA4tube-Android-Version"] = version;
    return fetch(prefix + route, { headers });
  }
  const messages = Array.from({ length: 45 }, (_, n) => ({ id: `m${n}`, role: "assistant", text: `Mensagem ${n}`, photoIds: [] }));
  const state = { schema: 1, revision: 1, campaigns: [], messages, photos: [], attempts: {}, counters: {} };
  const statePath = login => path.join(chatDir,
    crypto.createHash("sha256").update("assistant-v1\0" + login).digest("hex"), "state.json");
  function writeState(login, value) {
    const file = statePath(login);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(value));
  }
  function makeOrder({ orderStatus = "pronto", afterMessageId = "m44", kind = "image", legacy = false,
    campaignStatus = "sent", payment = false, hidden = false, createdAt = clock(), group = null } = {}) {
    const requestId = crypto.randomUUID();
    const ticket = requestId + "." + crypto.randomBytes(32).toString("base64url");
    const pedidoId = "edit_" + requestId.replaceAll("-", ""), planningId = "pm_" + pedidoId;
    const orderId = admissionOrderId(ticket);
    const item = { id: crypto.randomUUID(), requestId, ticket, kind, state: "sent",
      ...(legacy ? {} : { receipt: { orderId, planningId, pedidoId } }) };
    const campaign = group || { id: crypto.randomUUID(), createdAt, afterMessageId, status: campaignStatus, items: [] };
    campaign.items.push(item);
    if (!group) state.campaigns.push(campaign);
    const base = path.join(ordersDir, owner, "2026-12", pedidoId);
    fs.mkdirSync(base, { recursive: true });
    const mime = kind === "video" ? "video/mp4" : "image/png";
    const payload = { id: pedidoId, whatsapp: owner, status: orderStatus, planejamento_id: planningId,
      origem: "planejamento_mensal", edit_calendar: { kind: "edit_calendar_v1", contextId: requestId, editOrderId: orderId, mediaKind: kind },
      resultado_mime: mime, pagamento_pendente: payment, hidden };
    orders.writeOrder(base, payload);
    orders.writeStatus(base, orderStatus);
    const asset = path.join(base, "resultado_final.png");
    if (orderStatus === "pronto") fs.writeFileSync(asset, master);
    return { pedidoId, campaign, base, payload, asset };
  }

  const first = makeOrder(), legacy = makeOrder({ afterMessageId: "", legacy: true });
  const hiddenHistory = makeOrder({ afterMessageId: "m0" });
  const pending = makeOrder({ orderStatus: "processando", createdAt: clock() - 23456 });
  const pendingInGroup = makeOrder({ orderStatus: "processando", group: pending.campaign });
  const readyInGroup = makeOrder({ group: pending.campaign });
  makeOrder({ orderStatus: "erro", group: pending.campaign });
  makeOrder({ orderStatus: "processando", kind: "video", group: pending.campaign });
  const otherPending = makeOrder({ orderStatus: "processando", createdAt: clock() + 1000 });
  const terminal = makeOrder({ orderStatus: "erro" });
  const expired = makeOrder({ orderStatus: "processando", createdAt: clock() - 25 * 3600000 });
  const attention = makeOrder({ orderStatus: "processando", campaignStatus: "needs_attention" });
  const billing = makeOrder({ payment: true });
  const hidden = makeOrder({ hidden: true });
  const video = makeOrder({ kind: "video" });
  writeState(owner, state);
  const stateBefore = fs.readFileSync(statePath(owner));
  const orderBefore = fs.readFileSync(orders.getOrderJsonPath(first.base));
  assert.equal((await get("/resultados", null)).status, 401);
  for (const version of ["124", "132", "0125", "0126", "0128", "0129", "0130", "0131", ""]) {
    const unavailable = await get("/resultados", owner, version);
    assert.equal(unavailable.status, 404);
    assert.equal((await unavailable.json()).code, "assistant_results_unavailable");
  }
  const response = await get("/resultados");
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "private, no-store");
  const body = await response.json();
  assert.deepEqual(Object.keys(body), ["ok", "images", "waiting"]);
  assert.equal(body.ok, true);
  assert.equal(body.waiting, true);
  assert.deepEqual(body.images.map(row => [row.campaignId, row.pedidoId]),
    [first, legacy, readyInGroup].map(row => [row.campaign.id, row.pedidoId]));
  assert(body.images.every(row => /^\d+:\d+(?:\.\d+)?$/.test(row.version)));
  const updatedResponse = await get("/resultados", owner, "126");
  assert.equal(updatedResponse.status, 200);
  assert.deepEqual(await updatedResponse.json(), { ...body, processing: [
    { campaignId: pending.campaign.id, elapsedMs: 23456, imageCount: 4 },
    { campaignId: otherPending.campaign.id, elapsedMs: 0, imageCount: 1 }
  ] });

  const thumb = row => `/resultados/${row.pedidoId}/miniatura`;
  for (const row of [hiddenHistory, pending, terminal, expired, attention, billing, hidden, video])
    assert.equal((await get(thumb(row))).status, 404);
  assert.equal((await get(thumb(first), other)).status, 404);
  writeState(other, { ...state, campaigns: [first.campaign] });
  assert.deepEqual((await (await get("/resultados", other)).json()).images, []);
  assert.equal((await get(thumb(first), other)).status, 404);
  assert.equal((await get(thumb(first), owner, "124")).status, 404);
  assert.equal((await get(thumb(first), owner, "127")).status, 200);
  assert.equal((await get(thumb(first), owner, "128")).status, 200);
  assert.equal((await get(thumb(first), owner, "129")).status, 200);
  assert.equal((await get(thumb(first), owner, "130")).status, 200);
  assert.equal((await get(thumb(first), owner, "131")).status, 200);
  assert.equal((await get(thumb(first), owner, "132")).status, 404);
  assert.equal((await get(thumb(first), owner, "126")).status, 200);
  const jpeg = await get(thumb(first));
  assert.equal(jpeg.status, 200);
  assert.equal(jpeg.headers.get("content-type"), "image/jpeg");
  assert.equal(jpeg.headers.get("x-content-type-options"), "nosniff");
  assert.equal(jpeg.headers.get("cache-control"), "private, no-store");
  const info = await sharp(Buffer.from(await jpeg.arrayBuffer())).metadata();
  assert.deepEqual([info.format, info.width, info.height], ["jpeg", 420, 525]);
  assert.deepEqual(fs.readFileSync(statePath(owner)), stateBefore);
  assert.deepEqual(fs.readFileSync(orders.getOrderJsonPath(first.base)), orderBefore);
  assert.equal(observed, 0);

  for (const row of [pending, pendingInGroup, otherPending]) orders.writeStatus(row.base, "erro");
  assert.equal((await (await get("/resultados")).json()).waiting, false);
  assert.deepEqual(await (await get("/resultados", owner, "126")).json(), { ...body, waiting: false, processing: [] });
  const oldSnapshot = await (await get("/", owner, "119")).json();
  assert.equal(oldSnapshot.campaigns.some(c => c.id === first.campaign.id), true);
  assert.equal(oldSnapshot.campaigns.some(c => c.id === hiddenHistory.campaign.id), false);
  assert.equal(Object.hasOwn(oldSnapshot.campaigns[0], "images"), false);

  const outsideOrder = path.join(root, "outside-order");
  fs.renameSync(legacy.base, outsideOrder);
  fs.symlinkSync(outsideOrder, legacy.base, process.platform === "win32" ? "junction" : "dir");
  assert.equal((await get(thumb(legacy))).status, 404);
  assert.equal((await (await get("/resultados")).json()).images.some(row => row.pedidoId === legacy.pedidoId), false);

  const copied = path.join(root, "outside.png");
  fs.renameSync(first.asset, copied);
  try { fs.symlinkSync(copied, first.asset, "file"); }
  catch (error) {
    if (process.platform !== "win32" || error.code !== "EPERM") throw error;
    t.diagnostic("Symbolic-link creation requires Windows Developer Mode or elevation.");
    return;
  }
  assert.equal((await get(thumb(first))).status, 404);
  assert.equal((await (await get("/resultados")).json()).images.some(row => row.pedidoId === first.pedidoId), false);
});
