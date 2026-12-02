"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const sharp = require("sharp");
const billing = require("../src/billing/billing.service");
const plans = require("../src/billing/plans");
const planning = require("../src/company-monthly-planning/planning.service");
const { atomicWriteJson } = require("../src/notifications/fcm-token-store");
const { createEditCalendarService } = require("../src/company-edit-calendar/service");
const { createCalendarGrants } = require("../src/social/calendar/grants");
const { createCalendarSource } = require("../src/social/calendar/source");
const { createRenderStoryOrders } = require("../src/company-assistant/render-story-orders");
const { createRenderStoryImage } = require("../src/company-assistant/render-story-image");
const { createAssistantService, MODELS } = require("../src/company-assistant/service");

test("internal Android Story is delivered once through ordinary admission, with one paid image and no desktop job", async t => {
  const owner = "159911205999", other = "synthetic-other-owner";
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ia4tube-story-orders-"));
  const now = Date.parse("2099-01-16T12:00:00Z");
  const client = { ativo: true, whatsapp: owner, nome_empresa: "Café de teste", ramo: "Cafeteria" };
  billing.applyManualPlanPayment(client, plans.getPlan("i4_combo_10i_4v_v1"), {
    paymentId: "synthetic-plan", paidAt: "2099-01-15T12:00:00Z",
  });
  const clientsFile = path.join(root, "clientes.json");
  const readClients = () => JSON.parse(fs.readFileSync(clientsFile, "utf8"));
  const writeClients = value => atomicWriteJson(clientsFile, value);
  writeClients({ [owner]: client });
  const planningDir = path.join(root, "planning"), ordersDir = path.join(root, "orders");
  const secret = "fixture-only-proof-secret-for-calendar-signatures-01";
  const grants = createCalendarGrants(secret);
  const businessId = randomUUID(), userId = randomUUID();
  const binding = { connectionId: randomUUID(), externalId: "123456789012345", connectionRevision: 1 };
  const observeConnection = async () => ({ accountType: "business", state: "connected", health: "healthy", externalId: binding.externalId });
  const calendar = createEditCalendarService({
    dataDir: root, planningDir, ordersDir, secret, readClients, writeClients, clock: () => now,
    admissionEnabled: true, instagramBonusEnabled: () => true, observeConnection,
    prepareCalendarRequest: async () => ({ planningId, quantity }) => grants.issue({
      companyId: businessId, userId, binding, revision: 2, planningId, quantity,
    }),
  });
  const photo = await sharp({create: { width: 80, height: 80, channels: 3, background: "teal" }}).png().toBuffer();
  const generated = await sharp({create: { width: 1024, height: 1536, channels: 3, background: "#2f3927" }}).png().toBuffer();
  let imageCalls = 0;
  const renderOptions = {
    root: path.join(root, "image"), apiKey: "synthetic", ordersDir, calendar, readClient: owner => readClients()[owner],
    modelId: MODELS.image, clock: () => now, createImage: options => createRenderStoryImage({ ...options,
      fetchImpl: async (url, options) => {
        imageCalls++;
        assert.equal(url, "https://api.openai.com/v1/images/edits");
        assert.equal(options.body.get("model"), "gpt-image-2.5-sunburst");
        assert.equal(options.body.get("quality"), "low");
        assert.equal(options.body.get("size"), "1024x1536");
        return new Response(JSON.stringify({ data: [{ b64_json: generated.toString("base64") }] }));
      },
    }),
  };
  const renderStoryOrders = createRenderStoryOrders(renderOptions);
  const oneStory = { kind: "image", destination: "story" };
  assert(renderStoryOrders.selects(owner, "121", [oneStory]));
  assert(renderStoryOrders.selects(owner, "122", [oneStory]));
  assert(renderStoryOrders.selects(owner, "123", [oneStory]));
  assert(renderStoryOrders.selects(owner, "124", [oneStory]));
  assert(renderStoryOrders.selects(owner, "125", [oneStory]));
  assert(renderStoryOrders.selects(owner, "126", [oneStory]));
  assert(!renderStoryOrders.selects(owner, "120", [oneStory]));
  assert(renderStoryOrders.selects(owner, "127", [oneStory]));
  assert(renderStoryOrders.selects(owner, "128", [oneStory]));
  assert(renderStoryOrders.selects(owner, "129", [oneStory]));
  assert(renderStoryOrders.selects(owner, "130", [oneStory]));
  assert(renderStoryOrders.selects(owner, "131", [oneStory]));
  assert(!renderStoryOrders.selects(owner, "132", [oneStory]));
  assert(!renderStoryOrders.selects(owner, "0124", [oneStory]));
  assert(!renderStoryOrders.selects(owner, undefined, [oneStory]));
  assert(!renderStoryOrders.selects(other, "124", [oneStory]));
  assert(!renderStoryOrders.selects(owner, "124", [{ ...oneStory, kind: "video" }]));
  assert(!renderStoryOrders.selects(owner, "124", [oneStory, { ...oneStory, destination: "both" }]));
  const noKey = createRenderStoryOrders({ ...renderOptions, apiKey: "" });
  const noPaidBalance = createRenderStoryOrders({ ...renderOptions, readClient: () => ({ ativo: true }) });
  assert(!noKey.selects(owner, "124", [oneStory]));
  assert(!noPaidBalance.selects(owner, "124", [oneStory]));

  const auth = { whatsapp: owner, sub: owner, company_id: owner, token_version: 2 };
  const photoId = randomUUID();
  let desktopCalls = 0;
  const assistant = createAssistantService({
    root: path.join(root, "assistant"), apiKey: "synthetic", renderStoryOrders, readClient: owner => readClients()[owner],
    profile: { get: () => ({ profile: { has_logo: true } }), logo: () => photo }, calendar, observeConnection, clock: () => now,
    submitFetch: async () => { desktopCalls++; throw Error("desktop must not receive pilot orders"); },
    fetchImpl: async () => ({
      ok: true, json: async () => ({ status: "completed", usage: { input_tokens: 400, output_tokens: 72 },
        output: [{ content: [{ type: "output_text", text: JSON.stringify({ reply: "Preparei.", photoDescriptions: [],
          items: [{ photoId, photoIds: [photoId], ...oneStory, title: "Oferta da cafeteria", caption: "Espresso da casa",
            imageText: "R$ 14,90", segment: "Cafeteria", visualInstructions: "Paleta verde", date: "2099-01-17", time: "18:30" }],
        }) }] }],
      }),
    }),
  });
  t.after(() => {
    assistant.close(); grants.close(); calendar.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  await assistant.upload(auth, photoId, photo, "foto.png");
  const trialBefore = await calendar.assistantTrialRemaining(auth);
  const draft = (await assistant.message(auth, { requestId: randomUUID(), message: "Crie uma arte para meu espresso", photoIds: [photoId] })).draft;
  const confirmation = { draftId: draft.id, version: draft.version, confirmed: true, items: draft.items.map(({ id, date, time, destination }) =>
    ({ id, date, time, destination, kind: "image" })) };
  const accepted = await assistant.confirm(auth, confirmation, { androidVersion: "126" });
  assert.equal(accepted.status, "queued");
  let campaign;
  for (let repeat = 0; repeat < 80; repeat++) {
    campaign = (await assistant.state(auth)).campaigns.find(entry => entry.id === accepted.campaignId);
    if (campaign?.status !== "queued") break;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  assert.equal(campaign?.status, "sent", JSON.stringify(campaign));
  assert.equal((await assistant.confirm(auth, confirmation, { androidVersion: "121" })).campaignId, accepted.campaignId);
  assert.equal(imageCalls, 1);
  assert.equal(desktopCalls, 0);
  const after = billing.getMediaQuotaStatus(readClients()[owner], new Date(now));
  assert.equal(after.monthly.image.remaining, 9);
  assert.equal(after.monthly.video.remaining, 4);
  assert.equal(await calendar.assistantTrialRemaining(auth), trialBefore);
  const source = createCalendarSource({ dataDir: root, planningDir, ordersDir });
  const [ready] = source.list(owner);
  assert(ready?.imageReady);
  assert.equal(source.list(owner).length, 1);
  assert.deepEqual(planning.listPlanningArtPending({ pedidosDir: ordersDir }).artes, []);
});
