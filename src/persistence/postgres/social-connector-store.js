"use strict";

const crypto = require("node:crypto");
const { withTransaction } = require("./pool");
const { requireSafeLabel } = require("./validation");
const { connectionDetailsSelect, currentConnectionDetailsSelect } = require("./social-connection-read-sql");
const { assertInternalConnectorAudit } = require("./social-connector-audit");
const { lockSocialConnection, assertNoPendingPublications } = require("./social-publication-guard");
const {
  normalizeConnectionBinding, assertSameConnectionBinding,
  createPublicationIntent, assertStoredPublicationRequestHash
} = require("../../social/publication/connection-binding");
const {
  requireConnectorContext,
  requireUuid
} = require("../../social/connectors/contract");
const {
  CONNECTION_STATES,
  PUBLICATION_STATES,
  assertPublicationConfirmation,
  isSafeProviderReference,
  transitionConnectionState,
  transitionPublicationState
} = require("../../social/connectors/states");
const {
  ERROR_DEFINITIONS,
  connectorFail
} = require("../../social/connectors/errors");

const CAPABILITIES = new Set([
  "beginAuthorization",
  "discoverAccount",
  "publishImage",
  "getPublicationStatus",
  "disconnect"
]);
const BLOCKING_CONNECTION_STATES = Object.freeze([
  "pending",
  "active",
  "authorization_pending",
  "connected",
  "reconnect_required",
  "disconnecting"
]);
const PROFESSIONAL_ACCOUNT_TYPES = new Set(["business", "creator"]);
const ERROR_CODES = new Set(Object.keys(ERROR_DEFINITIONS));
const LOCAL_CONNECTION_HEALTH = new Set([
  "authorization_pending",
  "disconnected",
  "disconnecting",
  "failed",
  "healthy",
  "reconnect_required"
]);
const PUBLICATION_ATTEMPT_STATES = new Set([
  "started",
  "provider_confirming",
  "published",
  "failed_temporary",
  "failed_permanent"
]);
const SHA256_PATTERN = /^[0-9a-f]{64}$/;
const SAFE_CODE_PATTERN = /^[a-z][a-z0-9_]{0,99}$/;
const KEY_VERSION_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,49}$/;
const SENSITIVE_KEY_PATTERN =
  /(access.?token|refresh.?token|password|secret|authorization.?header|oauth.?code|ciphertext|private.?key|api.?key)/i;
const PERSISTED_CONNECTION_STATE = Object.freeze({
  pending: "authorization_pending",
  active: "connected",
  expired: "reconnect_required",
  revoked: "disconnected",
  error: "failed",
  disconnected: "disconnected",
  authorization_pending: "authorization_pending",
  connected: "connected",
  reconnect_required: "reconnect_required",
  disconnecting: "disconnecting",
  failed: "failed"
});
const APP_REVIEW_PROVIDER = "instagram";
const APP_REVIEW_STALE_MINUTES = 10;
const PUBLICATION_SCOPES = Object.freeze(["instagram_business_basic", "instagram_business_content_publish"]);

function requirePublicationScopes(connection) {
  if (!Array.isArray(connection?.grantedScopes) || connection.grantedScopes.length !== PUBLICATION_SCOPES.length ||
      PUBLICATION_SCOPES.some((scope) => !connection.grantedScopes.includes(scope))) connectorFail("permission_missing");
}

function strictObject(value, allowedKeys) {
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    Object.getPrototypeOf(value) !== Object.prototype
  ) {
    connectorFail("connector_contract_invalid");
  }
  for (const key of Object.keys(value)) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!allowedKeys.includes(key) || !descriptor || descriptor.get || descriptor.set) {
      connectorFail("connector_contract_invalid");
    }
  }
  return value;
}

function uuid(value) {
  try {
    return requireUuid(value);
  } catch {
    connectorFail("connector_contract_invalid");
  }
}

function appReviewOperationReference(publicationId) {
  return `igo:${uuid(publicationId).replaceAll("-", "").toLowerCase()}`;
}

function appReviewReconciliationDigest(publicationId, providerReference) {
  return crypto.createHash("sha256").update(JSON.stringify({
    providerReference,
    publicationId: uuid(publicationId)
  }), "utf8").digest("hex");
}

function positiveInteger(value) {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    connectorFail("connector_contract_invalid");
  }
  return parsed;
}

function nonNegativeInteger(value) {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    connectorFail("resource_unavailable");
  }
  return parsed;
}

function digest(value) {
  if (
    typeof value !== "string" ||
    value !== value.toLowerCase() ||
    !SHA256_PATTERN.test(value)
  ) {
    connectorFail("connector_contract_invalid");
  }
  return value;
}

function safeText(value, { max = 500, optional = false } = {}) {
  if (optional && (value === undefined || value === null)) return null;
  if (
    typeof value !== "string" ||
    value !== value.trim() ||
    value.length < 1 ||
    value.length > max ||
    /[\u0000-\u001f\u007f]/.test(value)
  ) {
    connectorFail("connector_contract_invalid");
  }
  return value;
}

function caption(value, preserveEmpty = false) {
  if (preserveEmpty && value === "") return "";
  if (value === undefined || value === null || value === "") return null;
  if (
    typeof value !== "string" ||
    value.length > 2200 ||
    /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value)
  ) {
    connectorFail("connector_contract_invalid");
  }
  return value;
}

function mediaReference(value) {
  const clean = safeText(value, { max: 200 });
  if (/[\\/?#]/.test(clean)) connectorFail("connector_contract_invalid");
  return clean;
}

function authorizationHandle(value) {
  return uuid(value);
}

function providerReference(value) {
  if (!isSafeProviderReference(value)) {
    connectorFail("connector_contract_invalid");
  }
  return value;
}

function dateOrNull(value) {
  if (value === undefined || value === null) return null;
  if (!(value instanceof Date) || Number.isNaN(value.getTime())) {
    connectorFail("connector_contract_invalid");
  }
  return new Date(value.getTime());
}

function databaseDate(value, optional = true) {
  if (value === undefined || value === null) {
    if (optional) return null;
    connectorFail("resource_unavailable");
  }
  const parsed = value instanceof Date
    ? new Date(value.getTime())
    : new Date(value);
  if (Number.isNaN(parsed.getTime())) connectorFail("resource_unavailable");
  return parsed;
}

function scopeNames(value, optional = false) {
  if (optional && value === undefined) return null;
  if (!Array.isArray(value) || value.length > 100) {
    connectorFail("connector_contract_invalid");
  }
  const scopes = value.map((item) => safeText(item, { max: 200 }));
  return Object.freeze([...new Set(scopes)].sort());
}

function activationOptions(value) {
  if (value === undefined) {
    return Object.freeze({ grantedScopes: null, subjectMapping: null });
  }
  const source = strictObject(value, ["grantedScopes", "subjectMapping"]);
  let subjectMapping = null;
  if (source.subjectMapping !== undefined) {
    const mapping = strictObject(source.subjectMapping, [
      "provider",
      "subjectDigest",
      "digestVersion"
    ]);
    if (
      mapping.provider !== "instagram" ||
      mapping.digestVersion !== "hmac-sha256-app-secret-v1"
    ) {
      connectorFail("connector_contract_invalid");
    }
    subjectMapping = Object.freeze({
      provider: mapping.provider,
      subjectDigest: digest(mapping.subjectDigest),
      digestVersion: mapping.digestVersion
    });
  }
  return Object.freeze({
    grantedScopes: scopeNames(source.grantedScopes, true),
    subjectMapping
  });
}

function legacyComplianceMappingInput(value) {
  const source = strictObject(value, [
    "connectionId",
    "externalUserId",
    "subjectMapping"
  ]);
  const subjectMapping = activationOptions({
    subjectMapping: source.subjectMapping
  }).subjectMapping;
  if (!subjectMapping) connectorFail("connector_contract_invalid");
  return Object.freeze({
    connectionId: uuid(source.connectionId),
    externalUserId: safeText(source.externalUserId, { max: 500 }),
    subjectMapping
  });
}

function encryptedCredentialEnvelope(value) {
  const source = strictObject(value, [
    "id",
    "credentialType",
    "ciphertext",
    "nonce",
    "authTag",
    "keyVersion",
    "aadVersion",
    "expiresAt"
  ]);
  const credentialType = safeText(source.credentialType, { max: 50 });
  if (!SAFE_CODE_PATTERN.test(credentialType)) {
    connectorFail("connector_contract_invalid");
  }
  if (
    !Buffer.isBuffer(source.ciphertext) ||
    source.ciphertext.length < 1 ||
    source.ciphertext.length > 65536 ||
    !Buffer.isBuffer(source.nonce) ||
    source.nonce.length !== 12 ||
    !Buffer.isBuffer(source.authTag) ||
    source.authTag.length !== 16 ||
    typeof source.keyVersion !== "string" ||
    !KEY_VERSION_PATTERN.test(source.keyVersion) ||
    source.aadVersion !== 1
  ) {
    connectorFail("connector_contract_invalid");
  }
  const expiration = dateOrNull(source.expiresAt);
  if (expiration && expiration.getTime() <= Date.now()) {
    connectorFail("connector_contract_invalid");
  }
  return Object.freeze({
    id: uuid(source.id),
    credentialType,
    ciphertext: Buffer.from(source.ciphertext),
    nonce: Buffer.from(source.nonce),
    authTag: Buffer.from(source.authTag),
    keyVersion: source.keyVersion,
    aadVersion: 1,
    expiresAt: expiration
  });
}

function providerFor(context, value = context.provider) {
  if (value !== context.provider) connectorFail("resource_unavailable");
  return value;
}

function companyFor(context, value = context.companyId) {
  if (value !== context.companyId) connectorFail("resource_unavailable");
  return value;
}

function accountRecord(value) {
  if (value === undefined || value === null) return null;
  const source = strictObject(value, [
    "externalId",
    "username",
    "displayName",
    "accountType"
  ]);
  const type = safeText(source.accountType, { max: 20 });
  if (!PROFESSIONAL_ACCOUNT_TYPES.has(type)) {
    connectorFail("invalid_account_type");
  }
  return Object.freeze({
    externalId: safeText(source.externalId, { max: 500 }),
    username: safeText(source.username, { max: 200 }),
    displayName: safeText(source.displayName, { max: 300, optional: true }),
    accountType: type
  });
}

function rowRevision(value) {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    connectorFail("resource_unavailable");
  }
  return parsed;
}

function connectionFromRow(row) {
  if (!row) return null;
  const result = {
    companyId: row.company_id,
    id: row.id,
    provider: row.provider,
    state: PERSISTED_CONNECTION_STATE[row.status],
    account: row.external_account_id
      ? {
        externalId: row.external_id,
        username: row.username,
        displayName: row.display_name,
        accountType: row.account_type
      }
      : null,
    revision: rowRevision(row.revision)
  };
  if (!result.state || !CONNECTION_STATES.includes(result.state)) {
    connectorFail("resource_unavailable");
  }
  if (result.account) result.account = accountRecord(result.account);
  return Object.freeze(result);
}

function localConnectionHealth(row, state, expiresAt) {
  let health = state;
  if (state === "connected") {
    const observedAt = databaseDate(row.observed_at, false);
    const tokenUsable = Boolean(
      row.active_credential_id &&
      (!expiresAt || expiresAt.getTime() > observedAt.getTime())
    );
    health = row.external_account_status === "active" && tokenUsable
      ? "healthy"
      : "reconnect_required";
  }
  if (!LOCAL_CONNECTION_HEALTH.has(health)) {
    connectorFail("resource_unavailable");
  }
  return health;
}

function connectionDetailsFromRow(row) {
  if (!row) return null;
  const state = PERSISTED_CONNECTION_STATE[row.status];
  if (!state || !CONNECTION_STATES.includes(state)) {
    connectorFail("resource_unavailable");
  }
  const account = row.external_account_id &&
    row.external_account_status === "active"
    ? accountRecord({
      externalId: row.external_id,
      username: row.username,
      displayName: row.display_name,
      accountType: row.account_type
    })
    : null;
  const connectionExpiry = databaseDate(row.expires_at);
  const credentialExpiry = databaseDate(row.credential_expires_at);
  const expiresAt = connectionExpiry && credentialExpiry
    ? new Date(Math.min(
      connectionExpiry.getTime(),
      credentialExpiry.getTime()
    ))
    : credentialExpiry || connectionExpiry;
  return Object.freeze({
    companyId: row.company_id,
    id: row.id,
    provider: row.provider,
    state,
    account,
    externalAccountRowId: row.external_account_id ? uuid(row.external_account_id) : null,
    revision: rowRevision(row.revision),
    createdAt: databaseDate(row.created_at, false),
    connectedAt: databaseDate(row.connected_at),
    updatedAt: databaseDate(row.updated_at, false),
    disconnectedAt: databaseDate(row.disconnected_at),
    expiresAt,
    health: localConnectionHealth(row, state, expiresAt),
    grantedScopes: scopeNames(row.granted_scopes || []),
    activeCredentialId: row.active_credential_id
      ? uuid(row.active_credential_id)
      : null
  });
}

function publicationFromRow(row) {
  if (!row) return null;
  const result = {
    companyId: row.company_id,
    id: row.id,
    connectionId: row.connection_id,
    provider: row.provider,
    state: row.state,
    confirmedProviderReference: row.confirmed_provider_reference || null,
    reconciliationReference: row.reconciliation_reference || null,
    errorCode: row.error_code || null,
    revision: rowRevision(row.revision)
  };
  if (row.bound_external_account_id != null || row.expected_connection_revision != null) {
    result.binding = normalizeConnectionBinding({
      connectionId: row.connection_id,
      externalId: row.bound_external_id,
      connectionRevision: rowRevision(row.expected_connection_revision)
    });
  }
  if (!PUBLICATION_STATES.includes(result.state)) {
    connectorFail("resource_unavailable");
  }
  assertPublicationConfirmation(result);
  return Object.freeze(result);
}

function publicationAttemptFromRow(row) {
  const state = safeText(row.state, { max: 50 });
  if (!PUBLICATION_ATTEMPT_STATES.has(state)) {
    connectorFail("resource_unavailable");
  }
  return Object.freeze({
    attemptNumber: positiveInteger(row.attempt_number),
    state,
    errorCode: errorCode(row.error_code),
    providerReference: row.provider_reference == null
      ? null
      : providerReference(row.provider_reference),
    startedAt: databaseDate(row.started_at, false),
    finishedAt: databaseDate(row.finished_at),
    durationMs: row.duration_ms == null
      ? null
      : nonNegativeInteger(row.duration_ms)
  });
}

function publicationDetailsFromRow(row, attemptRows = []) {
  if (!row) return null;
  const base = publicationFromRow(row);
  return Object.freeze({
    ...base,
    mediaReference: mediaReference(row.media_reference),
    mediaMetadataDigest: digest(row.media_metadata_digest),
    caption: caption(row.caption, /^calendar-prepared-v1:/.test(row.media_reference || "")),
    idempotencyKey: uuid(row.idempotency_key),
    requestHash: digest(row.request_hash),
    publishedAt: databaseDate(row.published_at),
    createdAt: databaseDate(row.created_at, false),
    updatedAt: databaseDate(row.updated_at, false),
    attempts: Object.freeze(attemptRows.map(publicationAttemptFromRow))
  });
}

function canonicalMediaDigest(image) {
  if (image.metadataDigest !== undefined) return digest(image.metadataDigest);
  return crypto.createHash("sha256").update(JSON.stringify({
    mediaId: image.mediaId,
    mimeType: image.mimeType
  }), "utf8").digest("hex");
}

function publishPayload(record, operationId, requestHash) {
  const payload = strictObject(record, [
    "operationId",
    "publicationId",
    "connectionId",
    "image",
    "caption", "binding", "clientRequestId"
  ]);
  if (uuid(payload.operationId) !== operationId) {
    connectorFail("idempotency_conflict");
  }
  const image = strictObject(payload.image, ["mediaId", "mimeType", "metadataDigest"]);
  // Preserve the durable operation identifier and v2 intent schema. Prepared
  // video is typed by MIME and a bound, digested immutable media reference; it
  // is never coerced to JPEG or admitted through an unbound legacy request.
  if (image.mimeType !== "image/jpeg" && !(image.mimeType === "video/mp4" &&
      payload.binding && /^calendar-prepared-v1:[a-f0-9]{64}$/.test(image.mediaId || "") &&
      /^[a-f0-9]{64}$/.test(image.metadataDigest || ""))) {
    connectorFail("connector_contract_invalid");
  }
  const mediaId = mediaReference(image.mediaId);
  return Object.freeze({
    id: uuid(payload.publicationId),
    connectionId: uuid(payload.connectionId),
    mediaReference: mediaId,
    mediaMetadataDigest: canonicalMediaDigest({
      mediaId,
      mimeType: image.mimeType,
      ...(image.metadataDigest !== undefined ? { metadataDigest: image.metadataDigest } : {})
    }),
    caption: caption(payload.caption, /^calendar-prepared-v1:/.test(mediaId)),
    idempotencyKey: operationId,
    requestHash,
    ...(payload.binding ? { binding: normalizeConnectionBinding(payload.binding),
      clientRequestId: uuid(payload.clientRequestId) } : {})
  });
}

function sanitizeJson(value, visited = new Set(), depth = 0, budget = { n: 0 }) {
  budget.n += 1;
  if (budget.n > 100 || depth > 8) connectorFail("connector_contract_invalid");
  if (value === null || typeof value === "boolean") return value;
  if (typeof value === "string") {
    if (value.length > 2200 || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value)) {
      connectorFail("connector_contract_invalid");
    }
    return value;
  }
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (Array.isArray(value)) {
    if (visited.has(value) || value.length > 50) connectorFail("connector_contract_invalid");
    visited.add(value);
    const output = value.map((item) => sanitizeJson(item, visited, depth + 1, budget));
    visited.delete(value);
    return output;
  }
  if (!value || typeof value !== "object" || Object.getPrototypeOf(value) !== Object.prototype || visited.has(value)) {
    connectorFail("connector_contract_invalid");
  }
  visited.add(value);
  const output = {};
  for (const key of Object.keys(value).sort()) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor || descriptor.get || descriptor.set || SENSITIVE_KEY_PATTERN.test(key)) {
      connectorFail("connector_contract_invalid");
    }
    output[key] = sanitizeJson(descriptor.value, visited, depth + 1, budget);
  }
  visited.delete(value);
  return output;
}

function safeResultPayload(value, capability, expectedProvider) {
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    Object.getPrototypeOf(value) !== Object.prototype
  ) {
    connectorFail("connector_contract_invalid");
  }
  const clean = sanitizeJson(value);
  if (["beginAuthorization", "discoverAccount", "disconnect"].includes(capability)) {
    const keys = ["connectionId", "provider", "state", "account", "revision"];
    if (capability === "beginAuthorization") keys.push("authorizationHandle");
    strictObject(clean, keys);
    if (keys.some((key) => !Object.hasOwn(clean, key))) {
      connectorFail("connector_contract_invalid");
    }
    uuid(clean.connectionId);
    if (
      clean.provider !== expectedProvider ||
      !CONNECTION_STATES.includes(clean.state)
    ) {
      connectorFail("connector_contract_invalid");
    }
    positiveInteger(clean.revision);
    if (clean.account !== null) accountRecord(clean.account);
    if (capability === "beginAuthorization") {
      authorizationHandle(clean.authorizationHandle);
    }
  } else if (["publishImage", "getPublicationStatus"].includes(capability)) {
    const keys = [
      "publicationId",
      "connectionId",
      "provider",
      "state",
      "confirmedProviderReference",
      "reconciliationReference",
      "revision"
    ];
    strictObject(clean, keys);
    if (keys.some((key) => !Object.hasOwn(clean, key))) {
      connectorFail("connector_contract_invalid");
    }
    uuid(clean.publicationId);
    uuid(clean.connectionId);
    if (
      clean.provider !== expectedProvider ||
      !PUBLICATION_STATES.includes(clean.state)
    ) {
      connectorFail("connector_contract_invalid");
    }
    positiveInteger(clean.revision);
    if (clean.confirmedProviderReference != null) {
      providerReference(clean.confirmedProviderReference);
    }
    if (clean.reconciliationReference != null) {
      providerReference(clean.reconciliationReference);
    }
    assertPublicationConfirmation(clean);
  } else {
    connectorFail("capability_not_supported");
  }
  if (Buffer.byteLength(JSON.stringify(clean), "utf8") > 8192) {
    connectorFail("connector_contract_invalid");
  }
  return clean;
}

function errorCode(value, optional = true) {
  if (optional && (value === undefined || value === null)) return null;
  if (!ERROR_CODES.has(value)) connectorFail("connector_contract_invalid");
  return value;
}

function connectionInput(context, record, expectedRevision) {
  const source = strictObject(record, [
    "companyId", "id", "provider", "state", "account", "revision"
  ]);
  companyFor(context, source.companyId);
  providerFor(context, source.provider);
  if (!CONNECTION_STATES.includes(source.state)) {
    connectorFail("state_transition_invalid");
  }
  const revision = positiveInteger(source.revision);
  if (expectedRevision === null) {
    if (revision !== 1) connectorFail("state_transition_invalid");
  } else if (positiveInteger(expectedRevision) + 1 !== revision) {
    connectorFail("state_transition_invalid");
  }
  const account = accountRecord(source.account);
  if (source.state === "connected" && !account) {
    connectorFail("invalid_account_type");
  }
  return Object.freeze({
    companyId: context.companyId,
    id: uuid(source.id),
    provider: context.provider,
    state: source.state,
    account,
    revision
  });
}

function publicationInput(context, record, expectedRevision) {
  const source = strictObject(record, [
    "companyId", "id", "connectionId", "provider", "state",
    "confirmedProviderReference", "reconciliationReference", "errorCode",
    "revision", "mediaReference", "mediaMetadataDigest", "caption",
    "idempotencyKey", "requestHash", "binding"
  ]);
  companyFor(context, source.companyId);
  providerFor(context, source.provider);
  if (!PUBLICATION_STATES.includes(source.state)) {
    connectorFail("state_transition_invalid");
  }
  const revision = positiveInteger(source.revision);
  if (expectedRevision === null) {
    if (revision !== 1) connectorFail("state_transition_invalid");
  } else if (positiveInteger(expectedRevision) + 1 !== revision) {
    connectorFail("state_transition_invalid");
  }
  const clean = {
    companyId: context.companyId,
    id: uuid(source.id),
    connectionId: uuid(source.connectionId),
    provider: context.provider,
    state: source.state,
    confirmedProviderReference: source.confirmedProviderReference == null
      ? null
      : providerReference(source.confirmedProviderReference),
    reconciliationReference: source.reconciliationReference == null
      ? null
      : providerReference(source.reconciliationReference),
    errorCode: errorCode(source.errorCode),
    revision,
    mediaReference: source.mediaReference == null
      ? null
      : mediaReference(source.mediaReference),
    mediaMetadataDigest: source.mediaMetadataDigest == null
      ? null
      : digest(source.mediaMetadataDigest),
    caption: caption(source.caption, /^calendar-prepared-v1:/.test(source.mediaReference || "")),
    idempotencyKey: source.idempotencyKey == null
      ? null
      : uuid(source.idempotencyKey),
    requestHash: source.requestHash == null ? null : digest(source.requestHash),
    ...(source.binding ? { binding: normalizeConnectionBinding(source.binding) } : {})
  };
  assertPublicationConfirmation(clean);
  return Object.freeze(clean);
}

const CONNECTION_SELECT = [
  "SELECT connection.company_id, connection.id, connection.provider,",
  "  connection.status, connection.revision,",
  "  account.id AS external_account_id, account.external_id,",
  "  account.username, account.display_name, account.account_type",
  "FROM ia4tube_social.social_connections connection",
  "LEFT JOIN LATERAL (",
  "  SELECT candidate.id, candidate.external_id, candidate.username,",
  "    candidate.display_name, candidate.account_type",
  "  FROM ia4tube_social.social_external_accounts candidate",
  "  WHERE candidate.company_id = connection.company_id",
  "    AND candidate.connection_id = connection.id",
  "    AND candidate.provider = connection.provider",
  "    AND candidate.status = 'active'",
  "  ORDER BY candidate.updated_at DESC, candidate.id",
  "  LIMIT 1",
  ") account ON TRUE"
].join("\n");

const CONNECTION_DETAILS_SELECT = connectionDetailsSelect();

// JSON extraction intentionally tolerates a legacy 0006 read-only schema.
// Writes with binding require the explicitly verified 0007 profile.
const PUBLICATION_BINDING_SELECT = [
  "to_jsonb(social_publications)->>'bound_external_account_id' AS bound_external_account_id,",
  "to_jsonb(social_publications)->>'expected_connection_revision' AS expected_connection_revision,",
  "(SELECT bound_account.external_id FROM ia4tube_social.social_external_accounts bound_account",
  " WHERE bound_account.company_id=social_publications.company_id",
  " AND bound_account.connection_id=social_publications.connection_id",
  " AND bound_account.id=NULLIF(to_jsonb(social_publications)->>'bound_external_account_id','')::uuid",
  ") AS bound_external_id"
].join("\n");

const PUBLICATION_SELECT = [
  "SELECT company_id, id, connection_id, provider, state,",
  "  confirmed_provider_reference, reconciliation_reference,",
  "  error_code, revision,", PUBLICATION_BINDING_SELECT,
  "FROM ia4tube_social.social_publications"
].join("\n");

const PUBLICATION_DETAILS_SELECT = [
  "SELECT company_id, id, connection_id, provider, media_reference,",
  "  media_metadata_digest, caption, state, confirmed_provider_reference,",
  "  reconciliation_reference, error_code, published_at, created_at,",
  "  updated_at, revision, idempotency_key, request_hash,", PUBLICATION_BINDING_SELECT,
  "FROM ia4tube_social.social_publications"
].join("\n");

async function loadConnection(client, context, id, lock = false) {
  const result = await client.query(
    `${CONNECTION_SELECT}\nWHERE connection.company_id = $1 AND connection.id = $2` +
      ` AND connection.provider = $3${lock ? "\nFOR UPDATE OF connection" : ""}`,
    [context.companyId, uuid(id), context.provider]
  );
  return connectionFromRow(result.rows?.[0]);
}

async function loadConnectionDetails(client, context, id, lock = false) {
  const result = await client.query(
    `${CONNECTION_DETAILS_SELECT}\n` +
      "WHERE connection.company_id=$1 AND connection.id=$2" +
      " AND connection.provider=$3" +
      `${lock ? "\nFOR UPDATE OF connection" : ""}`,
    [context.companyId, uuid(id), context.provider]
  );
  return connectionDetailsFromRow(result.rows?.[0]);
}

async function loadCurrentConnectionDetails(client, context) {
  const result = await client.query(
    currentConnectionDetailsSelect(),
    [context.companyId, context.provider, BLOCKING_CONNECTION_STATES]
  );
  return connectionDetailsFromRow(result.rows?.[0]);
}

// Internal SQL composition only: callers must supply the existing verified
// role/RLS session. This cannot acquire a connection, authenticate or mutate.
function currentConnectionReadProjection(input = {}) {
  const source = strictObject(input, ["companyId", "provider", "statementTime"]);
  const companyId = uuid(source.companyId), provider = source.provider;
  const statementTime = source.statementTime === undefined ? true : source.statementTime;
  if (provider !== "instagram" || typeof statementTime !== "boolean") connectorFail("connector_contract_invalid");
  return Object.freeze({
    text: currentConnectionDetailsSelect(statementTime),
    values: Object.freeze([companyId, provider, BLOCKING_CONNECTION_STATES]),
    map(row) {
      if (row == null) return null;
      if (row.company_id !== companyId || row.provider !== provider) connectorFail("resource_unavailable");
      return connectionDetailsFromRow(row);
    }
  });
}

async function loadPublication(client, context, id, lock = false) {
  const result = await client.query(
    `${PUBLICATION_SELECT}\nWHERE company_id = $1 AND id = $2 AND provider = $3` +
      `${lock ? "\nFOR UPDATE" : ""}`,
    [context.companyId, uuid(id), context.provider]
  );
  return publicationFromRow(result.rows?.[0]);
}

async function loadPublicationDetails(client, context, id, lock = false) {
  const publicationId = uuid(id);
  const result = await client.query(
    `${PUBLICATION_DETAILS_SELECT}\n` +
      "WHERE company_id=$1 AND id=$2 AND provider=$3" + (lock ? " FOR UPDATE" : ""),
    [context.companyId, publicationId, context.provider]
  );
  if (!result.rows?.[0]) return null;
  const attempts = await client.query(
    [
      "SELECT attempt_number,state,error_code,provider_reference,",
      "  started_at,finished_at,duration_ms",
      "FROM ia4tube_social.social_publication_attempts",
      "WHERE company_id=$1 AND publication_id=$2 AND provider=$3",
      "ORDER BY attempt_number"
    ].join("\n"),
    [context.companyId, publicationId, context.provider]
  );
  return publicationDetailsFromRow(result.rows[0], attempts.rows || []);
}

async function loadPublicationSnapshot(
  client,
  context,
  id,
  connectionId
) {
  const publicationId = uuid(id);
  const cleanConnectionId = uuid(connectionId);
  const result = await client.query(
    [
      "SELECT publication.*,",
      "  (SELECT COUNT(*)::bigint",
      "   FROM ia4tube_social.social_publications counted",
      "   WHERE counted.company_id=$1 AND counted.connection_id=$3",
      "     AND counted.provider=$4 AND counted.state='published')",
      "    AS publication_count,",
      "  COALESCE((",
      "    SELECT jsonb_agg(jsonb_build_object(",
      "      'attempt_number',attempt.attempt_number,",
      "      'state',attempt.state,'error_code',attempt.error_code,",
      "      'provider_reference',attempt.provider_reference,",
      "      'started_at',attempt.started_at,",
      "      'finished_at',attempt.finished_at,",
      "      'duration_ms',attempt.duration_ms",
      "    ) ORDER BY attempt.attempt_number)",
      "    FROM ia4tube_social.social_publication_attempts attempt",
      "    WHERE attempt.company_id=$1 AND attempt.publication_id=$2",
      "      AND attempt.provider=$4",
      "  ), '[]'::jsonb) AS attempts",
      "FROM (SELECT 1) anchor",
      "LEFT JOIN LATERAL (",
      `  ${PUBLICATION_DETAILS_SELECT}`,
      "  WHERE company_id=$1 AND id=$2 AND provider=$4",
      "  LIMIT 1",
      ") publication ON TRUE"
    ].join("\n"),
    [context.companyId, publicationId, cleanConnectionId, context.provider]
  );
  const row = result.rows?.[0];
  if (!row) connectorFail("resource_unavailable");
  const attempts = row.attempts;
  if (!Array.isArray(attempts) || attempts.length > 100) {
    connectorFail("resource_unavailable");
  }
  return Object.freeze({
    publication: row.id
      ? publicationDetailsFromRow(row, attempts)
      : null,
    publicationCount: nonNegativeInteger(row.publication_count)
  });
}

async function appendInternalAudit(client, context, input) {
  const audit = assertInternalConnectorAudit(
    input.action,
    "succeeded",
    input.detailsCode
  );
  await client.query(
    [
      "INSERT INTO ia4tube_social.social_audit_events (",
      "  company_id, id, event_id, actor_user_id, connection_id,",
      "  publication_id, provider, correlation_id, action, outcome, details_code",
      ") VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'succeeded', $10)"
    ].join("\n"),
    [
      context.companyId,
      crypto.randomUUID(),
      crypto.randomUUID(),
      context.userId,
      input.connectionId || null,
      input.publicationId || null,
      context.provider,
      context.correlationId,
      audit.action,
      audit.detailsCode
    ]
  );
}

function recoveredPublicationResult(context, row, capability = "publishImage") {
  if (row.state === "provider_confirming" || row.state === "published") {
    return safeResultPayload({
      publicationId: uuid(row.id),
      connectionId: uuid(row.connection_id),
      provider: context.provider,
      state: row.state,
      confirmedProviderReference: row.confirmed_provider_reference || null,
      reconciliationReference: row.reconciliation_reference || null,
      revision: rowRevision(row.revision)
    }, capability, context.provider);
  }
  return null;
}

async function completeRecoveredPublicationIdempotency(
  client,
  context,
  row,
  staleOnly = false
) {
  const result = recoveredPublicationResult(context, row);
  const failure = row.state === "failed_temporary" ||
    row.state === "failed_permanent"
    ? errorCode((ERROR_CODES.has(row.error_code) ? row.error_code : null) ||
      (row.state === "failed_temporary"
      ? "provider_temporary_failure"
      : "provider_permanent_failure"), false)
    : null;
  if (result === null && failure === null) {
    connectorFail("state_transition_invalid");
  }
  const updated = await client.query([
    "UPDATE ia4tube_social.social_idempotency_operations",
    "SET status='completed',result_payload=$4::jsonb,error_code=$5,",
    " updated_at=CURRENT_TIMESTAMP,revision=revision+1",
    "WHERE company_id=$1 AND provider=$2 AND capability='publishImage'",
    " AND request_hash=$3 AND status='pending'",
    staleOnly
      ? ` AND updated_at <= CURRENT_TIMESTAMP - INTERVAL '${APP_REVIEW_STALE_MINUTES} minutes'`
      : "",
    "RETURNING operation_id"
  ].filter(Boolean).join("\n"), [
    context.companyId,
    context.provider,
    digest(row.request_hash),
    result === null ? null : JSON.stringify(result),
    failure
  ]);
  return Number(updated.rowCount || updated.rows?.length || 0);
}

async function completeRecoveredReconciliationIdempotency(
  client,
  context,
  row,
  requestHash
) {
  const result = recoveredPublicationResult(
    context,
    row,
    "getPublicationStatus"
  );
  if (result === null) connectorFail("state_transition_invalid");
  const updated = await client.query([
    "UPDATE ia4tube_social.social_idempotency_operations",
    "SET status='completed',result_payload=$4::jsonb,error_code=NULL,",
    " updated_at=CURRENT_TIMESTAMP,revision=revision+1",
    "WHERE company_id=$1 AND provider=$2",
    " AND capability='getPublicationStatus' AND request_hash=$3",
    " AND status='pending'",
    ` AND updated_at <= CURRENT_TIMESTAMP - INTERVAL '${APP_REVIEW_STALE_MINUTES} minutes'`,
    "RETURNING operation_id"
  ].join("\n"), [
    context.companyId,
    context.provider,
    digest(requestHash),
    JSON.stringify(result)
  ]);
  return Number(updated.rowCount || updated.rows?.length || 0);
}

async function finishRecoveredAttempt(
  client,
  context,
  row,
  state,
  reference,
  failure
) {
  const updated = await client.query([
    "UPDATE ia4tube_social.social_publication_attempts",
    "SET state=$4,error_code=$5,provider_reference=$6,",
    " finished_at=COALESCE(finished_at,CURRENT_TIMESTAMP),",
    " duration_ms=COALESCE(duration_ms,GREATEST(0,FLOOR(EXTRACT(EPOCH FROM",
    "   (CURRENT_TIMESTAMP-started_at))*1000)::bigint)),",
    " updated_at=CURRENT_TIMESTAMP,revision=revision+1",
    "WHERE company_id=$1 AND publication_id=$2 AND provider=$3",
    " AND attempt_number=(SELECT MAX(candidate.attempt_number)",
    "   FROM ia4tube_social.social_publication_attempts candidate",
    "   WHERE candidate.company_id=$1 AND candidate.publication_id=$2",
    "     AND candidate.provider=$3 AND candidate.state='started')",
    " AND state='started' RETURNING attempt_number"
  ].join("\n"), [
    context.companyId,
    uuid(row.id),
    context.provider,
    state,
    failure,
    reference
  ]);
  if (updated.rows?.length !== 1) connectorFail("state_transition_invalid");
}

async function failRecoveredUnsubmittedPublication(
  client,
  context,
  row,
  expectedState
) {
  if (
    row.state !== expectedState ||
    !["ready", "failed_temporary"].includes(expectedState)
  ) {
    connectorFail("state_transition_invalid");
  }
  const publishing = await client.query([
    "UPDATE ia4tube_social.social_publications",
    "SET state='publishing',error_code=NULL,reconciliation_reference=NULL,",
    " updated_at=CURRENT_TIMESTAMP,revision=revision+1",
    "WHERE company_id=$1 AND id=$2 AND provider=$3",
    " AND state=$4 AND revision=$5 RETURNING revision"
  ].join("\n"), [
    context.companyId,
    row.id,
    context.provider,
    expectedState,
    row.revision
  ]);
  if (publishing.rows?.length !== 1) {
    connectorFail("state_transition_invalid");
  }
  row.revision = rowRevision(publishing.rows[0].revision);
  const nextAttempt = await client.query([
    "SELECT COALESCE(MAX(attempt_number),0)::bigint+1 AS next_attempt",
    "FROM ia4tube_social.social_publication_attempts",
    "WHERE company_id=$1 AND publication_id=$2 AND provider=$3"
  ].join("\n"), [context.companyId, row.id, context.provider]);
  await client.query([
    "INSERT INTO ia4tube_social.social_publication_attempts (",
    " company_id,publication_id,provider,attempt_number,state",
    ") VALUES ($1,$2,$3,$4,'started')"
  ].join("\n"), [
    context.companyId,
    row.id,
    context.provider,
    positiveInteger(nextAttempt.rows?.[0]?.next_attempt)
  ]);
  await appendInternalAudit(client, context, {
    action: "social.publication.attempt_recorded",
    connectionId: row.connection_id,
    publicationId: row.id,
    detailsCode: "state_started"
  });
  await appendInternalAudit(client, context, {
    action: "social.publication.state_transition",
    connectionId: row.connection_id,
    publicationId: row.id,
    detailsCode: "to_publishing"
  });

  const failed = await client.query([
    "UPDATE ia4tube_social.social_publications",
    "SET state='failed_permanent',error_code='provider_permanent_failure',",
    " reconciliation_reference=NULL,updated_at=CURRENT_TIMESTAMP,",
    " revision=revision+1",
    "WHERE company_id=$1 AND id=$2 AND provider=$3",
    " AND state='publishing' AND revision=$4",
    "RETURNING revision,request_hash"
  ].join("\n"), [
    context.companyId, row.id, context.provider, row.revision
  ]);
  if (failed.rows?.length !== 1) connectorFail("state_transition_invalid");
  row.state = "failed_permanent";
  row.error_code = "provider_permanent_failure";
  row.revision = rowRevision(failed.rows[0].revision);
  row.request_hash = digest(failed.rows[0].request_hash || row.request_hash);
  await finishRecoveredAttempt(
    client,
    context,
    row,
    "failed_permanent",
    null,
    "provider_permanent_failure"
  );
  await appendInternalAudit(client, context, {
    action: "social.publication.attempt_recorded",
    connectionId: row.connection_id,
    publicationId: row.id,
    detailsCode: "state_failed_permanent"
  });
  await appendInternalAudit(client, context, {
    action: "social.publication.state_transition",
    connectionId: row.connection_id,
    publicationId: row.id,
    detailsCode: "to_failed_permanent"
  });
  return row;
}

async function recoverStaleArmedReconciliations(client, context) {
  const armed = await client.query([
    "SELECT id,connection_id,state,revision,reconciliation_reference,",
    " confirmed_provider_reference,error_code,request_hash",
    "FROM ia4tube_social.social_publications",
    "WHERE company_id=$1 AND provider=$2 AND state='provider_confirming'",
    " AND reconciliation_reference ~ '^igc:armed:[0-9]{5,64}$'",
    "ORDER BY updated_at,id FOR UPDATE"
  ].join("\n"), [context.companyId, context.provider]);
  let armedSubmitted = 0;
  let idempotencyCompleted = 0;
  for (const candidate of armed.rows || []) {
    const row = {
      ...candidate,
      id: uuid(candidate.id),
      connection_id: uuid(candidate.connection_id),
      revision: rowRevision(candidate.revision),
      request_hash: digest(candidate.request_hash)
    };
    const armedReference = String(candidate.reconciliation_reference || "");
    const requestHash = appReviewReconciliationDigest(row.id, armedReference);
    const pending = await client.query([
      "SELECT operation_id,request_hash",
      "FROM ia4tube_social.social_idempotency_operations",
      "WHERE company_id=$1 AND provider=$2",
      " AND capability='getPublicationStatus' AND request_hash=$3",
      " AND status='pending'",
      ` AND updated_at <= CURRENT_TIMESTAMP - INTERVAL '${APP_REVIEW_STALE_MINUTES} minutes'`,
      "ORDER BY updated_at,operation_id FOR UPDATE"
    ].join("\n"), [context.companyId, context.provider, requestHash]);
    if (!pending.rows?.length) continue;
    for (const operation of pending.rows) digest(operation.request_hash);
    const submittedReference = armedReference.replace(
      /^igc:armed:/,
      "igc:submitted:"
    );
    if (!/^igc:submitted:[0-9]{5,64}$/.test(submittedReference)) {
      connectorFail("state_transition_invalid");
    }
    const progressed = await client.query([
      "UPDATE ia4tube_social.social_publications",
      "SET reconciliation_reference=$5,updated_at=CURRENT_TIMESTAMP,",
      " revision=revision+1",
      "WHERE company_id=$1 AND id=$2 AND provider=$3",
      " AND state='provider_confirming' AND revision=$4",
      " AND reconciliation_reference=$6",
      "RETURNING revision"
    ].join("\n"), [
      context.companyId,
      row.id,
      context.provider,
      row.revision,
      submittedReference,
      armedReference
    ]);
    if (progressed.rows?.length !== 1) {
      connectorFail("state_transition_invalid");
    }
    row.revision = rowRevision(progressed.rows[0].revision);
    row.reconciliation_reference = submittedReference;
    const attempt = await client.query([
      "UPDATE ia4tube_social.social_publication_attempts",
      "SET provider_reference=$4,updated_at=CURRENT_TIMESTAMP,",
      " revision=revision+1",
      "WHERE company_id=$1 AND publication_id=$2 AND provider=$3",
      " AND attempt_number=(SELECT MAX(candidate.attempt_number)",
      "   FROM ia4tube_social.social_publication_attempts candidate",
      "   WHERE candidate.company_id=$1 AND candidate.publication_id=$2",
      "     AND candidate.provider=$3",
      "     AND candidate.state='provider_confirming')",
      " AND state='provider_confirming' AND provider_reference=$5",
      "RETURNING attempt_number"
    ].join("\n"), [
      context.companyId,
      row.id,
      context.provider,
      submittedReference,
      armedReference
    ]);
    if (attempt.rows?.length !== 1) connectorFail("state_transition_invalid");
    await appendInternalAudit(client, context, {
      action: "social.publication.attempt_recorded",
      connectionId: row.connection_id,
      publicationId: row.id,
      detailsCode: "state_provider_confirming"
    });
    await appendInternalAudit(client, context, {
      action: "social.publication.state_transition",
      connectionId: row.connection_id,
      publicationId: row.id,
      detailsCode: "to_provider_confirming"
    });
    idempotencyCompleted += await completeRecoveredReconciliationIdempotency(
      client,
      context,
      row,
      requestHash
    );
    armedSubmitted += 1;
  }
  return Object.freeze({ armedSubmitted, idempotencyCompleted });
}

async function recoverStaleAppReviewPublications(client, context) {
  const candidates = await client.query([
    "SELECT id,connection_id,state,revision,idempotency_key,request_hash,",
    " confirmed_provider_reference,reconciliation_reference,error_code",
    "FROM ia4tube_social.social_publications",
    "WHERE company_id=$1 AND provider=$2",
    " AND state IN ('ready','publishing')",
    ` AND updated_at <= CURRENT_TIMESTAMP - INTERVAL '${APP_REVIEW_STALE_MINUTES} minutes'`,
    "ORDER BY updated_at,id FOR UPDATE"
  ].join("\n"), [context.companyId, context.provider]);
  let readyFailedPermanent = 0;
  let publishingProviderConfirming = 0;
  let idempotencyCompleted = 0;

  for (const candidate of candidates.rows || []) {
    const row = {
      ...candidate,
      id: uuid(candidate.id),
      connection_id: uuid(candidate.connection_id),
      revision: rowRevision(candidate.revision),
      request_hash: digest(candidate.request_hash)
    };
    if (row.state === "ready") {
      await failRecoveredUnsubmittedPublication(
        client,
        context,
        row,
        "ready"
      );
      idempotencyCompleted += await completeRecoveredPublicationIdempotency(
        client,
        context,
        row
      );
      readyFailedPermanent += 1;
      continue;
    }

    if (row.state === "publishing") {
      const reference = appReviewOperationReference(row.id);
      const confirming = await client.query([
        "UPDATE ia4tube_social.social_publications",
        "SET state='provider_confirming',error_code=NULL,",
        " reconciliation_reference=$5,updated_at=CURRENT_TIMESTAMP,",
        " revision=revision+1",
        "WHERE company_id=$1 AND id=$2 AND provider=$3",
        " AND state='publishing' AND revision=$4",
        "RETURNING revision,request_hash"
      ].join("\n"), [
        context.companyId, row.id, context.provider, row.revision, reference
      ]);
      if (confirming.rows?.length !== 1) {
        connectorFail("state_transition_invalid");
      }
      row.state = "provider_confirming";
      row.reconciliation_reference = reference;
      row.revision = rowRevision(confirming.rows[0].revision);
      row.request_hash = digest(
        confirming.rows[0].request_hash || row.request_hash
      );
      await finishRecoveredAttempt(
        client,
        context,
        row,
        "provider_confirming",
        reference,
        null
      );
      await appendInternalAudit(client, context, {
        action: "social.publication.attempt_recorded",
        connectionId: row.connection_id,
        publicationId: row.id,
        detailsCode: "state_provider_confirming"
      });
      await appendInternalAudit(client, context, {
        action: "social.publication.state_transition",
        connectionId: row.connection_id,
        publicationId: row.id,
        detailsCode: "to_provider_confirming"
      });
      idempotencyCompleted += await completeRecoveredPublicationIdempotency(
        client,
        context,
        row
      );
      publishingProviderConfirming += 1;
    }
  }

  const staleCompleted = await client.query([
    "SELECT publication.id,publication.connection_id,publication.state,",
    " publication.confirmed_provider_reference,",
    " publication.reconciliation_reference,publication.error_code,",
    " publication.revision,publication.request_hash",
    "FROM ia4tube_social.social_publications publication",
    "WHERE publication.company_id=$1 AND publication.provider=$2",
    " AND publication.state IN (",
    "   'provider_confirming','published','failed_temporary','failed_permanent'",
    " )",
    " AND EXISTS (SELECT 1",
    "   FROM ia4tube_social.social_idempotency_operations operation",
    "   WHERE operation.company_id=publication.company_id",
    "     AND operation.provider=publication.provider",
    "     AND operation.capability='publishImage'",
    "     AND operation.request_hash=publication.request_hash",
    "     AND operation.status='pending'",
    `     AND operation.updated_at <= CURRENT_TIMESTAMP - INTERVAL '${APP_REVIEW_STALE_MINUTES} minutes'`,
    " )",
    "ORDER BY publication.updated_at,publication.id FOR UPDATE"
  ].join("\n"), [context.companyId, context.provider]);
  for (const candidate of staleCompleted.rows || []) {
    const row = {
      ...candidate,
      id: uuid(candidate.id),
      connection_id: uuid(candidate.connection_id),
      revision: rowRevision(candidate.revision),
      request_hash: digest(candidate.request_hash)
    };
    if (row.state === "failed_temporary") {
      // A worker can be paused after reserving idempotency but before reading
      // the failed-temporary publication. The two CAS transitions fence that
      // worker before a new intent is admitted, without any provider I/O.
      await failRecoveredUnsubmittedPublication(
        client,
        context,
        row,
        "failed_temporary"
      );
    }
    idempotencyCompleted += await completeRecoveredPublicationIdempotency(
      client,
      context,
      row,
      true
    );
  }

  const reconciliation = await recoverStaleArmedReconciliations(
    client,
    context
  );
  idempotencyCompleted += reconciliation.idempotencyCompleted;

  return Object.freeze({
    readyFailedPermanent,
    publishingProviderConfirming,
    armedSubmitted: reconciliation.armedSubmitted,
    idempotencyCompleted
  });
}

async function upsertProfessionalAccount(client, context, connectionId, account) {
  const accountId = crypto.randomUUID();
  await client.query(
    [
      "UPDATE ia4tube_social.social_external_accounts",
      "SET status = 'revoked', updated_at = CURRENT_TIMESTAMP",
      "WHERE company_id = $1 AND provider = $2",
      "  AND external_id <> $3 AND status = 'active'"
    ].join("\n"),
    [context.companyId, context.provider, account.externalId]
  );
  const result = await client.query(
    [
      "INSERT INTO ia4tube_social.social_external_accounts (",
      "  company_id, id, connection_id, provider, external_id, username,",
      "  display_name, account_type, status",
      ") VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'active')",
      "ON CONFLICT (company_id, provider, external_id) DO UPDATE SET",
      "  username = EXCLUDED.username,",
      "  display_name = EXCLUDED.display_name,",
      "  account_type = EXCLUDED.account_type,",
      "  status = 'active',",
      "  updated_at = CURRENT_TIMESTAMP",
      "WHERE social_external_accounts.connection_id = EXCLUDED.connection_id",
      "RETURNING id"
    ].join("\n"),
    [
      context.companyId,
      accountId,
      connectionId,
      context.provider,
      account.externalId,
      account.username,
      account.displayName,
      account.accountType
    ]
  );
  if (!result.rows?.[0]) connectorFail("active_connection_exists");
}

async function saveActivationMapping(client, context, connectionId, credentialId, activation) {
  const { subjectMapping, grantedScopes } = activation;
  const canClaim = context.provider === "instagram" &&
    subjectMapping.digestVersion === "hmac-sha256-app-secret-v1" &&
    PUBLICATION_SCOPES.every(scope => grantedScopes?.includes(scope));

  // Keep the new account and credential in this transaction. Only the exact
  // cross-company conflict can delegate the ownership decision to PostgreSQL.
  if (canClaim) await client.query("SAVEPOINT instagram_subject_mapping");
  try {
    const mapped = await client.query(
      [
        "INSERT INTO ia4tube_social.social_meta_subject_mappings (",
        " company_id,provider,subject_digest,digest_version,",
        " user_id,connection_id,status",
        ") VALUES ($1,$2,$3,$4,$5,$6,'active')",
        "ON CONFLICT (company_id,provider,subject_digest)",
        "DO UPDATE SET user_id=EXCLUDED.user_id,",
        " connection_id=EXCLUDED.connection_id,status='active',",
        " revoked_at=NULL,updated_at=CURRENT_TIMESTAMP,",
        " revision=social_meta_subject_mappings.revision+1",
        "RETURNING subject_digest"
      ].join("\n"),
      [
        context.companyId,
        context.provider,
        subjectMapping.subjectDigest,
        subjectMapping.digestVersion,
        context.userId,
        connectionId
      ]
    );
    if (mapped.rowCount !== 1) connectorFail("idempotency_conflict");
  } catch (error) {
    if (!canClaim || error?.code !== "23505" || error.schema !== "ia4tube_social" ||
        error.table !== "social_meta_subject_mappings" ||
        error.constraint !== "social_meta_subject_mappings_subject_global_unique") {
      throw error;
    }
    await client.query("ROLLBACK TO SAVEPOINT instagram_subject_mapping");
    const result = await client.query(
      "SELECT ia4tube_instagram_relink.claim($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5::text) AS claimed",
      [context.companyId, context.userId, connectionId, credentialId, subjectMapping.subjectDigest]
    );
    if (result?.rows?.length !== 1 || result.rows[0]?.claimed !== true) {
      connectorFail("idempotency_conflict");
    }
  }
  if (canClaim) await client.query("RELEASE SAVEPOINT instagram_subject_mapping");
}

async function replaceGrantedScopes(
  client,
  context,
  connectionId,
  grantedScopes,
  expiresAt
) {
  if (grantedScopes === null) return;
  await client.query(
    [
      "UPDATE ia4tube_social.social_connection_scopes",
      "SET expires_at=GREATEST(",
      "  CURRENT_TIMESTAMP,granted_at + INTERVAL '1 microsecond'",
      ")",
      "WHERE company_id=$1 AND connection_id=$2",
      "  AND (expires_at IS NULL OR expires_at > CURRENT_TIMESTAMP)"
    ].join("\n"),
    [context.companyId, connectionId]
  );
  if (grantedScopes.length < 1) return;
  await client.query(
    [
      "INSERT INTO ia4tube_social.social_connection_scopes (",
      "  company_id,connection_id,scope,expires_at",
      ") SELECT $1,$2,scope,$4",
      "FROM unnest($3::text[]) AS granted(scope)",
      "ON CONFLICT (company_id,connection_id,scope) DO UPDATE SET",
      "  expires_at=EXCLUDED.expires_at"
    ].join("\n"),
    [context.companyId, connectionId, grantedScopes, expiresAt]
  );
}

async function revokeConnectionMaterial(client, context, connectionId) {
  const accounts = await client.query(
    [
      "UPDATE ia4tube_social.social_external_accounts",
      "SET status = 'revoked', updated_at = CURRENT_TIMESTAMP",
      "WHERE company_id = $1 AND connection_id = $2 AND provider = $3",
      "  AND status <> 'revoked'"
    ].join("\n"),
    [context.companyId, connectionId, context.provider]
  );
  const credentials = await client.query(
    [
      "UPDATE ia4tube_social.social_encrypted_credentials",
      "SET revoked_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP,",
      "  revision = revision + 1",
      "WHERE company_id = $1 AND connection_id = $2 AND provider = $3",
      "  AND revoked_at IS NULL"
    ].join("\n"),
    [context.companyId, connectionId, context.provider]
  );
  const scopes = await client.query(
    [
      "UPDATE ia4tube_social.social_connection_scopes",
      "SET expires_at=GREATEST(",
      "  CURRENT_TIMESTAMP,granted_at + INTERVAL '1 microsecond'",
      ")",
      "WHERE company_id=$1 AND connection_id=$2",
      "  AND (expires_at IS NULL OR expires_at > CURRENT_TIMESTAMP)"
    ].join("\n"),
    [context.companyId, connectionId]
  );
  return Object.freeze({
    accountsRevoked: Number(accounts.rowCount || 0),
    credentialsRevoked: Number(credentials.rowCount || 0),
    scopesRevoked: Number(scopes.rowCount || 0)
  });
}

function createPostgresConnectorStore(options = {}) {
  const pool = options.pool;
  const appReviewCompanyId = options.appReviewCompanyId == null
    ? null
    : uuid(options.appReviewCompanyId);
  const role = requireSafeLabel(
    options.runtimeRole || "ia4tube_social_runtime",
    "runtime_role"
  );
  if (!pool || typeof pool.connect !== "function") {
    connectorFail("connector_contract_invalid");
  }

  function scope(rawContext) {
    const context = requireConnectorContext(rawContext);
    const bindingRequired = options.publicationBindingRequired === true || context.environment === "production";

    function requireAppReviewScope() {
      if (
        appReviewCompanyId === null ||
        context.companyId !== appReviewCompanyId ||
        context.provider !== APP_REVIEW_PROVIDER ||
        context.environment !== "staging"
      ) {
        connectorFail("resource_unavailable");
      }
    }

    function createScope(boundClient = null, assertActive = () => true) {
      function execute(operation) {
        if (!assertActive()) connectorFail("connector_contract_invalid");
        if (boundClient) return operation(boundClient);
        return withTransaction(pool, operation, {
          companyId: context.companyId,
          role
        });
      }

      async function executionBinding(client, publicationId, expectedBinding) {
        await lockSocialConnection(client, context.companyId, context.provider);
        const publication = await loadPublicationDetails(client, context, uuid(publicationId), true);
        if (!publication) connectorFail("resource_unavailable");
        if (!publication.binding) connectorFail("publication_binding_invalid");
        const binding = normalizeConnectionBinding(expectedBinding);
        assertSameConnectionBinding(publication.binding, binding);
        assertStoredPublicationRequestHash(publication.requestHash, {
          companyId: context.companyId, publicationId: publication.id,
          operationId: publication.idempotencyKey, mediaId: publication.mediaReference,
          mediaMetadataDigest: publication.mediaMetadataDigest, caption: publication.caption,
          binding: publication.binding
        });
        const connection = await loadConnectionDetails(client, context, publication.connectionId, true);
        if (!connection?.account || connection.state !== "connected" ||
            connection.health !== "healthy" || !connection.activeCredentialId) {
          connectorFail("credential_unavailable");
        }
        requirePublicationScopes(connection);
        assertSameConnectionBinding(binding, {
          connectionId: connection.id, externalId: connection.account.externalId,
          connectionRevision: connection.revision
        });
        return Object.freeze({ publication, connection });
      }

      async function advanceStage(client, publication, reference) {
        const changed = await client.query([
          "UPDATE ia4tube_social.social_publications",
          "SET state='provider_confirming', reconciliation_reference=$4, error_code=NULL,",
          " updated_at=CURRENT_TIMESTAMP, revision=revision+1",
          "WHERE company_id=$1 AND id=$2 AND provider=$3 AND revision=$5 RETURNING id"
        ].join("\n"), [context.companyId, publication.id, context.provider, reference, publication.revision]);
        if (!changed.rows?.length) connectorFail("state_transition_invalid");
        await client.query([
          "UPDATE ia4tube_social.social_publication_attempts",
          "SET state='provider_confirming',provider_reference=$4,error_code=NULL,",
          " finished_at=COALESCE(finished_at,CURRENT_TIMESTAMP),",
          " duration_ms=COALESCE(duration_ms,GREATEST(0,FLOOR(EXTRACT(EPOCH FROM (CURRENT_TIMESTAMP-started_at))*1000)::bigint)),",
          " updated_at=CURRENT_TIMESTAMP,revision=revision+1",
          "WHERE company_id=$1 AND publication_id=$2 AND provider=$3",
          " AND state IN ('started','provider_confirming')"
        ].join("\n"), [context.companyId, publication.id, context.provider, reference]);
      }

      const methods = {
        async verifyPublicationExecutionBinding(publicationId, binding) {
          return execute((client) => executionBinding(client, publicationId, binding));
        },

        async claimPublicationStage(record) {
          const input = strictObject(record, ["publicationId", "binding", "stage", "containerId"]);
          if (!["create_container", "publish_container"].includes(input.stage)) {
            connectorFail("connector_contract_invalid");
          }
          if (input.stage === "publish_container" && (typeof input.containerId !== "string" || !/^[0-9]{5,64}$/.test(input.containerId))) {
            connectorFail("connector_contract_invalid");
          }
          return execute(async (client) => {
            const snapshot = await executionBinding(client, input.publicationId, input.binding);
            const { publication } = snapshot;
            const allowed = input.stage === "create_container"
              ? publication.state === "publishing" && !publication.reconciliationReference
              : publication.state === "provider_confirming" &&
                [`igc:created:${input.containerId}`, `igc:armed:${input.containerId}`]
                  .includes(publication.reconciliationReference);
            if (!allowed) return Object.freeze({ acquired: false, publication });
            const reference = input.stage === "create_container"
              ? `igo:${publication.id.replace(/-/g, "")}`
              : `igc:submitted:${input.containerId}`;
            // Durable one-winner reservation BEFORE network I/O. No lease or
            // time-based takeover may turn this reference back into an action.
            await advanceStage(client, publication, reference);
            return Object.freeze({ ...snapshot, acquired: true, reference });
          });
        },

        async recordPublicationStageReference(record) {
          const input = strictObject(record, ["publicationId", "expectedReference", "containerId"]);
          const id = uuid(input.publicationId);
          if (input.expectedReference !== `igo:${id.replace(/-/g, "")}` ||
              typeof input.containerId !== "string" || !/^[0-9]{5,64}$/.test(input.containerId)) connectorFail("connector_contract_invalid");
          return execute(async (client) => {
            await lockSocialConnection(client, context.companyId, context.provider);
            const publication = await loadPublication(client, context, id, true);
            if (!publication?.binding) connectorFail("publication_binding_invalid");
            // Recording a response to an already claimed request is allowed
            // after compliance revocation: it cannot initiate any new I/O.
            if (publication.state === "provider_confirming" &&
                publication.reconciliationReference === input.expectedReference) {
              await advanceStage(client, publication, `igc:created:${input.containerId}`);
            }
            return loadPublication(client, context, id);
          });
        },
        async getCurrentConnectionDetails() {
          return execute((client) => loadCurrentConnectionDetails(
            client,
            context
          ));
        },

        async getConnectionDetails(id) {
          return execute((client) => loadConnectionDetails(
            client,
            context,
            id
          ));
        },

        async ensureLegacyComplianceSubjectMapping(value) {
          const clean = legacyComplianceMappingInput(value);
          if (clean.subjectMapping.provider !== context.provider) {
            connectorFail("connector_contract_invalid");
          }
          return execute(async (client) => {
            await client.query(
              "SELECT pg_advisory_xact_lock(hashtextextended($1::text, 0))",
              [`${context.companyId}:${context.provider}`]
            );
            const candidate = await client.query(
              [
                "SELECT connection.created_by_user_id,account.external_id",
                "FROM ia4tube_social.social_connections connection",
                "JOIN ia4tube_social.social_external_accounts account",
                "  ON account.company_id=connection.company_id",
                " AND account.connection_id=connection.id",
                " AND account.provider=connection.provider",
                "WHERE connection.company_id=$1 AND connection.id=$2",
                " AND connection.provider=$3",
                " AND connection.status IN ('active','connected')",
                " AND account.status='active'",
                "ORDER BY account.updated_at DESC,account.id",
                "LIMIT 1 FOR UPDATE OF connection,account"
              ].join("\n"),
              [context.companyId, clean.connectionId, context.provider]
            );
            const row = candidate.rows?.[0];
            if (
              candidate.rows?.length !== 1 ||
              row.external_id !== clean.externalUserId
            ) {
              connectorFail("resource_unavailable");
            }
            const existing = await client.query(
              [
                "SELECT subject_digest",
                "FROM ia4tube_social.social_meta_subject_mappings",
                "WHERE company_id=$1 AND connection_id=$2 AND provider=$3",
                " AND status='active'",
                "FOR UPDATE"
              ].join("\n"),
              [context.companyId, clean.connectionId, context.provider]
            );
            if (existing.rows?.length === 1) {
              return Object.freeze({ created: false });
            }
            if (existing.rows?.length) connectorFail("resource_unavailable");
            const inserted = await client.query(
              [
                "INSERT INTO ia4tube_social.social_meta_subject_mappings (",
                " company_id,provider,subject_digest,digest_version,",
                " user_id,connection_id,status",
                ") VALUES ($1,$2,$3,$4,$5,$6,'active')",
                "ON CONFLICT DO NOTHING",
                "RETURNING subject_digest"
              ].join("\n"),
              [
                context.companyId,
                context.provider,
                clean.subjectMapping.subjectDigest,
                clean.subjectMapping.digestVersion,
                uuid(row.created_by_user_id),
                clean.connectionId
              ]
            );
            if (inserted.rowCount !== 1) {
              connectorFail("idempotency_conflict");
            }
            return Object.freeze({ created: true });
          });
        },

        async disconnectAppReviewConnectionLocally(id) {
          requireAppReviewScope();
          return methods.disconnectConnectionLocally(id, true);
        },

        async disconnectConnectionLocally(id, appReview = false) {
          if (appReview === true) requireAppReviewScope();
          const connectionId = uuid(id);
          return execute(async (client) => {
            await client.query(
              "SELECT pg_advisory_xact_lock(hashtextextended($1::text, 0))",
              [`${context.companyId}:${context.provider}`]
            );
            await assertNoPendingPublications(client, context.companyId, context.provider);
            if (appReview === true) {
              const activePublication = await client.query([
                "SELECT id FROM ia4tube_social.social_publications",
                "WHERE company_id=$1 AND connection_id=$2 AND provider=$3",
                " AND state IN ('ready','publishing','provider_confirming')",
                "LIMIT 1"
              ].join("\n"), [
                context.companyId,
                connectionId,
                context.provider
              ]);
              if (activePublication.rows?.length) {
                connectorFail("state_transition_invalid");
              }
            }
            let current = await loadConnectionDetails(
              client,
              context,
              connectionId,
              true
            );
            if (!current) connectorFail("resource_unavailable");
            const route = ["connected", "reconnect_required", "failed"]
              .includes(current.state)
              ? ["disconnecting", "disconnected"]
              : current.state === "disconnected"
                ? []
                : ["disconnected"];
            for (const nextState of route) {
              transitionConnectionState(current.state, nextState);
              const updated = await client.query(
                [
                  "UPDATE ia4tube_social.social_connections",
                  "SET status=$4,expires_at=CASE WHEN $4='disconnected'",
                  "    THEN NULL ELSE expires_at END,",
                  "  revoked_at=NULL,",
                  "  disconnected_at=CASE WHEN $4='disconnected'",
                  "    THEN COALESCE(disconnected_at,CURRENT_TIMESTAMP)",
                  "    ELSE NULL END,",
                  "  updated_at=CURRENT_TIMESTAMP,revision=$5",
                  "WHERE company_id=$1 AND id=$2 AND provider=$3",
                  "  AND revision=$6 RETURNING id"
                ].join("\n"),
                [
                  context.companyId,
                  connectionId,
                  context.provider,
                  nextState,
                  current.revision + 1,
                  current.revision
                ]
              );
              if (!updated.rows?.[0]) connectorFail("state_transition_invalid");
              await appendInternalAudit(client, context, {
                action: "social.connection.state_transition",
                connectionId,
                detailsCode: `to_${nextState}`
              });
              current = Object.freeze({
                ...current,
                state: nextState,
                revision: current.revision + 1
              });
            }
            const revoked = await revokeConnectionMaterial(
              client,
              context,
              connectionId
            );
            if (route.length > 0 || revoked.accountsRevoked > 0) {
              await appendInternalAudit(client, context, {
                action: "social.connection.disconnected",
                connectionId,
                detailsCode: revoked.accountsRevoked > 0
                  ? "account_revoked"
                  : "no_active_account"
              });
            }
            if (revoked.credentialsRevoked > 0) {
              await appendInternalAudit(client, context, {
                action: "social.credential.removed",
                connectionId,
                detailsCode: "credential_revoked"
              });
            }
            return loadConnectionDetails(client, context, connectionId);
          });
        },

        async getConnection(id) {
          return execute((client) => loadConnection(client, context, id));
        },

        async ensureDisconnected(id) {
          const connectionId = uuid(id);
          return execute(async (client) => {
            await assertNoPendingPublications(client, context.companyId, context.provider);
            const current = await loadConnection(
              client,
              context,
              connectionId,
              true
            );
            if (!current || current.state !== "disconnected") {
              connectorFail("state_transition_invalid");
            }
            const revoked = await revokeConnectionMaterial(
              client,
              context,
              connectionId
            );
            if (revoked.accountsRevoked > 0) {
              await appendInternalAudit(client, context, {
                action: "social.connection.disconnected",
                connectionId,
                detailsCode: "account_revoked"
              });
            }
            if (revoked.credentialsRevoked > 0) {
              await appendInternalAudit(client, context, {
                action: "social.credential.removed",
                connectionId,
                detailsCode: "credential_revoked"
              });
            }
            return loadConnection(client, context, connectionId);
          });
        },

        async findBlockingConnection(provider, excludeConnectionId) {
          providerFor(context, provider);
          const excluded = uuid(excludeConnectionId);
          return execute(async (client) => {
            const result = await client.query(
              `${CONNECTION_SELECT}\nWHERE connection.company_id = $1` +
                " AND connection.provider = $2 AND connection.id <> $3" +
                " AND (connection.status = ANY($4::text[]) OR EXISTS (" +
                "SELECT 1 FROM ia4tube_social.social_external_accounts active_account " +
                "WHERE active_account.company_id = connection.company_id " +
                "AND active_account.connection_id = connection.id " +
                "AND active_account.provider = connection.provider " +
                "AND active_account.status = 'active'))" +
                " ORDER BY connection.updated_at DESC, connection.id LIMIT 1",
              [
                context.companyId,
                context.provider,
                excluded,
                BLOCKING_CONNECTION_STATES
              ]
            );
            return connectionFromRow(result.rows?.[0]);
          });
        },

        async saveConnection(record, expectedRevision) {
          const clean = connectionInput(context, record, expectedRevision);
          if (clean.state === "connected") {
            connectorFail("credential_unavailable");
          }
          return execute(async (client) => {
            await assertNoPendingPublications(client, context.companyId, context.provider);
            const current = await loadConnection(client, context, clean.id, true);
            if (expectedRevision === null) {
              if (current) connectorFail("state_transition_invalid");
              const inserted = await client.query(
                [
                  "INSERT INTO ia4tube_social.social_connections (",
                  "  company_id, id, provider, status, created_by_user_id,",
                  "  connected_at, disconnected_at, revision",
                  ") VALUES ($1, $2, $3, $4, $5,",
                  "  NULL,",
                  "  CASE WHEN $4 = 'disconnected' THEN CURRENT_TIMESTAMP END, $6)",
                  "ON CONFLICT DO NOTHING RETURNING id"
                ].join("\n"),
                [
                  context.companyId,
                  clean.id,
                  context.provider,
                  clean.state,
                  context.userId,
                  clean.revision
                ]
              );
              if (!inserted.rows?.[0]) connectorFail("state_transition_invalid");
            } else {
              if (!current || current.revision !== expectedRevision) {
                connectorFail("state_transition_invalid");
              }
              transitionConnectionState(current.state, clean.state);
              const updated = await client.query(
                [
                  "UPDATE ia4tube_social.social_connections",
                  "SET status = $4,",
                  "  connected_at = CASE",
                  "    WHEN $4 = 'authorization_pending' THEN NULL",
                  "    ELSE connected_at END,",
                  "  expires_at = CASE WHEN $4 = 'authorization_pending'",
                  "    THEN NULL ELSE expires_at END,",
                  "  revoked_at = NULL,",
                  "  disconnected_at = CASE WHEN $4 = 'disconnected'",
                  "    THEN CURRENT_TIMESTAMP ELSE NULL END,",
                  "  updated_at = CURRENT_TIMESTAMP, revision = $5",
                  "WHERE company_id = $1 AND id = $2 AND provider = $3",
                  "  AND revision = $6 RETURNING id"
                ].join("\n"),
                [
                  context.companyId,
                  clean.id,
                  context.provider,
                  clean.state,
                  clean.revision,
                  expectedRevision
                ]
              );
              if (!updated.rows?.[0]) connectorFail("state_transition_invalid");
              await appendInternalAudit(client, context, {
                action: "social.connection.state_transition",
                connectionId: clean.id,
                detailsCode: `to_${clean.state}`
              });
            }
            if (clean.state === "disconnected") {
              const revoked = await revokeConnectionMaterial(
                client,
                context,
                clean.id
              );
              await appendInternalAudit(client, context, {
                action: "social.connection.disconnected",
                connectionId: clean.id,
                detailsCode: revoked.accountsRevoked > 0
                  ? "account_revoked"
                  : "no_active_account"
              });
              if (revoked.credentialsRevoked > 0) {
                await appendInternalAudit(client, context, {
                  action: "social.credential.removed",
                  connectionId: clean.id,
                  detailsCode: "credential_revoked"
                });
              }
            }
            return loadConnection(client, context, clean.id);
          });
        },

        async activateConnectionWithCredential(
          record,
          expectedRevision,
          credentialEnvelope,
          optionsValue
        ) {
          const clean = connectionInput(context, record, expectedRevision);
          const credential = encryptedCredentialEnvelope(credentialEnvelope);
          const activation = activationOptions(optionsValue);
          if (clean.state !== "connected" || !clean.account) {
            connectorFail("state_transition_invalid");
          }
          return execute(async (client) => {
            await assertNoPendingPublications(client, context.companyId, context.provider);
            await client.query(
              "SELECT pg_advisory_xact_lock(hashtextextended($1::text, 0))",
              [`${context.companyId}:${context.provider}`]
            );
            const current = await loadConnection(client, context, clean.id, true);
            if (!current || current.revision !== expectedRevision) {
              connectorFail("state_transition_invalid");
            }
            transitionConnectionState(current.state, "connected");
            const updated = await client.query(
              [
                "UPDATE ia4tube_social.social_connections",
                "SET status='connected',",
                " connected_at=COALESCE(connected_at,CURRENT_TIMESTAMP),",
                " expires_at=$6,revoked_at=NULL,disconnected_at=NULL,",
                " updated_at=CURRENT_TIMESTAMP,revision=$4",
                "WHERE company_id=$1 AND id=$2 AND provider=$3",
                " AND revision=$5 RETURNING id"
              ].join("\n"),
              [
                context.companyId,
                clean.id,
                context.provider,
                clean.revision,
                expectedRevision,
                credential.expiresAt
              ]
            );
            if (!updated.rows?.[0]) connectorFail("state_transition_invalid");
            await upsertProfessionalAccount(
              client,
              context,
              clean.id,
              clean.account
            );
            const previousCredentials = await client.query(
              [
                "UPDATE ia4tube_social.social_encrypted_credentials",
                "SET revoked_at=CURRENT_TIMESTAMP,updated_at=CURRENT_TIMESTAMP,",
                " revision=revision+1",
                "WHERE company_id=$1 AND connection_id=$2 AND provider=$3",
                " AND credential_type=$4 AND revoked_at IS NULL",
                "RETURNING id"
              ].join("\n"),
              [
                context.companyId,
                clean.id,
                context.provider,
                credential.credentialType
              ]
            );
            if (Number(previousCredentials.rowCount || 0) > 0) {
              await appendInternalAudit(client, context, {
                action: "social.credential.removed",
                connectionId: clean.id,
                detailsCode: "credential_revoked"
              });
            }
            const storedCredential = await client.query(
              [
                "INSERT INTO ia4tube_social.social_encrypted_credentials (",
                " company_id,id,provider,connection_id,credential_type,",
                " ciphertext,nonce,auth_tag,key_version,aad_version,expires_at",
                ") VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)",
                "ON CONFLICT DO NOTHING",
                "RETURNING id,credential_type,key_version,aad_version,revision,expires_at"
              ].join("\n"),
              [
                context.companyId,
                credential.id,
                context.provider,
                clean.id,
                credential.credentialType,
                credential.ciphertext,
                credential.nonce,
                credential.authTag,
                credential.keyVersion,
                credential.aadVersion,
                credential.expiresAt
              ]
            );
            const credentialRow = storedCredential.rows?.[0];
            if (!credentialRow) connectorFail("idempotency_conflict");
            if (activation.subjectMapping) {
              if (activation.subjectMapping.provider !== context.provider) {
                connectorFail("connector_contract_invalid");
              }
              await client.query(
                [
                  "UPDATE ia4tube_social.social_meta_subject_mappings",
                  "SET status='revoked',revoked_at=CURRENT_TIMESTAMP,",
                  " updated_at=CURRENT_TIMESTAMP,revision=revision+1",
                  "WHERE company_id=$1 AND connection_id=$2 AND provider=$3",
                  " AND status='active' AND subject_digest<>$4"
                ].join("\n"),
                [
                  context.companyId,
                  clean.id,
                  context.provider,
                  activation.subjectMapping.subjectDigest
                ]
              );
              await saveActivationMapping(client, context, clean.id, credential.id, activation);
            }
            await replaceGrantedScopes(
              client,
              context,
              clean.id,
              activation.grantedScopes,
              credential.expiresAt
            );
            await appendInternalAudit(client, context, {
              action: "social.connection.state_transition",
              connectionId: clean.id,
              detailsCode: "to_connected"
            });
            await appendInternalAudit(client, context, {
              action: "social.credential.stored",
              connectionId: clean.id,
              detailsCode: "credential_encrypted"
            });
            return Object.freeze({
              connection: await loadConnection(client, context, clean.id),
              credential: Object.freeze({
                id: credentialRow.id,
                credentialType: credentialRow.credential_type,
                keyVersion: credentialRow.key_version,
                aadVersion: Number(credentialRow.aad_version),
                revision: rowRevision(credentialRow.revision),
                expiresAt: credentialRow.expires_at
                  ? new Date(credentialRow.expires_at)
                  : null
              }),
              grantedScopes: activation.grantedScopes || Object.freeze([])
            });
          });
        },

        async activateConnectionFromAuthorization(
          record,
          expectedRevision,
          authorizationHandleValue
        ) {
          const clean = connectionInput(context, record, expectedRevision);
          const authorizationId = authorizationHandle(
            authorizationHandleValue
          );
          if (clean.state !== "connected" || !clean.account) {
            connectorFail("state_transition_invalid");
          }
          return execute(async (client) => {
            await assertNoPendingPublications(client, context.companyId, context.provider);
            await client.query(
              "SELECT pg_advisory_xact_lock(hashtextextended($1::text, 0))",
              [`${context.companyId}:${context.provider}`]
            );
            const current = await loadConnection(client, context, clean.id, true);
            if (!current || current.revision !== expectedRevision) {
              connectorFail("state_transition_invalid");
            }
            transitionConnectionState(current.state, "connected");

            const authorization = await client.query(
              [
                "SELECT id",
                "FROM ia4tube_social.social_oauth_transactions",
                "WHERE company_id=$1 AND id=$2 AND provider=$3",
                " AND connection_id=$4",
                " AND initiated_by_user_id=$5",
                " AND consumed_at IS NOT NULL",
                " AND cancelled_at IS NULL AND failed_at IS NULL",
                "FOR UPDATE"
              ].join("\n"),
              [
                context.companyId,
                authorizationId,
                context.provider,
                clean.id,
                context.userId
              ]
            );
            if (authorization.rows?.length !== 1) {
              connectorFail("authorization_expired");
            }

            const credentials = await client.query(
              [
                "SELECT id, revision",
                "FROM ia4tube_social.social_encrypted_credentials",
                "WHERE company_id=$1 AND oauth_transaction_id=$2",
                " AND provider=$3 AND connection_id IS NULL",
                " AND credential_type='access_token' AND revoked_at IS NULL",
                " AND (expires_at IS NULL OR expires_at > CURRENT_TIMESTAMP)",
                "FOR UPDATE"
              ].join("\n"),
              [context.companyId, authorizationId, context.provider]
            );
            if (credentials.rows?.length !== 1) {
              connectorFail("credential_unavailable");
            }
            const credential = credentials.rows[0];
            const credentialId = uuid(credential.id);
            const credentialRevision = rowRevision(credential.revision);

            const updated = await client.query(
              [
                "UPDATE ia4tube_social.social_connections",
                "SET status='connected',",
                " connected_at=COALESCE(connected_at,CURRENT_TIMESTAMP),",
                " expires_at=NULL,revoked_at=NULL,disconnected_at=NULL,",
                " updated_at=CURRENT_TIMESTAMP,revision=$4",
                "WHERE company_id=$1 AND id=$2 AND provider=$3",
                " AND revision=$5 RETURNING id"
              ].join("\n"),
              [
                context.companyId,
                clean.id,
                context.provider,
                clean.revision,
                expectedRevision
              ]
            );
            if (!updated.rows?.[0]) connectorFail("state_transition_invalid");
            await upsertProfessionalAccount(
              client,
              context,
              clean.id,
              clean.account
            );

            const previousCredentials = await client.query(
              [
                "UPDATE ia4tube_social.social_encrypted_credentials",
                "SET revoked_at=CURRENT_TIMESTAMP,updated_at=CURRENT_TIMESTAMP,",
                " revision=revision+1",
                "WHERE company_id=$1 AND connection_id=$2 AND provider=$3",
                " AND credential_type='access_token' AND revoked_at IS NULL",
                " AND id<>$4",
                "RETURNING id"
              ].join("\n"),
              [
                context.companyId,
                clean.id,
                context.provider,
                credentialId
              ]
            );
            if (Number(previousCredentials.rowCount || 0) > 0) {
              await appendInternalAudit(client, context, {
                action: "social.credential.removed",
                connectionId: clean.id,
                detailsCode: "credential_revoked"
              });
            }

            const rebound = await client.query(
              [
                "UPDATE ia4tube_social.social_encrypted_credentials",
                "SET connection_id=$4,oauth_transaction_id=NULL,",
                " updated_at=CURRENT_TIMESTAMP,revision=revision+1",
                "WHERE company_id=$1 AND id=$2 AND provider=$3",
                " AND oauth_transaction_id=$5 AND connection_id IS NULL",
                " AND credential_type='access_token' AND revoked_at IS NULL",
                " AND (expires_at IS NULL OR expires_at > CURRENT_TIMESTAMP)",
                " AND revision=$6 RETURNING id"
              ].join("\n"),
              [
                context.companyId,
                credentialId,
                context.provider,
                clean.id,
                authorizationId,
                credentialRevision
              ]
            );
            if (!rebound.rows?.[0]) connectorFail("credential_unavailable");
            await appendInternalAudit(client, context, {
              action: "social.connection.state_transition",
              connectionId: clean.id,
              detailsCode: "to_connected"
            });
            await appendInternalAudit(client, context, {
              action: "social.credential.bound",
              connectionId: clean.id,
              detailsCode: "credential_bound_from_authorization"
            });
            return loadConnection(client, context, clean.id);
          });
        },

        async getPublication(id) {
          return execute((client) => loadPublication(client, context, id));
        },

        async getPublicationDetails(id) {
          return execute((client) => loadPublicationDetails(
            client,
            context,
            id
          ));
        },

        async listPublicationDetails() {
          return execute(async (client) => {
            const result = await client.query([
              "SELECT id FROM ia4tube_social.social_publications",
              "WHERE company_id=$1 AND provider=$2",
              "ORDER BY (state IN ('ready','publishing','provider_confirming')) DESC,",
              " created_at DESC, id DESC LIMIT 100"
            ].join("\n"), [context.companyId, context.provider]);
            const values = [];
            for (const row of result.rows || []) {
              const value = await loadPublicationDetails(client, context, row.id);
              if (value) values.push(value);
            }
            return Object.freeze(values);
          });
        },

        async listAppReviewPublicationDetails() {
          requireAppReviewScope();
          return execute(async (client) => {
            const result = await client.query([
              "SELECT id FROM ia4tube_social.social_publications",
              "WHERE company_id=$1 AND provider=$2",
              "ORDER BY (state IN ('ready','publishing','provider_confirming')) DESC,",
              " created_at DESC,id DESC LIMIT 100"
            ].join("\n"), [context.companyId, context.provider]);
            const values = [];
            for (const row of result.rows || []) {
              const value = await loadPublicationDetails(
                client,
                context,
                row.id
              );
              if (value) values.push(value);
            }
            return Object.freeze(values);
          });
        },

        async getPublicationSnapshot(id, connectionId) {
          return execute((client) => loadPublicationSnapshot(
            client,
            context,
            id,
            connectionId
          ));
        },

        async countPublishedPublications(connectionId) {
          const cleanConnectionId = uuid(connectionId);
          return execute(async (client) => {
            const result = await client.query(
              [
                "SELECT COUNT(*)::bigint AS publication_count",
                "FROM ia4tube_social.social_publications",
                "WHERE company_id=$1 AND connection_id=$2 AND provider=$3",
                "  AND state='published'"
              ].join("\n"),
              [context.companyId, cleanConnectionId, context.provider]
            );
            return nonNegativeInteger(
              result.rows?.[0]?.publication_count ?? 0
            );
          });
        },

        async savePublication(record, expectedRevision) {
          const clean = publicationInput(context, record, expectedRevision);
          return execute(async (client) => {
            await lockSocialConnection(client, context.companyId, context.provider);
            const current = await loadPublication(client, context, clean.id, true);
            if (bindingRequired && (!current?.binding || expectedRevision === null)) {
              connectorFail("publication_binding_invalid");
            }
            if (expectedRevision === null) {
              if (
                current ||
                !clean.mediaReference ||
                !clean.mediaMetadataDigest ||
                !clean.idempotencyKey ||
                !clean.requestHash ||
                clean.state !== "ready"
              ) {
                connectorFail("state_transition_invalid");
              }
              const inserted = await client.query(
                [
                  "INSERT INTO ia4tube_social.social_publications (",
                  "  company_id, id, connection_id, provider, media_reference,",
                  "  media_metadata_digest, caption, state, idempotency_key,",
                  "  request_hash, revision",
                  ") VALUES ($1,$2,$3,$4,$5,$6,$7,'ready',$8,$9,1)",
                  "ON CONFLICT DO NOTHING RETURNING id"
                ].join("\n"),
                [
                  context.companyId, clean.id, clean.connectionId,
                  context.provider, clean.mediaReference,
                  clean.mediaMetadataDigest, clean.caption,
                  clean.idempotencyKey, clean.requestHash
                ]
              );
              if (!inserted.rows?.[0]) connectorFail("state_transition_invalid");
            } else {
              if (
                !current ||
                current.revision !== expectedRevision ||
                current.connectionId !== clean.connectionId
              ) {
                connectorFail("state_transition_invalid");
              }
              const confirmationReferenceProgress =
                current.state === "provider_confirming" &&
                clean.state === "provider_confirming" &&
                typeof current.reconciliationReference === "string" &&
                typeof clean.reconciliationReference === "string" &&
                current.reconciliationReference !==
                  clean.reconciliationReference &&
                clean.confirmedProviderReference === null &&
                clean.errorCode === null;
              if (!confirmationReferenceProgress) {
                transitionPublicationState(current.state, clean.state);
              }
              const updated = await client.query(
                [
                  "UPDATE ia4tube_social.social_publications",
                  "SET state = $4, confirmed_provider_reference = $5,",
                  "  reconciliation_reference = $6, error_code = $7,",
                  "  published_at = CASE WHEN $4 = 'published'",
                  "    THEN COALESCE(published_at, CURRENT_TIMESTAMP) ELSE published_at END,",
                  "  updated_at = CURRENT_TIMESTAMP, revision = $8",
                  "WHERE company_id = $1 AND id = $2 AND provider = $3",
                  "  AND revision = $9 RETURNING id"
                ].join("\n"),
                [
                  context.companyId, clean.id, context.provider, clean.state,
                  clean.confirmedProviderReference,
                  clean.reconciliationReference,
                  clean.errorCode,
                  clean.revision,
                  expectedRevision
                ]
              );
              if (!updated.rows?.[0]) connectorFail("state_transition_invalid");
              if (clean.state === "publishing") {
                const nextAttempt = await client.query(
                  [
                    "SELECT COALESCE(MAX(attempt_number), 0)::bigint + 1 AS next_attempt",
                    "FROM ia4tube_social.social_publication_attempts",
                    "WHERE company_id = $1 AND publication_id = $2"
                  ].join("\n"),
                  [context.companyId, clean.id]
                );
                await client.query(
                  [
                    "INSERT INTO ia4tube_social.social_publication_attempts (",
                    "  company_id, publication_id, provider, attempt_number, state",
                    ") VALUES ($1, $2, $3, $4, 'started')"
                  ].join("\n"),
                  [
                    context.companyId,
                    clean.id,
                    context.provider,
                    positiveInteger(nextAttempt.rows?.[0]?.next_attempt)
                  ]
                );
                await appendInternalAudit(client, context, {
                  action: "social.publication.attempt_recorded",
                  connectionId: clean.connectionId,
                  publicationId: clean.id,
                  detailsCode: "state_started"
                });
              } else if (current.state === "publishing" || current.state === "provider_confirming") {
                const reference = clean.state === "published"
                  ? clean.confirmedProviderReference
                  : clean.state === "provider_confirming"
                    ? clean.reconciliationReference
                    : null;
                const attempt = await client.query(
                  [
                    "UPDATE ia4tube_social.social_publication_attempts",
                    "SET state = $4, error_code = $5, provider_reference = $6,",
                  "  finished_at = COALESCE(finished_at, CURRENT_TIMESTAMP),",
                  "  duration_ms = COALESCE(duration_ms, GREATEST(0, FLOOR(EXTRACT(EPOCH FROM",
                  "      (CURRENT_TIMESTAMP - started_at)) * 1000)::bigint)),",
                    "  updated_at = CURRENT_TIMESTAMP, revision = revision + 1",
                    "WHERE company_id = $1 AND publication_id = $2 AND provider = $3",
                    "  AND attempt_number = (",
                    "    SELECT MAX(candidate.attempt_number)",
                    "    FROM ia4tube_social.social_publication_attempts candidate",
                    "    WHERE candidate.company_id = $1",
                    "      AND candidate.publication_id = $2",
                    "      AND candidate.state IN ('started', 'provider_confirming')",
                    "  )",
                    "  AND state = $7 RETURNING attempt_number"
                  ].join("\n"),
                  [
                    context.companyId,
                    clean.id,
                    context.provider,
                    clean.state,
                    clean.errorCode,
                    reference,
                    current.state === "publishing" ? "started" : "provider_confirming"
                  ]
                );
                if (!attempt.rows?.[0]) connectorFail("state_transition_invalid");
                await appendInternalAudit(client, context, {
                  action: "social.publication.attempt_recorded",
                  connectionId: clean.connectionId,
                  publicationId: clean.id,
                  detailsCode: `state_${clean.state}`
                });
              }
              await appendInternalAudit(client, context, {
                action: "social.publication.state_transition",
                connectionId: clean.connectionId,
                publicationId: clean.id,
                detailsCode: `to_${clean.state}`
              });
            }
            return loadPublication(client, context, clean.id);
          });
        },

        async beginAppReviewIdempotency(record) {
          requireAppReviewScope();
          return methods.beginIdempotency(record, true);
        },

        async beginIdempotency(record, appReviewPublication = false) {
          const source = strictObject(record, [
            "capability", "operationId", "digest", "payload"
          ]);
          if (!CAPABILITIES.has(source.capability)) {
            connectorFail("capability_not_supported");
          }
          const operationId = uuid(source.operationId);
          const requestHash = digest(source.digest);
          const publication = source.capability === "publishImage"
            ? publishPayload(source.payload, operationId, requestHash)
            : null;
          if (publication && (bindingRequired || publication.binding)) {
            if (!publication.binding) connectorFail("publication_binding_invalid");
            digest(source.payload.image.metadataDigest);
            const intent = createPublicationIntent({
              companyId: context.companyId, clientRequestId: publication.clientRequestId,
              mediaId: publication.mediaReference, mediaMetadataDigest: publication.mediaMetadataDigest,
              caption: publication.caption, binding: publication.binding
            });
            if (intent.publicationId !== publication.id || intent.operationId !== operationId ||
                intent.requestHash !== requestHash || publication.connectionId !== intent.binding.connectionId) {
              connectorFail("publication_intent_conflict");
            }
          }
          if (source.capability !== "publishImage" && source.payload !== undefined) {
            connectorFail("connector_contract_invalid");
          }
          return execute(async (client) => {
            if (appReviewPublication === true) requireAppReviewScope();
            if (publication || appReviewPublication === true) {
              await client.query(
                "SELECT pg_advisory_xact_lock(hashtextextended($1::text, 0))",
                [`${context.companyId}:${context.provider}`]
              );
            }
            if (appReviewPublication === true || (bindingRequired && publication)) {
              if (publication) {
                // This check and ready reservation share the existing short
                // transaction/tenant lock. No lock is held during provider I/O.
                const pending = await client.query([
                  "SELECT id FROM ia4tube_social.social_publications",
                  "WHERE company_id=$1 AND provider=$2 AND id<>$3",
                  " AND state IN ('ready','publishing','provider_confirming') LIMIT 1"
                ].join("\n"), [context.companyId, context.provider, publication.id]);
                if (pending.rows?.length) connectorFail("state_transition_invalid");
                // A temporary-failure retry reserves its operation before the
                // publication moves back to publishing. Guard that interval
                // too, including independent workers/processes.
                const reserved = !bindingRequired ? await client.query([
                  "SELECT operation_id FROM ia4tube_social.social_idempotency_operations",
                  "WHERE company_id=$1 AND provider=$2 AND operation_id<>$3",
                  " AND capability='publishImage' AND status='pending'",
                  ` AND updated_at > CURRENT_TIMESTAMP - INTERVAL '${APP_REVIEW_STALE_MINUTES} minutes'`,
                  "LIMIT 1"
                ].join("\n"), [context.companyId, context.provider, operationId]) : null;
                if (reserved?.rows?.length) connectorFail("state_transition_invalid");
              }
            }
            const inserted = await client.query(
              [
                "INSERT INTO ia4tube_social.social_idempotency_operations (",
                "  company_id, operation_id, provider, capability, request_hash, status",
                ") VALUES ($1, $2, $3, $4, $5, 'pending')",
                "ON CONFLICT (company_id, operation_id) DO NOTHING",
                "RETURNING operation_id"
              ].join("\n"),
              [
                context.companyId,
                operationId,
                context.provider,
                source.capability,
                requestHash
              ]
            );
            if (inserted.rows?.[0]) {
              if (publication) {
                const prior = await client.query(
                  [
                    "SELECT connection_id,provider,media_reference,",
                    " media_metadata_digest,caption,state,request_hash",
                    "FROM ia4tube_social.social_publications",
                    "WHERE company_id=$1 AND id=$2 FOR UPDATE"
                  ].join("\n"),
                  [context.companyId, publication.id]
                );
                const priorRow = prior.rows?.[0];
                if (priorRow) {
                  if (
                    priorRow.connection_id !== publication.connectionId ||
                    priorRow.provider !== context.provider ||
                    priorRow.media_reference !== publication.mediaReference ||
                    priorRow.media_metadata_digest !== publication.mediaMetadataDigest ||
                    (priorRow.caption || null) !== publication.caption ||
                    priorRow.request_hash !== requestHash
                  ) {
                    connectorFail("idempotency_conflict");
                  }
                  if (priorRow.state !== "failed_temporary") {
                    connectorFail("state_transition_invalid");
                  }
                } else {
                  let boundConnection = null;
                  if (publication.binding) {
                    boundConnection = await loadConnectionDetails(client, context, publication.connectionId, true);
                    if (!boundConnection?.account || !boundConnection.externalAccountRowId ||
                        boundConnection.state !== "connected" || boundConnection.health !== "healthy") {
                      connectorFail("credential_unavailable");
                    }
                    requirePublicationScopes(boundConnection);
                    assertSameConnectionBinding(publication.binding, {
                      connectionId: boundConnection.id, externalId: boundConnection.account.externalId,
                      connectionRevision: boundConnection.revision
                    });
                  }
                  const ready = await client.query(
                    [
                      "INSERT INTO ia4tube_social.social_publications (",
                      "  company_id, id, connection_id, provider, media_reference,",
                      "  media_metadata_digest, caption, state, idempotency_key,",
                      "  request_hash, revision" + (publication.binding ? ", bound_external_account_id, expected_connection_revision" : ""),
                      ") SELECT $1,$2,$3,$4,$5,$6,$7,'ready',$8,$9,1" + (publication.binding ? ",$10,$11" : ""),
                      "FROM ia4tube_social.social_connections connection",
                      "WHERE connection.company_id = $1 AND connection.id = $3",
                      "  AND connection.provider = $4",
                      "  AND connection.status IN ('active', 'connected')",
                      "RETURNING id"
                    ].join("\n"),
                    [
                      context.companyId,
                      publication.id,
                      publication.connectionId,
                      context.provider,
                      publication.mediaReference,
                      publication.mediaMetadataDigest,
                      publication.caption,
                      operationId,
                      requestHash,
                      ...(publication.binding ? [boundConnection.externalAccountRowId, publication.binding.connectionRevision] : [])
                    ]
                  );
                  if (!ready.rows?.[0]) connectorFail("credential_unavailable");
                  await appendInternalAudit(client, context, {
                    action: "social.publication.created",
                    connectionId: publication.connectionId,
                    publicationId: publication.id,
                    detailsCode: "state_ready"
                  });
                }
              }
              return Object.freeze({ status: "acquired" });
            }
            const existing = await client.query(
              [
                "SELECT provider, capability, request_hash, status,",
                "  result_payload, error_code",
                "FROM ia4tube_social.social_idempotency_operations",
                "WHERE company_id = $1 AND operation_id = $2"
              ].join("\n"),
              [context.companyId, operationId]
            );
            const row = existing.rows?.[0];
            if (
              !row ||
              row.provider !== context.provider ||
              row.capability !== source.capability ||
              row.request_hash !== requestHash
            ) {
              connectorFail("idempotency_conflict");
            }
            if (row.status === "pending") {
              return Object.freeze({ status: "pending" });
            }
            if (row.status !== "completed") connectorFail("idempotency_conflict");
            return Object.freeze({
              status: "completed",
              result: row.result_payload == null
                ? null
                : safeResultPayload(
                  row.result_payload,
                  source.capability,
                  context.provider
                ),
              errorCode: errorCode(row.error_code)
            });
          });
        },

        async completeIdempotency(record) {
          const source = strictObject(record, [
            "capability", "operationId", "digest", "result", "errorCode"
          ]);
          if (!CAPABILITIES.has(source.capability)) {
            connectorFail("capability_not_supported");
          }
          const operationId = uuid(source.operationId);
          const requestHash = digest(source.digest);
          const cleanError = errorCode(source.errorCode);
          const cleanResult = source.result == null
            ? null
            : safeResultPayload(
              source.result,
              source.capability,
              context.provider
            );
          if (Boolean(cleanResult) === Boolean(cleanError)) {
            connectorFail("connector_contract_invalid");
          }
          return execute(async (client) => {
            const updated = await client.query(
              [
                "UPDATE ia4tube_social.social_idempotency_operations",
                "SET status = 'completed', result_payload = $6::jsonb,",
                "  error_code = $7, updated_at = CURRENT_TIMESTAMP,",
                "  revision = revision + 1",
                "WHERE company_id = $1 AND operation_id = $2",
                "  AND provider = $3 AND capability = $4",
                "  AND request_hash = $5 AND status = 'pending'",
                "RETURNING status, result_payload, error_code"
              ].join("\n"),
              [
                context.companyId,
                operationId,
                context.provider,
                source.capability,
                requestHash,
                cleanResult == null ? null : JSON.stringify(cleanResult),
                cleanError
              ]
            );
            if (!updated.rows?.[0]) {
              const existing = await client.query(
                [
                  "SELECT provider, capability, request_hash, status,",
                  "  result_payload, error_code",
                  "FROM ia4tube_social.social_idempotency_operations",
                  "WHERE company_id = $1 AND operation_id = $2"
                ].join("\n"),
                [context.companyId, operationId]
              );
              const row = existing.rows?.[0];
              const storedResult = row?.result_payload == null
                ? null
                : safeResultPayload(
                  row.result_payload,
                  source.capability,
                  context.provider
                );
              if (
                !row || row.provider !== context.provider ||
                row.capability !== source.capability ||
                row.request_hash !== requestHash || row.status !== "completed" ||
                JSON.stringify(storedResult) !== JSON.stringify(cleanResult) ||
                (row.error_code || null) !== cleanError
              ) {
                connectorFail("idempotency_conflict");
              }
            }
            return Object.freeze({ status: "completed" });
          });
        },

        async runExclusive(operation) {
          if (typeof operation !== "function") {
            connectorFail("connector_contract_invalid");
          }
          if (boundClient) return operation(methods);
          return withTransaction(pool, async (client) => {
            await client.query(
              "SELECT pg_advisory_xact_lock(hashtextextended($1::text, 0))",
              [`${context.companyId}:${context.provider}`]
            );
            let active = true;
            const txScope = createScope(client, () => active);
            try {
              return await operation(txScope);
            } finally {
              active = false;
            }
          }, { companyId: context.companyId, role });
        }
      };
      return Object.freeze(methods);
    }

    return createScope();
  }

  return Object.freeze({ scope });
}

module.exports = {
  BLOCKING_CONNECTION_STATES,
  createPostgresConnectorStore,
  currentConnectionReadProjection
};
