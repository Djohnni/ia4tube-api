"use strict";

const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const sharp = require("sharp");
const { createRenderStoryImage } = require("../src/company-assistant/render-story-image");

function tempRoot(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "ia4tube-story-test-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return path.join(directory, "nested", "private");
}

function solid(width, height, background) {
  return sharp({ create: { width, height, channels: 3, background } }).png().toBuffer();
}

async function inputs() {
  return { requestId: randomUUID(), photos: [await solid(100, 90, "#012345")],
    logo: await solid(12, 15, "#cc7700"), prompt: "Arte de teste iA4tube" };
}

test("produces the delivery master and recovers its receipt without another generation", async t => {
  const root = tempRoot(t), args = await inputs();
  const left = await solid(512, 1536, "#22aa99"), right = await solid(512, 1536, "#ee3010");
  const source = await sharp({ create: { width: 1024, height: 1536, channels: 3, background: "#000000" } })
    .composite([{ input: left, top: 0, left: 0 }, { input: right, top: 0, left: 512 }]).png().toBuffer();
  let calls = 0;
  const fetchImpl = async (_url, { body }) => {
    calls++;
    assert.equal(body.get("size"), "1024x1536");
    assert.equal(body.get("model"), "gpt-image-2.5-sunburst");
    assert.equal(body.get("quality"), "low");
    assert.equal(body.get("n"), "1");
    assert.deepEqual(body.getAll("image[]").map(file => file.name), ["imagem-cliente.png", "logo-cliente.png"]);
    return new Response(JSON.stringify({ data: [{ b64_json: source.toString("base64") }] }));
  };
  const output = await createRenderStoryImage({ root, apiKey: "fake-key", fetchImpl }).produce(args);
  const { data, info } = await sharp(output).raw().toBuffer({ resolveWithObject: true });
  assert.deepEqual([info.width, info.height, info.channels], [1152, 1440, 3]);
  const pixel = x => [...data.subarray(x * 3, x * 3 + 3)];
  assert.deepEqual(pixel(0), pixel(96));
  assert.deepEqual(pixel(1055), pixel(1151));
  assert.notDeepEqual(pixel(0), pixel(1151));
  fs.unlinkSync(output);
  const restarted = createRenderStoryImage({ root, fetchImpl });
  assert.equal(await restarted.produce(args), output);
  await assert.rejects(restarted.produce({ ...args, prompt: "Outra arte" }), { code: "assistant_render_story_conflict" });
  assert.equal(calls, 1);
});

test("preserves a paid attempt when the provider response is uncertain", async t => {
  const root = tempRoot(t), args = await inputs();
  let calls = 0;
  const fetchImpl = async () => { calls++; throw new Error("simulated timeout"); };
  const run = () => createRenderStoryImage({ root, apiKey: "fake-key", fetchImpl }).produce(args);
  await assert.rejects(run(), { code: "assistant_render_story_attempt_preserved" });
  await assert.rejects(run(), { code: "assistant_render_story_attempt_preserved" });
  assert.equal(calls, 1);
});
