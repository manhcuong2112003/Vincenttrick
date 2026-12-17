// Automated 4-Pillar Regression Test Suite for Vincenttrick (run: node test_regression.mjs)
import fs from "node:fs";
import vm from "node:vm";
import crypto from "node:crypto";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const read = (f) => fs.readFileSync(path.join(ROOT, f), "utf8");
const assert = (cond, msg) => { if (!cond) throw new Error("FAIL: " + msg); };

// 1. Pillar 1: RevenueCat Gold 2099
{
    let out = null;
    vm.runInNewContext(read("revenuecat_gold.js"), {
        $request: { url: "https://api.revenuecat.com/v1/subscribers/usr_test_1", headers: {} },
        $response: { body: JSON.stringify({ subscriber: { original_app_user_id: "usr_test_1", entitlements: {}, subscriptions: {} } }) },
        $done: (r) => { out = JSON.parse(r.body); }
    });
    assert(out?.subscriber?.original_app_user_id === "usr_test_1", "RevenueCat UID not preserved");
    assert(String(out?.subscriber?.entitlements?.Gold?.expires_date || "").startsWith("2099"), "Gold expires_date != 2099");
    console.log("OK [1/5] RevenueCat Gold 2099");
}

// 2. Pillar 2: Firebase Remote Config + RemoteFilter schema + Photo Reply flags
{
    let out = null;
    vm.runInNewContext(read("locket_gold_30s.js"), {
        $request: { url: "https://firebaseremoteconfig.googleapis.com/v1/projects/locket/namespaces/firebase:fetch", headers: {} },
        $response: { body: JSON.stringify({ entries: {}, state: "NO_CHANGE" }) },
        $persistentStore: { read: () => null, write: () => true },
        $httpClient: { get: (_o, cb) => cb("skip", null, null) },
        setTimeout, clearTimeout, Date, JSON, Object, Array, String, Number, Math, RegExp, console,
        $done: (r) => { out = JSON.parse(r.body); }
    });
    const e = out?.entries || {};
    assert(Object.keys(e).length >= 1000, "Firebase entries < 1000");
    assert(e.is_gold === "true" && e.can_record_30s_video === "true", "Gold/30s flags missing");
    assert(e.photo_reply_enabled === "true" && e.reply_moment_photo_enabled === "true" && e.direct_message_camera_enabled === "true", "Photo reply flags broken");
    assert(e.history_undo_send_enabled === "false", "history_undo_send_enabled must be false");
    assert(e.camera_viewfinder_shop_button_hidden !== "true", "Filter button hidden");
    const rfs = JSON.parse(e.camera_filter_config || "{}").remoteFilters || [];
    assert(rfs.length > 0, "Empty remoteFilters");
    for (const f of rfs) {
        assert(f.style === "cutout" && f.icon?.url && f.overlay === true && f.overlayImageUrl && Array.isArray(f.colors) && f.colors.length >= 2 && f.textColor, "Invalid RemoteFilter: " + f.id);
    }
    console.log(`OK [2/5] Firebase Remote Config (${Object.keys(e).length} entries, ${rfs.length} filters)`);
}

// 3. Pillar 3: SoundCloud Go+ script
{
    let out = null;
    vm.runInNewContext(read("soundcloud_go.js"), {
        $response: { body: JSON.stringify({ plan: { id: "free" }, features: [{ name: "ads", enabled: true }] }) },
        $done: (r) => { out = JSON.parse(r.body); }
    });
    const fm = Object.fromEntries(out.features.map((f) => [f.name, f.enabled]));
    assert(out.plan.id === "high_tier" && fm.no_audio_ads === true && fm.hq_audio === true && fm.ads === false, "SoundCloud Go+ failed");
    console.log("OK [3/5] SoundCloud Go+");
}

// 4. Pillar 4: Worker Security (?key= closed, Mini App HMAC, shared DNS CRUD, callback_data <= 64B)
{
    const workerSrc = read("worker.js");
    const cbs = [...workerSrc.matchAll(/callback_data:\s*"([^"]+)"/g)].map((m) => m[1]);
    for (const s of cbs) assert(Buffer.byteLength(s, "utf8") <= 64, "callback_data > 64B: " + s);

    const { default: worker } = await import(pathToFileURL(path.join(ROOT, "worker.js")).href);
    const BOT_TOKEN = "123:TEST";
    const ADMIN_ID = "99999";
    const kv = new Map();
    const env = {
        TELEGRAM_BOT_TOKEN: BOT_TOKEN,
        TELEGRAM_CHAT_ID: ADMIN_ID,
        DASHBOARD_PASS: "secret123",
        PAGES_BASE_URL: "https://vincenttrick.pages.dev",
        ONE_TIME_LINKS: {
            get: async (k) => kv.get(k) ?? null,
            put: async (k, v) => { kv.set(k, String(v)); },
            delete: async (k) => { kv.delete(k); }
        }
    };
    const ctx = { waitUntil: (p) => p };

    // Legacy ?key= routes must be blocked
    const rDash = await worker.fetch(new Request("https://w.test/dashboard?key=secret123"), env, ctx);
    assert(rDash.status === 410, "Legacy /dashboard?key= should return 410");
    const rSetup = await worker.fetch(new Request("https://w.test/setup-telegram?key=secret123"), env, ctx);
    assert(rSetup.status === 401, "/setup-telegram?key= must reject query string auth");

    // Mini App HMAC auth
    const signInit = (tok, uid) => {
        const p = new URLSearchParams({ auth_date: String(Math.floor(Date.now() / 1000)), user: JSON.stringify({ id: Number(uid) }) });
        const dcs = [...p.entries()].map(([k, v]) => `${k}=${v}`).sort().join("\n");
        const sec = crypto.createHmac("sha256", "WebAppData").update(tok).digest();
        p.set("hash", crypto.createHmac("sha256", sec).update(dcs).digest("hex"));
        return p.toString();
    };
    assert((await worker.fetch(new Request("https://w.test/api/admin/overview"), env, ctx)).status === 401, "Missing initData must be 401");
    const validInit = signInit(BOT_TOKEN, ADMIN_ID);
    const ov = await (await worker.fetch(new Request("https://w.test/api/admin/overview", { headers: { "X-Telegram-Init-Data": validInit } }), env, ctx)).json();
    assert(ov.ok === true, "Valid Mini App overview failed");

    // Shared DNS CRUD via Mini App
    const postAct = (body) => worker.fetch(new Request("https://w.test/api/admin/action", {
        method: "POST", headers: { "Content-Type": "application/json", "X-Telegram-Init-Data": validInit }, body: JSON.stringify(body)
    }), env, ctx).then((r) => r.json());
    const cr = await postAct({ action: "dns_create", name: "Minh", days: 1 });
    assert(cr.ok && cr.url.includes("/dl-dns/"), "dns_create failed");
    const rv = await postAct({ action: "dns_revoke", id: cr.user.id });
    assert(rv.ok && rv.user.status === "revoked", "dns_revoke failed");
    const rn = await postAct({ action: "dns_renew", id: cr.user.id, days: 30 });
    assert(rn.ok && rn.user.status === "active", "dns_renew failed");
    console.log("OK [4/5] Worker Security, Mini App HMAC & Shared DNS CRUD");
}

// 5. Pillar 5: Version parity & HTML syntax (zero inline onclick in admin.html)
{
    const mv = read("worker.js").match(/MODULE_VERSION\s*=\s*"([^"]+)"/)?.[1];
    assert(Boolean(mv), "Missing MODULE_VERSION");
    for (const mf of ["locket.module", "locket_beta.module", "combo.module", "soundcloud.module", "vincent.conf", "vincent_combo.conf"]) {
        assert(read(mf).includes(`?v=${mv}`), `${mf} out of sync with MODULE_VERSION=${mv}`);
    }
    const adminHtml = read("admin.html");
    assert(!/\sonclick=|\sonchange=/i.test(adminHtml), "admin.html still has inline onclick/onchange");
    for (const hf of ["admin.html", "caption.html", "frames.html", "index.html"]) {
        for (const m of read(hf).matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/gi)) {
            if (m[1].trim()) new Function(m[1].trim());
        }
    }
    console.log(`OK [5/5] Version Parity (${mv}) & HTML/JS Syntax`);
}

console.log("\nALL 5 REGRESSION PILLARS PASSED!");
