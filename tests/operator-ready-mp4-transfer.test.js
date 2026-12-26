"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const crypto = require("node:crypto");
const os = require("node:os");
const path = require("node:path");
const { transfer } = require("../src/operator-ready-mp4/transfer");
const { LIMITS } = require("../src/social/calendar/imports/policy");
const { createMemoryImportUploadStore } = require("../src/social/calendar/imports/memory-adapters");
const { createCalendarImportUploadService } = require("../src/social/calendar/imports/upload-service");
const { createImportAccessPolicy } = require("../src/social/calendar/imports/access-policy");
const { createRenderDiskPrivateUploadProvider } = require("../src/social/calendar/imports/render-disk-provider");
const { createRenderDiskTransferService } = require("../src/social/calendar/imports/transfer-service");
const { createTransferAuthorizationRegistry, createMemoryTransferRegistryStore } = require("../src/social/calendar/imports/transfer-registry");
const { restrictReadyVideoServices } = require("../src/social/calendar/imports/ready-video-runtime");
const hash = bytes => crypto.createHash("sha256").update(bytes).digest("hex");

// Exercise actual disk, registry, grants and inspection polling. No HTTP, database or media worker.
async function fixture(t, bytes = Buffer.from("synthetic-video-bytes")) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "operator-mp4-"));
  t.after(async () => {
    const target = path.resolve(root);
    assert.equal(path.dirname(target), path.resolve(os.tmpdir()));
    assert.ok(path.basename(target).startsWith("operator-mp4-"));
    await fs.rm(target, { recursive: true, force: true });
  });
  await fs.chmod(root, 0o700);
  const filePath = path.join(root, "source.mp4");
  await fs.writeFile(filePath, bytes);
  const context = Object.freeze({ authenticated: true, companyId: crypto.randomUUID(), userId: crypto.randomUUID() });
  const accessPolicy = createImportAccessPolicy({ mode: "ready_video", allowedOwners: [{ ...context, audience: "customers" }] });
  const store = createMemoryImportUploadStore();
  const reservations = new Map();
  const admission = {
    capabilities: { persistence: "volatile-test", atomicGlobalReservations: true },
    async reserve(binding) { reservations.set(binding.reservationKey, structuredClone(binding)); },
    async assertHeld(binding) { return { held: true, binding: reservations.get(binding.reservationKey) }; },
    async sealStorage() {}, async releaseAfterAbort() { throw new Error("unexpected abort"); }
  };
  const stats = { inspections: 0, writes: 0 };
  const inspector = {
    capabilities: { isolated: true, bounded: true, remoteObjectInspection: true },
    async startInspection({ ticketId }) { stats.inspections++; return { ticketId, state: "pending" }; },
    async getInspection({ ticketId }) {
      return { ticketId, state: "ready", result: { complete: true, decoded: true, signatureVerified: true,
        detectedMime: "video/mp4", sizeBytes: bytes.length, sha256: hash(bytes), width: 1080, height: 1920,
        hasAudio: true, colorMode: "sdr", durationMs: 30000 } };
    }
  };
  const flags = { enabled: true, allowVolatileForTests: true };
  const provider = createRenderDiskPrivateUploadProvider({ ...flags, rootDirectory: root, store, admission, inspector,
    transferOrigin: "https://ia4tube-api.onrender.com" });
  const original = createCalendarImportUploadService({ ...flags, provider, store });
  const registry = createTransferAuthorizationRegistry({ ...flags, store: createMemoryTransferRegistryStore() });
  const receiver = createRenderDiskTransferService({ ...flags, store, provider, registry, accessPolicy });
  const upload = receiver.wrapUpload(restrictReadyVideoServices(original, {}, accessPolicy).upload);
  const service = { ready: true, allowed: ctx => Boolean(accessPolicy.resolve(ctx)), canAdmit: () => true,
    upload: { ...upload }, transfer: { ...receiver, async acceptPart(input) {
      const ack = await receiver.acceptPart(input);
      stats.writes++;
      return ack;
    } } };
  const input = { service, context, filePath, key: "op_u_" + hash("synthetic-operation"), sha256: hash(bytes), sizeBytes: bytes.length };
  return { input, service, root, stats, inspector, original, snapshot: () => store.snapshotForTest(context.companyId) };
}

test("a slow durable inspection is allowed to proceed only as a pending intention", async t => {
  const { input, service, stats, snapshot, inspector, original } = await fixture(t);
  const ready = inspector.getInspection, complete = service.upload.complete;
  inspector.getInspection = async ({ticketId}) => ({ticketId, state:"pending"});
  service.upload.complete = original.complete.bind(original);
  const ids = await transfer(input);
  const row = snapshot().uploads[ids.uploadId];
  assert.deepEqual(ids,{uploadId:row.uploadId,assetId:row.assetId});
  assert.equal(row.state,"verifying");
  assert.equal(Object.keys(snapshot().prepareOutbox).length,0);
  inspector.getInspection = ready;
  service.upload.complete = complete;
  assert.deepEqual(await transfer(input),ids);
  assert.equal(stats.writes,1);
  assert.equal(snapshot().uploads[ids.uploadId].state,"uploaded");
});

test("multipart upload resumes after a lost ACK and repeated calls reuse one verified object", async t => {
  const bytes = Buffer.concat([Buffer.alloc(LIMITS.chunkBytes, 17), Buffer.from("final part")]);
  const { input, service, root, stats, snapshot } = await fixture(t, bytes);
  const accept = service.transfer.acceptPart;
  service.transfer.acceptPart = async part => {
    await accept(part);
    throw new Error("interrupted after disk commit");
  };
  await assert.rejects(transfer(input), /interrupted/);
  assert.equal(stats.writes, 1);
  const [row] = Object.values(snapshot().uploads);
  const resume = service.upload.resume;
  service.upload.resume = async (...args) => {
    const result = await resume(...args);
    result.completedParts[0].sha256 = hash("another-file");
    return result;
  };
  await assert.rejects(transfer(input), { code: "import_remote_manifest_changed" });
  service.upload.resume = resume;
  service.transfer.acceptPart = accept;
  const ids = { uploadId: row.uploadId, assetId: row.assetId };
  assert.deepEqual(await transfer(input), ids);
  assert.deepEqual(await transfer(input), ids);
  assert.deepEqual(stats, { writes: 2, inspections: 1 });
  assert.equal(Object.keys(snapshot().uploads).length, 1);
  assert.equal(Object.keys(snapshot().prepareOutbox).length, 1);
  assert.deepEqual(await fs.readFile(path.join(root, row.objectKey, "source.bin")), bytes);
});

test("verification timeout keeps the original upload and never reports premature success", async t => {
  const { input, service, stats, snapshot } = await fixture(t);
  const complete = service.upload.complete;
  let attempts = 0;
  service.upload.complete = async () => {
    attempts++;
    throw Object.assign(new Error("pending"), { code: "import_verification_pending", statusCode: 503 });
  };
  await assert.rejects(transfer(input), { code: "import_verification_pending", statusCode: 503 });
  assert.equal(attempts, 2);
  const [row] = Object.values(snapshot().uploads);
  service.upload.complete = complete;
  assert.deepEqual(await transfer(input), { uploadId: row.uploadId, assetId: row.assetId });
  assert.equal(stats.writes, 1);
  const start = service.upload.start;
  service.upload.start = async (...args) => {
    const result = await start(...args);
    result.verification.sha256 = hash("other");
    return result;
  };
  await assert.rejects(transfer(input), { code: "import_media_verification_failed" });
});

test("ineligible, cloud or incorrectly hashed requests cannot write any bytes", async t => {
  const { input, service, stats, snapshot } = await fixture(t);
  await assert.rejects(transfer({ ...input, context: { ...input.context, mediaTransport: "gcs-parts-v1" } }), { code: "import_unavailable" });
  await assert.rejects(transfer({ ...input, sha256: hash("wrong") }), { code: "import_transfer_bytes_invalid" });
  await assert.rejects(transfer({ ...input, key: "invalid" }), { code: "import_request_invalid" });
  service.canAdmit = () => false;
  await assert.rejects(transfer(input), { code: "import_unavailable" });
  assert.equal(Object.keys(snapshot().uploads).length, 0);
  service.canAdmit = () => true;
  service.upload.resolvePart = async () => ({ transport: "gcs-parts-v1", method: "PUT" });
  await assert.rejects(transfer(input), { code: "import_transfer_unavailable" });
  assert.deepEqual(stats, { writes: 0, inspections: 0 });
});
