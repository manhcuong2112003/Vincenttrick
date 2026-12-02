#!/usr/bin/env node
/**
 * sync_locket_captions.js — Tự động kiểm tra 4 trụ cột, đồng bộ phiên bản module
 * và xác thực toàn bộ Captions / Photobooth / RemoteFilter trước khi push.
 *
 * Chạy: node sync_locket_captions.js
 */

const fs = require("fs");
const path = require("path");
const vm = require("vm");

const ROOT = __dirname;
const rcPath = path.join(ROOT, "revenuecat_gold.js");
const fbPath = path.join(ROOT, "locket_gold_30s.js");
const locketModPath = path.join(ROOT, "locket.module");
const comboModPath = path.join(ROOT, "combo.module");

function runSandbox(code, url, bodyObj) {
  let result = null;
  vm.runInNewContext(code, {
    $request: { url, headers: {} },
    $response: { status: 200, headers: {}, body: JSON.stringify(bodyObj) },
    $done: (res) => { result = res; },
    console, Date, JSON, Object, Array, String, Number, Boolean, Math
  });
  return result;
}

function main() {
  const rcCode = fs.readFileSync(rcPath, "utf8");
  const fbCode = fs.readFileSync(fbPath, "utf8");

  // 1. Trụ cột 1: RevenueCat (revenuecat_gold.js)
  const rcRes = runSandbox(rcCode, "https://api.revenuecat.com/v1/subscribers/sync_test_uid", {
    subscriber: { original_app_user_id: "sync_test_uid", entitlements: {}, subscriptions: {} }
  });
  const rcBody = JSON.parse(rcRes.body);
  if (rcBody.subscriber.original_app_user_id !== "sync_test_uid") throw new Error("UID not preserved");
  if (rcBody.subscriber.entitlements.Gold?.expires_date !== "2099-12-31T23:59:59Z") throw new Error("Gold expiry invalid");

  // 2. Trụ cột 2 & 3: Firebase Remote Config + App Stability
  const fbRes = runSandbox(fbCode, "https://firebaseremoteconfig.googleapis.com/v1/projects/locket/namespaces/firebase:fetch", { entries: {} });
  const fbBody = JSON.parse(fbRes.body);
  const entryCount = Object.keys(fbBody.entries).length;
  if (entryCount < 1014) throw new Error(`Expected >=1014 entries, got ${entryCount}`);
  if (fbBody.entries.is_gold !== "true" || fbBody.entries.can_record_30s_video !== "true") {
    throw new Error("Core Gold/30s flags missing");
  }
  // Rule 3 AGENTS.md: Bắt buộc kiểm tra các cờ quan trọng không bị false/undefined
  for (const reqFlag of ["photo_reply_enabled", "reply_moment_photo_enabled", "direct_message_camera_enabled"]) {
    if (fbBody.entries[reqFlag] !== "true") {
      throw new Error(`Required flag ${reqFlag} must be "true", got ${fbBody.entries[reqFlag]}`);
    }
  }

  // 3. Kiểm tra Captions (LNN Breaking News & Quote AI qua VertexAI Rewrite + Static dự phòng + Đếm Ngược)
  const dyn = JSON.parse(fbBody.entries.overlay_dynamic_captions || "[]");
  if (!dyn.includes("quote") || !dyn.includes("breaking_news")) {
    throw new Error("Expected quote & breaking_news in overlay_dynamic_captions");
  }
  if (fbBody.entries.breaking_news_caption_enabled !== "true" || fbBody.entries.quote_caption_enabled !== "true") {
    throw new Error("breaking_news_caption_enabled and quote_caption_enabled must be 'true'");
  }
  const ovItems = JSON.parse(fbBody.entries.overlay_items || "[]");
  const gen = ovItems.find(s => s.section && s.section.includes("General"));
  if (!gen || !gen.items.some(it => it.overlay_id === "caption:quote") || !gen.items.some(it => it.overlay_id === "caption:breaking_news")) {
    throw new Error("Missing caption:quote or caption:breaking_news in General");
  }
  const liveSec = ovItems.find(s => s.section && s.section.includes("Tin nóng"));
  if (!liveSec || !Array.isArray(liveSec.items) || liveSec.items.length < 4) {
    throw new Error("Missing static LIVE Tin nóng section in overlay_items");
  }
  const cdSec = ovItems.find(s => s.section && s.section.includes("Đếm Ngược"));
  if (!cdSec || !Array.isArray(cdSec.items) || cdSec.items.length < 7) {
    throw new Error("Missing dynamic Countdown Captions section in overlay_items");
  }
  if (cdSec.items.some(it => it.source !== "remote")) {
    throw new Error("Countdown static_content items must use source: 'remote'");
  }
  if (fbBody.entries.camera_viewfinder_controls !== "true" || fbBody.entries.camera_timer_enabled !== "true") {
    throw new Error("camera_viewfinder_controls and camera_timer_enabled must be 'true'");
  }
  if (fbBody.entries.camera_viewfinder_shop_button_hidden === "true") {
    throw new Error("camera_viewfinder_shop_button_hidden must NOT be 'true' (hides Filter button)!");
  }
  const quotes = JSON.parse(fbBody.entries.quote_caption_options || "[]");
  if (quotes.length < 10) throw new Error("Too few quote_caption_options");

  // 4. Kiểm tra Schema RemoteFilter (Locket 2.73.0)
  for (const key of ["camera_filter_config", "celebrity_camera_filter_config"]) {
    let cfg = JSON.parse(fbBody.entries[key]);
    if (cfg.cameraFilterConfig) cfg = cfg.cameraFilterConfig;
    for (const f of cfg.remoteFilters) {
      if (f.style !== "cutout" || !f.icon?.url?.startsWith("https://") || f.overlay !== true || !f.overlayImageUrl?.startsWith("https://")) {
        throw new Error(`Invalid RemoteFilter schema: ${key} -> ${f.uid}`);
      }
    }
  }

  // 5. Kiểm tra đồng bộ cache-buster ?v= trong locket.module, combo.module & MODULE_VERSION trong worker.js
  const locketMod = fs.readFileSync(locketModPath, "utf8");
  const comboMod = fs.readFileSync(comboModPath, "utf8");
  const workerJs = fs.readFileSync(path.join(ROOT, "worker.js"), "utf8");
  const vL = [...locketMod.matchAll(/\?v=([0-9a-z]+)/g)].map(m => m[1]);
  const vC = [...comboMod.matchAll(/\?v=([0-9a-z]+)/g)].map(m => m[1]);
  const wMatch = workerJs.match(/const\s+MODULE_VERSION\s*=\s*"([0-9a-z]+)"/);
  const vW = wMatch ? wMatch[1] : null;
  if (new Set([...vL, ...vC, vW]).size !== 1 || !vW) {
    throw new Error(`Version mismatch: locket=${vL.join(",")} combo=${vC.join(",")} worker=${vW}`);
  }

  console.log("SYNC_AND_4_PILLAR_PASS:", {
    version: vL[0],
    rcBytes: rcCode.length,
    fbBytes: fbCode.length,
    entries: entryCount,
    quotes: quotes.length
  });
}

main();
