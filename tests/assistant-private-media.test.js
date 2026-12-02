"use strict";

const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const { createHash, randomUUID } = require("node:crypto");
const { once } = require("node:events");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const sharp = require("sharp");
const express = require("express");
const billing = require("../src/billing/billing.service");
const plans = require("../src/billing/plans");
const { createAssistantPrivateMedia } = require("../src/company-assistant/private-media");
const { createPrivateMediaRunner } = require("../src/company-assistant/private-media-runner");
const { privateResult, privateResultSet } = require("../src/company-assistant/private-results");

const NOW = new Date("2099-01-18T12:00:00.000Z");
const OWNER = "5511999999910";
const OTHER = "5511999999911";
const FFMPEG = path.resolve(__dirname, "../../video_audit/pydeps/imageio_ffmpeg/binaries/ffmpeg-win-x86_64-v7.1.exe");
const digest = bytes => createHash("sha256").update(bytes).digest("hex");

function paid(plan = "i4_combo_10i_4v_v1") {
  const client = {};
  billing.applyManualPlanPayment(client, plans.getPlan(plan), { paymentId: "fixture-private-media", paidAt: NOW });
  return client;
}

function fixture(t, { client = paid(), fetchImpl, videoEnabled = true, hasPromoReservation } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ia4tube-private-media-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  let data = { [OWNER]: client, [OTHER]: { ativo: true, sentinel: 7 } }, writes = 0;
  const init = () => createAssistantPrivateMedia({ root, apiKey: "stub", clock: () => NOW.getTime(),
    readClients: () => structuredClone(data), writeClients: value => { data = structuredClone(value); writes++; },
    fetchImpl, videoEnabled, hasPromoReservation });
  return { root, init, media: init(), get data() { return data; }, get writes() { return writes; } };
}

function png(width, height, background = "#226644") {
  return sharp({ create: { width, height, channels: 3, background } }).png().toBuffer();
}

async function args(kind) {
  return { owner: OWNER, row: { requestId: randomUUID(), kind, destination: "download", imageText: "R$ 15,90",
    visualInstructions: "Fundo verde.", caption: "Demonstração" }, clientRequest: "Crie arte da minha empresa.",
  photos: [await png(20, 24)], logo: await png(15, 15) };
}

test("exact retries keep one type-specific debit and unavailable batches make no partial debit", t => {
  const f = fixture(t);
  const image = { requestId: randomUUID(), kind: "image" }, video = { requestId: randomUUID(), kind: "video" };
  f.media.reserve(OWNER, [image, video]);
  f.init().reserve(OWNER, [image, video]);
  assert.equal(f.writes, 1);
  assert.deepEqual(f.media.balances(OWNER), { images: 9, videos: 3, standalone: 0, sharedMonthly: false });
  assert.equal(f.data[OTHER].sentinel, 7);
  assert.throws(() => f.media.reserve(OWNER, [{ ...image, kind: "video" }]), { code: "assistant_private_media_conflict" });
  assert.throws(() => f.media.reserve(OWNER, Array.from({ length: 4 }, () => ({ requestId: randomUUID(), kind: "video" }))),
    { code: "assistant_balance_required" });
  assert.equal(f.writes, 1);
  assert.equal(f.media.balances(OWNER).videos, 3);
});

test("legacy shared quota and standalone units follow existing plans and preserve free/Story credits", t => {
  const f = fixture(t, { client: { ...paid("i4_essencial"), artes_mensais_restantes: 1, artes_mensais_usadas: 7,
    artes_avulsas_restantes: 1, arte_gratis_disponivel: true } });
  f.media.reserve(OWNER, [{ requestId: randomUUID(), kind: "image" }, { requestId: randomUUID(), kind: "video" }]);
  assert.deepEqual(f.media.balances(OWNER), { images: 0, videos: 0, standalone: 0, sharedMonthly: true });
  assert.throws(() => f.media.reserve(OWNER, [{ requestId: randomUUID(), kind: "image" }]), { code: "assistant_balance_required" });
  assert.equal(f.data[OWNER].arte_gratis_disponivel, true);
  assert.equal(f.data[OWNER].planejamento_mensal_reservas, undefined);
});

test("private image is 9:16, access is owner scoped and replay contacts no provider", async t => {
  let calls = 0;
  const input = await args("image");
  input.photos = [await png(320, 180)];
  const source = await sharp(await png(1024, 1536)).composite([
    { input: await png(1024, 32, "#b42d21"), left: 0, top: 0 },
    { input: await png(1024, 32, "#183ab3"), left: 0, top: 1504 },
    { input: await png(32, 480, "#e1a624"), left: 0, top: 500 },
    { input: await png(32, 480, "#9e3087"), left: 992, top: 500 }
  ]).png().toBuffer();
  const { requestId } = input.row;
  const f = fixture(t, { fetchImpl: async (_url, { body }) => {
    calls++;
    assert.equal(body.get("model"), "gpt-image-2.5-sunburst");
    assert.equal(body.get("quality"), "low");
    assert.equal(body.get("size"), "1024x1536");
    assert.match(body.get("prompt"), /Entregue um PNG opaco 1024x1536/);
    const photo = Buffer.from(await body.getAll("image[]")[0].arrayBuffer());
    const reference = await sharp(photo).metadata();
    assert.deepEqual([reference.width, reference.height], [320, 180]);
    return new Response(JSON.stringify({ data: [{ b64_json: source.toString("base64") }] }));
  } });
  await assert.rejects(f.media.submit(input), { code: "assistant_private_media_unavailable" });
  f.media.reserve(OWNER, [input.row]);
  assert.deepEqual(f.media.lookup(OWNER, requestId), { status: "waiting" });
  assert.equal((await f.media.submit(input)).status, "ready");
  assert.equal((await f.init().submit(input)).status, "ready");
  assert.equal(calls, 1);
  const result = f.media.lookup(OWNER, requestId);
  const { data, info } = await sharp(result.file).raw().toBuffer({ resolveWithObject: true });
  assert.deepEqual([info.width, info.height, info.channels], [1080, 1920, 3]);
  const pixel = (x, y) => [...data.subarray((y * info.width + x) * info.channels, (y * info.width + x + 1) * info.channels)];
  assert.deepEqual(pixel(540, 0), [180, 45, 33]);
  assert.deepEqual(pixel(540, 155), pixel(540, 0));
  assert.deepEqual(pixel(540, 1919), [24, 58, 179]);
  assert.deepEqual(pixel(540, 1765), pixel(540, 1919));
  assert.deepEqual(pixel(2, 960), [225, 166, 36]);
  assert.deepEqual(pixel(1078, 960), [158, 48, 135]);
  assert.deepEqual(f.media.lookup(OTHER, requestId), { status: "missing" });
  await assert.rejects(f.media.submit({ ...input, row: { ...input.row, destination: "both" } }),
    { code: "assistant_private_media_unavailable" });
  await assert.rejects(f.media.submit({ ...input, row: { ...input.row, imageText: "Changed" } }),
    { code: "assistant_private_media_conflict" });
});

test("uncertain provider attempt signals attention without reissuing or debiting again", async t => {
  let calls = 0;
  const input = await args("image"), { requestId } = input.row;
  const f = fixture(t, { fetchImpl: async () => { calls++; throw new Error("simulated interrupted response"); } });
  f.media.reserve(OWNER, [input.row]);
  await assert.rejects(f.media.submit(input), { code: "assistant_render_story_attempt_preserved" });
  assert.deepEqual(f.media.lookup(OWNER, requestId), { status: "unavailable" });
  f.init().reserve(OWNER, [input.row]);
  await assert.rejects(f.init().submit(input), { code: "assistant_render_story_attempt_preserved" });
  assert.equal(calls, 1);
  assert.equal(f.writes, 1);
});

test("promotional Story image reuses only its verified owner/day reservation without a paid debit", async t => {
  const input = await args("image"), day = "2099-01-18", source = await png(1008, 1792);
  input.row.promoDay = day;
  let calls = 0, checks = 0;
  const f = fixture(t, {
    hasPromoReservation: (owner, requestId, promoDay) => {
      checks++;
      return owner === OWNER && requestId === input.row.requestId && promoDay === day;
    },
    fetchImpl: async (_url, { body }) => {
      calls++;
      assert.equal(body.get("model"), "gpt-image-2.5-sunburst");
      assert.equal(body.get("quality"), "low");
      assert.equal(body.get("size"), "1008x1792");
      assert.match(body.get("prompt"), /Entregue um PNG opaco 1008x1792/);
      assert.doesNotMatch(body.get("prompt"), /1024x1536/);
      return new Response(JSON.stringify({ data: [{ b64_json: source.toString("base64") }] }));
    },
  });
  assert.throws(() => f.media.reserve(OWNER, [input.row]), { code: "assistant_private_media_invalid" });
  assert.deepEqual(f.media.lookup(OWNER, input.row.requestId, day), { status: "waiting" });
  assert.equal((await f.media.submit(input)).status, "ready");
  assert.equal((await f.init().submit(input)).status, "ready");
  assert.equal(calls, 1);
  assert.equal(f.writes, 0);
  assert.equal(f.media.balances(OWNER).images, 10);
  const result = f.media.lookup(OWNER, input.row.requestId, day);
  assert.equal(result.status, "ready");
  assert.equal(result.version, digest(source));
  assert.deepEqual(fs.readFileSync(result.file), source);
  assert.deepEqual(f.media.lookup(OWNER, input.row.requestId), { status: "missing" });
  assert.deepEqual(f.media.lookup(OWNER, input.row.requestId, "2099-01-19"), { status: "missing" });
  assert.deepEqual(f.media.lookup(OTHER, input.row.requestId, day), { status: "missing" });
  assert(checks >= 3);
});

test("unverified promotion cannot use a paid receipt and uncertain provider work is never retried", async t => {
  const paidInput = await args("image"), day = "2099-01-18";
  paidInput.row.promoDay = day;
  const f = fixture(t, { hasPromoReservation: () => false });
  f.media.reserve(OWNER, [{ requestId: paidInput.row.requestId, kind: "image" }]);
  assert.deepEqual(f.media.lookup(OWNER, paidInput.row.requestId, day), { status: "missing" });
  await assert.rejects(f.media.submit(paidInput), { code: "assistant_private_media_unavailable" });
  assert.equal(f.writes, 1);

  const promoInput = await args("image");
  promoInput.row.promoDay = day;
  let calls = 0;
  const uncertain = fixture(t, { hasPromoReservation: (owner, id, grantDay) =>
    owner === OWNER && id === promoInput.row.requestId && grantDay === day,
  fetchImpl: async () => { calls++; throw Error("interrupted response"); } });
  await assert.rejects(uncertain.media.submit(promoInput), { code: "assistant_render_story_attempt_preserved" });
  await assert.rejects(uncertain.init().submit(promoInput), { code: "assistant_render_story_attempt_preserved" });
  assert.equal(calls, 1);
  assert.equal(uncertain.writes, 0);
  assert.deepEqual(uncertain.media.lookup(OWNER, promoInput.row.requestId, day), { status: "unavailable" });
});

test("promotional result reads carry the original day into list and download authorization", () => {
  const requestId = randomUUID(), day = "2099-01-18";
  const item = { requestId, kind: "image", destination: "download", promoDay: day, state: "sent" };
  const campaign = { id: randomUUID(), createdAt: NOW.getTime(), status: "sent", items: [item] };
  const seen = [];
  const media = { lookup: (...args) => {
    seen.push(args);
    return args[2] === day ? { status: "ready", kind: "image", version: "digest", file: "fixture.png" } : { status: "missing" };
  } };
  const pedidoId = "edit_" + requestId.replaceAll("-", "");
  const set = privateResultSet({ images: [], processing: [] }, media, OWNER, [campaign], NOW.getTime());
  assert.deepEqual(set.images, [{ campaignId: campaign.id, pedidoId, version: "digest", privateDownload: true }]);
  assert.equal(privateResult(media, OWNER, [campaign], pedidoId, "image").file, "fixture.png");
  assert.deepEqual(seen, [[OWNER, requestId, day], [OWNER, requestId, day]]);
});

test("video worker resumes only the recorded claim and failure never requeues", async t => {
  const input = await args("video"), { requestId } = input.row, claimId = randomUUID();
  const f = fixture(t), off = fixture(t, { videoEnabled: false });
  assert.throws(() => off.media.reserve(OWNER, [input.row]), { code: "assistant_private_media_unavailable" });
  assert.equal(off.writes, 0);
  f.media.reserve(OWNER, [input.row]);
  assert.equal((await f.media.submit(input)).status, "waiting");
  assert.deepEqual(f.media.pendingVideo(), { requestId });
  const claim = f.media.claimVideo({ requestId, claimId });
  assert.equal(f.init().pendingVideo(), null);
  assert.deepEqual(f.init().claimVideo({ requestId, claimId }), claim);
  assert.throws(() => f.media.claimVideo({ requestId, claimId: randomUUID() }), { code: "assistant_private_media_already_claimed" });
  assert.throws(() => f.media.videoInput({ requestId, claimId, name: "../logo.png" }), { code: "assistant_private_media_unavailable" });
  assert.deepEqual(fs.readFileSync(f.media.videoInput({ requestId, claimId, name: claim.photos[0].name }).file), input.photos[0]);
  assert.deepEqual(f.media.markVideoAttention({ requestId, claimId }), { status: "unavailable" });
  assert.deepEqual(f.init().lookup(OWNER, requestId), { status: "unavailable" });
  assert.equal(f.init().pendingVideo(), null);
  assert.equal(f.writes, 1);
});

test("video upload validates the accepted MP4 and exact replay returns the same bytes", { skip: !fs.existsSync(FFMPEG) }, async t => {
  const f = fixture(t), input = await args("video"), { requestId } = input.row, claimId = randomUUID();
  f.media.reserve(OWNER, [input.row]);
  await f.media.submit(input);
  f.media.claimVideo({ requestId, claimId });
  const file = path.join(f.root, "upload.mp4");
  const command = spawnSync(FFMPEG, ["-hide_banner", "-nostdin", "-loglevel", "error", "-f", "lavfi",
    "-i", "color=c=blue:s=720x1280:r=15", "-t", "3.2", "-c:v", "libx264", "-preset", "ultrafast", "-threads", "2",
    "-pix_fmt", "yuv420p", "-movflags", "+faststart", file], { timeout: 30000, windowsHide: true });
  assert.equal(command.status, 0, String(command.stderr));
  const bytes = fs.readFileSync(file), sha256 = digest(bytes);
  assert.throws(() => f.media.completeVideo({ requestId, claimId, file, sha256: "a".repeat(64) }),
    { code: "assistant_private_media_conflict" });
  const result = f.media.completeVideo({ requestId, claimId, file, sha256 });
  assert.deepEqual(f.init().completeVideo({ requestId, claimId, file, sha256 }), result);
  assert.deepEqual(fs.readFileSync(f.media.lookup(OWNER, requestId).file), bytes);
  assert.equal(f.writes, 1);

  const app = express();
  app.use(express.json());
  app.use(createPrivateMediaRunner({ media: f.init(), authenticate: (_req, _res, next) => next(),
    isAdmin: req => req.get("Authorization") === "Bearer test-worker" }));
  const server = app.listen(0, "127.0.0.1");
  t.after(() => server.close());
  await once(server, "listening");
  const url = `http://127.0.0.1:${server.address().port}/${requestId}`;
  assert.equal((await fetch(`${url}/input/logo.png`)).status, 403);
  const headers = { Authorization: "Bearer test-worker", "X-IA4tube-Claim": claimId };
  const source = await fetch(`${url}/input/logo.png`, { headers });
  assert.equal(source.status, 200);
  assert.equal(source.headers.get("X-IA4tube-Sha256"), digest(input.logo));
  assert.deepEqual(Buffer.from(await source.arrayBuffer()), input.logo);
  const form = new FormData();
  form.set("sha256", sha256);
  form.set("video", new Blob([bytes], { type: "video/mp4" }), "fixture.mp4");
  const uploaded = await fetch(`${url}/complete`, { method: "POST", headers, body: form });
  assert.equal(uploaded.status, 200, await uploaded.clone().text());
  assert.deepEqual(await uploaded.json(), { ok: true, ...result });
  assert.equal(f.writes, 1);
});
