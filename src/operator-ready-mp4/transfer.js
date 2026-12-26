"use strict";
const fs = require("node:fs/promises");
const { constants } = require("node:fs");
const { createHash } = require("node:crypto");
const { Readable } = require("node:stream");
const { LIMITS } = require("../social/calendar/imports/policy");

const DISK_BYTES = "https://ia4tube-api.onrender.com/v1/social/calendar/imports/bytes/";
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
function fail(code, statusCode = 503) {
  throw Object.assign(new Error(code), { code, statusCode });
}
function assertAdmission(service, context) {
  if (context?.authenticated !== true || context.mediaTransport != null ||
      service?.ready !== true || service.transfer?.available !== true ||
      service.allowed(context) !== true || service.canAdmit(context) !== true) {
    fail("import_unavailable");
  }
}

async function readPart(file, buffer, offset, sizeBytes) {
  const length = Math.min(buffer.length, sizeBytes - offset);
  let read = 0;
  while (read < length) {
    const { bytesRead } = await file.read(buffer, read, length - read, offset + read);
    if (!bytesRead) fail("import_transfer_bytes_invalid", 422);
    read += bytesRead;
  }
  return buffer.subarray(0, length);
}

async function sendPart(service, context, uploadId, partNumber, bytes, sha256) {
  assertAdmission(service, context);
  const md5Base64 = createHash("md5").update(bytes).digest("base64");
  const sha256Base64 = Buffer.from(sha256, "hex").toString("base64");
  const part = await service.upload.authorizePart(context, { uploadId, partNumber, sha256, md5Base64 });
  if (part.uploadId !== uploadId || part.partNumber !== partNumber || part.sizeBytes !== bytes.length ||
      !UUID.test(part.authorizationId)) fail("import_transfer_unavailable");
  const { authorizationId } = part;
  // resolvePart registers the binding. Never follow a URL or pass credentials to the byte receiver.
  const grant = await service.upload.resolvePart(context, { uploadId, partNumber, authorizationId });
  if (grant.transport != null || grant.method !== "PUT" || grant.url !== DISK_BYTES + authorizationId ||
      grant.sizeBytes !== bytes.length || grant.headers?.["content-length"] !== String(bytes.length) ||
      grant.headers["content-md5"] !== md5Base64 || grant.headers["x-amz-checksum-sha256"] !== sha256Base64) {
    fail("import_transfer_unavailable");
  }
  const ack = await service.transfer.acceptPart({ authorizationId, contentLength: bytes.length,
    md5Base64, sha256Base64, stream: Readable.from([bytes]) });
  if (ack.partNumber !== partNumber || ack.sizeBytes !== bytes.length || ack.sha256 !== sha256) {
    fail("import_transfer_bytes_invalid", 422);
  }
}

async function transfer({ service, context, filePath, sha256, sizeBytes, key }) {
  assertAdmission(service, context);
  if (!Number.isSafeInteger(sizeBytes) || sizeBytes < 1 || sizeBytes > LIMITS.videoBytes ||
      typeof key !== "string" || !/^op_u_[a-f0-9]{64}$/.test(key) ||
      typeof sha256 !== "string" || !/^[a-f0-9]{64}$/.test(sha256)) fail("import_request_invalid", 400);
  const file = await fs.open(filePath, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size !== sizeBytes) fail("import_transfer_bytes_invalid", 422);
    const buffer = Buffer.allocUnsafe(Math.min(LIMITS.chunkBytes, sizeBytes));
    const full = createHash("sha256"), hashes = [];
    // Check the entire source before reserving quota, including portions already transferred.
    for (let offset = 0; offset < sizeBytes; offset += LIMITS.chunkBytes) {
      const bytes = await readPart(file, buffer, offset, sizeBytes);
      full.update(bytes);
      hashes.push(createHash("sha256").update(bytes).digest("hex"));
    }
    if (full.digest("hex") !== sha256) fail("import_transfer_bytes_invalid", 422);
    const { upload } = service;
    let row = await upload.start(context, { idempotencyKey: key, kind: "video", mimeType: "video/mp4", sizeBytes, sha256 });
    const { uploadId, assetId } = row;
    function validate(record) {
      if (!UUID.test(uploadId) || !UUID.test(assetId) || record.uploadId !== uploadId || record.assetId !== assetId ||
          record.kind !== "video" || record.mimeType !== "video/mp4" || record.sizeBytes !== sizeBytes ||
          record.uploadMode != null || record.chunkBytes !== LIMITS.chunkBytes || record.partCount !== hashes.length) {
        fail("import_transfer_unavailable");
      }
    }
    validate(row);
    if (row.state === "created" || row.state === "uploading") {
      row = await upload.resume(context, { uploadId });
      validate(row);
    }
    if (row.state === "uploading") {
      const done = new Set();
      for (const part of row.completedParts) {
        const index = part.partNumber - 1;
        if (!Number.isInteger(index) || index < 0 || index >= hashes.length || done.has(index) ||
            part.sizeBytes !== Math.min(LIMITS.chunkBytes, sizeBytes - index * LIMITS.chunkBytes) ||
            part.sha256 !== hashes[index]) fail("import_remote_manifest_changed", 422);
        done.add(index);
      }
      for (const [index, digest] of hashes.entries()) {
        if (done.has(index)) continue;
        const bytes = await readPart(file, buffer, index * LIMITS.chunkBytes, sizeBytes);
        if (createHash("sha256").update(bytes).digest("hex") !== digest) fail("import_transfer_bytes_invalid", 422);
        await sendPart(service, context, uploadId, index + 1, bytes, digest);
      }
    }
    // A durable, owner-bound "verifying" upload is eligible for an intention,
    // never proof of publication. The existing submission worker will not
    // start preparation until the upload inspector confirms the source hash.
    for (let attempt = 0; attempt < 2 && ["uploading", "verifying"].includes(row.state); attempt++) {
      assertAdmission(service, context);
      try {
        row = await upload.complete(context, { uploadId });
        validate(row);
      } catch (error) {
        if (error.code !== "import_verification_pending") throw error;
        row = await upload.status(context, {uploadId});
        validate(row);
        if (row.state === "verifying") return { uploadId, assetId };
        if (row.state !== "uploaded" && attempt > 0) throw error;
      }
    }
    if (row.state === "verifying") return { uploadId, assetId };
    if (row.state === "created") fail("import_transfer_busy", 409);
    if (row.state !== "uploaded" || row.verification?.sha256 !== sha256 ||
        row.verification.sizeBytes !== sizeBytes || row.verification.mimeType !== "video/mp4") {
      fail("import_media_verification_failed", 422);
    }
    return { uploadId, assetId };
  } finally {
    await file.close();
  }
}
module.exports = { transfer };
