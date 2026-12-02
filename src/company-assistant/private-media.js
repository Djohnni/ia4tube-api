"use strict";

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const billing = require("../billing/billing.service");
const { atomicWriteJson } = require("../notifications/fcm-token-store");
const { inspectReadyVideo, MAX_VIDEO_BYTES } = require("../company-monthly-planning/ready-video");
const { buildWelcomeArtPrompt } = require("./welcome-art-prompt");
const { createRenderStoryImage, PROMO_STORY_SIZE } = require("./render-story-image");

const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const DIGEST = /^[a-f0-9]{64}$/;
const KINDS = new Set(["image", "video"]);
const PNG = Buffer.from("89504e470d0a1a0a", "hex");
const MAX_IMAGE_BYTES = 32 * 1024 * 1024;
const MAX_SOURCE_BYTES = 48 * 1024 * 1024;
const RECEIPTS = "assistant_private_media_receipts";
const hash = bytes => crypto.createHash("sha256").update(bytes).digest("hex");

function fail(code, statusCode = 409) {
  throw Object.assign(new Error(code), { code: `assistant_${code}`, statusCode });
}

function scopedFile(file, maxBytes) {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  return stat?.isFile() && stat.size > 0 && stat.size <= maxBytes ? stat : null;
}

function readFile(file, maxBytes) {
  const descriptor = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  try {
    const stat = fs.fstatSync(descriptor);
    if (!stat.isFile() || stat.size < 1 || stat.size > maxBytes) fail("private_media_preserved", 503);
    const data = Buffer.allocUnsafe(stat.size);
    for (let offset = 0; offset < data.length;) {
      const count = fs.readSync(descriptor, data, offset, data.length - offset, null);
      if (!count) fail("private_media_preserved", 503);
      offset += count;
    }
    if (fs.fstatSync(descriptor).size !== stat.size) fail("private_media_preserved", 503);
    return data;
  } finally { fs.closeSync(descriptor); }
}

function readJson(file) {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return null;
  if (!stat.isFile()) fail("private_media_preserved", 503);
  return JSON.parse(readFile(file, 64 * 1024).toString("utf8"));
}

function writeImmutable(file, bytes, conflict = "private_media_conflict") {
  const temporary = path.join(path.dirname(file), `.${crypto.randomUUID()}.tmp`);
  const descriptor = fs.openSync(temporary, "wx", 0o600);
  try {
    try { fs.writeFileSync(descriptor, bytes); fs.fsyncSync(descriptor); }
    finally { fs.closeSync(descriptor); }
    try { fs.linkSync(temporary, file); }
    catch (error) {
      if (error.code !== "EEXIST") throw error;
      if (!scopedFile(file, bytes.length) || !readFile(file, bytes.length).equals(bytes)) fail(conflict);
    }
    if (process.platform !== "win32") {
      const directory = fs.openSync(path.dirname(file), "r");
      try { fs.fsyncSync(directory); } finally { fs.closeSync(directory); }
    }
  } finally { fs.unlinkSync(temporary); }
}

function writeRecord(file, value, conflict) {
  writeImmutable(file, Buffer.from(JSON.stringify(value)), conflict);
}

function createAssistantPrivateMedia({ root, apiKey, readClients, writeClients, clock = Date.now,
  videoEnabled = false, fetchImpl = globalThis.fetch, hasPromoReservation = () => false }) {
  const directory = path.resolve(root);
  const imageOptions = { root: path.join(directory, "provider"), apiKey, fetchImpl, privateStory: true };
  const image = createRenderStoryImage(imageOptions);
  const promoImage = createRenderStoryImage({ ...imageOptions, nativePromoStory: true });
  const canProduce = kind => kind === "image" ? Boolean(apiKey?.trim()) : kind === "video" && videoEnabled === true;
  const jobs = kind => path.join(directory, kind === "image" ? "images" : "videos");
  const jobDir = (kind, requestId) => path.join(jobs(kind), requestId);
  const artifact = (kind, requestId) => path.join(jobDir(kind, requestId), kind === "image" ? "ready.png" : "ready.mp4");
  const jobRecord = (kind, requestId, name) => path.join(jobDir(kind, requestId), name + ".json");

  function activeClient(clients, owner) {
    const client = typeof owner === "string" && Object.hasOwn(clients, owner) && clients[owner];
    if (client?.ativo !== true) fail("session_required", 401);
    return client;
  }

  function balances(owner) {
    const client = activeClient(readClients(), owner);
    const quota = billing.getMediaQuotaStatus(client, new Date(clock()));
    return { images: quota.monthly.image.remaining, videos: quota.monthly.video.remaining,
      standalone: billing.getStandaloneArtStatus(structuredClone(client)).artes_avulsas_restantes,
      sharedMonthly: quota.policyVersion !== 1 };
  }

  function reserve(owner, items) {
    if (!Array.isArray(items) || items.length < 1 || items.length > 4 ||
        items.some(item => !UUID.test(item?.requestId || "") || !KINDS.has(item?.kind) ||
          Object.hasOwn(item, "promoDay")) ||
        new Set(items.map(item => item.requestId)).size !== items.length) fail("private_media_invalid", 400);
    const clients = readClients();
    const client = structuredClone(activeClient(clients, owner));
    const receipts = client[RECEIPTS] ||= {};
    const now = new Date(clock()), date = now.toISOString();
    let changed = false;
    for (const { requestId, kind } of items) {
      const prior = receipts[requestId];
      if (prior) {
        if (prior.kind !== kind) fail("private_media_conflict");
        continue;
      }
      if (!canProduce(kind)) fail("private_media_unavailable", 503);
      // Keep the check, debit and per-request receipt in the same synchronous client write.
      billing.refreshManualPlanCycle(client, now);
      const quota = billing.getMediaQuotaStatus(client, now);
      if (quota.monthly[kind].remaining > 0) {
        if (quota.policyVersion === 1) billing.consumeMonthlyMediaQuota(client, kind, 1, quota.grantRef, now);
        else billing.applyResolvedCompanyArtCharge(client, { allowed: true, source: "plano" },
          { mesAtual: date.slice(0, 7), pedidoId: requestId });
        receipts[requestId] = { kind, reservedAt: date, source: "plan", grantRef: quota.grantRef };
      } else {
        const standalone = billing.getStandaloneArtStatus(client);
        if (standalone.artes_avulsas_restantes < 1) fail("balance_required", 402);
        billing.applyResolvedCompanyArtCharge(client, { allowed: true, source: "arte_avulsa", amount: standalone.arte_avulsa_valor },
          { mesAtual: date.slice(0, 7), pedidoId: requestId });
        receipts[requestId] = { kind, reservedAt: date, source: "standalone" };
      }
      changed = true;
    }
    if (changed) { clients[owner] = client; writeClients(clients); }
  }

  function reservation(owner, requestId, promoDay) {
    if (!UUID.test(requestId || "")) return null;
    const client = activeClient(readClients(), owner);
    if (promoDay !== undefined) {
      if (!DAY.test(promoDay) || hasPromoReservation(owner, requestId, promoDay, client) !== true) return null;
      return { kind: "image", source: "promo", promoDay };
    }
    const saved = client[RECEIPTS]?.[requestId];
    return KINDS.has(saved?.kind) ? saved : null;
  }

  function readJob(kind, requestId, owner) {
    if (!UUID.test(requestId || "")) return null;
    const folder = fs.lstatSync(jobDir(kind, requestId), { throwIfNoEntry: false });
    if (!folder) return null;
    if (!folder.isDirectory()) fail("private_media_preserved", 503);
    const data = readJson(jobRecord(kind, requestId, "job"));
    if (data && (data.kind !== kind || data.requestId !== requestId || owner !== undefined && data.owner !== owner))
      fail("private_media_conflict");
    return data;
  }

  function lookup(owner, requestId, promoDay) {
    try {
      const saved = reservation(owner, requestId, promoDay);
      if (!saved) return { status: "missing" };
      const { kind } = saved;
      const job = readJob(kind, requestId, owner);
      if (!job) return { status: "waiting" };
      if ((job.promoDay ?? null) !== (promoDay ?? null)) return { status: "unavailable" };
      const ready = readJson(jobRecord(kind, requestId, "result"));
      if (ready) {
        const file = artifact(kind, requestId);
        const stat = scopedFile(file, kind === "image" ? MAX_IMAGE_BYTES : MAX_VIDEO_BYTES);
        if (!stat || stat.size !== ready.bytes || !DIGEST.test(ready.sha256)) return { status: "unavailable" };
        return { status: "ready", file, version: ready.sha256, kind };
      }
      return { status: readJson(jobRecord(kind, requestId, "attention")) ? "unavailable" : "waiting" };
    } catch { return { status: "unavailable" }; }
  }

  function finalResult(kind, requestId, bytes) {
    const sha256 = hash(bytes);
    writeImmutable(artifact(kind, requestId), bytes);
    writeRecord(jobRecord(kind, requestId, "result"), { bytes: bytes.length, sha256 });
    return { requestId, pedidoId: "edit_" + requestId.replaceAll("-", ""), kind, status: "ready" };
  }

  async function submit({ owner, row, clientRequest, photos, logo }) {
    const { requestId, kind } = row || {};
    const saved = row?.destination === "download" ? reservation(owner, requestId, row.promoDay) : null;
    if (!saved || saved.kind !== kind || !canProduce(kind))
      fail("private_media_unavailable", 503);
    if (!Array.isArray(photos) || photos.length < 1 || photos.length > 4 ||
        [...photos, logo].some(value => !Buffer.isBuffer(value) || value.length < 10 ||
          value.length > MAX_IMAGE_BYTES || !value.subarray(0, PNG.length).equals(PNG)) ||
        [...photos, logo].reduce((total, value) => total + value.length, 0) > MAX_SOURCE_BYTES)
      fail("private_media_invalid", 400);
    const promotional = saved.source === "promo";
    const prompt = buildWelcomeArtPrompt({ clientRequest, item: row, photoCount: photos.length,
      outputSize: promotional ? PROMO_STORY_SIZE : undefined }) +
      " Use composição vertical para Story, mantendo o texto fora das margens de cima e de baixo.";
    const assets = photos.map((photo, index) => ({ name: `foto-${index + 1}.png`, sha256: hash(photo) }));
    const job = { owner, requestId, kind, ...(row.promoDay !== undefined ? { promoDay: row.promoDay } : {}),
      prompt, photos: assets, logo: { name: "logo.png", sha256: hash(logo) },
      segment: row.segment || "", imageText: row.imageText || "", visualInstructions: row.visualInstructions || "",
      clientRequest: clientRequest || "", title: row.title || "", caption: row.caption || "" };
    const folder = jobDir(kind, requestId);
    fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
    if (!fs.lstatSync(folder).isDirectory()) fail("private_media_preserved", 503);
    const stored = readJob(kind, requestId, owner);
    if (stored && JSON.stringify(stored) !== JSON.stringify(job)) fail("private_media_conflict");
    const pedidoId = "edit_" + requestId.replaceAll("-", "");
    if (kind === "video") {
      assets.forEach(({ name }, index) => writeImmutable(path.join(folder, name), photos[index]));
      writeImmutable(path.join(folder, job.logo.name), logo);
      // Publish the immutable manifest last. A worker can never claim partial inputs.
      writeRecord(jobRecord(kind, requestId, "job"), job);
      return { requestId, pedidoId, kind, status: lookup(owner, requestId, row.promoDay).status === "ready" ? "ready" : "waiting" };
    }
    writeRecord(jobRecord(kind, requestId, "job"), job);
    if (lookup(owner, requestId, row.promoDay).status === "ready") return { requestId, pedidoId, kind, status: "ready" };
    try {
      const result = await (promotional ? promoImage : image).produce({ requestId, photos, logo, prompt });
      return finalResult(kind, requestId, readFile(result, MAX_IMAGE_BYTES));
    } catch (error) {
      if (lookup(owner, requestId, row.promoDay).status !== "ready")
        writeRecord(jobRecord(kind, requestId, "attention"), { state: "unavailable" });
      throw error;
    }
  }

  function readyToClaim(requestId) {
    const job = readJob("video", requestId);
    return job && reservation(job.owner, requestId)?.kind === "video" ? job : null;
  }

  function pendingVideo() {
    if (!canProduce("video") || !fs.existsSync(jobs("video"))) return null;
    for (const entry of fs.readdirSync(jobs("video"), { withFileTypes: true })) {
      if (!entry.isDirectory() || !UUID.test(entry.name)) continue;
      try {
        if (!readJson(jobRecord("video", entry.name, "claim")) && readyToClaim(entry.name)) return { requestId: entry.name };
      } catch { continue; }
    }
    return null;
  }

  function claimVideo({ requestId, claimId }) {
    if (!UUID.test(claimId || "") || !canProduce("video")) fail("private_media_unavailable", 404);
    const job = readyToClaim(requestId);
    if (!job) fail("private_media_unavailable", 404);
    writeRecord(jobRecord("video", requestId, "claim"), { claimId }, "private_media_already_claimed");
    const { photos, logo, prompt, segment, imageText, visualInstructions, clientRequest, title, caption } = job;
    return { requestId, claimId, photos, logo, prompt, segment, imageText, visualInstructions, clientRequest, title, caption };
  }

  function claimedVideo(requestId, claimId) {
    if (!UUID.test(claimId || "") || !canProduce("video")) fail("private_media_unavailable", 404);
    const job = readyToClaim(requestId);
    if (!job || readJson(jobRecord("video", requestId, "claim"))?.claimId !== claimId)
      fail("private_media_unavailable", 404);
    return job;
  }

  function videoInput({ requestId, claimId, name }) {
    const job = claimedVideo(requestId, claimId);
    const selected = [...job.photos, job.logo].find(asset => asset.name === name);
    if (!selected) fail("private_media_unavailable", 404);
    const file = path.join(jobDir("video", requestId), selected.name);
    if (!scopedFile(file, MAX_IMAGE_BYTES) || hash(readFile(file, MAX_IMAGE_BYTES)) !== selected.sha256)
      fail("private_media_preserved", 503);
    return { file, sha256: selected.sha256 };
  }

  function completeVideo({ requestId, claimId, file, sha256 }) {
    claimedVideo(requestId, claimId);
    if (!DIGEST.test(sha256 || "") || typeof file !== "string" || !scopedFile(file, MAX_VIDEO_BYTES))
      fail("private_media_invalid", 400);
    const bytes = readFile(file, MAX_VIDEO_BYTES);
    if (hash(bytes) !== sha256) fail("private_media_conflict");
    inspectReadyVideo(file);
    return finalResult("video", requestId, bytes);
  }

  function markVideoAttention({ requestId, claimId }) {
    claimedVideo(requestId, claimId);
    if (readJson(jobRecord("video", requestId, "result"))) return { status: "ready" };
    writeRecord(jobRecord("video", requestId, "attention"), { state: "unavailable" });
    return { status: "unavailable" };
  }

  return Object.freeze({ balances, canProduce, reserve, lookup, submit, pendingVideo, claimVideo,
    videoInput, completeVideo, markVideoAttention });
}

module.exports = { createAssistantPrivateMedia, writeImmutable };
