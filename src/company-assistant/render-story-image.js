"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const sharp = require("sharp");

const REQUEST_ID = /^[a-f\d]{8}-[a-f\d]{4}-4[a-f\d]{3}-[89ab][a-f\d]{3}-[a-f\d]{12}$/i;
const PNG_SIGNATURE = Buffer.from("89504e470d0a1a0a", "hex");
const MAX_FILE = 32 * 1024 * 1024;
const MAX_INPUT_TOTAL = 48 * 1024 * 1024;
const MAX_PIXELS = 40_000_000;
const MAX_RESPONSE = 4 * Math.ceil(MAX_FILE / 3) + 64 * 1024;
const RECEIPT_HEADER_BYTES = 2 * (64 + 1);
const SOURCE_WIDTH = 1024;
const SOURCE_HEIGHT = 1536;
const PROMO_STORY_SIZE = "1008x1792";
const PROMO_STORY_WIDTH = 1008;
const PROMO_STORY_HEIGHT = 1792;
const MASTER_WIDTH = 1152;
const MASTER_HEIGHT = 1440;
const CONTENT_WIDTH = 960;
const SIDE = (MASTER_WIDTH - CONTENT_WIDTH) / 2;
const SETTINGS = Object.freeze({ model: "gpt-image-2.5-sunburst", quality: "low", size: "1024x1536",
  output_format: "png", background: "opaque", n: "1" });
const hash = bytes => crypto.createHash("sha256").update(bytes).digest("hex");

function fail(code) {
  throw Object.assign(new Error(code), { code: `assistant_render_story_${code}` });
}

function privateDirectory(directory) {
  const created = fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  if (!fs.lstatSync(directory).isDirectory()) fail("storage_invalid");
  if (created && process.platform !== "win32") {
    for (let child = directory; child !== path.dirname(child); child = path.dirname(child)) {
      syncDirectory(path.dirname(child));
      if (!path.relative(child, created)) break;
    }
  }
}

function syncDirectory(directory) {
  if (process.platform === "win32") return;
  const fd = fs.openSync(directory, "r");
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

function readBounded(file, limit) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size < 1 || stat.size > limit) fail("storage_invalid");
    const bytes = Buffer.allocUnsafe(stat.size);
    let offset = 0;
    while (offset < bytes.length) {
      const read = fs.readSync(fd, bytes, offset, bytes.length - offset, null);
      if (!read) fail("storage_invalid");
      offset += read;
    }
    if (fs.readSync(fd, Buffer.allocUnsafe(1), 0, 1, null)) fail("storage_invalid");
    return bytes;
  } finally { fs.closeSync(fd); }
}

function saveExclusive(file, bytes) {
  const fd = fs.openSync(file, "wx", 0o600);
  try { fs.writeFileSync(fd, bytes); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  syncDirectory(path.dirname(file));
}

function saveImmutable(file, bytes) {
  const temporary = `${file}.${crypto.randomUUID()}.tmp`;
  try {
    saveExclusive(temporary, bytes);
    try { fs.linkSync(temporary, file); }
    catch (error) {
      if (error.code !== "EEXIST" || !readBounded(file, bytes.length).equals(bytes)) throw error;
    }
    syncDirectory(path.dirname(file));
  } finally {
    if (fs.existsSync(temporary)) fs.unlinkSync(temporary);
  }
}

function inputBytes(value, limit) {
  if (Buffer.isBuffer(value) && value.length > 0 && value.length <= limit) return Buffer.from(value);
  if (typeof value === "string" && path.isAbsolute(value)) return readBounded(value, limit);
  fail("input_invalid");
}

// As in the Windows producer, orient the source and keep its transparency at up to 1600px.
async function normalize(bytes) {
  const decoder = sharp(bytes, { limitInputPixels: MAX_PIXELS, failOn: "error" });
  const metadata = await decoder.metadata();
  if (!["png", "jpeg", "webp"].includes(metadata.format) || (metadata.pages ?? 1) !== 1)
    fail("input_invalid");
  const png = await decoder.autoOrient().toColourspace("srgb").ensureAlpha()
    .resize(1600, 1600, { fit: "inside", withoutEnlargement: true, kernel: "lanczos3" }).png().toBuffer();
  if (png.length > MAX_FILE || (await sharp(png).stats()).channels.at(-1).max === 0) fail("input_invalid");
  return png;
}

async function pngDecoder(bytes, width, height) {
  if (bytes.length > MAX_FILE || !bytes.subarray(0, 8).equals(PNG_SIGNATURE)) fail("output_invalid");
  // Reject animation even when the installed PNG decoder only reports the first frame.
  let end = false;
  for (let offset = 8; offset + 12 <= bytes.length;) {
    const size = bytes.readUInt32BE(offset);
    const kind = bytes.toString("ascii", offset + 4, offset + 8);
    if (["acTL", "fcTL", "fdAT"].includes(kind)) fail("output_invalid");
    offset += 12 + size;
    if (kind === "IEND") { end = size === 0 && offset === bytes.length; break; }
  }
  if (!end) fail("output_invalid");
  const decoder = sharp(bytes, { limitInputPixels: width * height, failOn: "error" });
  const metadata = await decoder.metadata();
  if (metadata.format !== "png" || metadata.width !== width || metadata.height !== height ||
      (metadata.pages ?? 1) !== 1 || metadata.hasAlpha && !(await decoder.stats()).isOpaque) fail("output_invalid");
  return decoder;
}

async function createMaster(bytes) {
  const source = await pngDecoder(bytes, SOURCE_WIDTH, SOURCE_HEIGHT);
  // Fit the entire portrait art and extend the outer columns. No cropping or added graphics.
  const resized = await source.removeAlpha().toColourspace("srgb")
    .resize(CONTENT_WIDTH, MASTER_HEIGHT, { fit: "fill", kernel: "lanczos3" }).png().toBuffer();
  const master = await sharp(resized).extend({ left: SIDE, right: SIDE, extendWith: "copy" }).png().toBuffer();
  await pngDecoder(master, MASTER_WIDTH, MASTER_HEIGHT);
  return master;
}

async function createPrivateStory(bytes) {
  const width = 1080, height = 1920;
  const contentHeight = SOURCE_HEIGHT * width / SOURCE_WIDTH;
  const edge = (height - contentHeight) / 2;
  const source = await pngDecoder(bytes, SOURCE_WIDTH, SOURCE_HEIGHT);
  const resized = await source.removeAlpha().toColourspace("srgb")
    .resize(width, contentHeight, { fit: "fill", kernel: "lanczos3" }).png().toBuffer();
  const story = await sharp(resized).extend({ top: edge, bottom: edge, extendWith: "copy" }).png().toBuffer();
  await pngDecoder(story, width, height);
  return story;
}

async function readResponse(response) {
  const length = Number(response.headers.get("content-length"));
  if (!response.ok || !response.body || length > MAX_RESPONSE) {
    await response.body?.cancel();
    fail("provider_response_unavailable");
  }
  const reader = response.body.getReader(), chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.length;
      if (total > MAX_RESPONSE) { await reader.cancel(); fail("provider_response_unavailable"); }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  const { data } = JSON.parse(Buffer.concat(chunks, total).toString("utf8"));
  const encoded = data?.[0]?.b64_json;
  if (!Array.isArray(data) || data.length !== 1 || typeof encoded !== "string" ||
      encoded.length > 4 * Math.ceil(MAX_FILE / 3)) fail("provider_response_unavailable");
  const bytes = Buffer.from(encoded, "base64");
  if (!bytes.length || bytes.length > MAX_FILE || bytes.toString("base64") !== encoded)
    fail("provider_response_unavailable");
  return bytes;
}

function createRenderStoryImage({ root, apiKey, fetchImpl = globalThis.fetch,
  privateStory = false, nativePromoStory = false }) {
  if (nativePromoStory && !privateStory) fail("input_invalid");
  const directory = path.resolve(root);
  const settings = nativePromoStory ? Object.freeze({ ...SETTINGS, size: PROMO_STORY_SIZE }) : SETTINGS;

  async function produce({ requestId, photos, logo, prompt } = {}) {
    if (typeof requestId !== "string" || !REQUEST_ID.test(requestId) ||
        !Array.isArray(photos) || photos.length < 1 || photos.length > 4 ||
        typeof prompt !== "string" || !prompt.trim() || Buffer.byteLength(prompt) > 24000) fail("input_invalid");
    const id = requestId.toLowerCase();
    const inputs = [], normalized = [];
    try {
      let inputTotal = 0, normalizedTotal = 0;
      for (const asset of [...photos, logo]) {
        const input = inputBytes(asset, Math.min(MAX_FILE, MAX_INPUT_TOTAL - inputTotal));
        inputTotal += input.length;
        const png = await normalize(input);
        normalizedTotal += png.length;
        if (normalizedTotal > MAX_INPUT_TOTAL) fail("input_invalid");
        inputs.push(hash(input));
        normalized.push(png);
      }
    } catch { fail("input_invalid"); }

    const intent = { revision: 1, id, inputDigests: inputs, normalizedDigests: normalized.map(hash),
      promptDigest: hash(prompt), settings, ...(nativePromoStory ? { output: "promo-story-native-1008-1792-v1" } :
        privateStory ? { output: "story-1080-1920-v1" } : {}) };
    const inputHash = hash(JSON.stringify(intent));
    const folder = path.join(directory, id);
    const journal = path.join(folder, "request.json");
    const receipt = path.join(folder, "response.bin");
    const destination = path.join(folder, "master.png");
    privateDirectory(directory);
    privateDirectory(folder);
    const intentBytes = Buffer.from(JSON.stringify({ ...intent, inputHash }));

    // Only the process that creates this journal can contact the provider. A timeout or
    // restart without a saved response leaves the attempt uncertain and prohibits a resend.
    let claimed = false;
    if (!fs.existsSync(journal)) {
      if (typeof apiKey !== "string" || !apiKey.trim()) fail("key_unavailable");
      if (fs.existsSync(receipt) || fs.existsSync(destination)) fail("storage_invalid");
      try { saveExclusive(journal, intentBytes); claimed = true; }
      catch (error) { if (error.code !== "EEXIST") throw error; }
    }
    if (!readBounded(journal, 16384).equals(intentBytes)) fail("conflict");

    if (claimed) {
      try {
        const body = new FormData();
        for (const [key, value] of Object.entries(settings)) body.set(key, value);
        body.set("prompt", prompt);
        normalized.forEach((bytes, index) => body.append("image[]", new Blob([bytes], { type: "image/png" }),
          index === photos.length ? "logo-cliente.png" : photos.length === 1 ? "imagem-cliente.png" :
            `imagem-cliente-${String(index + 1).padStart(2, "0")}.png`));
        const response = await fetchImpl("https://api.openai.com/v1/images/edits", { method: "POST", redirect: "error",
          signal: AbortSignal.timeout(180000), headers: { Authorization: `Bearer ${apiKey}` }, body });
        const raw = await readResponse(response);
        saveImmutable(receipt, Buffer.concat([Buffer.from(`${inputHash}\n${hash(raw)}\n`), raw]));
      } catch { fail("attempt_preserved"); }
    }

    if (!fs.existsSync(receipt)) fail("attempt_preserved");
    try {
      const recorded = readBounded(receipt, MAX_FILE + RECEIPT_HEADER_BYTES);
      const raw = recorded.subarray(RECEIPT_HEADER_BYTES);
      const expectedHeader = Buffer.from(`${inputHash}\n${hash(raw)}\n`);
      if (!recorded.subarray(0, RECEIPT_HEADER_BYTES).equals(expectedHeader)) fail("output_invalid");
      let master;
      if (nativePromoStory) {
        const decoder = await pngDecoder(raw, PROMO_STORY_WIDTH, PROMO_STORY_HEIGHT);
        await decoder.stats(); // Decode all pixels before preserving the original PNG bytes.
        master = raw;
      } else {
        master = privateStory ? await createPrivateStory(raw) : await createMaster(raw);
      }
      saveImmutable(destination, master);
      return destination;
    } catch { fail("output_preserved"); }
  }

  return Object.freeze({ produce });
}

module.exports = { createRenderStoryImage, PROMO_STORY_SIZE };
