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
const betaModPath = path.join(ROOT, "locket_beta.module");
const remoteFiltersPath = path.join(ROOT, "assets", "photobooth", "remote_filters.json");
const manifestPath = path.join(ROOT, "assets", "photobooth", "manifest.json");

function runSandbox(code, url, bodyObj, extraGlobals = {}) {
  let doneCalls = 0;
  let result = null;
  vm.runInNewContext(code, Object.assign({
    $request: { url, headers: {} },
    $response: { status: 200, headers: {}, body: JSON.stringify(bodyObj) },
    $done: (res) => {
      doneCalls += 1;
      result = res;
    },
    console, Date, JSON, Object, Array, String, Number, Boolean, Math, setTimeout, clearTimeout
  }, extraGlobals));
  return { result, doneCalls };
}

function validateRemoteFilterList(filters, label) {
  if (!Array.isArray(filters) || filters.length === 0) {
    throw new Error(`${label} filters must be a non-empty array`);
  }
  for (const f of filters) {
    if (
      f.style !== "cutout" ||
      !f.icon?.url?.startsWith("https://") ||
      f.overlay !== true ||
      !f.overlayImageUrl?.startsWith("https://") ||
      !Array.isArray(f.colors) ||
      f.colors.length < 2 ||
      typeof f.textColor !== "string" ||
      !f.textColor.startsWith("#")
    ) {
      throw new Error(`Invalid RemoteFilter schema: ${label} -> ${f.uid}`);
    }
  }
}

function main() {
  const rcCode = fs.readFileSync(rcPath, "utf8");
  const fbCode = fs.readFileSync(fbPath, "utf8");

  // 1. Trụ cột 1: RevenueCat (revenuecat_gold.js)
  const { result: rcRes, doneCalls: rcDone } = runSandbox(rcCode, "https://api.revenuecat.com/v1/subscribers/sync_test_uid", {
    subscriber: { original_app_user_id: "sync_test_uid", entitlements: {}, subscriptions: {} }
  });
  if (rcDone !== 1) throw new Error(`Expected $done called 1x in revenuecat_gold.js, got ${rcDone}`);
  const rcBody = JSON.parse(rcRes.body);
  if (rcBody.subscriber.original_app_user_id !== "sync_test_uid") throw new Error("UID not preserved");
  if (rcBody.subscriber.entitlements.Gold?.expires_date !== "2099-12-31T23:59:59Z") throw new Error("Gold expiry invalid");

  // 2. Trụ cột 2 & 3: Firebase Remote Config + App Stability (Offline Fallback mode)
  const { result: fbRes, doneCalls: fbDone } = runSandbox(fbCode, "https://firebaseremoteconfig.googleapis.com/v1/projects/locket/namespaces/firebase:fetch", { entries: {} });
  if (fbDone !== 1) throw new Error(`Expected $done called 1x in offline fallback, got ${fbDone}`);
  const fbBody = JSON.parse(fbRes.body);
  const entryCount = Object.keys(fbBody.entries).length;
  if (entryCount < 1014) throw new Error(`Expected >=1014 entries, got ${entryCount}`);
  if (fbBody.entries.is_gold !== "true" || fbBody.entries.can_record_30s_video !== "true") {
    throw new Error("Core Gold/30s flags missing");
  }
  // Rule 3 AGENTS.md: Bắt buộc kiểm tra các cờ quan trọng không bị false/undefined
  for (const reqFlag of ["video_30s", "video_30s_enabled", "allow_30s_video", "photo_reply_enabled", "reply_moment_photo_enabled", "direct_message_camera_enabled"]) {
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

  // 4. Kiểm tra Schema RemoteFilter (Locket 2.73.0) + remote_filters.json vs manifest.json
  for (const key of ["camera_filter_config", "celebrity_camera_filter_config"]) {
    let cfg = JSON.parse(fbBody.entries[key]);
    if (cfg.cameraFilterConfig) cfg = cfg.cameraFilterConfig;
    validateRemoteFilterList(cfg.remoteFilters, key);
  }

  const remoteCfg = JSON.parse(fs.readFileSync(remoteFiltersPath, "utf8"));
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  validateRemoteFilterList(remoteCfg.filters, "remote_filters.json");
  if (!Array.isArray(remoteCfg.sheets) || remoteCfg.sheets.length === 0) {
    throw new Error("remote_filters.json sheets must be non-empty");
  }
  const remoteIds = new Set(remoteCfg.filters.map(f => f.uid));
  for (const s of remoteCfg.sheets) {
    if (!Array.isArray(s.filterIds) || s.filterIds.length === 0) {
      throw new Error(`Empty sheet in remote_filters.json: ${JSON.stringify(s.title)}`);
    }
    for (const fid of s.filterIds) {
      if (!remoteIds.has(fid)) {
        throw new Error(`Sheet filterId '${fid}' missing in remote_filters.json filters`);
      }
    }
  }
  for (const fid of remoteIds) {
    if (fid.startsWith("photobooth_") && !fid.startsWith("photobooth_custom_") && !manifest.frames[fid]) {
      throw new Error(`Photobooth filter '${fid}' in remote_filters.json missing in manifest.json`);
    }
  }
  for (const f of remoteCfg.filters) {
    for (const u of [f.icon?.url, f.overlayImageUrl]) {
      const m = typeof u === "string" && u.match(/^https:\/\/vincenttrick\.pages\.dev\/(.+)$/);
      if (m && !fs.existsSync(path.join(ROOT, m[1]))) {
        throw new Error(`Missing local asset for ${f.uid}: ${m[1]}`);
      }
    }
  }

  // 4b. Đảm bảo fallback PB_FILTERS & PB_SHEETS trong locket_gold_30s.js khớp với remote_filters.json
  const pbMatch = fbCode.match(/const PB_FILTERS = (\[.*?\]);/);
  const psMatch = fbCode.match(/const PB_SHEETS = (\[.*?\]);/);
  if (!pbMatch || !psMatch) throw new Error("Missing PB_FILTERS / PB_SHEETS in locket_gold_30s.js");
  const fbFilters = JSON.parse(pbMatch[1]);
  const fbSheets = JSON.parse(psMatch[1]);
  if (fbFilters.length !== remoteCfg.filters.length || fbSheets.length !== remoteCfg.sheets.length) {
    throw new Error(`Fallback out of sync: locket_gold_30s.js has ${fbFilters.length}/${fbSheets.length} vs remote_filters.json ${remoteCfg.filters.length}/${remoteCfg.sheets.length}`);
  }

  // 5. Kiểm tra đồng bộ cache-buster ?v= và DIRECT rule trong locket.module, combo.module, locket_beta.module & MODULE_VERSION trong worker.js
  const locketMod = fs.readFileSync(locketModPath, "utf8");
  const comboMod = fs.readFileSync(comboModPath, "utf8");
  const betaMod = fs.readFileSync(betaModPath, "utf8");
  const workerJs = fs.readFileSync(path.join(ROOT, "worker.js"), "utf8");
  for (const [mName, mTxt] of [["locket.module", locketMod], ["combo.module", comboMod], ["locket_beta.module", betaMod]]) {
    if (!mTxt.includes("DOMAIN-SUFFIX,vincenttrick.pages.dev,DIRECT")) {
      throw new Error(`Missing DOMAIN-SUFFIX,vincenttrick.pages.dev,DIRECT in ${mName}`);
    }
  }
  const vL = [...locketMod.matchAll(/\?v=([0-9a-z]+)/g)].map(m => m[1]);
  const vC = [...comboMod.matchAll(/\?v=([0-9a-z]+)/g)].map(m => m[1]);
  const vB = [...betaMod.matchAll(/\?v=([0-9a-z]+)/g)].map(m => m[1]);
  const wMatch = workerJs.match(/const\s+MODULE_VERSION\s*=\s*"([0-9a-z]+)"/);
  const vW = wMatch ? wMatch[1] : null;
  if (new Set([...vL, ...vC, ...vB, vW]).size !== 1 || !vW) {
    throw new Error(`Version mismatch: locket=${vL.join(",")} combo=${vC.join(",")} beta=${vB.join(",")} worker=${vW}`);
  }

  // 6. Kiểm thử chế độ Auto-Sync ($httpClient.get + $persistentStore) & Error Fallback
  const memStore = {};
  let requestedUrl = "";
  const dynamicProbe = Object.assign({}, remoteCfg, {
    filters: [{
      uid: "stk_xmas_dynamic_probe",
      name: "Probe Dynamic 🎁",
      prompt: "probe",
      productUrl: null,
      colors: ["#DC2626", "#16A34A"],
      icon: { url: "https://vincenttrick.pages.dev/assets/photobooth/icons/icon_stk_xmas_reindeer_set.png", sfSymbol: "sparkles" },
      textColor: "#FFFFFF",
      style: "cutout",
      overlay: true,
      overlayImageUrl: "https://vincenttrick.pages.dev/assets/photobooth/icons/icon_stk_xmas_reindeer_set.png",
      referenceImages: []
    }, ...remoteCfg.filters]
  });
  const requestedUrls = [];
  const sampleUserCap = {
    overlay_id: "caption:user_probe1",
    source: "remote",
    caption: { type: "static_content", text: "Probe Caption", text_color: "#FFFFFF", max_lines: 1, background: { colors: ["#3B0764", "#9333EA"] }, icon: { type: "emoji", data: "✨" } }
  };
  const { result: asyncOkRes, doneCalls: asyncOkDone } = runSandbox(fbCode, "https://firebaseremoteconfig.googleapis.com/v1/projects/locket/namespaces/firebase:fetch", { entries: {} }, {
    $script: { name: "beta_locketFirebase" },
    $persistentStore: {
      read: k => memStore[k] || null,
      write: (v, k) => { memStore[k] = String(v); return true; }
    },
    $httpClient: {
      get: (req, cb) => {
        requestedUrls.push(req.url);
        if (req.url.includes("/api/studio/sync")) {
          cb(null, { status: 200 }, JSON.stringify({ ok: true, captions: [sampleUserCap] }));
        } else {
          cb(null, { status: 200 }, JSON.stringify(dynamicProbe));
        }
      }
    }
  });
  if (asyncOkDone !== 1) throw new Error(`Expected async $done once, got ${asyncOkDone}`);
  if (!requestedUrls.some(u => u.startsWith("https://beta.vincenttrick.pages.dev/assets/photobooth/remote_filters.json"))) {
    throw new Error(`Unexpected beta remote URLs: ${requestedUrls.join(", ")}`);
  }
  const asyncEntries = JSON.parse(asyncOkRes.body).entries;
  const asyncCfg = JSON.parse(asyncEntries.camera_filter_config);
  if (!asyncCfg.remoteFilters.some(f => f.uid === "stk_xmas_dynamic_probe")) {
    throw new Error("Dynamic filter from $httpClient.get not injected!");
  }
  const asyncOverlays = JSON.parse(asyncEntries.overlay_items);
  if (!asyncOverlays.some(s => s.section === "Caption Custom (Tối đa 5)" && s.items.some(i => i.overlay_id === "caption:user_probe1"))) {
    throw new Error("Private user caption from /api/studio/sync not injected!");
  }
  if (!memStore.vincent_pb_remote_beta_v1) throw new Error("$persistentStore cache not populated");

  // Lần gọi sau mạng lỗi -> lấy từ $persistentStore vẫn có stk_xmas_dynamic_probe!
  const { result: cacheRes, doneCalls: cacheDone } = runSandbox(fbCode, "https://firebaseremoteconfig.googleapis.com/v1/projects/locket/namespaces/firebase:fetch", { entries: {} }, {
    $script: { name: "beta_locketFirebase" },
    $persistentStore: {
      read: k => memStore[k] || null,
      write: (v, k) => { memStore[k] = String(v); return true; }
    },
    $httpClient: {
      get: (_req, cb) => cb("network timeout", null, null)
    }
  });
  if (cacheDone !== 1) throw new Error(`Expected cache fallback $done once, got ${cacheDone}`);
  const cacheCfg = JSON.parse(JSON.parse(cacheRes.body).entries.camera_filter_config);
  if (!cacheCfg.remoteFilters.some(f => f.uid === "stk_xmas_dynamic_probe")) {
    throw new Error("$persistentStore cache fallback failed!");
  }

  console.log("SYNC_AND_4_PILLAR_PASS:", {
    version: vL[0],
    rcBytes: rcCode.length,
    fbBytes: fbCode.length,
    remoteFilters: remoteCfg.filters.length,
    remoteSheets: remoteCfg.sheets.length,
    entries: entryCount,
    quotes: quotes.length,
    autoSyncTested: true
  });
}

main();
