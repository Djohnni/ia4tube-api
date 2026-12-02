"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { createDayImagePromo } = require("../src/company-assistant/day-image-promo");

const DAY = "2026-12-06";
const OWNER = "104310123450000000001";
const OTHER_OWNER = "104310123450000000002";
const id = number => "00000000-0000-4000-8000-" + number.toString(16).padStart(12, "0");
const batch = (from, count) => Array.from({ length: count }, (_, offset) => id(from + offset));

function fixture(t, options = {}) {
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "ia4tube-day-promo-"));
  t.after(() => fs.rmSync(temporary, { recursive: true, force: true }));
  const root = path.join(temporary, "private-promo");
  const file = path.join(root, "campaign.json");
  let now = Date.parse("2026-12-06T12:00:00Z");
  const open = (override = {}) => createDayImagePromo({ root, enabled: true, day: DAY, clock: () => now, ...options, ...override });
  return { root, file, open, campaign: open(), at: isoDate => { now = Date.parse(isoDate); } };
}

test("disabled campaign is inert and requires a trusted Google subject", t => {
  const f = fixture(t);
  const disabled = createDayImagePromo({ root: f.root, day: DAY });
  assert.equal(disabled.status(OWNER).reason, "disabled");
  assert.equal(disabled.hasReservation(OWNER, id(1), DAY), false);
  assert.throws(() => disabled.reserve(OWNER, [id(1)]), { code: "assistant_day_promo_disabled" });
  assert.equal(f.open({ day: "2026-02-29" }).status(OWNER).reason, "disabled");
  assert.equal(f.campaign.status("lead@example.com").reason, "ineligible");
  assert.throws(() => f.campaign.reserve("google_" + OWNER, [id(1)]), { code: "assistant_day_promo_ineligible" });
  assert.throws(() => f.campaign.reserve(OWNER, [id(1), id(1)]), { code: "assistant_day_promo_invalid" });
  assert.throws(() => f.campaign.reserve(OWNER, batch(1, 5)), { code: "assistant_day_promo_invalid" });
  assert.throws(() => f.campaign.reserve(OWNER, new Array(1)), { code: "assistant_day_promo_invalid" });
  assert.equal(fs.existsSync(f.root), false);
});

test("São Paulo civil day closes admission and allows an exact replay after midnight", t => {
  const f = fixture(t);
  f.at("2026-12-06T02:59:59.999Z");
  assert.equal(f.campaign.status(OWNER).reason, "not_started");
  assert.throws(() => f.campaign.reserve(OWNER, [id(1)]), { code: "assistant_day_promo_not_started" });
  assert.equal(fs.existsSync(f.file), false);

  f.at("2026-12-06T03:00:00.000Z");
  assert.deepEqual(f.campaign.status(OWNER), {
    active: true, day: DAY, reason: "available", remaining: 5, accountRemaining: 5, campaignRemaining: 1000
  });
  f.at("2026-12-07T02:59:59.999Z");
  assert.equal(f.campaign.reserve(OWNER, [id(1)]).duplicate, false);
  f.at("2026-12-07T03:00:00.000Z");
  assert.equal(f.campaign.status(OWNER).reason, "expired");
  assert.throws(() => f.campaign.reserve(OWNER, batch(1, 2)), { code: "assistant_day_promo_expired" });
  assert.deepEqual(f.open().reserve(OWNER, [id(1)]), {
    active: false, day: DAY, reason: "expired", remaining: 0, accountRemaining: 0, campaignRemaining: 0,
    requestIds: [id(1)], duplicate: true
  });
  assert.equal(f.campaign.hasReservation(OWNER, id(1), DAY), true);
  assert.equal(f.campaign.hasReservation(OWNER, id(2), DAY), false);
});

test("account limit is atomic, stable across instances, and scoped to the Google account", t => {
  const f = fixture(t);
  const pending = batch(10, 4);
  assert.equal(f.campaign.reserve(OWNER, pending).remaining, 1);
  const secondInstance = f.open();
  assert.equal(secondInstance.reserve(OWNER, pending).duplicate, true);
  assert.equal(secondInstance.status(OWNER).campaignRemaining, 996);

  assert.throws(() => secondInstance.reserve(OTHER_OWNER, pending), { code: "assistant_day_promo_conflict" });
  assert.equal(secondInstance.hasReservation(OTHER_OWNER, pending[0]), false);
  assert.throws(() => secondInstance.reserve(OWNER, batch(14, 2)), { code: "assistant_day_promo_account_limit" });
  assert.equal(secondInstance.hasReservation(OWNER, id(14)), false);
  assert.equal(secondInstance.reserve(OWNER, [id(14)]).reason, "account_limit");
  assert.equal(f.campaign.status(OWNER).remaining, 0);
  assert.equal(f.campaign.status(OWNER).campaignRemaining, 995);
  assert.equal(f.campaign.hasReservation(OWNER, pending[0]), true);
  assert.equal(f.campaign.reserve(OWNER, [pending[0]]).duplicate, true);
  assert.throws(() => f.campaign.reserve(OWNER, [id(15)]), { code: "assistant_day_promo_account_limit" });
  assert.equal(fs.readFileSync(f.file, "utf8").includes(OWNER), false);
});

test("the 1000-image cap is shared and an over-cap batch reserves nothing", t => {
  const f = fixture(t);
  let serial = 1;
  for (let account = 1; account <= 199; account++) {
    const subject = "10551010000" + account.toString().padStart(4, "0");
    f.campaign.reserve(subject, batch(serial, 4));
    f.campaign.reserve(subject, [id(serial + 4)]);
    serial += 5;
  }
  const anotherInstance = f.open();
  anotherInstance.reserve(OWNER, batch(serial, 4));
  serial += 4;
  assert.equal(anotherInstance.status(OTHER_OWNER).campaignRemaining, 1);
  assert.throws(() => f.campaign.reserve(OTHER_OWNER, batch(serial, 2)), { code: "assistant_day_promo_campaign_limit" });
  assert.equal(anotherInstance.hasReservation(OTHER_OWNER, id(serial)), false);
  assert.equal(anotherInstance.reserve(OTHER_OWNER, [id(serial)]).reason, "campaign_limit");
  assert.equal(f.campaign.status(OTHER_OWNER).campaignRemaining, 0);
  assert.equal(f.campaign.reserve(OTHER_OWNER, [id(serial)]).duplicate, true);
});

test("turning off or editing the flag cannot create another budget or hide old reservations", t => {
  const f = fixture(t);
  assert.equal(f.open({ day: "2026-12-07" }).status(OWNER).reason, "not_started");
  f.campaign.reserve(OWNER, [id(1)]);
  const disabled = f.open({ enabled: false, day: undefined });
  assert.equal(disabled.status(OWNER).reason, "disabled");
  assert.equal(disabled.hasReservation(OWNER, id(1), DAY), true);
  assert.equal(disabled.hasReservation(OWNER, id(1), "2026-12-07"), false);
  f.at("2026-12-07T12:00:00Z");
  const changed = f.open({ day: "2026-12-07" });
  assert.equal(changed.status(OWNER).reason, "date_conflict");
  assert.equal(changed.hasReservation(OWNER, id(1), DAY), true);
  assert.throws(() => changed.reserve(OWNER, [id(2)]), { code: "assistant_day_promo_date_conflict" });
});

test("competition for a write or an unreadable journal preserves the shared cap", t => {
  const f = fixture(t);
  f.campaign.reserve(OWNER, [id(1)]);
  const saved = fs.readFileSync(f.file, "utf8");
  fs.writeFileSync(f.file + ".lock", "synthetic competing process");
  assert.throws(() => f.open().reserve(OWNER, [id(2)]), { code: "assistant_day_promo_busy" });
  assert.equal(fs.readFileSync(f.file, "utf8"), saved);
  fs.unlinkSync(f.file + ".lock");
  fs.writeFileSync(f.file, "corrupt");
  assert.throws(() => f.open().reserve(OWNER, [id(2)]), { code: "assistant_day_promo_storage_unavailable" });
  assert.equal(fs.readFileSync(f.file, "utf8"), "corrupt");
  assert.equal(fs.existsSync(f.file + ".lock"), false);
});
