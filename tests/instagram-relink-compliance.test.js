"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { createMetaComplianceService } = require("../src/social/compliance/meta-compliance-service");
const { createMetaSignedRequestVerifier } = require("../src/social/compliance/meta-signed-request");
const { createPostgresMetaComplianceRepository } = require("../src/persistence/postgres/meta-compliance-repository");

const transfer = new Date("2026-12-25T10:00:00.850Z");
const clock = () => Date.parse("2026-12-25T10:05:00.000Z");

function fixture(t, relinkedAt = transfer) {
  const mapping = {
    company_id: crypto.randomUUID(), user_id: crypto.randomUUID(),
    connection_id: crypto.randomUUID(), status: "active", relinked_at: relinkedAt
  };
  const requests = new Map();
  const audits = [];
  const changes = [];
  const client = {
    release() {},
    async query(sql, values) {
      const rows = (...records) => ({ rows: records, rowCount: records.length });
      if (/^(BEGIN|COMMIT|ROLLBACK|SET LOCAL ROLE|SELECT pg_advisory_xact_lock)/.test(sql)) return rows();
      if (sql.startsWith("SELECT set_config")) {
        assert.deepEqual(values, [mapping.company_id]);
        return rows();
      }
      if (sql.includes("resolve_meta_subject_mapping")) return rows(mapping);
      if (sql.includes("resolve_compliance_status")) {
        const found = [...requests.values()].find(row => row.confirmation_code_digest === values[0]);
        return found ? rows({status: found.status}) : rows();
      }
      if (sql.includes("FROM ia4tube_social.social_compliance_requests")) {
        return requests.has(values[2]) ? rows(requests.get(values[2])) : rows();
      }
      if (sql.includes("FROM ia4tube_social.social_meta_subject_mappings")) {
        assert.match(sql, /FOR UPDATE OF mapping/);
        for (const column of ["company_id", "provider", "connection_id"]) {
          assert.ok(sql.includes("receipt." + column + "=mapping." + column));
        }
        assert.ok(sql.includes("receipt.action='social.instagram.relink_received'"));
        assert.ok(sql.includes("receipt.outcome='succeeded'"));
        assert.ok(sql.includes("receipt.occurred_at=mapping.created_at"));
        return rows(mapping);
      }
      if (sql.startsWith("INSERT INTO ia4tube_social.social_compliance_requests")) {
        const [company, id, provider, kind, key, subject_digest, user_id, connection_id,
          confirmation_code, confirmation_code_digest, requestedAt] = values;
        assert.equal(company, mapping.company_id);
        assert.equal(requestedAt, new Date(clock()).toISOString());
        requests.set(key, {id, provider, kind, subject_digest, user_id, connection_id,
          confirmation_code, confirmation_code_digest, status: "processing"});
        return rows();
      }
      if (sql.startsWith("DELETE FROM ia4tube_social.social_encrypted_credentials")) {
        assert.ok(sql.includes("oauth_transaction_id"));
        changes.push("credential");
        return rows({id: crypto.randomUUID()});
      }
      if (sql.startsWith("UPDATE ia4tube_social.social_connections")) {
        changes.push("connection");
        return rows();
      }
      if (sql.startsWith("UPDATE ia4tube_social.social_meta_subject_mappings")) {
        mapping.status = "revoked";
        changes.push("mapping");
        return rows();
      }
      if (sql.startsWith("INSERT INTO ia4tube_social.social_audit_events")) {
        audits.push({action: values[6], details: values[7]});
        return rows();
      }
      if (sql.startsWith("UPDATE ia4tube_social.social_compliance_requests")) {
        const request = [...requests.values()].find(row => row.id === values[1]);
        Object.assign(request, {status: "completed", details: values[3], deleted: values[4]});
        return rows(request);
      }
      assert.fail("Unexpected SQL: " + sql);
    }
  };
  const appSecret = crypto.randomBytes(32);
  const repository = createPostgresMetaComplianceRepository({
    appSecret, pool: {connect: async () => client}
  });
  const signedRequestVerifier = createMetaSignedRequestVerifier({appSecret, clock});
  t.after(() => {
    appSecret.fill(0);
    signedRequestVerifier.destroy();
    repository.destroy();
  });
  const service = createMetaComplianceService({
    signedRequestVerifier, repository, clock, publicStatusBaseUrl: "https://example.invalid/status"
  });
  function request(offsetSeconds) {
    const payload = Buffer.from(JSON.stringify({
      algorithm: "HMAC-SHA256", user_id: "123456789",
      issued_at: Math.floor(transfer.getTime() / 1000) + offsetSeconds
    })).toString("base64url");
    const signature = crypto.createHmac("sha256", appSecret).update(payload).digest("base64url");
    return {signedRequest: signature + "." + payload};
  }
  return {service, repository, request, requests, audits, changes, mapping};
}

for (const kind of ["data_deletion", "deauthorization"]) {
  const method = kind === "data_deletion" ? "handleDataDeletion" : "handleDeauthorization";
  test("late " + kind + " confirms the old grant once and preserves the new grant", async t => {
    const {service, request, requests, audits, changes, mapping} = fixture(t);
    const old = request(-1);
    const result = await service[method](old);
    assert.equal(result.tokenMaterialsDeleted, 0);
    assert.equal(result.replayed, false);
    const replay = await service[method](old);
    assert.equal(replay.replayed, true);
    assert.equal(replay.confirmationCode, result.confirmationCode);
    assert.equal(replay.statusUrl, result.statusUrl);
    assert.deepEqual(await service.getStatus(result), {status: "completed"});
    assert.equal(requests.size, 1);
    const [saved] = requests.values();
    assert.equal(saved.details, "pre_relink_material_absent");
    assert.equal(saved.deleted, 0);
    assert.deepEqual(audits, [{action: "social.compliance." + kind, details: saved.details}]);
    assert.equal(mapping.status, "active");
    assert.deepEqual(changes, []);

    const current = request(1);
    const valid = await service[method](current);
    assert.equal(valid.tokenMaterialsDeleted, 1);
    assert.notEqual(valid.confirmationCode, result.confirmationCode);
    assert.equal((await service[method](current)).confirmationCode, valid.confirmationCode);
    assert.deepEqual(changes, ["credential", "connection", "mapping"]);
    assert.equal(audits.length, 2);
  });
}

test("a request in the same second as the transfer still revokes the current grant", async t => {
  const {service, request, changes} = fixture(t);
  await service.handleDataDeletion(request(0));
  assert.deepEqual(changes, ["credential", "connection", "mapping"]);
});

test("without a matching transfer receipt, even an earlier request follows normal deletion", async t => {
  const {service, request, changes} = fixture(t, null);
  await service.handleDataDeletion(request(-1));
  assert.deepEqual(changes, ["credential", "connection", "mapping"]);
});

test("a malformed transfer timestamp cannot cause a revocation or false confirmation", async t => {
  const {service, request, requests, changes} = fixture(t, "invalid");
  await assert.rejects(service.handleDataDeletion(request(-1)), {code: "meta_compliance_repository_invalid"});
  assert.equal(requests.size, 0);
  assert.deepEqual(changes, []);
});

test("legacy repository calls without issue time are accepted only for ordinary bindings", async t => {
  const {repository, mapping, changes, requests} = fixture(t);
  const input = {
    companyId: mapping.company_id, userId: mapping.user_id, connectionId: mapping.connection_id,
    provider: "instagram", kind: "data_deletion", occurredAt: new Date(clock()).toISOString(),
    eventKey: "a".repeat(64), subjectDigest: "b".repeat(64), candidateConfirmationCode: "c".repeat(32)
  };
  await assert.rejects(repository.executeComplianceRequest(input), {code: "meta_compliance_repository_invalid"});
  assert.equal(requests.size, 0);
  assert.deepEqual(changes, []);
  mapping.relinked_at = null;
  await repository.executeComplianceRequest(input);
  assert.deepEqual(changes, ["credential", "connection", "mapping"]);
});
