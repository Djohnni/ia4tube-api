"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { fixtureContext } = require("./helpers/publication-atomic-memory-pool");
const { createPostgresConnectorStore } = require("../src/persistence/postgres/social-connector-store");

const scopes = ["instagram_business_basic", "instagram_business_content_publish"];
const mapping = {
  provider: "instagram", digestVersion: "hmac-sha256-app-secret-v1", subjectDigest: "f".repeat(64)
};
function conflict(overrides = {}) {
  return Object.assign(new Error("private database detail"), {
    code: "23505", schema: "ia4tube_social", table: "social_meta_subject_mappings",
    constraint: "social_meta_subject_mappings_subject_global_unique"
  }, overrides);
}

// Exercise the real store and transaction wrapper. Model PostgreSQL's aborted
// transaction state so a claim without a preceding rollback cannot succeed.
function fixture({ insertError, claimError, claimRows = [{ claimed: true }], insertCount = 1 } = {}) {
  const { context } = fixtureContext("synthetic-relink");
  const connectionId = randomUUID();
  const credential = {
    id: randomUUID(), credentialType: "instagram_user_access_token",
    ciphertext: Buffer.alloc(16), nonce: Buffer.alloc(12), authTag: Buffer.alloc(16),
    keyVersion: "test", aadVersion: 1, expiresAt: new Date(Date.now() + 3600000)
  };
  const calls = [];
  const rows = (...values) => ({ rows: values, rowCount: values.length });
  let aborted = false;
  const client = {
    release() {},
    async query(sql, args = []) {
      const q = sql.replace(/\s+/g, " ").trim();
      calls.push(q);
      if (q === "ROLLBACK" || q === "ROLLBACK TO SAVEPOINT instagram_subject_mapping") {
        aborted = false;
        return rows();
      }
      assert.equal(aborted, false, "transaction must be recovered before continuing");
      if (["BEGIN", "COMMIT", "SAVEPOINT instagram_subject_mapping",
        "RELEASE SAVEPOINT instagram_subject_mapping"].includes(q)) return rows();
      if (/^(SET LOCAL ROLE |SELECT set_config\(|SELECT pg_advisory_xact_lock\()/.test(q)) return rows();
      if (q.startsWith("SELECT id FROM ia4tube_social.social_publications")) return rows();
      if (q.startsWith("SELECT connection.company_id")) {
        const pending = q.endsWith("FOR UPDATE OF connection");
        return rows({ id: connectionId, company_id: context.companyId, provider: context.provider,
          status: pending ? "authorization_pending" : "connected", revision: pending ? 1 : 2 });
      }
      if (q.startsWith("UPDATE ia4tube_social.social_connections ")) return rows({ id: connectionId });
      if (q.startsWith("INSERT INTO ia4tube_social.social_external_accounts ")) return rows({ id: args[1] });
      if (q.startsWith("INSERT INTO ia4tube_social.social_encrypted_credentials ")) {
        return rows({ id: credential.id, credential_type: credential.credentialType, key_version: "test",
          aad_version: 1, revision: 1, expires_at: credential.expiresAt });
      }
      if (q.startsWith("INSERT INTO ia4tube_social.social_meta_subject_mappings ")) {
        assert.match(q, /ON CONFLICT \(company_id,provider,subject_digest\) DO UPDATE/);
        assert.deepEqual(args, [context.companyId, context.provider, mapping.subjectDigest,
          mapping.digestVersion, context.userId, connectionId]);
        if (insertError) { aborted = true; throw insertError; }
        return { rowCount: insertCount };
      }
      if (q.startsWith("SELECT ia4tube_instagram_relink.")) {
        assert.equal(q, "SELECT ia4tube_instagram_relink.claim($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5::text) AS claimed");
        assert.deepEqual(args, [context.companyId, context.userId, connectionId, credential.id, mapping.subjectDigest]);
        if (claimError) throw claimError;
        return rows(...claimRows);
      }
      if (/^UPDATE ia4tube_social\.social_(external_accounts|encrypted_credentials|meta_subject_mappings|connection_scopes) /.test(q) ||
          /^INSERT INTO ia4tube_social\.social_(connection_scopes|audit_events) /.test(q)) return rows();
      assert.fail("Unexpected SQL statement: " + q);
    }
  };
  const scope = createPostgresConnectorStore({ pool: { async connect() { return client; } } }).scope(context);
  const activate = (options = { subjectMapping: mapping, grantedScopes: scopes }) =>
    scope.runExclusive(tx => tx.activateConnectionWithCredential({
      id: connectionId, provider: context.provider, companyId: context.companyId, state: "connected", revision: 2,
      account: { externalId: "12345678", username: "fixture", displayName: null, accountType: "business" }
    }, 1, credential, options));
  const control = () => calls.filter(q => /SAVEPOINT|instagram_relink|^COMMIT$|^ROLLBACK$/.test(q));
  return { activate, calls, control };
}

test("regular activation keeps the tenant upsert and never calls claim", async () => {
  const f = fixture();
  assert.equal((await f.activate()).connection.state, "connected");
  assert.deepEqual(f.control(), [
    "SAVEPOINT instagram_subject_mapping", "RELEASE SAVEPOINT instagram_subject_mapping", "COMMIT"
  ]);
  const plain = fixture();
  await plain.activate({ grantedScopes: scopes });
  assert.deepEqual(plain.control(), ["COMMIT"]);
});

test("only the global subject collision rolls back to the savepoint before claiming once", async () => {
  const f = fixture({ insertError: conflict() });
  const activated = await f.activate({ subjectMapping: mapping, grantedScopes: [...scopes].reverse() });
  assert.equal(activated.connection.state, "connected");
  assert.deepEqual(activated.grantedScopes, scopes);
  assert.deepEqual(f.control(), [
    "SAVEPOINT instagram_subject_mapping", "ROLLBACK TO SAVEPOINT instagram_subject_mapping",
    "SELECT ia4tube_instagram_relink.claim($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5::text) AS claimed",
    "RELEASE SAVEPOINT instagram_subject_mapping", "COMMIT"
  ]);
  assert.equal(f.calls.filter(q => q.startsWith("INSERT INTO ia4tube_social.social_audit_events ")).length, 2);
});

test("refused or malformed claims fail safely and roll back the entire activation", async () => {
  for (const claimRows of [[], [{ claimed: false }], [{ claimed: "true" }], [{ claimed: null }],
    [{ claimed: 1 }], [{}], [{ claimed: true }, { claimed: true }]]) {
    const f = fixture({ insertError: conflict(), claimRows });
    await assert.rejects(f.activate(), { code: "idempotency_conflict", message: "Operacao social recusada." });
    assert.equal(f.calls.at(-1), "ROLLBACK");
    assert.equal(f.calls.some(q => /social_connection_scopes|social_audit_events|^COMMIT$/.test(q)), false);
  }
});

test("other errors pass through without claiming or committing", async () => {
  for (const fields of [{ code: "40001" }, { schema: "other" }, { table: "other" },
    { constraint: "social_meta_subject_mappings_active_connection_unique" }, { constraint: undefined }]) {
    const insertError = conflict(fields);
    const f = fixture({ insertError });
    await assert.rejects(f.activate(), error => error === insertError);
    assert.deepEqual(f.control(), ["SAVEPOINT instagram_subject_mapping", "ROLLBACK"]);
  }
  const claimError = Object.assign(new Error("missing function"), { code: "42883" });
  const f = fixture({ insertError: conflict(), claimError });
  await assert.rejects(f.activate(), error => error === claimError);
  assert.equal(f.calls.at(-1), "ROLLBACK");
  const empty = fixture({ insertCount: 0 });
  await assert.rejects(empty.activate(), { code: "idempotency_conflict" });
  assert.deepEqual(empty.control(), ["SAVEPOINT instagram_subject_mapping", "ROLLBACK"]);
});

test("no claim without both Instagram grants and the supported provider and digest version", async () => {
  for (const grantedScopes of [undefined, [], [scopes[0]], [scopes[1]], [scopes[0], scopes[0]]]) {
    const insertError = conflict();
    const f = fixture({ insertError });
    await assert.rejects(f.activate({ subjectMapping: mapping, grantedScopes }), error => error === insertError);
    assert.deepEqual(f.control(), ["ROLLBACK"]);
  }
  for (const metadata of [{ provider: "other" }, { digestVersion: "unknown" }]) {
    const f = fixture({ insertError: conflict() });
    await assert.rejects(f.activate({ subjectMapping: { ...mapping, ...metadata }, grantedScopes: scopes }),
      { code: "connector_contract_invalid" });
    assert.deepEqual(f.control(), ["ROLLBACK"]);
  }
});
