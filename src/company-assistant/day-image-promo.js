"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createHash } = require("node:crypto");
const { atomicWriteJson } = require("../notifications/fcm-token-store");

const ACCOUNT_LIMIT = 5;
const CAMPAIGN_LIMIT = 1000;
const SUBJECT = /^[0-9]{1,64}$/;
const REQUEST_ID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const SUBJECT_HASH = /^[a-f0-9]{64}$/;
const brasilia = new Intl.DateTimeFormat("en-CA", {
  timeZone: "America/Sao_Paulo", year: "numeric", month: "2-digit", day: "2-digit"
});

function fail(reason, statusCode = 409) {
  throw Object.assign(new Error(reason), { code: "assistant_day_promo_" + reason, statusCode });
}

function validDay(day) {
  if (typeof day !== "string" || !/^20\d{2}-\d{2}-\d{2}$/.test(day)) return false;
  const utc = new Date(day + "T00:00:00Z");
  return !Number.isNaN(utc.getTime()) && utc.toISOString().slice(0, 10) === day;
}

const validSubject = subject => typeof subject === "string" && SUBJECT.test(subject);
const validRequestId = requestId => typeof requestId === "string" && REQUEST_ID.test(requestId);
const hashSubject = (subject, day) => createHash("sha256").update("assistant-day-image-promo\0" + day + "\0" + subject).digest("hex");

function civilDay(timestamp) {
  const parts = Object.fromEntries(brasilia.formatToParts(timestamp).map(({ type, value }) => [type, value]));
  return `${parts.year}-${parts.month}-${parts.day}`;
}

function createDayImagePromo({ root, enabled = false, day, clock = Date.now }) {
  const campaignDay = validDay(day) ? day : null;
  const activeConfig = enabled === true && campaignDay !== null;
  const ledgerPath = path.join(root, "campaign.json");

  function read() {
    const stat = fs.lstatSync(ledgerPath, { throwIfNoEntry: false });
    if (!stat) return null;
    if (!stat.isFile()) fail("storage_unavailable", 503);
    let ledger;
    try { ledger = JSON.parse(fs.readFileSync(ledgerPath, "utf8")); }
    catch { fail("storage_unavailable", 503); }
    if (ledger?.schema !== 1 || !validDay(ledger.day) || !ledger.reservations ||
        typeof ledger.reservations !== "object" || Array.isArray(ledger.reservations)) fail("storage_unavailable", 503);
    let active = 0;
    const bySubject = new Map();
    for (const [id, reservation] of Object.entries(ledger.reservations)) {
      if (!validRequestId(id) || !reservation || typeof reservation.subjectHash !== "string" ||
          !SUBJECT_HASH.test(reservation.subjectHash) || !Number.isFinite(reservation.reservedAt)) fail("storage_unavailable", 503);
      active++;
      const next = (bySubject.get(reservation.subjectHash) || 0) + 1;
      bySubject.set(reservation.subjectHash, next);
      if (active > CAMPAIGN_LIMIT || next > ACCOUNT_LIMIT) fail("storage_unavailable", 503);
    }
    return ledger;
  }

  function mutate(date, action) {
    fs.mkdirSync(root, { recursive: true, mode: 0o700 });
    const lock = ledgerPath + ".lock";
    let descriptor;
    try { descriptor = fs.openSync(lock, "wx", 0o600); }
    catch (error) {
      if (error.code === "EEXIST") fail("busy", 503);
      throw error;
    }
    try {
      // Never replace an ambiguous lock. An interrupted write fails closed for operator review.
      fs.writeFileSync(descriptor, JSON.stringify({ pid: process.pid, hostname: os.hostname() }));
      const ledger = read() || { schema: 1, day: date, reservations: {} };
      return action(ledger, () => atomicWriteJson(ledgerPath, ledger));
    } finally {
      try { fs.closeSync(descriptor); }
      finally { fs.unlinkSync(lock); }
    }
  }

  function describe(subjectHash, now, ledger) {
    const today = civilDay(now);
    const dateConflict = Boolean(ledger && ledger.day !== campaignDay);
    const active = activeConfig && !dateConflict && today === campaignDay;
    let accountUsed = 0, campaignUsed = 0;
    for (const receipt of Object.values(ledger?.reservations || {})) {
      campaignUsed++;
      if (subjectHash === receipt.subjectHash) accountUsed++;
    }
    const accountRemaining = active && subjectHash ? ACCOUNT_LIMIT - accountUsed : 0;
    const campaignRemaining = active && subjectHash ? CAMPAIGN_LIMIT - campaignUsed : 0;
    const remaining = Math.min(accountRemaining, campaignRemaining);
    let reason = "available";
    if (!activeConfig) reason = "disabled";
    else if (dateConflict) reason = "date_conflict";
    else if (today < campaignDay) reason = "not_started";
    else if (today > campaignDay) reason = "expired";
    else if (!subjectHash) reason = "ineligible";
    else if (!campaignRemaining) reason = "campaign_limit";
    else if (!accountRemaining) reason = "account_limit";
    return { active, day: campaignDay, reason, remaining, accountRemaining, campaignRemaining };
  }

  function status(subject) {
    const now = clock();
    const subjectHash = campaignDay && validSubject(subject) ? hashSubject(subject, campaignDay) : null;
    const ledger = activeConfig && subjectHash ? read() : null;
    return describe(subjectHash, now, ledger);
  }

  function reserve(subject, requestIds) {
    if (!validSubject(subject)) fail("ineligible", 403);
    if (!Array.isArray(requestIds) || requestIds.length < 1 || requestIds.length > 4 ||
        Array.from(requestIds).some(id => !validRequestId(id)) || new Set(requestIds).size !== requestIds.length) fail("invalid", 400);
    if (!activeConfig) fail("disabled", 403);
    const subjectHash = hashSubject(subject, campaignDay);
    return mutate(campaignDay, (ledger, save) => {
      if (ledger.day !== campaignDay) fail("date_conflict", 503);
      const now = clock();
      const freshIds = requestIds.filter(id => {
        const existing = ledger.reservations[id];
        if (!existing) return true;
        if (existing.subjectHash !== subjectHash) fail("conflict");
        return false;
      });
      const prior = describe(subjectHash, now, ledger);
      if (!freshIds.length) return { ...prior, requestIds: [...requestIds], duplicate: true };
      if (!prior.active) fail(prior.reason, 403);
      if (freshIds.length > prior.campaignRemaining) fail("campaign_limit");
      if (freshIds.length > prior.accountRemaining) fail("account_limit");
      for (const id of freshIds) ledger.reservations[id] = { subjectHash, reservedAt: now };
      save();
      return { ...describe(subjectHash, now, ledger), requestIds: [...requestIds], duplicate: false };
    });
  }

  function hasReservation(subject, requestId, date = campaignDay) {
    if (!validSubject(subject) || !validRequestId(requestId) || !validDay(date)) return false;
    const ledger = read();
    if (ledger?.day !== date) return false;
    const receipt = ledger.reservations[requestId];
    return receipt?.subjectHash === hashSubject(subject, date);
  }

  return Object.freeze({ status, reserve, hasReservation });
}

module.exports = { createDayImagePromo };
