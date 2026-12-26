"use strict";
const { test, mock } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { readFileSync } = require("node:fs");
const { createSocialAuthAdapter, isAuthenticatedSocialPrincipal } = require("../src/social/auth-adapter");
const { createCalendarGrants } = require("../src/social/calendar/grants");
const { createCalendarSubmissions } = require("../src/social/calendar/imports/calendar-submissions");
const { createImportAccessPolicy } = require("../src/social/calendar/imports/access-policy");
const { calendarConnectionFromDetails } = require("../src/social/calendar/connection");
const { dateTime } = require("../src/social/calendar/model");
const { LIMITS } = require("../src/social/calendar/imports/policy");
const inspector = require("../src/company-monthly-planning/ready-video");
const nativeHash = crypto.createHash;
const hash = value => nativeHash("sha256").update(value).digest("hex");
const fixtureEmail = "owner@example.invalid";
const keys = crypto.generateKeyPairSync("ed25519");
const bytes = readFileSync(__filename);

// Isolated test process. Substitute only the fixed account fingerprint, public key
// and metadata reader during module import. Signature verification stays real.
function loadService() {
  const stubs = [
    mock.method(crypto, "createPublicKey", () => keys.publicKey),
    mock.method(crypto, "createHash", algorithm => {
      const h = nativeHash(algorithm), update = h.update.bind(h);
      h.update = part => part === fixtureEmail
        ? { digest: () => "9aab768b480366cbdcd6f62f3b646812f29c11073fb5b37eeb7c3790e6f716b9" }
        : update(part);
      return h;
    }),
    mock.method(inspector, "inspectReadyVideo", () => ({ width: 1080, height: 1920, hasAudio: true, durationSeconds: 30 }))
  ];
  try { return require("../src/operator-ready-mp4/service"); }
  finally { for (const stub of stubs) stub.mock.restore(); }
}
const { execute, input, consume } = loadService();
function signed(overrides = {}, now = Date.now()) {
  const fields = { account: "hidroponia-ascurra", caption: "Teste de vídeo", sha256: hash(bytes),
    date: new Date(now + 3 * 86400000).toISOString().slice(0, 10), time: "10:12", ...overrides };
  const at = String(Math.floor(now / 1000));
  const id = hash(["op1", fields.account, fields.date, fields.time, fields.sha256].join("|"));
  const data = Buffer.from(["reel-v1", at, id, hash(fields.caption.trim())].join("|"));
  const proof = crypto.sign(null, data, keys.privateKey).toString("base64url");
  return { fields, headers: { "x-operator-proof": proof, "x-operator-at": at },
    file: { mimetype: "video/mp4", size: bytes.length, path: __filename } };
}

function fixture() {
  const subject = "google_synthetic", identity = { companyId: crypto.randomUUID(), userId: crypto.randomUUID() };
  const env = { ENVIRONMENT: "production", PUBLIC_API_BASE_URL: "https://ia4tube-api.onrender.com",
    SOCIAL_READY_VIDEO_IMPORTS_ENABLED: "true", SOCIAL_READY_VIDEO_ALLOWED_SUBJECTS_JSON: JSON.stringify([subject]),
    SOCIAL_PERSISTENCE_ENABLED: "true", SOCIAL_CALENDAR_ENABLED: "true", SOCIAL_INSTAGRAM_ENABLED: "true" };
  const client = { ativo: true, login_tipo: "google", google_id: "synthetic", email: fixtureEmail };
  const owner = { ...identity, role: "owner", identityDerivationVersion: "v1" };
  const details = { id: crypto.randomUUID(), revision: 5, state: "connected", health: "healthy",
    activeCredentialId: crypto.randomUUID(), grantedScopes: ["instagram_business_basic", "instagram_business_content_publish"],
    account: { externalId: "1234567890", username: "@hidroponia_ascurra", accountType: "business" } };
  const connection = () => calendarConnectionFromDetails(details);
  const state = { schema: 1, jobs: {}, preferences: { enabled: true, revision: 2, binding: connection().binding } };
  const auth = createSocialAuthAdapter();
  const ports = {
    config: { environment: "production", publicOrigin: env.PUBLIC_API_BASE_URL, enabled: true, instagramEnabled: true,
      externalConnectionEnabled: true, externalPublicationEnabled: true, productionOperations: { subjects: [identity] } },
    identity(a, b) { assert.equal(a, subject); assert.equal(b, subject); return { ...identity, derivationVersion: "v1" }; },
    auth: { fromVerifiedOperatorReel(grant) {
      assert.equal(consume({ ...grant }), false);
      const principal = auth.fromVerifiedOperatorReel(grant);
      assert.equal(consume(grant), false);
      assert.equal(principal.tokenVersion, null);
      return principal;
    } },
    connectorStore: { scope(ctx) {
      assert.equal(ctx.companyId, identity.companyId);
      assert.equal(ctx.userId, identity.userId);
      return { getCurrentConnectionDetails: async () => details };
    } }
  };
  const store = { update: async (company, fn) => { assert.equal(company, identity.companyId); return fn(state); } };
  const accessPolicy = createImportAccessPolicy({ mode: "ready_video", allowedOwners: [{ ...identity, audience: "customers" }] });
  const row = { ...identity, uploadId: crypto.randomUUID(), assetId: crypto.randomUUID(), state: "uploading",
    kind: "video", mimeType: "video/mp4", sha256: hash(bytes), sizeBytes: bytes.length, chunkBytes: LIMITS.chunkBytes, partCount: 1 };
  const authorizationId = crypto.randomUUID(), stats = { submissions: 0, writes: 0 };
  const submissions = createCalendarSubmissions({ store, accessPolicy, grants: createCalendarGrants(crypto.randomBytes(32)),
    uploadStore: { update: async (_, fn) => fn({ uploads: { [row.uploadId]: row } }) },
    resolveConnection: connection, preparation: { status: async () => ({ currentRevision: 0 }) } });
  const service = {
    ready: true, allowed: ctx => Boolean(accessPolicy.resolve(ctx)), canAdmit: () => true,
    contextForPrincipal(principal) {
      assert.ok(isAuthenticatedSocialPrincipal(principal));
      assert.equal(principal.audience, "operator_ready_reel");
      return Object.freeze({ authenticated: true, companyId: principal.companyId, userId: principal.userId });
    },
    scheduling: { store, capabilities: { networkDelivery: true },
      status: job => job.phase === "ready" ? "scheduled" : job.phase },
    submissions: { async request(ctx, request) { stats.submissions++; return submissions.request(ctx, request); } },
    upload: {
      async start(ctx, data) {
        assert.equal(ctx.mediaTransport, undefined);
        assert.match(data.idempotencyKey, /^op_u_[a-f0-9]{64}$/);
        assert.equal(data.uploadMode, undefined);
        return row;
      },
      resume: async () => ({ ...row, completedParts: [] }),
      authorizePart: async (_, part) => ({ ...part, authorizationId, sizeBytes: bytes.length }),
      resolvePart: async () => ({ method: "PUT", sizeBytes: bytes.length,
        url: "https://ia4tube-api.onrender.com/v1/social/calendar/imports/bytes/" + authorizationId,
        headers: { "content-length": String(bytes.length), "content-md5": nativeHash("md5").update(bytes).digest("base64"),
          "x-amz-checksum-sha256": nativeHash("sha256").update(bytes).digest("base64") } }),
      async complete() {
        row.state = "uploaded";
        row.verification = { sha256: row.sha256, sizeBytes: bytes.length, mimeType: row.mimeType };
        return row;
      }
    },
    transfer: { available: true, async acceptPart(part) {
      assert.equal(part.authorizationId, authorizationId);
      const chunks = [];
      for await (const chunk of part.stream) chunks.push(chunk);
      assert.deepEqual(Buffer.concat(chunks), bytes);
      stats.writes++;
      return { partNumber: 1, sizeBytes: bytes.length, sha256: row.sha256 };
    } }
  };
  const runtime = { calendar: { imports: service }, companies: { findActiveOwner: async ids => {
    assert.deepEqual(ids, identity); return owner;
  } } };
  const deps = { env, ports, runtime, readClients: () => ({ [subject]: client }) };
  return { deps, client, owner, state, service, details, stats, row };
}

test("operator signature binds the account, time, source and caption, and expires", () => {
  const { fields, headers } = signed();
  assert.match(input(fields, headers).id, /^[a-f0-9]{64}$/);
  for (const changed of [{ time: "10:13" }, { sha256: hash("changed") }, { caption: "Changed" }]) {
    assert.throws(() => input({ ...fields, ...changed }, headers), { code: "op_proof" });
  }
  assert.throws(() => input(fields, headers, Date.now() + 181000), { code: "op_proof" });
  for (const changed of [{ account: "other" }, { companyId: crypto.randomUUID() }, { targets: "story" }]) {
    assert.throws(() => input({ ...fields, ...changed }, headers), { code: "op_fields" });
  }
  assert.throws(() => createSocialAuthAdapter().fromVerifiedOperatorReel({}), { code: "social_authenticated_principal_invalid" });
});

test("only the configured active owner with consent, publish scope and open gates is eligible", async () => {
  const result = await execute(fixture().deps, "accounts");
  assert.deepEqual(result.accounts.map(item => item.id), ["hidroponia-ascurra"]);
  for (const [change, code] of [
    [f => f.client.email = "other@example.invalid", "op_ineligible"],
    [f => f.client.ativo = false, "op_ineligible"],
    [f => f.owner.role = "member", "op_ineligible"],
    [f => f.owner.userId = crypto.randomUUID(), "op_ineligible"],
    [f => f.details.grantedScopes.pop(), "op_destination"],
    [f => f.details.account.username = "another", "op_destination"],
    [f => f.state.preferences.enabled = false, "op_consent"],
    [f => f.service.canAdmit = () => false, "op_ineligible"],
    [f => f.service.scheduling.capabilities.networkDelivery = false, "op_unavailable"],
    [f => f.deps.ports.config.externalPublicationEnabled = false, "op_gate"],
    [f => f.deps.ports.config.productionOperations.subjects = [], "op_gate"]
  ]) {
    const f = fixture(); change(f);
    await assert.rejects(execute(f.deps, "schedule", signed()), { code });
    assert.deepEqual(f.stats, { submissions: 0, writes: 0 });
  }
});

test("disk transfer feeds an actual calendar submission once, and a retry preserves the latest receipt", async () => {
  const { deps, stats, state, row } = fixture(), request = signed();
  const accepted = await execute(deps, "schedule", request);
  assert.equal(accepted.state, "accepted");
  assert.equal(accepted.calendarItemId, null);
  assert.equal(accepted.automatic, false);
  assert.deepEqual(await execute(deps, "schedule", request), accepted);
  const [submission] = Object.values(state.importSubmissions);
  assert.equal(submission.request.idempotencyKey, "op_s_" + accepted.id);
  assert.deepEqual(submission.request.selection.targets, ["reel"]);
  assert.equal(submission.request.selection.audioMode, "original");
  assert.equal(submission.request.schedule.timeZone, "America/Sao_Paulo");
  await assert.rejects(execute(deps, "schedule", signed({ caption: "Conflicting caption" })), { code: "op_taken" });
  const job = state.jobs[submission.id] = { id: submission.id, phase: "ready", sourceKind: "upload",
    destination: "reel", automaticEnabled: true, authorization: { binding: state.preferences.binding },
    import: { userId: row.userId, assetId: row.assetId, sourceSha256: row.sha256, operational: true } };
  submission.state = "scheduled";
  const status = () => execute(deps, "status", { id: accepted.id });
  const scheduled = await status();
  assert.equal(scheduled.calendarItemId, submission.id);
  assert.equal(scheduled.automatic, true);
  assert.equal(scheduled.state, "scheduled");
  job.automaticEnabled = false;
  assert.equal((await status()).state, "attention");
  job.phase = "cancelled";
  assert.equal((await execute(deps, "schedule", request)).state, "cancelled");
  assert.deepEqual(stats, { writes: 1, submissions: 1 });
  submission.userId = crypto.randomUUID();
  await assert.rejects(status(), { code: "op_not_found" });
});

test("slot collisions, source mismatches and a revoked connection block new submissions", async () => {
  const first = fixture(), request = signed();
  first.state.jobs.existing = { phase: "ready", scheduledAt: dateTime(request.fields.date, request.fields.time) };
  await assert.rejects(execute(first.deps, "schedule", request), { code: "op_taken" });
  assert.equal(first.stats.writes, 0);
  const next = fixture();
  await assert.rejects(execute(next.deps, "schedule", signed({ sha256: hash("different") })), { code: "op_media" });
  const complete = next.service.upload.complete;
  next.service.upload.complete = async () => { next.details.revision++; return complete(); };
  await assert.rejects(execute(next.deps, "schedule", request), { code: "op_destination" });
  assert.deepEqual(next.stats, { writes: 1, submissions: 0 });
});
