"use strict";

const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { once } = require("node:events");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { setTimeout: sleep } = require("node:timers/promises");
const test = require("node:test");
const express = require("express");
const sharp = require("sharp");
const billing = require("../src/billing/billing.service");
const { getPlan } = require("../src/billing/plans");
const { createProductionSession } = require("../src/social/production-session");
const { createAssistantRouter } = require("../src/company-assistant/router");
const { createAssistantService } = require("../src/company-assistant/service");
const { createAssistantPrivateMedia } = require("../src/company-assistant/private-media");
const { createDayImagePromo } = require("../src/company-assistant/day-image-promo");
const { storedGoogleSubject } = require("../src/company-assistant/day-image-google");

const DAY = "2026-12-06";
const BEFORE = "2026-12-06T02:59:59.999Z";
const OPEN = "2026-12-06T03:00:00.000Z";
const AFTER = "2026-12-07T03:00:00.000Z";
const VERSION = "131";
const SUBJECT = "105330120000000000001";
const OTHER_SUBJECT = "105330120000000000002";
const OWNER = "google_" + SUBJECT;
const OTHER = "google_" + OTHER_SUBJECT;
const PHONE_OWNER = "5511999999998";

function png(width, height) {
  return sharp({ create: { width, height, channels: 3, background: "#34527b" } }).png().toBuffer();
}

async function fixture(t) {
  const [photo, logo, generated] = await Promise.all([png(48, 32), png(20, 20), png(1008, 1792)]);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ia4tube-google-day-promo-flow-"));
  let time = Date.parse(BEFORE);
  const clock = () => time;
  const clients = {
    [OWNER]: { ativo: true, login_tipo: "google", google_id: SUBJECT, conta_finalizada: true },
    [OTHER]: { ativo: true, login_tipo: "google", google_id: OTHER_SUBJECT, conta_finalizada: true },
    [PHONE_OWNER]: { ativo: true, login_tipo: "whatsapp", google_id: SUBJECT }
  };
  billing.applyManualPlanPayment(clients[OTHER], getPlan("i4_combo_10i_4v_v1"),
    { paymentId: "synthetic-existing-combo", paidAt: OPEN });
  const originalClients = structuredClone(clients);
  const promo = createDayImagePromo({ root: path.join(root, "promo"), enabled: true, day: DAY, clock });
  const session = createProductionSession({ secret: "synthetic-day-promo-http-secret-123456", readClients: () => clients });
  const providerCalls = [];
  const calendarWrites = [];
  const imageRequests = [];
  const billingWrites = [];
  const noCalendarWrite = operation => (...args) => {
    calendarWrites.push({ operation, args });
    assert.fail("Private promotion must never write to the calendar or receiver");
  };
  const privateMedia = createAssistantPrivateMedia({
    root: path.join(root, "media"), apiKey: "synthetic-image-api-key", clock,
    readClients: () => structuredClone(clients),
    writeClients: value => {
      billingWrites.push(value);
      assert.fail("Private promotion must never debit customer billing");
    },
    hasPromoReservation: (owner, id, day, client) => promo.hasReservation(storedGoogleSubject(owner, client), id, day),
    fetchImpl: async (url, { body }) => {
      imageRequests.push({ url, body });
      return Response.json({ data: [{ b64_json: generated.toString("base64") }] });
    }
  });
  const service = createAssistantService({
    root: path.join(root, "chat"), apiKey: "synthetic-assistant-api-key", clock,
    readClient: owner => clients[owner],
    profile: { get: () => ({ profile: { has_logo: true } }), logo: () => logo },
    calendar: {
      availability: async () => ({ availability: { canImage: false, canVideo: false } }),
      createContext: noCalendarWrite("createContext"),
      generateImageCaption: noCalendarWrite("generateImageCaption")
    },
    observeConnection: async () => null,
    submitFetch: noCalendarWrite("receiver"),
    resultResolver: { list: (_owner, _client, campaigns) => {
      assert.equal(campaigns.flatMap(campaign => campaign.items).length, 0);
      return { images: [], processing: [] };
    } },
    dayImagePromo: promo,
    privateMedia,
    fetchImpl: async (url, { body }) => {
      const request = JSON.parse(body);
      const { selectedPhotos } = JSON.parse(request.input[0].content[0].text);
      providerCalls.push({ url, selectedPhotos });
      const items = selectedPhotos.map(photoId => ({
        photoId, photoIds: [photoId], kind: "image", title: "Uma imagem para baixar",
        caption: "", imageText: null, segment: "auto", visualInstructions: "Fundo azul",
        date: null, time: null, destination: "story"
      }));
      const text = JSON.stringify({ reply: "Preparei sua arte.", photoDescriptions: [], items });
      return Response.json({ status: "completed", usage: { input_tokens: 400, output_tokens: 100 },
        output: [{ content: [{ type: "output_text", text }] }] });
    }
  });
  const app = express();
  app.use(express.json());
  app.use("/empresa/assistente", createAssistantRouter({ authenticate: session.authenticate, service }));
  const server = app.listen(0, "127.0.0.1");
  t.after(async () => {
    service.close();
    await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    fs.rmSync(root, { recursive: true, force: true });
  });
  await once(server, "listening");
  const prefix = `http://127.0.0.1:${server.address().port}/empresa/assistente`;
  const tokens = { verified: session.signGoogle(OWNER, SUBJECT), other: session.signGoogle(OTHER, OTHER_SUBJECT),
    regular: session.sign(OWNER), phone: session.sign(PHONE_OWNER) };
  function request(route, { token = tokens.verified, version = VERSION, json, form } = {}) {
    const headers = { "X-IA4tube-Android-Version": version };
    if (token) headers.Authorization = "Bearer " + token;
    if (json) headers["Content-Type"] = "application/json";
    return fetch(prefix + route, { headers, method: json || form ? "POST" : "GET",
      body: json ? JSON.stringify(json) : form });
  }
  async function json(route, options, status = 200) {
    const response = await request(route, options);
    const data = await response.json();
    assert.equal(response.status, status, JSON.stringify(data));
    return data;
  }
  async function prepare(count, opts = {}, status = 200) {
    const photoIds = [];
    for (let index = 0; index < count; index++) {
      const id = randomUUID(), form = new FormData();
      form.set("id", id);
      form.set("image", new Blob([photo], { type: "image/png" }), "foto.png");
      assert.equal((await json("/photos", { ...opts, form })).photoId, id);
      photoIds.push(id);
    }
    return json("/messages", { ...opts, json: { requestId: randomUUID(),
      message: "Para cada foto, crie artes separadas. Use fundo azul.", photoIds } }, status);
  }
  async function waitForImages(count, opts) {
    for (let attempt = 0; attempt < 100; attempt++) {
      const result = await json("/resultados", opts);
      if (result.images.length === count) return result.images;
      await sleep(25);
    }
    assert.fail("Synthetic campaign did not complete");
  }
  return { json, request, prepare, waitForImages, tokens, promo, clients, originalClients, providerCalls, generated,
    calendarWrites, imageRequests, billingWrites, at: isoDate => { time = Date.parse(isoDate); } };
}

function confirmation(draft) {
  return { draftId: draft.id, version: draft.version, confirmed: true,
    items: draft.items.map(item => ({ id: item.id, kind: "image", destination: "download" })) };
}

test("offer opens only on the Brasília campaign day and requires a verified Google session on an eligible version", async t => {
  const f = await fixture(t);
  const previous = await f.json("/");
  assert.equal(previous.downloadImages, 0);
  assert.deepEqual(previous.messages, []);
  f.at(OPEN);
  const offer = await f.json("/");
  assert.equal(offer.downloadImages, 5);
  assert.equal(offer.downloadVideos, 0);
  assert.match(offer.messages[0].text, /5 imagens grátis para baixar.*23h59/);

  for (const opts of [{ token: f.tokens.regular }, { token: f.tokens.phone }, { version: "119" }]) {
    const state = await f.json("/", opts);
    assert.equal(state.downloadImages || 0, 0);
    assert.deepEqual(state.messages, []);
  }
  assert.equal((await f.request("/", { token: null })).status, 401);
  f.at(AFTER);
  assert.equal((await f.json("/")).downloadImages, 0);
  assert.deepEqual((await f.json("/")).messages, []);
  assert.equal(f.providerCalls.length, 0);
  assert.equal(f.imageRequests.length, 0);
  assert.equal(f.calendarWrites.length, 0);
  assert.deepEqual(f.clients, f.originalClients);
});

test("five promotional Stories keep the original 1008x1792 PNG through chat download without debits or scheduling", async t => {
  const f = await fixture(t);
  f.at(OPEN);
  const first = await f.prepare(4);
  assert.equal(f.imageRequests.length, 0);
  assert.equal(first.draft.items.length, 4);
  assert.match(first.messages.at(-1).text, /5 artes.*Continuar/);
  const firstConfirm = confirmation(first.draft);
  const firstReceipt = await f.json("/confirm", { json: firstConfirm });
  assert.equal(firstReceipt.status, "queued");
  await f.waitForImages(4);
  assert.equal((await f.json("/confirm", { json: firstConfirm })).campaignId, firstReceipt.campaignId);
  assert.equal((await f.json("/")).downloadImages, 1);

  const last = await f.prepare(1);
  const lastConfirm = confirmation(last.draft);
  await f.json("/confirm", { json: lastConfirm });
  const images = await f.waitForImages(5);
  assert.equal((await f.json("/")).downloadImages, 0);
  assert.equal(f.promo.status(SUBJECT).reason, "account_limit");
  assert.equal(f.imageRequests.length, 5);
  for (const { url, body } of f.imageRequests) {
    assert.equal(url, "https://api.openai.com/v1/images/edits");
    assert.equal(body.get("model"), "gpt-image-2.5-sunburst");
    assert.equal(body.get("quality"), "low");
    assert.equal(body.get("size"), "1008x1792");
    assert.match(body.get("prompt"), /1008x1792/);
    assert.doesNotMatch(body.get("prompt"), /1024x1536/);
  }
  assert.equal(new Set(images.map(image => image.pedidoId)).size, 5);
  assert(images.every(image => image.privateDownload === true));
  for (const image of images) {
    const route = `/resultados/${image.pedidoId}/imagem`;
    const response = await f.request(route);
    const downloaded = Buffer.from(await response.arrayBuffer());
    const metadata = await sharp(downloaded).metadata();
    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-disposition"), /^attachment/);
    assert.equal(response.headers.get("cache-control"), "private, no-store");
    assert.deepEqual([metadata.width, metadata.height], [1008, 1792]);
    assert.ok(downloaded.equals(f.generated), "Chat must download the exact PNG returned by the provider");
    assert.equal((await f.request(route, { token: f.tokens.other })).status, 404);
  }
  const exceeded = await f.prepare(1, {}, 400);
  assert.equal(exceeded.code, "assistant_draft_invalid");
  assert.equal(f.imageRequests.length, 5);
  assert.equal(f.billingWrites.length, 0);
  assert.equal(f.calendarWrites.length, 0);
  assert.deepEqual(f.clients, f.originalClients);

  f.at(AFTER);
  assert.equal((await f.json("/")).downloadImages, 0);
  assert.equal((await f.waitForImages(5)).length, 5);
  assert.equal((await f.request(`/resultados/${images[0].pedidoId}/imagem`)).status, 200);
});

test("an unconfirmed promotional draft expires even when the account has paid image credits", async t => {
  const f = await fixture(t);
  f.at("2026-12-07T02:55:00.000Z");
  const opts = { token: f.tokens.other };
  const before = await f.json("/", opts);
  const draft = await f.prepare(1, opts);
  assert.equal(before.downloadImages, 15);

  f.at(AFTER);
  const expired = await f.json("/confirm", { ...opts, json: confirmation(draft.draft) }, 403);
  assert.equal(expired.code, "assistant_day_promo_expired");
  assert.equal((await f.json("/", opts)).downloadImages, 10);
  assert.equal((await f.json("/resultados", opts)).images.length, 0);
  assert.equal(f.imageRequests.length, 0);
  assert.equal(f.calendarWrites.length, 0);
  assert.equal(f.billingWrites.length, 0);
  assert.deepEqual(f.clients, f.originalClients);
});
