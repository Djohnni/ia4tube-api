"use strict";

const PRIVATE_ID = /^edit_[a-f0-9]{32}$/;
const WAITING_AGE_MS = 24 * 60 * 60 * 1000;
const pedidoIdFor = item => "edit_" + item.requestId.replaceAll("-", "").toLowerCase();

function privateResult(media, owner, campaigns, pedidoId, kind) {
  if (!PRIVATE_ID.test(pedidoId || "")) return null;
  const item = campaigns.flatMap(campaign => campaign.items).find(value => value.destination === "download" &&
    value.kind === kind && pedidoIdFor(value) === pedidoId);
  if (!item) return null;
  const result = media.lookup(owner, item.requestId, item.promoDay);
  return result.status === "ready" && result.kind === kind ? result : null;
}

function privateResultSet(legacy, media, owner, campaigns, now) {
  const { images } = legacy;
  const videos = [];
  const attentionCampaignIds = new Set();
  const processing = new Map((legacy.processing || []).map(row => [row.campaignId, row]));
  for (const campaign of campaigns) {
    const downloads = campaign.items.filter(item => item.destination === "download");
    if (!downloads.length) continue;
    const recent = Number.isFinite(campaign.createdAt) && campaign.createdAt >= now - WAITING_AGE_MS;
    let waiting = false;
    for (const item of downloads) {
      const result = media.lookup(owner, item.requestId, item.promoDay);
      if (result.status === "ready" && result.kind === item.kind) {
        const row = { campaignId: campaign.id, pedidoId: pedidoIdFor(item), version: result.version };
        if (item.kind === "image") images.push({ ...row, privateDownload: true });
        else videos.push({ ...row, title: item.title, thumbnailAvailable: false });
      } else if ((result.status === "waiting" || (result.status === "missing" && item.state === "pending")) &&
        recent && campaign.status !== "needs_attention") waiting = true;
      else if (result.status === "unavailable") attentionCampaignIds.add(campaign.id);
    }
    if (waiting || processing.has(campaign.id)) {
      processing.set(campaign.id, { campaignId: campaign.id, elapsedMs: Math.max(0, now - campaign.createdAt),
        imageCount: campaign.items.filter(item => item.destination === "download" || item.kind === "image").length,
        videoCount: downloads.filter(item => item.kind === "video").length });
    }
  }
  return { ...legacy, videos, waiting: processing.size > 0, processing: [...processing.values()],
    attentionCampaignIds: [...attentionCampaignIds] };
}

module.exports = { privateResult, privateResultSet };
