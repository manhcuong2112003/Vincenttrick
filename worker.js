/**
 * Cloudflare Worker: Locket Filter Backend (AI-Powered + Transparent Reverse Proxy)
 * Domain: https://vincenttrick.manhcuong2112003.workers.dev/
 */

let lastDebugInfo = {
    lastRequestSchema: null,
    lastResult: null,
    timestamp: null
};

// Trạng thái giám sát Server Photobooth & lịch sử chống ngủ (lưu kèm caches.default)
let monitorState = {
    status: "unknown",      // "online" | "offline" | "unconfigured" | "unknown"
    lastPingAt: null,       // Thời điểm gửi lệnh chống ngủ gần nhất (ISO)
    lastPingSource: null,   // "cron" | "telegram" | "dashboard"
    latencyMs: null,
    healthData: null,       // { uptime_sec, ram_mb, active_sessions, total_rendered, total_errors }
    lastError: null,
    pingCount: 0
};

const MONITOR_CACHE_URL = "https://monitor.cache.local/v1/photobooth-state";
const DEFAULT_PHOTOBOOTH_SERVER_URL = "https://vincent-dns.duckdns.org:9999";

// Phiên bản Module đồng bộ cứng mỗi lần update locket.module / combo.module (kiểm tra bởi sync_locket_captions.js)
const MODULE_VERSION = "20261216c";
const MODULE_UPDATED_AT = "16/12/2026";
const MODULE_CHANGELOG = "Tối ưu tốc độ up ảnh/video 30s (mở QUIC DIRECT cho Firebase Storage, bỏ MITM thừa) + tăng tốc kiểm tra quota AI.";

async function syncDebugToRender(env, payload) {
    const pbServerUrl = getPhotoboothServerUrl(env);
    if (!pbServerUrl) return;
    try {
        const headers = { "Content-Type": "application/json" };
        if (env?.PHOTOBOOTH_SECRET) headers["X-API-Secret"] = env.PHOTOBOOTH_SECRET;
        await fetch(`${pbServerUrl}/last-debug`, {
            method: "POST",
            headers,
            body: JSON.stringify(payload)
        });
    } catch { }
}

async function fetchDebugFromRender(env) {
    const pbServerUrl = getPhotoboothServerUrl(env);
    if (!pbServerUrl) return null;
    try {
        const headers = {};
        if (env?.PHOTOBOOTH_SECRET) headers["X-API-Secret"] = env.PHOTOBOOTH_SECRET;
        const r = await fetch(`${pbServerUrl}/last-debug`, { headers });
        if (r.ok) return await r.json();
    } catch { }
    return null;
}

function getPhotoboothServerUrl(env) {
    return ((env?.PHOTOBOOTH_SERVER_URL || DEFAULT_PHOTOBOOTH_SERVER_URL) + "").trim().replace(/\/+$/, "");
}

function formatVnTime(isoStr) {
    if (!isoStr) return "Chưa có";
    try {
        const d = new Date(isoStr);
        const vn = new Date(d.getTime() + 7 * 3600 * 1000);
        const pad = (n) => String(n).padStart(2, "0");
        return `${pad(vn.getUTCHours())}:${pad(vn.getUTCMinutes())}:${pad(vn.getUTCSeconds())} ${pad(vn.getUTCDate())}/${pad(vn.getUTCMonth() + 1)}`;
    } catch {
        return isoStr;
    }
}

function getPhotoboothUserKey(request) {
    const auth = request.headers.get("authorization") || "";
    if (auth.startsWith("Bearer ")) {
        const token = auth.slice(7).trim();
        const parts = token.split(".");
        if (parts.length >= 2) {
            try {
                let b64 = parts[1].replace(/-/g, "+").replace(/_/g, "/");
                while (b64.length % 4 !== 0) b64 += "=";
                const payload = JSON.parse(atob(b64));
                if (payload.user_id || payload.sub) return String(payload.user_id || payload.sub);
            } catch { }
        }
        return token.slice(-32);
    }
    return request.headers.get("cf-connecting-ip") || "default_user";
}

function isPlausibleFirebaseBearer(authHeader) {
    if (!authHeader || !authHeader.startsWith("Bearer ")) return false;
    const token = authHeader.slice(7).trim();
    const parts = token.split(".");
    if (parts.length !== 3 || !parts[0] || !parts[1] || !parts[2]) return false;
    try {
        let b64 = parts[1].replace(/-/g, "+").replace(/_/g, "/");
        while (b64.length % 4 !== 0) b64 += "=";
        const payload = JSON.parse(atob(b64));
        return Boolean(payload && typeof payload === "object" && (payload.user_id || payload.sub));
    } catch {
        return false;
    }
}

function isAllowedAssetImageUrl(rawUrl) {
    if (!rawUrl || typeof rawUrl !== "string") return false;
    try {
        const u = new URL(rawUrl);
        if (u.protocol !== "https:") return false;
        const h = u.hostname.toLowerCase();
        return (
            h === "firebasestorage.googleapis.com" ||
            h === "storage.googleapis.com" ||
            h.endsWith(".firebasestorage.app") ||
            h === "vincenttrick.pages.dev" ||
            h.endsWith(".vincenttrick.pages.dev") ||
            h === "lh3.googleusercontent.com" ||
            h.endsWith(".googleusercontent.com")
        );
    } catch {
        return false;
    }
}

async function loadMonitorState() {
    if (monitorState.lastPingAt) return monitorState;
    try {
        if (typeof caches !== "undefined" && caches.default) {
            const cached = await caches.default.match(new Request(MONITOR_CACHE_URL));
            if (cached) {
                const data = await cached.json();
                monitorState = Object.assign(monitorState, data);
            }
        }
    } catch { }
    return monitorState;
}

async function saveMonitorState() {
    try {
        if (typeof caches !== "undefined" && caches.default) {
            await caches.default.put(
                new Request(MONITOR_CACHE_URL),
                new Response(JSON.stringify(monitorState), {
                    headers: { "Content-Type": "application/json", "Cache-Control": "public, max-age=86400" }
                })
            );
        }
    } catch { }
}

async function sendTelegram(env, text, replyMarkup = null) {
    const token = (env?.TELEGRAM_BOT_TOKEN || "").trim();
    const chatId = (env?.TELEGRAM_CHAT_ID || "").trim();
    if (!token || !chatId) return false;
    try {
        const payload = {
            chat_id: chatId,
            text,
            parse_mode: "HTML",
            disable_web_page_preview: true
        };
        if (replyMarkup) payload.reply_markup = replyMarkup;
        const resp = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(payload)
        });
        return resp.ok;
    } catch {
        return false;
    }
}

async function sendTelegramPhoto(env, blob, filename, caption, replyMarkup = null) {
    const token = (env?.TELEGRAM_BOT_TOKEN || "").trim();
    const chatId = (env?.TELEGRAM_CHAT_ID || "").trim();
    if (!token || !chatId || !blob) return false;
    try {
        const fd = new FormData();
        fd.append("chat_id", chatId);
        fd.append("photo", blob, filename || "sample.jpg");
        fd.append("caption", caption);
        fd.append("parse_mode", "HTML");
        if (replyMarkup) fd.append("reply_markup", JSON.stringify(replyMarkup));
        const resp = await fetch(`https://api.telegram.org/bot${token}/sendPhoto`, {
            method: "POST",
            body: fd
        });
        return resp.ok;
    } catch {
        return false;
    }
}

async function answerTelegramCallback(env, callbackQueryId, text = "") {
    const token = (env?.TELEGRAM_BOT_TOKEN || "").trim();
    if (!token || !callbackQueryId) return;
    try {
        await fetch(`https://api.telegram.org/bot${token}/answerCallbackQuery`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ callback_query_id: callbackQueryId, text })
        });
    } catch { }
}

async function createOneTimeToken(env, scope) {
    if (!env?.ONE_TIME_LINKS) {
        throw new Error("Chưa gắn KV Namespace ONE_TIME_LINKS cho Worker trên Cloudflare Dashboard.");
    }
    const bytes = new Uint8Array(24);
    crypto.getRandomValues(bytes);
    const token = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
    await env.ONE_TIME_LINKS.put(`tok:${token}`, JSON.stringify({ scope }), { expirationTtl: 3600 });
    return token;
}

const MAIN_REPLY_KEYBOARD = {
    keyboard: [
        [{ text: "🎛️ Dashboard" }, { text: "🔗 Tạo Link Cài Đặt (All-in-One)" }],
        [{ text: "🔐 Cổng Token (Bật/Tắt)" }, { text: "📦 Link Module Gốc" }],
        [{ text: "📊 Status" }, { text: "⚡ Ping Server" }, { text: "🧾 Last Log" }]
    ],
    resize_keyboard: true,
    is_persistent: true,
    input_field_placeholder: "Chọn nút bên dưới hoặc gõ lệnh..."
};

function randomHex(byteLen) {
    const b = new Uint8Array(byteLen);
    crypto.getRandomValues(b);
    return Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
}

function escapeHtml(str) {
    return String(str || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

async function loadDnsUsers(env) {
    const raw = await env.ONE_TIME_LINKS.get("dns_index");
    if (!raw) return [];
    let tokens = [];
    try { tokens = JSON.parse(raw); } catch { return []; }
    const rows = await Promise.all(tokens.map(async (tok) => {
        const uRaw = await env.ONE_TIME_LINKS.get(`dns_user:${tok}`);
        if (!uRaw) return null;
        try { return JSON.parse(uRaw); } catch { return null; }
    }));
    return rows.filter(Boolean);
}

async function saveDnsIndex(env, tokens) {
    await env.ONE_TIME_LINKS.put("dns_index", JSON.stringify(Array.from(new Set(tokens))));
}

async function saveDnsUser(env, user, isNew = false) {
    await env.ONE_TIME_LINKS.put(`dns_user:${user.token}`, JSON.stringify(user));
    if (isNew) {
        const existing = await loadDnsUsers(env);
        await saveDnsIndex(env, [...existing.map((u) => u.token), user.token]);
    }
}

async function createDnsDownloadLink(env, user, pagesBase) {
    const code = randomHex(16);
    const expAt = Date.now() + 30 * 60 * 1000;
    await env.ONE_TIME_LINKS.put(
        `dns_dl:${code}`,
        JSON.stringify({ token: user.token, name: user.name, left: 3, expAt }),
        { expirationTtl: 1800 }
    );
    return `${pagesBase}/dl-dns/${code}`;
}

function formatDnsExpiry(user) {
    if (user.status !== "active") return "🚫 Đã thu hồi";
    if (!user.expiresAt) return "♾️ Vĩnh viễn";
    const diffMs = Number(user.expiresAt) - Date.now();
    if (diffMs <= 0) return "⏳ Hết hạn";
    const hrs = Math.ceil(diffMs / 3600000);
    return hrs <= 48 ? `✅ Còn ${hrs}h` : `✅ Còn ${Math.ceil(hrs / 24)} ngày`;
}

function findDnsUser(users, query) {
    const q = String(query || "").trim().toLowerCase();
    if (!q) return null;
    return users.find((u) => u.id.toLowerCase() === q || u.name.toLowerCase() === q)
        || users.find((u) => u.name.toLowerCase().includes(q));
}

async function sendDnsDashboard(env, pagesBase = "https://vincenttrick.pages.dev") {
    const cleanBase = (pagesBase || env?.PAGES_BASE_URL || "https://vincenttrick.pages.dev").trim().replace(/\/+$/, "");
    const users = await loadDnsUsers(env);
    const now = Date.now();
    const activeCount = users.filter((u) => u.status === "active" && (!u.expiresAt || u.expiresAt > now)).length;
    const gateState = (await env.ONE_TIME_LINKS.get("cfg:one_time_gate")) || "on";
    const gateBadge = gateState === "off" ? "🔓 TẮT (Công khai)" : "🔒 BẬT (Link 1 lần)";
    const aiCfg = await getAiLimitConfig(env);
    const aiTodayTotal = Number(await env.ONE_TIME_LINKS.get(`ai:total:${getVietnamDateKey()}`)) || 0;
    const aiBadge = !aiCfg.enabled
        ? "🔴 ĐANG TẮT"
        : (aiCfg.dailyLimit > 0 ? `🟢 ${aiCfg.dailyLimit} lượt/ngày` : "♾️ Không giới hạn");
    const msg = [
        `🎛️ <b>DASHBOARD QUẢN TRỊ LOCKET DNS</b>`,
        `• Khách đang hoạt động: <b>${activeCount}</b> / Tổng: <b>${users.length}</b>`,
        `• Cổng Token Portal: <b>${gateBadge}</b>`,
        `• Filter AI FLUX: <b>${aiBadge}</b> (Hôm nay: <b>${aiTodayTotal}</b> lượt)`,
        ``,
        `👇 <i>Mở <b>Admin Mini App</b> để quản lý thoáng hơn, hoặc chọn nhanh bên dưới:</i>`
    ].join("\n");
    const markup = {
        inline_keyboard: [
            [{ text: "📱 Mở Admin Mini App", web_app: { url: `${cleanBase}/admin.html` } }],
            [{ text: "➕ Cấp gói mới", callback_data: "dns:new" }, { text: "⏱️ Dùng thử 24h", callback_data: "dns:trial" }],
            [{ text: "📋 Danh sách khách", callback_data: "dns:list" }, { text: "🔄 Gia hạn", callback_data: "dns:pick:renew" }],
            [{ text: "🚫 Thu hồi", callback_data: "dns:pick:revoke" }, { text: "🔗 Cấp lại link", callback_data: "dns:pick:relink" }],
            [{ text: "💬 Quản Lý Caption", callback_data: "studio:list" }, { text: "🤖 Limit Filter AI", callback_data: "ai:menu" }],
            [{ text: gateState === "off" ? "🔒 Bật Cổng Token" : "🔓 Tắt Cổng Token", callback_data: "dns:togglegate" }]
        ]
    };
    await sendTelegram(env, msg, markup);
}

async function sendDnsUserPicker(env, mode) {
    const users = await loadDnsUsers(env);
    if (!users.length) {
        await sendTelegram(env, "📋 Chưa có khách Locket DNS nào. Bấm <b>➕ Cấp gói mới</b> hoặc <b>⏱️ Dùng thử 24h</b> để tạo.", {
            inline_keyboard: [[{ text: "⬅️ Về Dashboard", callback_data: "dns:home" }]]
        });
        return;
    }
    const titleMap = {
        list: "📋 <b>DANH SÁCH KHÁCH (chạm tên để thao tác):</b>",
        renew: "🔄 <b>CHỌN KHÁCH CẦN GIA HẠN:</b>",
        revoke: "🚫 <b>CHỌN KHÁCH CẦN THU HỒI:</b>",
        relink: "🔗 <b>CHỌN KHÁCH CẦN CẤP LẠI LINK:</b>"
    };
    const rows = users.slice(-20).reverse().map((u) => [{
        text: `👤 ${u.name} (${u.id}) — ${formatDnsExpiry(u).replace(/^[^\s]+\s/, "")}`,
        callback_data: mode === "revoke" ? `dns:do_revoke:${u.id}` : (mode === "relink" ? `dns:do_relink:${u.id}` : `dns:user:${u.id}`)
    }]);
    rows.push([{ text: "⬅️ Về Dashboard", callback_data: "dns:home" }]);
    await sendTelegram(env, titleMap[mode] || titleMap.list, { inline_keyboard: rows });
}

async function sendDnsUserCard(env, userId) {
    const users = await loadDnsUsers(env);
    const user = findDnsUser(users, userId);
    if (!user) {
        await sendTelegram(env, `❌ Không tìm thấy khách <code>${escapeHtml(userId)}</code>.`, MAIN_REPLY_KEYBOARD);
        return;
    }
    const msg = [
        `👤 <b>THÔNG TIN KHÁCH HÀNG</b>`,
        `• Tên: <b>${escapeHtml(user.name)}</b>`,
        `• ID: <code>${user.id}</code>`,
        `• Trạng thái: <b>${formatDnsExpiry(user)}</b>`,
        `• Gói gốc: <code>${escapeHtml(user.plan || "30d")}</code>`
    ].join("\n");
    const markup = {
        inline_keyboard: [
            [{ text: "+30 ngày", callback_data: `dns:do_renew:${user.id}:30` }, { text: "+180 ngày", callback_data: `dns:do_renew:${user.id}:180` }, { text: "♾️ Vĩnh viễn", callback_data: `dns:do_renew:${user.id}:0` }],
            [{ text: "🔗 Cấp lại link tải", callback_data: `dns:do_relink:${user.id}` }, { text: "🚫 Thu hồi ngay", callback_data: `dns:do_revoke:${user.id}` }],
            [{ text: "⬅️ Danh sách", callback_data: "dns:list" }, { text: "🎛️ Dashboard", callback_data: "dns:home" }]
        ]
    };
    await sendTelegram(env, msg, markup);
}

async function handleDnsDashboardCallback(env, cb, pagesBase) {
    const data = String(cb?.data || "");
    const chatId = cb?.message?.chat?.id ? String(cb.message.chat.id) : "";
    if (!env?.ONE_TIME_LINKS) {
        await answerTelegramCallback(env, cb.id, "Thiếu KV ONE_TIME_LINKS");
        return;
    }
    if (data === "dns:home") {
        await answerTelegramCallback(env, cb.id, "Mở Dashboard");
        await sendDnsDashboard(env);
        return;
    }
    if (data === "dns:togglegate") {
        await answerTelegramCallback(env, cb.id, "Đã đổi trạng thái Cổng Token");
        await handleOneTimeGateToggle(env, "/gate");
        return;
    }
    if (data === "dns:new" || data === "dns:trial") {
        const action = data === "dns:trial" ? "trial" : "cap";
        await env.ONE_TIME_LINKS.put(`tg_pending:${chatId}`, JSON.stringify({ action }), { expirationTtl: 300 });
        await answerTelegramCallback(env, cb.id, action === "trial" ? "Nhập tên khách dùng thử" : "Nhập tên khách & số ngày");
        const prompt = action === "trial"
            ? "⏱️ <b>Cấp dùng thử 24h:</b>\nGửi <b>tên khách</b> ngay vào khung chat (VD: <code>Minh</code>). Gõ <code>/huy</code> để hủy."
            : "➕ <b>Cấp gói Locket Gold DNS:</b>\nGửi <b>Tên + số ngày</b> vào khung chat (VD: <code>Minh 30</code>, <code>Lan 180</code>, <code>VIP 0</code> = vĩnh viễn; chỉ gõ <code>Minh</code> sẽ mặc định 30 ngày). Gõ <code>/huy</code> để hủy.";
        await sendTelegram(env, prompt, MAIN_REPLY_KEYBOARD);
        return;
    }
    if (data === "dns:list") {
        await answerTelegramCallback(env, cb.id, "Danh sách khách");
        await sendDnsUserPicker(env, "list");
        return;
    }
    if (data.startsWith("dns:pick:")) {
        const mode = data.slice("dns:pick:".length);
        await answerTelegramCallback(env, cb.id, "Chọn khách");
        await sendDnsUserPicker(env, mode);
        return;
    }
    if (data.startsWith("dns:user:")) {
        await answerTelegramCallback(env, cb.id, "Chi tiết khách");
        await sendDnsUserCard(env, data.slice("dns:user:".length));
        return;
    }
    if (data.startsWith("dns:do_revoke:")) {
        const uid = data.slice("dns:do_revoke:".length);
        await answerTelegramCallback(env, cb.id, "Đang thu hồi...");
        await handleDnsAdminCommand(env, `/thuhoi ${uid}`, pagesBase);
        return;
    }
    if (data.startsWith("dns:do_relink:")) {
        const uid = data.slice("dns:do_relink:".length);
        await answerTelegramCallback(env, cb.id, "Đang tạo link mới...");
        await handleDnsAdminCommand(env, `/relink ${uid}`, pagesBase);
        return;
    }
    if (data.startsWith("dns:do_renew:")) {
        const [, , uid, days] = data.split(":");
        await answerTelegramCallback(env, cb.id, "Đang gia hạn...");
        await handleDnsAdminCommand(env, `/giahan ${uid} ${days}`, pagesBase);
        return;
    }
    await answerTelegramCallback(env, cb.id, "OK");
}

// ============================================================
// QUẢN LÝ LIMIT FILTER AI (FLUX) QUA TELEGRAM BOT + KV
// ============================================================
const DEFAULT_AI_LIMIT_CONFIG = { enabled: true, dailyLimit: 5, cooldownSec: 20 };

function getVietnamDateKey() {
    const vn = new Date(Date.now() + 7 * 3600 * 1000);
    return vn.toISOString().slice(0, 10);
}

async function getAiLimitConfig(env) {
    if (!env?.ONE_TIME_LINKS) return { ...DEFAULT_AI_LIMIT_CONFIG };
    try {
        const raw = await env.ONE_TIME_LINKS.get("cfg:ai_limit_config");
        if (!raw) return { ...DEFAULT_AI_LIMIT_CONFIG };
        const parsed = JSON.parse(raw);
        return {
            enabled: parsed.enabled !== false,
            dailyLimit: Number.isFinite(Number(parsed.dailyLimit)) && Number(parsed.dailyLimit) >= 0 ? Math.floor(Number(parsed.dailyLimit)) : DEFAULT_AI_LIMIT_CONFIG.dailyLimit,
            cooldownSec: Number.isFinite(Number(parsed.cooldownSec)) && Number(parsed.cooldownSec) >= 0 ? Math.floor(Number(parsed.cooldownSec)) : DEFAULT_AI_LIMIT_CONFIG.cooldownSec
        };
    } catch {
        return { ...DEFAULT_AI_LIMIT_CONFIG };
    }
}

async function saveAiLimitConfig(env, cfg) {
    if (!env?.ONE_TIME_LINKS) return;
    await env.ONE_TIME_LINKS.put("cfg:ai_limit_config", JSON.stringify({
        enabled: cfg.enabled !== false,
        dailyLimit: Math.max(0, Math.min(500, Math.floor(Number(cfg.dailyLimit) || 0))),
        cooldownSec: Math.max(0, Math.min(300, Math.floor(Number(cfg.cooldownSec ?? 20))))
    }));
}

function extractUidAndIp(request, authHeader) {
    let uid = "";
    try {
        const token = String(authHeader || "").replace(/^Bearer\s+/i, "").trim();
        const parts = token.split(".");
        if (parts.length === 3 && parts[1]) {
            const b64 = parts[1].replace(/-/g, "+").replace(/_/g, "/");
            const padded = b64 + "=".repeat((4 - (b64.length % 4)) % 4);
            const payload = JSON.parse(atob(padded));
            const rawUid = String(payload.user_id || payload.sub || "").replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 36);
            if (rawUid && rawUid.length >= 6) uid = rawUid;
        }
    } catch { }
    const ip = String(request.headers.get("cf-connecting-ip") || request.headers.get("x-forwarded-for") || "unknown")
        .split(",")[0].trim().replace(/[^a-zA-Z0-9._:-]/g, "").slice(0, 40) || "unknown";
    return { uid, ip };
}

async function resolveCustomerCid(env, uid, ip) {
    if (!env?.ONE_TIME_LINKS) return "";
    if (uid) {
        const mapped = await env.ONE_TIME_LINKS.get(`cap:uid2cid:${uid}`);
        if (mapped) return mapped;
    }
    if (ip && ip !== "unknown") {
        const byIp = await env.ONE_TIME_LINKS.get(`cap:ip2cid:${ip}`);
        if (byIp) {
            // Lưu liên kết lâu dài uid -> cid để đổi mạng 4G/Wi-Fi vẫn nhận đúng khách hàng
            if (uid) {
                await Promise.all([
                    env.ONE_TIME_LINKS.put(`cap:uid2cid:${uid}`, byIp),
                    env.ONE_TIME_LINKS.put(`cap:cid2uid:${byIp}`, uid)
                ]).catch(() => { });
            }
            return byIp;
        }
    }
    return "";
}

async function checkAiFluxQuota(env, request, authHeader) {
    const { uid, ip } = extractUidAndIp(request, authHeader);
    const cid = await resolveCustomerCid(env, uid, ip);
    const actorKey = cid ? `c_${cid}` : (uid ? `u_${uid}` : `ip_${ip}`);
    if (!env?.ONE_TIME_LINKS) return { allowed: true, actorKey, cid, used: 0, limit: 0 };

    const dateKey = getVietnamDateKey();
    const cdKey = `ai:cd:${actorKey}`;
    const useKey = `ai:use:${dateKey}:${actorKey}`;
    const [cfg, rawOverride, rawLastTs, rawUsed] = await Promise.all([
        getAiLimitConfig(env),
        cid ? env.ONE_TIME_LINKS.get(`cap:ai_lim:${cid}`) : Promise.resolve(null),
        env.ONE_TIME_LINKS.get(cdKey),
        env.ONE_TIME_LINKS.get(useKey)
    ]);

    if (!cfg.enabled) {
        return {
            allowed: false,
            actorKey,
            cid,
            reason: "Filter AI FLUX đang tạm bảo trì. Photobooth & Sticker vẫn hoạt động bình thường!"
        };
    }

    let effectiveLimit = cfg.dailyLimit;
    if (rawOverride !== null && rawOverride !== "") {
        const ov = Number(rawOverride);
        if (ov === -1) {
            return {
                allowed: false,
                actorKey,
                cid,
                reason: "Tài khoản này đang bị tạm khóa Filter AI. Photobooth & Sticker vẫn dùng bình thường!"
            };
        }
        if (Number.isFinite(ov) && ov >= 0) effectiveLimit = Math.floor(ov);
    }

    if (cfg.cooldownSec > 0) {
        const lastTs = Number(rawLastTs) || 0;
        const remainSec = Math.ceil((cfg.cooldownSec * 1000 - (Date.now() - lastTs)) / 1000);
        if (lastTs > 0 && remainSec > 0) {
            return {
                allowed: false,
                actorKey,
                cid,
                reason: `Vui lòng đợi ${remainSec} giây trước khi chụp Filter AI tiếp theo.`
            };
        }
        await env.ONE_TIME_LINKS.put(cdKey, String(Date.now()), { expirationTtl: Math.max(60, cfg.cooldownSec) }).catch(() => { });
    }

    const used = Number(rawUsed) || 0;
    if (effectiveLimit > 0 && used >= effectiveLimit) {
        return {
            allowed: false,
            actorKey,
            cid,
            used,
            limit: effectiveLimit,
            reason: `Bạn đã dùng hết ${effectiveLimit} lượt Filter AI hôm nay. Photobooth & Sticker vẫn dùng không giới hạn!`
        };
    }
    return { allowed: true, actorKey, cid, used, limit: effectiveLimit };
}

async function recordAiFluxSuccess(env, actorKey) {
    if (!env?.ONE_TIME_LINKS || !actorKey) return;
    const dateKey = getVietnamDateKey();
    const useKey = `ai:use:${dateKey}:${actorKey}`;
    const totalKey = `ai:total:${dateKey}`;
    try {
        const [curUser, curTotal] = await Promise.all([
            env.ONE_TIME_LINKS.get(useKey),
            env.ONE_TIME_LINKS.get(totalKey)
        ]);
        await Promise.all([
            env.ONE_TIME_LINKS.put(useKey, String((Number(curUser) || 0) + 1), { expirationTtl: 90000 }),
            env.ONE_TIME_LINKS.put(totalKey, String((Number(curTotal) || 0) + 1), { expirationTtl: 90000 })
        ]);
    } catch { }
}

async function sendAiLimitMenu(env) {
    const cfg = await getAiLimitConfig(env);
    const dateKey = getVietnamDateKey();
    const todayTotal = env?.ONE_TIME_LINKS ? (Number(await env.ONE_TIME_LINKS.get(`ai:total:${dateKey}`)) || 0) : 0;
    const statusText = cfg.enabled ? "🟢 ĐANG BẬT" : "🔴 ĐANG TẮT";
    const limitText = cfg.dailyLimit > 0 ? `<b>${cfg.dailyLimit} lượt / ngày / tài khoản</b>` : "<b>♾️ Không giới hạn</b>";
    const msg = [
        `🤖 <b>QUẢN LÝ LIMIT FILTER AI (FLUX)</b>`,
        `• Trạng thái FLUX AI: <b>${statusText}</b>`,
        `• Giới hạn hiện tại: ${limitText}`,
        `• Cooldown chống spam: <b>${cfg.cooldownSec}s</b>`,
        `• Tổng lượt FLUX hôm nay (${dateKey}): <b>${todayTotal}</b>`,
        ``,
        `<i>Lưu ý: Chỉ giới hạn Filter AI đốt Cloudflare Neurons. Photobooth, Sticker & Selfie Idol (VPS) luôn miễn phí không giới hạn.</i>`
    ].join("\n");
    const markup = {
        inline_keyboard: [
            [{ text: "2 lượt/ngày", callback_data: "ai:set:2" }, { text: "3 lượt/ngày", callback_data: "ai:set:3" }, { text: "5 lượt/ngày", callback_data: "ai:set:5" }],
            [{ text: "10 lượt/ngày", callback_data: "ai:set:10" }, { text: "20 lượt/ngày", callback_data: "ai:set:20" }, { text: "♾️ Không giới hạn", callback_data: "ai:set:0" }],
            [{ text: "✏️ Nhập số tùy chỉnh", callback_data: "ai:custom" }, { text: cfg.enabled ? "🔴 Tắt AI FLUX" : "🟢 Bật AI FLUX", callback_data: "ai:toggle" }],
            [{ text: "🔄 Tải lại", callback_data: "ai:menu" }, { text: "⬅️ Về Dashboard", callback_data: "dns:home" }]
        ]
    };
    await sendTelegram(env, msg, markup);
}

async function handleAiLimitCallback(env, cb) {
    const data = String(cb?.data || "");
    const chatId = cb?.message?.chat?.id ? String(cb.message.chat.id) : "";
    if (!env?.ONE_TIME_LINKS) {
        await answerTelegramCallback(env, cb.id, "Thiếu KV ONE_TIME_LINKS");
        return;
    }
    if (data === "ai:menu") {
        await answerTelegramCallback(env, cb.id, "Mở quản lý Limit AI");
        await sendAiLimitMenu(env);
        return;
    }
    if (data === "ai:toggle") {
        const cfg = await getAiLimitConfig(env);
        cfg.enabled = !cfg.enabled;
        await saveAiLimitConfig(env, cfg);
        await answerTelegramCallback(env, cb.id, cfg.enabled ? "Đã BẬT Filter AI FLUX" : "Đã TẮT Filter AI FLUX");
        await sendAiLimitMenu(env);
        return;
    }
    if (data.startsWith("ai:set:")) {
        const val = Math.max(0, Math.min(500, parseInt(data.slice("ai:set:".length), 10) || 0));
        const cfg = await getAiLimitConfig(env);
        cfg.dailyLimit = val;
        cfg.enabled = true;
        await saveAiLimitConfig(env, cfg);
        await answerTelegramCallback(env, cb.id, val === 0 ? "Đã tắt giới hạn AI" : `Đã đặt ${val} lượt/ngày`);
        await sendAiLimitMenu(env);
        return;
    }
    if (data === "ai:custom") {
        if (chatId) {
            await env.ONE_TIME_LINKS.put(`tg_pending:${chatId}`, JSON.stringify({ action: "ai_limit_custom" }), { expirationTtl: 300 });
        }
        await answerTelegramCallback(env, cb.id, "Nhập số lượt/ngày");
        await sendTelegram(env, "✏️ <b>Nhập số lượt Filter AI tối đa mỗi ngày:</b>\nGửi 1 con số từ <code>0</code> đến <code>500</code> (<code>0</code> = không giới hạn). Gõ <code>/huy</code> để hủy.", MAIN_REPLY_KEYBOARD);
        return;
    }
    await answerTelegramCallback(env, cb.id, "OK");
}

async function handleAiLimitCommand(env, text) {
    if (!env?.ONE_TIME_LINKS) {
        await sendTelegram(env, "❌ Chưa gắn KV Namespace <code>ONE_TIME_LINKS</code>.", MAIN_REPLY_KEYBOARD);
        return;
    }
    const arg = text.replace(/^\/ailimit\s*/i, "").trim().toLowerCase();
    if (!arg || text === "🤖 Limit AI") {
        await sendAiLimitMenu(env);
        return;
    }
    const cfg = await getAiLimitConfig(env);
    if (arg === "off" || arg === "tat") {
        cfg.enabled = false;
        await saveAiLimitConfig(env, cfg);
        await sendAiLimitMenu(env);
        return;
    }
    if (arg === "on" || arg === "bat") {
        cfg.enabled = true;
        await saveAiLimitConfig(env, cfg);
        await sendAiLimitMenu(env);
        return;
    }
    if (/^\d+$/.test(arg)) {
        cfg.dailyLimit = Math.max(0, Math.min(500, Number(arg)));
        cfg.enabled = true;
        await saveAiLimitConfig(env, cfg);
        await sendAiLimitMenu(env);
        return;
    }
    await sendTelegram(env, "⚠️ Cú pháp: <code>/ailimit</code>, <code>/ailimit 5</code>, <code>/ailimit 0</code> (không giới hạn), <code>/ailimit off</code>.", MAIN_REPLY_KEYBOARD);
}

// ============================================================
// ADMIN MINI APP API (/api/admin/*) — CHỈ XÁC THỰC BẰNG TELEGRAM INITDATA (0 MẬT KHẨU)
// ============================================================
async function hmacSha256(keyBytes, dataStr) {
    const key = await crypto.subtle.importKey("raw", keyBytes, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    return new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(dataStr)));
}

function timingSafeEqualStr(a, b) {
    if (a.length !== b.length) return false;
    let diff = 0;
    for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
    return diff === 0;
}

async function verifyTelegramMiniApp(env, initDataRaw) {
    const botToken = (env?.TELEGRAM_BOT_TOKEN || "").trim();
    const adminId = (env?.TELEGRAM_CHAT_ID || "").trim();
    if (!botToken || !adminId || !initDataRaw) return { ok: false, error: "Chỉ mở được từ lệnh /admin trên Bot Telegram" };

    const params = new URLSearchParams(initDataRaw);
    const hash = (params.get("hash") || "").trim().toLowerCase();
    if (!hash || !/^[0-9a-f]{64}$/.test(hash)) return { ok: false, error: "Thiếu chữ ký Telegram hợp lệ" };

    const authDate = Number(params.get("auth_date") || 0);
    const nowSec = Math.floor(Date.now() / 1000);
    if (!authDate || Math.abs(nowSec - authDate) > 3600) {
        return { ok: false, error: "Phiên Mini App đã hết hạn, vui lòng mở lại bằng lệnh /admin" };
    }

    const pairs = [];
    for (const [k, v] of params.entries()) {
        if (k !== "hash") pairs.push(`${k}=${v}`);
    }
    pairs.sort();
    const secretKey = await hmacSha256(new TextEncoder().encode("WebAppData"), botToken);
    const sigBytes = await hmacSha256(secretKey, pairs.join("\n"));
    const expectedHash = Array.from(sigBytes, (b) => b.toString(16).padStart(2, "0")).join("");
    if (!timingSafeEqualStr(expectedHash, hash)) return { ok: false, error: "Chữ ký Telegram không hợp lệ" };

    try {
        const user = JSON.parse(params.get("user") || "{}");
        if (String(user.id || "") !== adminId) return { ok: false, error: "Tài khoản không có quyền Admin" };
        return { ok: true, user };
    } catch {
        return { ok: false, error: "Dữ liệu tài khoản Telegram không hợp lệ" };
    }
}

function adminJson(data, status = 200) {
    const headers = {
        "Content-Type": "application/json; charset=utf-8",
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type, X-Telegram-Init-Data",
        "Cache-Control": "no-store"
    };
    if (status === 204) return new Response(null, { status: 204, headers });
    return new Response(JSON.stringify(data), { status, headers });
}

async function handleAdminApi(request, env, url) {
    if (request.method === "OPTIONS") return adminJson(null, 204);
    try {
        return await handleAdminApiInner(request, env, url);
    } catch (err) {
        return adminJson({ ok: false, error: err?.message || "Lỗi máy chủ nội bộ" }, 500);
    }
}

async function handleAdminApiInner(request, env, url) {

    const initData = (request.headers.get("x-telegram-init-data") || "").trim();
    const auth = await verifyTelegramMiniApp(env, initData);
    if (!auth.ok) return adminJson({ ok: false, error: auth.error }, 401);
    if (!env?.ONE_TIME_LINKS) return adminJson({ ok: false, error: "Thiếu KV ONE_TIME_LINKS" }, 500);

    const pagesBase = (env?.PAGES_BASE_URL || "https://vincenttrick.pages.dev").trim().replace(/\/+$/, "");

    if (url.pathname === "/api/admin/overview" && request.method === "GET") {
        const [monitor, gateState, aiLimit, aiTodayTotal, dnsUsers, rawCapIdx] = await Promise.all([
            loadMonitorState(),
            env.ONE_TIME_LINKS.get("cfg:one_time_gate"),
            getAiLimitConfig(env),
            env.ONE_TIME_LINKS.get(`ai:total:${getVietnamDateKey()}`),
            loadDnsUsers(env),
            env.ONE_TIME_LINKS.get("cap:index")
        ]);
        const dateKey = getVietnamDateKey();
        const cids = rawCapIdx ? JSON.parse(rawCapIdx) : [];
        const studioDevices = await Promise.all([...cids].reverse().slice(0, 60).map(async (cid) => {
            const [caps, name, fid, uid, banned, rawAiLim, aiUsed] = await Promise.all([
                loadStudioCaptions(env, cid),
                env.ONE_TIME_LINKS.get(`cap:name:${cid}`),
                env.ONE_TIME_LINKS.get(`cap:cid2fid:${cid}`),
                env.ONE_TIME_LINKS.get(`cap:cid2uid:${cid}`),
                env.ONE_TIME_LINKS.get(`cap:ban:c:${cid}`),
                env.ONE_TIME_LINKS.get(`cap:ai_lim:${cid}`),
                env.ONE_TIME_LINKS.get(`ai:use:${dateKey}:c_${cid}`)
            ]);
            const aiLimitOverride = (rawAiLim !== null && rawAiLim !== "") ? Number(rawAiLim) : null;
            return {
                cid,
                name: (name || "").trim(),
                linked: Boolean(fid || uid),
                aiLinked: Boolean(uid),
                banned: Boolean(banned),
                aiLimitOverride,
                aiUsedToday: Number(aiUsed) || 0,
                caps
            };
        }));

        return adminJson({
            ok: true,
            dateKey,
            pagesBase,
            monitor,
            gateState: gateState || "on",
            aiLimit,
            aiTodayTotal: Number(aiTodayTotal) || 0,
            dnsUsers: dnsUsers.slice().reverse(),
            studioDevices,
            lastDebug: lastDebugInfo
        });
    }

    if (url.pathname === "/api/admin/action" && request.method === "POST") {
        let body = {};
        try { body = await request.json(); } catch { return adminJson({ ok: false, error: "JSON không hợp lệ" }, 400); }
        const act = String(body.action || "");

        if (act === "ping") {
            const st = await pingPhotoboothServer(env, "dashboard");
            return adminJson({ ok: true, monitor: st });
        }
        if (act === "toggle_gate") {
            const cur = (await env.ONE_TIME_LINKS.get("cfg:one_time_gate")) || "on";
            const next = cur === "off" ? "on" : "off";
            await env.ONE_TIME_LINKS.put("cfg:one_time_gate", next);
            return adminJson({ ok: true, gateState: next });
        }
        if (act === "gen_link") {
            const tok = randomHex(20);
            await env.ONE_TIME_LINKS.put(`tok:${tok}`, JSON.stringify({ scope: "all" }), { expirationTtl: 3600 });
            return adminJson({ ok: true, url: `${pagesBase}/?token=${tok}` });
        }
        if (act === "ai_limit") {
            const cur = await getAiLimitConfig(env);
            const next = {
                enabled: body.enabled !== undefined ? Boolean(body.enabled) : cur.enabled,
                dailyLimit: body.dailyLimit !== undefined ? Math.max(0, Math.min(500, Math.floor(Number(body.dailyLimit) || 0))) : cur.dailyLimit,
                cooldownSec: body.cooldownSec !== undefined ? Math.max(0, Math.min(300, Math.floor(Number(body.cooldownSec) || 0))) : cur.cooldownSec
            };
            await saveAiLimitConfig(env, next);
            if (body.applyAll) {
                const rawIdx = await env.ONE_TIME_LINKS.get("cap:index");
                const cids = rawIdx ? JSON.parse(rawIdx) : [];
                await Promise.all(cids.map((cid) => env.ONE_TIME_LINKS.delete(`cap:ai_lim:${cid}`)));
            }
            return adminJson({ ok: true, aiLimit: next, appliedAll: Boolean(body.applyAll) });
        }
        if (act === "dns_create") {
            const name = String(body.name || "").trim().slice(0, 40);
            const days = Math.max(0, Math.floor(Number(body.days) || 0));
            if (!name) return adminJson({ ok: false, error: "Thiếu tên khách" }, 400);
            const token = randomHex(16);
            const now = Date.now();
            const user = {
                id: token.slice(0, 6),
                token,
                name,
                plan: days === 1 ? "trial_24h" : (days === 0 ? "lifetime" : `${days}d`),
                status: "active",
                createdAt: now,
                expiresAt: days === 0 ? 0 : now + days * 86400 * 1000
            };
            await saveDnsUser(env, user, true);
            const dlUrl = await createDnsDownloadLink(env, user, pagesBase);
            return adminJson({ ok: true, user, url: dlUrl });
        }
        if (act === "dns_renew" || act === "dns_revoke" || act === "dns_relink") {
            const users = await loadDnsUsers(env);
            const user = findDnsUser(users, String(body.id || ""));
            if (!user) return adminJson({ ok: false, error: "Không tìm thấy khách" }, 404);
            if (act === "dns_revoke") {
                user.status = "revoked";
                await saveDnsUser(env, user);
                return adminJson({ ok: true, user });
            }
            if (act === "dns_renew") {
                const days = Math.max(0, Math.floor(Number(body.days) || 0));
                const base = Math.max(Date.now(), user.expiresAt || 0);
                user.status = "active";
                user.expiresAt = days === 0 ? 0 : base + days * 86400 * 1000;
                user.plan = days === 0 ? "lifetime" : `${days}d`;
                await saveDnsUser(env, user);
                return adminJson({ ok: true, user });
            }
            if (act === "dns_relink") {
                const dlUrl = await createDnsDownloadLink(env, user, pagesBase);
                return adminJson({ ok: true, url: dlUrl });
            }
        }
        if (act === "studio_rename") {
            const cid = String(body.cid || "").trim();
            const name = String(body.name || "").replace(/[\u0000-\u001F\u007F]/g, "").trim().slice(0, 30);
            if (!cid) return adminJson({ ok: false, error: "Thiếu cid" }, 400);
            if (name) await env.ONE_TIME_LINKS.put(`cap:name:${cid}`, name);
            else await env.ONE_TIME_LINKS.delete(`cap:name:${cid}`);
            return adminJson({ ok: true });
        }
        if (act === "studio_ai_limit") {
            const cid = String(body.cid || "").trim();
            if (!cid) return adminJson({ ok: false, error: "Thiếu cid" }, 400);
            if (body.limit === null || body.limit === "" || body.limit === undefined) {
                await env.ONE_TIME_LINKS.delete(`cap:ai_lim:${cid}`);
            } else {
                const n = Math.floor(Number(body.limit));
                if (!Number.isFinite(n) || n < -1 || n > 500) {
                    return adminJson({ ok: false, error: "Limit phải từ -1 đến 500" }, 400);
                }
                await env.ONE_TIME_LINKS.put(`cap:ai_lim:${cid}`, String(n));
            }
            return adminJson({ ok: true });
        }
        if (act === "studio_del_caption") {
            const cid = String(body.cid || "").trim();
            const capId = String(body.capId || "").trim();
            const list = await loadStudioCaptions(env, cid);
            await env.ONE_TIME_LINKS.put(`cap:user:${cid}`, JSON.stringify(list.filter((x) => x.id !== capId)));
            return adminJson({ ok: true });
        }
        if (act === "studio_ban") {
            const cid = String(body.cid || "").trim();
            const ban = Boolean(body.ban);
            const banIp = (await env.ONE_TIME_LINKS.get(`cap:cid2ip:${cid}`)) || "";
            if (ban) {
                await env.ONE_TIME_LINKS.put(`cap:ban:c:${cid}`, "1", { expirationTtl: 86400 * 7 });
                await env.ONE_TIME_LINKS.delete(`cap:user:${cid}`);
                if (banIp && STUDIO_IP_RE.test(banIp)) await env.ONE_TIME_LINKS.put(`cap:ban:i:${banIp}`, "1", { expirationTtl: 86400 * 7 });
            } else {
                await env.ONE_TIME_LINKS.delete(`cap:ban:c:${cid}`);
                if (banIp && STUDIO_IP_RE.test(banIp)) await env.ONE_TIME_LINKS.delete(`cap:ban:i:${banIp}`);
            }
            return adminJson({ ok: true });
        }
        return adminJson({ ok: false, error: "Action không hỗ trợ" }, 400);
    }

    return adminJson({ ok: false, error: "Not found" }, 404);
}

async function handleDnsAdminCommand(env, text, pagesBase) {
    if (!env?.ONE_TIME_LINKS) {
        await sendTelegram(env, "❌ Chưa gắn KV Namespace <code>ONE_TIME_LINKS</code>.", MAIN_REPLY_KEYBOARD);
        return;
    }

    if (text === "🎛️ Dashboard" || text === "/dashboard" || text === "👑 Quản Lý Locket DNS" || text === "/dns") {
        await sendDnsDashboard(env);
        return;
    }

    if (text.startsWith("/ds")) {
        const users = await loadDnsUsers(env);
        if (!users.length) {
            await sendTelegram(env, "📋 Chưa có khách Locket DNS nào. Gõ <code>/cap Tên 30</code> hoặc <code>/trial Tên</code> để tạo mới.", MAIN_REPLY_KEYBOARD);
            return;
        }
        const lines = users.slice(-30).reverse().map((u) =>
            `• <code>${u.id}</code> | <b>${escapeHtml(u.name)}</b> — ${formatDnsExpiry(u)}`
        );
        await sendTelegram(env, `📋 <b>DANH SÁCH KHÁCH LOCKET DNS (${users.length}):</b>\n\n${lines.join("\n")}`, MAIN_REPLY_KEYBOARD);
        return;
    }

    if (text.startsWith("/trial") || text.startsWith("/dungthu") || text.startsWith("/cap")) {
        const isTrial = text.startsWith("/trial") || text.startsWith("/dungthu");
        const parts = text.split(/\s+/).slice(1);
        let name = "";
        let days = isTrial ? 1 : 30;
        if (isTrial) {
            name = parts.join(" ").trim();
        } else {
            if (parts.length >= 2 && /^\d+$/.test(parts[parts.length - 1])) {
                days = Number(parts.pop());
            }
            name = parts.join(" ").trim();
        }
        if (!name) {
            await sendTelegram(env, isTrial ? "⚠️ Cú pháp: <code>/trial TênKhách</code>" : "⚠️ Cú pháp: <code>/cap TênKhách 30</code> (<code>0</code> = vĩnh viễn)", MAIN_REPLY_KEYBOARD);
            return;
        }
        const token = randomHex(16);
        const now = Date.now();
        const user = {
            id: token.slice(0, 6),
            name: name.slice(0, 40),
            token,
            status: "active",
            plan: isTrial ? "trial_24h" : (days === 0 ? "lifetime" : `${days}d`),
            createdAt: now,
            expiresAt: days === 0 ? 0 : now + days * 86400000
        };
        await env.ONE_TIME_LINKS.put(`dns_user:${token}`, JSON.stringify(user));
        const existing = await loadDnsUsers(env);
        await saveDnsIndex(env, [...existing.map((u) => u.token), token]);
        const dlUrl = await createDnsDownloadLink(env, user, pagesBase);
        const label = isTrial ? "Dùng thử 24h" : (days === 0 ? "Vĩnh viễn" : `${days} ngày`);
        await sendTelegram(
            env,
            [
                `✅ <b>ĐÃ CẤP GÓI LOCKET GOLD DNS</b>`,
                `• Khách: <b>${escapeHtml(user.name)}</b> (ID: <code>${user.id}</code>)`,
                `• Gói: <b>${label}</b>`,
                ``,
                `🔗 <b>Link tải hồ sơ (hạn 30 phút • tối đa 3 lượt):</b>`,
                `<code>${dlUrl}</code>`,
                ``,
                `📌 <i>Hướng dẫn gửi khách: Mở link bằng Safari → Cho phép → Cài đặt iPhone → Đã tải về hồ sơ → Cài đặt → Cài đặt chung → Giới thiệu → Cài đặt tin cậy chứng nhận → gạt xanh Vincent Locket Gold Root CA → mở Locket 2 lần.</i>`
            ].join("\n"),
            MAIN_REPLY_KEYBOARD
        );
        return;
    }

    if (text.startsWith("/thuhoi")) {
        const q = text.replace(/^\/thuhoi\s*/i, "").trim();
        if (!q) {
            await sendTelegram(env, "⚠️ Cú pháp: <code>/thuhoi Tên_hoặc_ID</code>", MAIN_REPLY_KEYBOARD);
            return;
        }
        const users = await loadDnsUsers(env);
        const user = findDnsUser(users, q);
        if (!user) {
            await sendTelegram(env, `❌ Không tìm thấy khách <code>${escapeHtml(q)}</code>. Gõ <code>/ds</code> để xem danh sách.`, MAIN_REPLY_KEYBOARD);
            return;
        }
        user.status = "revoked";
        await env.ONE_TIME_LINKS.put(`dns_user:${user.token}`, JSON.stringify(user));
        await sendTelegram(env, `🚫 <b>ĐÃ THU HỒI QUYỀN:</b> <b>${escapeHtml(user.name)}</b> (<code>${user.id}</code>)\n• DNS của khách sẽ tự chuyển về mạng gốc trong ~30 giây (Locket vẫn vào bình thường, tự mất Gold).`, MAIN_REPLY_KEYBOARD);
        return;
    }

    if (text.startsWith("/giahan")) {
        const parts = text.split(/\s+/).slice(1);
        if (parts.length < 2 || !/^\d+$/.test(parts[parts.length - 1])) {
            await sendTelegram(env, "⚠️ Cú pháp: <code>/giahan Tên_hoặc_ID 30</code> (<code>0</code> = vĩnh viễn)", MAIN_REPLY_KEYBOARD);
            return;
        }
        const days = Number(parts.pop());
        const q = parts.join(" ").trim();
        const users = await loadDnsUsers(env);
        const user = findDnsUser(users, q);
        if (!user) {
            await sendTelegram(env, `❌ Không tìm thấy khách <code>${escapeHtml(q)}</code>.`, MAIN_REPLY_KEYBOARD);
            return;
        }
        const baseTime = user.expiresAt && user.expiresAt > Date.now() ? user.expiresAt : Date.now();
        user.status = "active";
        user.expiresAt = days === 0 ? 0 : baseTime + days * 86400000;
        await env.ONE_TIME_LINKS.put(`dns_user:${user.token}`, JSON.stringify(user));
        await sendTelegram(env, `✅ <b>ĐÃ GIA HẠN:</b> <b>${escapeHtml(user.name)}</b> (<code>${user.id}</code>) → ${formatDnsExpiry(user)}\n• Khách <b>không cần cài lại hồ sơ</b>.`, MAIN_REPLY_KEYBOARD);
        return;
    }

    if (text.startsWith("/relink")) {
        const q = text.replace(/^\/relink\s*/i, "").trim();
        if (!q) {
            await sendTelegram(env, "⚠️ Cú pháp: <code>/relink Tên_hoặc_ID</code>", MAIN_REPLY_KEYBOARD);
            return;
        }
        const users = await loadDnsUsers(env);
        const user = findDnsUser(users, q);
        if (!user) {
            await sendTelegram(env, `❌ Không tìm thấy khách <code>${escapeHtml(q)}</code>.`, MAIN_REPLY_KEYBOARD);
            return;
        }
        const dlUrl = await createDnsDownloadLink(env, user, pagesBase);
        await sendTelegram(env, `🔗 <b>Link tải mới cho ${escapeHtml(user.name)}</b> (<code>${user.id}</code> • 30 phút / 3 lượt):\n<code>${dlUrl}</code>`, MAIN_REPLY_KEYBOARD);
    }
}

async function handleOneTimeGateToggle(env, text) {
    if (!env?.ONE_TIME_LINKS) {
        await sendTelegram(env, "❌ Chưa gắn KV Namespace <code>ONE_TIME_LINKS</code> trên Cloudflare Worker.", MAIN_REPLY_KEYBOARD);
        return;
    }
    const arg = text.replace(/^\/gate\s*/i, "").trim().toLowerCase();
    const cur = (await env.ONE_TIME_LINKS.get("cfg:one_time_gate")) || "on";
    let next;
    if (arg === "on" || arg === "bat" || arg === "bật") next = "on";
    else if (arg === "off" || arg === "tat" || arg === "tắt") next = "off";
    else next = cur === "off" ? "on" : "off";

    await env.ONE_TIME_LINKS.put("cfg:one_time_gate", next);
    const msg = next === "on"
        ? "🔒 <b>ĐÃ BẬT CỔNG TOKEN 1 LẦN</b>\n• <code>vincenttrick.pages.dev</code> yêu cầu link 1-lần từ Bot mới vào được.\n• Các file <code>.module</code>, <code>.conf</code>, <code>.js</code> &amp; <code>/locket-dns</code> vẫn chạy bình thường."
        : "🔓 <b>ĐÃ TẮT CỔNG TOKEN 1 LẦN</b>\n• <code>vincenttrick.pages.dev</code> đang mở công khai (vào thẳng không cần token).\n• Bấm lại nút <b>🔐 Cổng Token (Bật/Tắt)</b> bất cứ lúc nào để khóa lại.";
    await sendTelegram(env, msg, MAIN_REPLY_KEYBOARD);
}

async function sendModuleVersion(env) {
    await sendTelegram(
        env,
        [
            `🏷️ <b>PHIÊN BẢN MODULE HIỆN TẠI</b>`,
            `• Phiên bản: <code>v${MODULE_VERSION}</code>`,
            `• Ngày cập nhật: <code>${MODULE_UPDATED_AT}</code>`,
            `• Nội dung mới: ${MODULE_CHANGELOG}`,
            ``,
            `💡 Mở <b>Shadowrocket ➔ Module ➔ Cập nhật (Update)</b> rồi vuốt tắt Locket mở lại 2 lần để nhận bản mới nhất.`
        ].join("\n"),
        MAIN_REPLY_KEYBOARD
    );
}

async function sendOneTimeLink(env, pagesBase) {
    const gateState = env?.ONE_TIME_LINKS ? ((await env.ONE_TIME_LINKS.get("cfg:one_time_gate")) || "on") : "off";
    if (gateState === "off") {
        await sendTelegram(
            env,
            `🔓 <b>Link Cài Đặt Trực Tiếp (Cổng Token đang TẮT — không cần token):</b>\n<code>${pagesBase}/</code>\n\n• Khách vào thẳng trang cài đặt không giới hạn lượt.\n• Bấm <b>🔐 Cổng Token (Bật/Tắt)</b> để bật lại chế độ link 1 lần khi cần.`,
            MAIN_REPLY_KEYBOARD
        );
        return;
    }
    const tok = await createOneTimeToken(env, "sdrk");
    const link = `${pagesBase}/?t=${tok}`;
    await sendTelegram(
        env,
        `🚀 <b>Link Cài Đặt Trọn Bộ Shadowrocket &amp; VIP Modules (Dùng 1 lần • Hạn 1 tiếng):</b>\n<code>${link}</code>\n\n• Bao gồm đầy đủ cả <b>Locket Gold DNS + Shadowrocket + VIP Modules</b> trong 1 trang duy nhất.\n• Các file <code>.module</code> / <code>.conf</code> dùng link cố định để bấm Update trên Shadowrocket không bị hết hạn.`,
        MAIN_REPLY_KEYBOARD
    );
}

async function sendDirectModuleLinks(env, pagesBase) {
    await sendTelegram(
        env,
        `📦 <b>Danh sách Link Module cố định (không giới hạn lượt tải):</b>\n\n🌟 <b>Combo 2-in-1 (Locket + YouTube):</b>\n<code>${pagesBase}/combo.module</code>\n\n👑 <b>Locket Gold &amp; 30s:</b>\n<code>${pagesBase}/locket.module</code>\n\n🎬 <b>YouTube Premium:</b>\n<code>${pagesBase}/youtube.module</code>`,
        MAIN_REPLY_KEYBOARD
    );
}

const GEN_MENU_MARKUP = MAIN_REPLY_KEYBOARD;

async function pingPhotoboothServer(env, source = "cron") {
    await loadMonitorState();
    const prevStatus = monitorState.status;
    const serverUrl = getPhotoboothServerUrl(env);
    const nowIso = new Date().toISOString();

    if (!serverUrl) {
        monitorState.status = "unconfigured";
        monitorState.lastPingAt = nowIso;
        monitorState.lastPingSource = source;
        monitorState.lastError = "Chưa cấu hình biến PHOTOBOOTH_SERVER_URL trên Cloudflare";
        await saveMonitorState();
        return monitorState;
    }

    const t0 = Date.now();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15000);
    try {
        const resp = await fetch(`${serverUrl}/health`, {
            method: "GET",
            headers: { "User-Agent": "Locket-AntiSleep-Cron/1.0" },
            signal: controller.signal
        });
        const latencyMs = Date.now() - t0;
        if (resp.ok) {
            let healthData = null;
            try { healthData = await resp.json(); } catch { }
            monitorState.status = "online";
            monitorState.lastPingAt = nowIso;
            monitorState.lastPingSource = source;
            monitorState.latencyMs = latencyMs;
            monitorState.healthData = healthData;
            monitorState.lastError = null;
            monitorState.pingCount = (monitorState.pingCount || 0) + 1;
            await saveMonitorState();

            if (prevStatus === "offline") {
                await sendTelegram(
                    env,
                    `✅ <b>Server Photobooth đã ONLINE trở lại!</b>\n⏱ Ping: <code>${latencyMs}ms</code>\n🕒 Lúc: <code>${formatVnTime(nowIso)}</code>`
                );
            }
        } else {
            throw new Error(`HTTP ${resp.status}`);
        }
    } catch (err) {
        monitorState.status = "offline";
        monitorState.lastPingAt = nowIso;
        monitorState.lastPingSource = source;
        monitorState.latencyMs = Date.now() - t0;
        monitorState.lastError = err.message;
        monitorState.pingCount = (monitorState.pingCount || 0) + 1;
        await saveMonitorState();

        if (prevStatus !== "offline") {
            await sendTelegram(
                env,
                `🚨 <b>CẢNH BÁO: Server Photobooth NGỦ hoặc LỖI!</b>\n❌ Lỗi: <code>${err.message}</code>\n🌐 URL: <code>${serverUrl}</code>\n🕒 Lúc: <code>${formatVnTime(nowIso)}</code>\n👉 Nhắn <code>/ping</code> để gửi lệnh đánh thức thủ công.`
            );
        }
    } finally {
        clearTimeout(timer);
    }
    return monitorState;
}

function buildStatusMessage(state, serverUrl) {
    const icon = state.status === "online" ? "🟢 ONLINE" : state.status === "offline" ? "🔴 OFFLINE / NGỦ" : "⚪ CHƯA CẤU HÌNH";
    const hd = state.healthData || {};
    const uptimeMin = typeof hd.uptime_sec === "number" ? `${Math.floor(hd.uptime_sec / 60)} phút` : "—";
    const ram = typeof hd.ram_mb === "number" ? `${hd.ram_mb} MB` : "—";
    const rendered = typeof hd.total_rendered === "number" ? `${hd.total_rendered} ảnh` : "—";
    return [
        `📊 <b>TRẠNG THÁI SERVER PHOTOBOOTH 2K</b>`,
        `• Trạng thái: <b>${icon}</b>`,
        `• Server: <code>${serverUrl || "Chưa cài PHOTOBOOTH_SERVER_URL"}</code>`,
        `• Lệnh chống ngủ gần nhất: <code>${formatVnTime(state.lastPingAt)}</code> (${state.lastPingSource || "—"})`,
        `• Độ trễ ping: <code>${state.latencyMs != null ? state.latencyMs + "ms" : "—"}</code>`,
        `• RAM đang dùng: <code>${ram}</code> | Uptime: <code>${uptimeMin}</code>`,
        `• Tổng ảnh 2K đã ghép: <code>${rendered}</code>`,
        state.lastError ? `• Lỗi gần nhất: <code>${state.lastError}</code>` : ""
    ].filter(Boolean).join("\n");
}

function renderDashboardHtml(state, serverUrl, keyParam) {
    const isOnline = state.status === "online";
    const badgeColor = isOnline ? "#16a34a" : state.status === "offline" ? "#dc2626" : "#64748b";
    const badgeText = isOnline ? "ONLINE (Đang thức)" : state.status === "offline" ? "OFFLINE / ĐANG NGỦ" : "CHƯA CẤU HÌNH";
    const hd = state.healthData || {};
    const keyQuery = keyParam ? `?key=${encodeURIComponent(keyParam)}` : "";
    return `<!DOCTYPE html>
<html lang="vi">
<head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Locket Photobooth Dashboard</title>
<style>
  body{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;background:#0f172a;color:#e2e8f0;margin:0;padding:20px}
  .card{max-width:560px;margin:0 auto 16px;background:#1e293b;border-radius:16px;padding:20px;box-shadow:0 8px 24px rgba(0,0,0,.35)}
  h1{font-size:20px;margin:0 0 12px;display:flex;align-items:center;justify-content:space-between}
  .badge{font-size:12px;padding:4px 10px;border-radius:999px;background:${badgeColor};color:#fff;font-weight:700}
  .row{display:flex;justify-content:space-between;padding:8px 0;border-bottom:1px solid #334155;font-size:14px}
  .row:last-child{border-bottom:none}
  .label{color:#94a3b8}
  .val{font-weight:600;text-align:right;word-break:break-all}
  button{width:100%;padding:12px;border:none;border-radius:12px;background:#3b82f6;color:#fff;font-size:15px;font-weight:700;cursor:pointer;margin-top:12px}
  button:active{opacity:.85}
  pre{background:#0f172a;padding:12px;border-radius:10px;overflow-x:auto;font-size:12px;color:#38bdf8;margin:8px 0 0}
</style>
</head>
<body>
  <div class="card">
    <h1>📸 Photobooth 2K Monitor <span class="badge">${badgeText}</span></h1>
    <div class="row"><span class="label">Server hiện tại</span><span class="val">${serverUrl || "Chưa cài PHOTOBOOTH_SERVER_URL"}</span></div>
    <div class="row"><span class="label">Lệnh chống ngủ gần nhất</span><span class="val">${formatVnTime(state.lastPingAt)} (${state.lastPingSource || "—"})</span></div>
    <div class="row"><span class="label">Độ trễ Ping</span><span class="val">${state.latencyMs != null ? state.latencyMs + " ms" : "—"}</span></div>
    <div class="row"><span class="label">RAM đang dùng</span><span class="val">${hd.ram_mb != null ? hd.ram_mb + " MB" : "—"}</span></div>
    <div class="row"><span class="label">Uptime</span><span class="val">${hd.uptime_sec != null ? Math.floor(hd.uptime_sec / 60) + " phút" : "—"}</span></div>
    <div class="row"><span class="label">Tổng ảnh 2K đã ghép</span><span class="val">${hd.total_rendered != null ? hd.total_rendered : "—"}</span></div>
    <div class="row"><span class="label">Tổng số lần chống ngủ</span><span class="val">${state.pingCount || 0}</span></div>
    ${state.lastError ? `<div class="row"><span class="label">Lỗi gần nhất</span><span class="val" style="color:#f87171">${state.lastError}</span></div>` : ""}
    <button onclick="doPing(this)">⚡ Gửi lệnh chống ngủ ngay (Ping Now)</button>
  </div>
  <div class="card">
    <div style="font-weight:700;font-size:15px;margin-bottom:6px">🧾 Lần xử lý Filter / Photobooth gần nhất</div>
    <pre>${JSON.stringify(lastDebugInfo.lastResult || { note: "Chưa có lượt chụp nào trong phiên này" }, null, 2)}</pre>
  </div>
  <script>
    async function doPing(btn){
      btn.disabled=true; btn.textContent="Đang gửi lệnh ping...";
      try { await fetch("/api/ping${keyQuery}", { method:"POST" }); location.reload(); }
      catch(e){ alert("Lỗi: "+e.message); btn.disabled=false; btn.textContent="⚡ Gửi lệnh chống ngủ ngay (Ping Now)"; }
    }
  </script>
</body>
</html>`;
}

// Bộ nhớ đệm ảnh đầu ra trên Edge Isolate (kết hợp cùng caches.default)
const recentGeneratedImages = new Map();

// Danh sách Prompt tối ưu riêng cho FLUX.2 Klein 4B cho toàn bộ 80+ Filter của Locket 2.73.0
const FILTER_PROMPTS = {
    // Celebrate & Party
    disco: "Show the person in the photo with the exact same pose and background, illuminated by vibrant colorful 70s disco party lights and glowing reflections",
    disco_lights: "Show the person in the photo with the exact same pose and background, illuminated by vibrant colorful disco ball lighting and neon party glow",
    princess: "Show the person in the photo with the exact same pose and background, wearing a sparkling silver diamond princess tiara on their head and a pink satin sash",
    cash_money: "Show the person in the photo with the exact same pose and background, with crisp US $100 bills raining down through the air around them",
    slimed: "Show the person in the photo with the exact same pose and background, with bright green glossy Nickelodeon slime splashing over their head and shoulders",
    happy_birthday: "Show the person in the photo with the exact same pose and background, with colorful festive birthday confetti falling through the air around them",
    camera_filter_2026: "Show the person in the photo with the exact same pose and background, surrounded by falling gold and white celebratory confetti",
    new_year_glasses: "Show the person in the photo with the exact same pose and background, wearing festive glittering 2026 New Year party glasses",
    tuxedo: "Show the person in the photo with the exact same pose and background, dressed in a sharp classic black tuxedo with a bow tie",
    camera_filter_tuxedo: "Show the person in the photo with the exact same pose and background, dressed in a sharp classic black tuxedo with a festive party hat",
    fireworks: "Show the person in the photo with the exact same pose and background, with colorful fireworks exploding in the sky behind them",

    // Holidays (Noel, Valentine, Easter, St. Patrick)
    elf: "Show the person in the photo with the exact same pose and background, dressed up in a festive Christmas Elf costume with a green pointed elf hat with red trim and a red and green elf collar",
    elf_cutout: "Show the person in the photo with the exact same pose and background, dressed up in a festive Christmas Elf costume with a green pointed elf hat with red trim and a red and green elf collar",
    camera_filter_elf: "Show the person in the photo with the exact same pose and background, dressed up in a festive Christmas Elf costume with a green pointed elf hat and elf ears",
    santa: "Show the person in the photo with the exact same pose and background, dressed up as Santa Claus with a red velvet Santa hat with white fur trim and a red Santa coat",
    santa_cutout: "Show the person in the photo with the exact same pose and background, dressed up as Santa Claus with a red velvet Santa hat with white fur trim and a red Santa coat",
    camera_filter_santa: "Show the person in the photo with the exact same pose and background, dressed up as Santa Claus with a classic red and white Santa hat and suit",
    frosty: "Show the person in the photo with the exact same pose and background, with realistic winter snow gently covering their hair, shoulders, and the background",
    frosty_cutout: "Show the person in the photo with the exact same pose and background, with realistic winter snow gently covering their hair, shoulders, and the background",
    snow: "Show the person in the photo with the exact same pose and background, with magical winter snowflakes falling around them and snow on their shoulders",
    snowflake: "Show the person in the photo with the exact same pose and background, with magical winter snowflakes falling around them",
    sweet_hearts: "Show the person in the photo with the exact same pose and background, holding a cute pastel pink conversation candy heart that says LOVE YOU",
    candy_hearts: "Show the person in the photo with the exact same pose and background, holding a cute pastel pink conversation candy heart that says BE MINE",
    candy_hearts_filter: "Show the person in the photo with the exact same pose and background, holding a cute pastel pink conversation candy heart that says XOXO",
    heart_tee: "Show the person in the photo with the exact same pose and background, wearing a clean white t-shirt with a cute red heart print",
    roses: "Show the person in the photo with the exact same pose and background, holding a romantic red rose",
    rose_filter: "Show the person in the photo with the exact same pose and background, holding a romantic red rose",
    bearded: "Show the person in the photo with the exact same pose and background, with a neat medium-length ginger beard and matching ginger eyebrows",
    leprechaun: "Show the person in the photo with the exact same pose and background, wearing a festive Irish leprechaun green top hat with a gold buckle and green outfit",
    lucky_face: "Show the person in the photo with the exact same pose and background, with cute subtle freckles across the nose and a small glossy green four-leaf clover sticker on each cheek",
    easter_bunny: "Show the person in the photo with the exact same pose and background, wearing a cute fluffy white Easter Bunny hood with long pink-lined bunny ears leaving their face clearly visible",
    easter_bunney_cutout: "Show the person in the photo with the exact same pose and background, wearing a cute fluffy white Easter Bunny hood with long pink-lined bunny ears leaving their face clearly visible",
    easter_chick: "Show the person in the photo with the exact same pose and background, wearing a cute fluffy bright yellow Easter chick hoodie with a tiny orange beak on the hood above their forehead",
    easter_chick_cutout: "Show the person in the photo with the exact same pose and background, wearing a cute fluffy bright yellow Easter chick hoodie with a tiny orange beak on the hood above their forehead",

    // Cute & Stickers
    flower_crown: "Show the person in the photo with the exact same pose and background, wearing a vibrant crown of fresh colorful wildflowers resting naturally on their head",
    cutesy: "Show the person in the photo with the exact same pose and background, with cute rosy blush on their cheeks, gentle freckles across the nose, and soft kawaii sparkles",
    sticker_face: "Show the person in the photo with the exact same pose and background, with cute colorful glossy heart and star stickers placed playfully across their cheeks and forehead",
    sticker_Face: "Show the person in the photo with the exact same pose and background, with cute colorful glossy heart and star stickers placed playfully across their cheeks and forehead",
    love_bug: "Show the person in the photo with the exact same pose and background, wearing a cute headband with playful antennae topped with bright yellow hearts",
    locket: "Show the person in the photo with the exact same pose and background, wearing a shiny gold heart-shaped locket necklace around their neck",
    kisses: "Show the person in the photo with the exact same pose and background, with playful red lipstick kiss marks on their cheeks",
    baby_tee: "Show the person in the photo with the exact same pose and background, wearing a trendy pastel yellow fitted t-shirt",

    // Costumes
    cowboy: "Show the person in the photo with the exact same pose and background, wearing a classic brown leather Western cowboy hat and a denim jacket with a red paisley bandana",
    cowboy_cowgirl: "Show the person in the photo with the exact same pose and background, wearing a classic brown leather Western cowboy hat and a western jacket with a bandana",
    giraffe: "Show the person in the photo with the exact same pose and background, wearing a cute plush giraffe onesie hoodie with giraffe pattern and small giraffe ears on the hood",
    wedding: "Show the person in the photo with the exact same pose and background, dressed in elegant formal wedding attire with a white tuxedo or white bridal veil",
    clown: "Show the person in the photo with the exact same pose and background, wearing a colorful rainbow curly clown wig, a bright red foam clown nose, and a playful circus collar",
    founding_father: "Show the person in the photo with the exact same pose and background, wearing a classic 18th-century white powdered curly colonial wig",
    Founding_father: "Show the person in the photo with the exact same pose and background, wearing a classic 18th-century white powdered curly colonial wig",

    // Looks & Hair
    bye_brows: "Show the person in the photo with the exact same pose and background, with their eyebrows smoothly removed while keeping their face and expression identical",
    no_eyebrows: "Show the person in the photo with the exact same pose and background, with their eyebrows smoothly removed while keeping their face and expression identical",
    braces: "Show the person in the photo with the exact same pose and background, wearing shiny metallic orthodontic braces with colorful bands on their teeth",
    tatted: "Show the person in the photo with the exact same pose and background, with cool artistic temporary tattoos on their cheeks and neck",
    beard: "Show the person in the photo with the exact same pose and background, with a full, well-groomed thick beard and mustache added naturally to their face",
    buns: "Show the person in the photo with the exact same pose and background, with their hair styled into two cute symmetrical space buns on top of their head",
    mohawk: "Show the person in the photo with the exact same pose and background, sporting a bold punk rock spiky mohawk hairstyle",
    bob_cut: "Show the person in the photo with the exact same pose and background, with their hair styled into a sleek chin-length classic bob haircut",
    bowling_ball: "Show the person in the photo with the exact same pose and background, with a completely smooth shiny bald head while keeping their face identical",
    bowling_Ball: "Show the person in the photo with the exact same pose and background, with a completely smooth shiny bald head while keeping their face identical",
    blonde_bleached: "Show the person in the photo with the exact same pose and background, with trendy platinum bleached blonde buzz-cut hair",
    silver_fox: "Show the person in the photo with the exact same pose and background, with sleek metallic platinum silver hair",

    // Goofy & Fun
    looks_maxxing: "Show the person in the photo with the exact same pose and background, with an ultra-sharp chiseled supermodel jawline and defined cheekbones",
    influencer: "Show the person in the photo with the exact same pose and background, with ultra-glamorous beauty influencer makeup, glowing highlighter, and glossy lips",
    toothless: "Show the person in the photo with the exact same pose and background, with a funny goofy gap where one front tooth is missing",
    okay_wig: "Show the person in the photo with the exact same pose and background, wearing a bright neon orange straight bob wig",
    wig: "Show the person in the photo with the exact same pose and background, wearing a vibrant neon pink straight-hair wig",
    fire_breather: "Show the person in the photo with the exact same pose and background, with a dramatic theatrical flame effect glowing in front of them",
    fire_breathing: "Show the person in the photo with the exact same pose and background, with a dramatic dragon flame effect glowing in front of them",
    frame_mog: "Show the person in the photo with the exact same pose and background, with broad athletic bodybuilder shoulders in a red gym tank top",

    // Movies, Pop Culture & Fantasy
    practical_magic: "Show the person in the photo with the exact same pose and background, surrounded by magical glowing purple and gold witchy sparkles and enchanted moonlight",
    wizard: "Show the person in the photo with the exact same pose and background, dressed as a Hogwarts wizard wearing a dark magical robe, house scarf, and holding a glowing magic wand",
    wuthering_heights: "Show the person in the photo with the exact same pose and background, dressed in dramatic Victorian period romance attire on a misty moor",
    stranger_things: "Show the person in the photo with the exact same pose and background, styled in 1980s retro Hawkins fashion with dramatic neon synthwave lighting",
    Stranger_things: "Show the person in the photo with the exact same pose and background, styled in 1980s retro Hawkins fashion with dramatic neon synthwave lighting",
    survivor: "Show the person in the photo with the exact same pose and background, wearing a tropical island Survivor buff headband in an outdoor adventure setting",
    pop_star: "Show the person in the photo with the exact same pose and background, dressed as a glamorous stage pop star with glittering concert outfit and microphone",
    royalty: "Show the person in the photo with the exact same pose and background, dressed in royal king or queen regalia with a golden jeweled crown and velvet cape",
    reality_tv: "Show the person in the photo with the exact same pose and background, styled like a glamorous reality TV star with dramatic lighting",
    ogre: "Show the person in the photo with the exact same pose and background, playfully styled as a friendly green fantasy ogre with ogre ears and a rustic vest",
    superman: "Show the person in the photo with the exact same pose and background, wearing a classic blue and red superhero suit with a flowing red cape",
    fairytale: "Show the person in the photo with the exact same pose and background, dressed as fairytale royalty in an enchanted glowing forest setting",
    glam: "Show the person in the photo with the exact same pose and background, with red-carpet Hollywood glamour makeup and sparkling lighting",

    // Decades & Transformations
    seventies: "Show the person in the photo with the exact same pose and background, styled in groovy 1970s vintage fashion and warm retro film tones",
    eighties: "Show the person in the photo with the exact same pose and background, styled in bold 1980s neon retro fashion and hairstyle",
    nineties: "Show the person in the photo with the exact same pose and background, styled in iconic 1990s vintage streetwear fashion",
    two_thousands: "Show the person in the photo with the exact same pose and background, styled in trendy Y2K 2000s fashion and metallic aesthetic",
    two_thousand_tens: "Show the person in the photo with the exact same pose and background, styled in 2010s hipster aesthetic fashion",
    cow: "Show the person in the photo with the exact same pose and background, wearing a funny cute plush cow hood with black-and-white cow spots and little horns",
    old_person: "Show the person in the photo with the exact same pose and background, aged into a wise elderly version of themselves with silver hair and gentle wrinkles",
    little_kid: "Show the person in the photo with the exact same pose and background, with a cute cheerful cartoon-like youthful glow and playful colorful cap",
    teenager: "Show the person in the photo with the exact same pose and background, styled in trendy varsity jacket collegiate fashion",
    zombie: "Show the person in the photo with the exact same pose and background, with playful Halloween zombie movie makeup and spooky green lighting",
    pirate: "Show the person in the photo with the exact same pose and background, dressed as a Caribbean pirate captain with a tricorn pirate hat and bandana",
    supermodel: "Show the person in the photo with the exact same pose and background, styled like a high-fashion runway supermodel with editorial studio lighting",
    goth: "Show the person in the photo with the exact same pose and background, styled in dark romantic gothic fashion with black velvet and silver accessories",
    spider: "Show the person in the photo with the exact same pose and background, with a cool realistic Halloween prop spider resting on their shoulder",
    rain: "Show the person in the photo with the exact same pose and background, in a cinematic pouring rain scene with water droplets and dramatic reflections",
    fire: "Show the person in the photo with the exact same pose and background, with cinematic fiery orange sparks and warm dramatic flames glowing in the background",
    underwater: "Show the person in the photo with the exact same pose and background, as if submerged in clear tropical blue underwater light with floating bubbles",
    lava: "Show the person in the photo with the exact same pose and background, with glowing volcanic magma cracks and embers in the background",
    jungle: "Show the person in the photo with the exact same pose and background, with lush tropical jungle vines and exotic leaves surrounding the background",
    aliens: "Show the person in the photo with the exact same pose and background, with a glowing sci-fi UFO hovering in the background sky",
    video_game: "Show the person in the photo with the exact same pose and background, rendered in vibrant 3D Fortnite video game cel-shaded art style",
    blocks: "Show the person in the photo with the exact same pose and background, rendered in colorful blocky Minecraft voxel art style",
    watercolor: "Show the person in the photo with the exact same pose and background, rendered as a soft artistic watercolor painting with visible brush strokes",
    golden_hour: "Show the person in the photo with the exact same pose and background, bathed in warm golden hour sunset light with soft glowing lens flare",
    ghost: "Show the person in the photo with the exact same pose and background, with a cute translucent classic bedsheet ghost floating subtly in the background",

    // VIP Stickers (AI-powered)
    stk_gold_crown: "Show the person in the photo with the exact same pose and background, wearing a luxurious royal gold crown with sparkling jewels on their head",
    stk_sweet_valentine: "Show the person in the photo with the exact same pose and background, surrounded by floating pink and red glowing Valentine hearts and soft romantic bokeh",
    stk_christmas_bell: "Show the person in the photo with the exact same pose and background, wearing a festive Christmas Santa hat with golden jingle bells and warm holiday lights",
    stk_tet_mai: "Show the person in the photo with the exact same pose and background, surrounded by blooming yellow Lunar New Year apricot blossoms and festive red lucky envelopes",
    stk_halloween_pumpkin: "Show the person in the photo with the exact same pose and background, with glowing jack-o-lantern Halloween pumpkins and spooky purple candlelight around them",
    stk_midautumn_rabbit: "Show the person in the photo with the exact same pose and background, with glowing colorful Mid-Autumn lanterns and a cute white jade rabbit on their shoulder",

    // Weather AI fallback (không nhuộm xanh, không bịa thêm người)
    ai_blizzard_snow: "Keep all people, faces, poses, objects, and original natural lighting completely unchanged. Only add delicate pure white snow crystals softly falling in the air with natural depth and zero color tint",
    ai_scorching_sun: "Keep all people, faces, poses, objects, and background completely unchanged. Only add natural warm golden sunlight beams and soft optical lens flare from the top corner"
};

const PURE_SELFIE_ANCHOR_PROMPT = "Edit image 0: Keep the person in image 0 on the left with their exact same face, expression, hair, pose, outfit, and background unchanged. Place the person from image 1 right beside them on the right side wearing a simple casual black t-shirt, matching the exact same head size and eye level as the person in image 0, leaning in close shoulder-to-shoulder smiling naturally at the camera for a candid two-person smartphone selfie matching the exact lighting, shadows, and camera grain of image 0.";

const AI_SELFIE_REFS = {
    ai_selfie_chutich: "https://vincenttrick.pages.dev/assets/ai_refs/ai_selfie_chutich.jpg",
    ai_selfie_quanghung: "https://vincenttrick.pages.dev/assets/ai_refs/ai_selfie_quanghung.jpg",
    ai_selfie_hieuthuhai: "https://vincenttrick.pages.dev/assets/ai_refs/ai_selfie_hieuthuhai.jpg",
    ai_selfie_rhyder: "https://vincenttrick.pages.dev/assets/ai_refs/ai_selfie_rhyder.jpg",
    ai_selfie_duongdomic: "https://vincenttrick.pages.dev/assets/ai_refs/ai_selfie_duongdomic.jpg",
    ai_selfie_isaac: "https://vincenttrick.pages.dev/assets/ai_refs/ai_selfie_isaac.jpg",
    ai_selfie_quanap: "https://vincenttrick.pages.dev/assets/ai_refs/ai_selfie_quanap.jpg",
    ai_selfie_negav: "https://vincenttrick.pages.dev/assets/ai_refs/ai_selfie_negav.jpg"
};

const REFERENCE_IMAGE_FILTERS = {
    ai_driver_grab: {
        refUrl: "https://vincenttrick.pages.dev/assets/ai_refs/jacket_grab_ref.jpg",
        prompt: "Edit image 0: Keep the person in image 0 with the exact same face, hair, head, pose, and background. Do NOT add any helmet or hat. Only replace their top clothing with the exact emerald green and black zip-up windbreaker jacket from image 1 with a crisp white horizontal chest stripe, black shoulder panels, and front zipper, matching image 0 lighting."
    },
    ai_driver_be: {
        refUrl: "https://vincenttrick.pages.dev/assets/ai_refs/jacket_be.jpg",
        prompt: "Edit image 0: Keep the person in image 0 with the exact same face, hair, head, pose, hands, and background. Do NOT add any helmet, cap, or headwear. Only replace their shirt or top clothing with the exact two-tone golden yellow and dark navy blue zip-up windbreaker jacket from image 1: bright golden yellow upper chest and sleeves, dark navy blue lower torso and standing collar, small yellow-and-black 'be' logo badge on the left chest, fitting naturally with realistic folds and matching image 0 lighting."
    },
    ai_driver_xanhsm: {
        refUrl: "https://vincenttrick.pages.dev/assets/ai_refs/jacket_xanhsm.jpg",
        prompt: "Edit image 0: Keep the person in image 0 with the exact same face, hair, head, pose, hands, and background. Do NOT add any helmet, cap, or headwear. Only replace their shirt or top clothing with the exact cyan turquoise zip-up windbreaker jacket from image 1: bright cyan turquoise body and sleeves, dark navy-teal standing collar and cuffs, white 'Xanh SM' logo on the left chest, and front zipper, fitting naturally with realistic folds and matching image 0 lighting."
    },
    ai_driver_shopeefood: {
        refUrl: "https://vincenttrick.pages.dev/assets/ai_refs/jacket_shopeefood.jpg",
        prompt: "Edit image 0: Keep the person in image 0 with the exact same face, hair, head, pose, and background. Do NOT add any helmet or hat. Only replace their top clothing with the exact bright orange-red zip-up sporty windbreaker jacket from image 1 with white collar and cuff trim and black front zipper, matching image 0 lighting."
    }
};

function extractSafeRequestSchema(obj, prefix = "", depth = 0) {
    if (!obj || typeof obj !== "object" || depth > 4) return {};
    const schema = {};
    for (const key of Object.keys(obj)) {
        const path = prefix ? `${prefix}.${key}` : key;
        const val = obj[key];
        if (val === null) {
            schema[path] = "null";
        } else if (Array.isArray(val)) {
            schema[path] = `array(len=${val.length})`;
        } else if (typeof val === "object") {
            Object.assign(schema, extractSafeRequestSchema(val, path, depth + 1));
        } else if (typeof val === "string") {
            if (val.startsWith("https://") || val.startsWith("http://")) {
                try {
                    const u = new URL(val);
                    schema[path] = `url(${u.protocol}//${u.hostname}${u.searchParams.has("token") ? "?token=..." : ""})`;
                } catch {
                    schema[path] = "url(invalid)";
                }
            } else if (val.startsWith("gs://")) {
                schema[path] = "gs_uri";
            } else if (val.length > 500) {
                schema[path] = `long_string(len=${val.length})`;
            } else {
                schema[path] = path.endsWith("filter_id") || path.endsWith("filterId") || path.endsWith("filter")
                    ? `string(${val.slice(0, 40)})`
                    : `string(len=${val.length})`;
            }
        } else {
            schema[path] = typeof val;
        }
    }
    return schema;
}

function findImageUrl(obj) {
    if (!obj) return null;
    if (typeof obj === "string") {
        if (obj.startsWith("http://") || obj.startsWith("https://")) return obj;
        if (obj.startsWith("gs://")) {
            const parts = obj.slice(5).split("/");
            const bucket = parts[0];
            const path = encodeURIComponent(parts.slice(1).join("/"));
            return `https://firebasestorage.googleapis.com/v0/b/${bucket}/o/${path}?alt=media`;
        }
        return null;
    }
    if (typeof obj === "object") {
        if (obj.image_url && typeof obj.image_url === "string") return findImageUrl(obj.image_url);
        if (obj.imageUrl && typeof obj.imageUrl === "string") return findImageUrl(obj.imageUrl);
        if (obj.url && typeof obj.url === "string") return findImageUrl(obj.url);
        for (const key of Object.keys(obj)) {
            if (key === "referenceImageUrl" || key === "referenceImageBase64") continue;
            const found = findImageUrl(obj[key]);
            if (found) return found;
        }
    }
    return null;
}

function findBase64Image(obj) {
    if (!obj) return null;
    if (typeof obj === "string") {
        if (
            obj.length > 500 &&
            !obj.startsWith("http://") &&
            !obj.startsWith("https://") &&
            !obj.startsWith("gs://") &&
            !obj.startsWith("eyJ") &&
            !/\s/.test(obj.slice(0, 200))
        ) {
            return obj;
        }
        return null;
    }
    if (typeof obj === "object") {
        for (const key of Object.keys(obj)) {
            if (key === "prompt" || key === "userInput" || key === "referenceImageBase64" || key === "referenceImageUrl") continue;
            const found = findBase64Image(obj[key]);
            if (found) return found;
        }
    }
    return null;
}

function findFilterId(obj) {
    if (!obj) return "normal";
    if (typeof obj === "object") {
        if (obj.filter_id && typeof obj.filter_id === "string") return obj.filter_id;
        if (obj.filterId && typeof obj.filterId === "string") return obj.filterId;
        if (obj.filter && typeof obj.filter === "string") return obj.filter;
        if (obj.id && typeof obj.id === "string") return obj.id;
        for (const key of Object.keys(obj)) {
            if (typeof obj[key] === "object") {
                const found = findFilterId(obj[key]);
                if (found && found !== "normal") return found;
            }
        }
    }
    return "normal";
}

function findPrompt(obj) {
    if (!obj) return null;
    if (typeof obj === "object") {
        if (obj.prompt && typeof obj.prompt === "string") return obj.prompt;
        for (const key of Object.keys(obj)) {
            if (typeof obj[key] === "object") {
                const found = findPrompt(obj[key]);
                if (found) return found;
            }
        }
    }
    return null;
}

function getImageFormat(bytes) {
    if (
        bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 &&
        bytes[2] === 0x4E && bytes[3] === 0x47 && bytes[4] === 0x0D &&
        bytes[5] === 0x0A && bytes[6] === 0x1A && bytes[7] === 0x0A
    ) return { extension: "png", contentType: "image/png" };
    if (
        bytes.length >= 3 && bytes[0] === 0xFF && bytes[1] === 0xD8 &&
        bytes[2] === 0xFF
    ) return { extension: "jpg", contentType: "image/jpeg" };
    if (
        bytes.length >= 12 && bytes[0] === 0x52 && bytes[1] === 0x49 &&
        bytes[2] === 0x46 && bytes[3] === 0x46 && bytes[8] === 0x57 &&
        bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50
    ) return { extension: "webp", contentType: "image/webp" };
    return { extension: "jpg", contentType: "image/jpeg" };
}

async function cacheGeneratedImageOnEdge(origin, imageBytes, imageFormat, env) {
    const bytes = imageBytes instanceof Uint8Array ? imageBytes : new Uint8Array(imageBytes);
    const id = `${Date.now()}_${Math.random().toString(36).slice(2, 10)}.${imageFormat.extension}`;
    const selfUrl = `${origin}/uploads/ai-filters/${id}`;

    recentGeneratedImages.set(id, {
        bytes,
        contentType: imageFormat.contentType,
        createdAt: Date.now()
    });
    if (recentGeneratedImages.size > 40) {
        const oldestKey = recentGeneratedImages.keys().next().value;
        recentGeneratedImages.delete(oldestKey);
    }

    const tasks = [];
    try {
        if (typeof caches !== "undefined" && caches.default) {
            const cacheResp = new Response(bytes, {
                headers: {
                    "Content-Type": imageFormat.contentType,
                    "Cache-Control": "public, max-age=86400",
                    "Access-Control-Allow-Origin": "*"
                }
            });
            tasks.push(caches.default.put(new Request(selfUrl), cacheResp).catch(() => { }));
        }
    } catch { }

    if (env?.ONE_TIME_LINKS) {
        tasks.push(
            env.ONE_TIME_LINKS.put(`aiimg:${id}`, bytes, {
                expirationTtl: 3600,
                metadata: { contentType: imageFormat.contentType }
            }).catch(() => { })
        );
    }
    if (tasks.length > 0) {
        await Promise.all(tasks);
    }

    return selfUrl;
}

async function uploadToImgdbWithFallback(origin, imageBytes, imageFormat, env) {
    // Ưu tiên lưu trực tiếp lên Cloudflare KV + Edge Cache (~30ms, ổn định 99.99% tại VN, bỏ hẳn imgdb.io chậm/hay lỗi đăng lại)
    const selfHostedUrl = await cacheGeneratedImageOnEdge(origin, imageBytes, imageFormat, env);
    if (env?.ONE_TIME_LINKS) {
        return selfHostedUrl;
    }

    // Chỉ dùng imgdb.io làm phương án dự phòng nếu chưa gắn KV Namespace
    const bytes = imageBytes instanceof Uint8Array ? imageBytes : new Uint8Array(imageBytes);
    try {
        const form = new FormData();
        form.append(
            "file",
            new Blob([bytes], { type: imageFormat.contentType }),
            `filter.${imageFormat.extension}`
        );
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 3000);
        try {
            const response = await fetch("https://imgdb.io/api/v1/upload?ttl=86400", {
                method: "POST",
                body: form,
                signal: controller.signal
            });
            if (response.ok) {
                const result = await response.json();
                if (typeof result?.url === "string" && result.url.startsWith("https://imgdb.io/")) {
                    return result.url;
                }
            }
        } finally {
            clearTimeout(timer);
        }
    } catch (e) {
        console.warn("imgdb upload fallback to self-hosted Edge Cache:", e.message);
    }

    return selfHostedUrl;
}

const STUDIO_MAX_CAPTIONS = 5;
const STUDIO_MAX_PB_SUGGEST_PER_DAY = 2;
const STUDIO_MAX_MUTATIONS_PER_5MIN = 8;
const STUDIO_HEX_RE = /^#[0-9A-Fa-f]{6}$/;
const STUDIO_ORIGIN_RE = /^https:\/\/([a-z0-9-]+\.)?vincenttrick\.pages\.dev$/i;

function isValidImageMagic(buf) {
    if (!buf || buf.length < 12) return false;
    // JPEG: FF D8 FF
    if (buf[0] === 0xFF && buf[1] === 0xD8 && buf[2] === 0xFF) return true;
    // PNG: 89 50 4E 47
    if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4E && buf[3] === 0x47) return true;
    // GIF: 47 49 46 38
    if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38) return true;
    // WebP: RIFF....WEBP
    if (buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46 && buf[8] === 0x57 && buf[9] === 0x45 && buf[10] === 0x42 && buf[11] === 0x50) return true;
    return false;
}

async function checkStudioMutationSecurity(request, env, ip, cid, extraHeaders) {
    // 1. Chỉ cho phép POST/DELETE đi qua Cloudflare Pages Proxy cùng origin (chặn gọi thẳng workers.dev)
    const hop = (request.headers.get("x-studio-hop") || "").trim();
    if (hop !== "vincent-pages-v1") {
        return studioJson({ error: "Truy cập trực tiếp bị từ chối." }, 403, extraHeaders);
    }
    const origin = (request.headers.get("origin") || "").trim();
    if (origin && !STUDIO_ORIGIN_RE.test(origin)) {
        return studioJson({ error: "Nguồn yêu cầu không hợp lệ." }, 403, extraHeaders);
    }
    // 2. Kiểm tra danh sách chặn từ Admin Telegram (7 ngày)
    const [banIp, banCid] = await Promise.all([
        env.ONE_TIME_LINKS.get(`cap:ban:i:${ip}`),
        env.ONE_TIME_LINKS.get(`cap:ban:c:${cid}`)
    ]);
    if (banIp || banCid) {
        return studioJson({ error: "Thiết bị của bạn đã bị tạm khóa gửi yêu cầu." }, 403, extraHeaders);
    }
    // 3. Rate-limit trượt 5 phút (tối đa 8 thao tác POST/DELETE mỗi 5 phút theo IP và cid)
    const [rlIpRaw, rlCidRaw] = await Promise.all([
        env.ONE_TIME_LINKS.get(`cap:rl:i:${ip}`),
        env.ONE_TIME_LINKS.get(`cap:rl:c:${cid}`)
    ]);
    const rlIp = Number(rlIpRaw || "0");
    const rlCid = Number(rlCidRaw || "0");
    if (Math.max(rlIp, rlCid) >= STUDIO_MAX_MUTATIONS_PER_5MIN) {
        return studioJson({ error: "Bạn thao tác quá nhanh. Vui lòng thử lại sau 5 phút." }, 429, extraHeaders);
    }
    await Promise.all([
        env.ONE_TIME_LINKS.put(`cap:rl:i:${ip}`, String(rlIp + 1), { expirationTtl: 300 }),
        env.ONE_TIME_LINKS.put(`cap:rl:c:${cid}`, String(rlCid + 1), { expirationTtl: 300 })
    ]);
    return null;
}

function getStudioCookie(request, name) {
    const raw = request.headers.get("cookie") || "";
    for (const part of raw.split(";")) {
        const idx = part.indexOf("=");
        if (idx === -1) continue;
        if (part.slice(0, idx).trim() === name) return part.slice(idx + 1).trim();
    }
    return "";
}

const STUDIO_IP_RE = /^[0-9a-fA-F:.]{7,45}$/;

function getStudioClientIp(request) {
    const hop = (request.headers.get("x-studio-hop") || "").trim();
    const fwd = (request.headers.get("x-studio-client-ip") || "").trim();
    if (hop === "vincent-pages-v1" && STUDIO_IP_RE.test(fwd)) return fwd;
    return (request.headers.get("cf-connecting-ip") || "unknown").trim().slice(0, 64);
}

function studioJson(data, status = 200, extraHeaders = {}) {
    return new Response(JSON.stringify(data), {
        status,
        headers: Object.assign({
            "Content-Type": "application/json; charset=utf-8",
            "Cache-Control": "no-store",
            "Access-Control-Allow-Origin": "*"
        }, extraHeaders)
    });
}

function toLocketOverlayItem(c) {
    const cap = {
        type: "static_content",
        text: c.text,
        text_color: c.text_color,
        max_lines: c.max_lines === 2 ? 2 : 1,
        background: { colors: c.colors }
    };
    if (c.icon && c.icon.type === "emoji" && c.icon.data) {
        cap.icon = { type: "emoji", data: c.icon.data };
    }
    return {
        overlay_id: `caption:user_${c.id}`,
        source: "remote",
        caption: cap
    };
}

async function loadStudioCaptions(env, cid) {
    if (!cid || !env?.ONE_TIME_LINKS) return [];
    try {
        const raw = await env.ONE_TIME_LINKS.get(`cap:user:${cid}`);
        const arr = raw ? JSON.parse(raw) : [];
        return Array.isArray(arr) ? arr : [];
    } catch {
        return [];
    }
}

async function recordStudioIndex(env, cid) {
    if (!cid || !env?.ONE_TIME_LINKS) return;
    try {
        const raw = await env.ONE_TIME_LINKS.get("cap:index");
        const arr = raw ? JSON.parse(raw) : [];
        const list = Array.isArray(arr) ? arr.filter((x) => x !== cid) : [];
        list.push(cid);
        await env.ONE_TIME_LINKS.put("cap:index", JSON.stringify(list.slice(-100)));
    } catch { }
}

async function handleStudioRequest(request, env, url) {
    if (!env?.ONE_TIME_LINKS) {
        return studioJson({ error: "KV chưa cấu hình" }, 503);
    }
    const sub = url.pathname.slice("/studio/".length);
    const ip = getStudioClientIp(request);

    // 1. Locket Auto-Sync (Shadowrocket & VPS DNS): GET /studio/sync?fid=<fid>
    if (sub === "sync" && request.method === "GET") {
        const rawCip = (url.searchParams.get("cip") || "").trim();
        const effectiveIp = (ip === "168.138.183.200" && /^[0-9a-fA-F:.]{7,45}$/.test(rawCip)) ? rawCip : ip;
        const rawFid = (url.searchParams.get("fid") || "").trim();
        const fid = /^[A-Za-z0-9_-]{8,80}$/.test(rawFid) ? rawFid : "";
        let cid = "";
        let list = [];
        if (fid) {
            await env.ONE_TIME_LINKS.put(`cap:ip2fid:${effectiveIp}`, fid, { expirationTtl: 900 });
            cid = (await env.ONE_TIME_LINKS.get(`cap:fid2cid:${fid}`)) || "";
            if (cid) list = await loadStudioCaptions(env, cid);
        }
        // Nếu fid chưa ghép hoặc cid đang trỏ tới máy rỗng -> tìm cid có caption gần nhất trên cùng IP
        if (list.length === 0) {
            const pendingCid = (await env.ONE_TIME_LINKS.get(`cap:ip2cid:${effectiveIp}`)) || "";
            if (pendingCid && pendingCid !== cid) {
                const pList = await loadStudioCaptions(env, pendingCid);
                if (pList.length > 0) {
                    cid = pendingCid;
                    list = pList;
                }
            }
        }
        if (list.length === 0) {
            const ipMapRaw = await env.ONE_TIME_LINKS.get(`cap:ip_cids:${effectiveIp}`);
            const ipCids = ipMapRaw ? JSON.parse(ipMapRaw) : [];
            const lists = await Promise.all(ipCids.map((cand) => loadStudioCaptions(env, cand)));
            for (let i = ipCids.length - 1; i >= 0; i--) {
                if (lists[i].length > 0) {
                    cid = ipCids[i];
                    list = lists[i];
                    break;
                }
            }
        }
        if (fid && cid && list.length > 0) {
            await env.ONE_TIME_LINKS.put(`cap:fid2cid:${fid}`, cid);
            await env.ONE_TIME_LINKS.put(`cap:cid2fid:${cid}`, fid);
        }
        return studioJson({
            ok: true,
            linked: Boolean(cid),
            captions: list.slice(0, STUDIO_MAX_CAPTIONS).map(toLocketOverlayItem)
        });
    }

    // Xác định/cấp cookie vt_cid cho Web Mini (/caption)
    let cid = getStudioCookie(request, "vt_cid");
    let setCookieHeader = "";
    if (!/^[a-f0-9]{12,32}$/i.test(cid)) {
        cid = randomHex(8);
        setCookieHeader = `vt_cid=${cid}; Max-Age=31536000; Path=/; HttpOnly; Secure; SameSite=Lax`;
    }
    const extraHeaders = setCookieHeader ? { "Set-Cookie": setCookieHeader } : {};

const STUDIO_IPV4_RE = /^(?:\d{1,3}\.){3}\d{1,3}$/;

function extractValidIpv4(raw) {
    const s = String(raw || "").trim();
    return STUDIO_IPV4_RE.test(s) ? s : "";
}

    // 2. Lấy trạng thái máy hiện tại & tự ghép với fid Locket (hỗ trợ cả IPv6 lẫn IPv4 cho 4G/5G & Wi-Fi dual-stack)
    if (sub === "me" && request.method === "GET") {
        const clientIpv4 = extractValidIpv4(url.searchParams.get("ipv4"));
        const lookupIps = clientIpv4 && clientIpv4 !== ip ? [ip, clientIpv4] : [ip];

        let captions = await loadStudioCaptions(env, cid);
        const fidLookups = await Promise.all(lookupIps.map((k) => env.ONE_TIME_LINKS.get(`cap:ip2fid:${k}`)));
        const recentFid = fidLookups.find(Boolean) || "";

        // Nếu trình duyệt này chưa có caption, tự nhận lại cid đang có caption trên cùng mạng (tránh mở PC ghi đè iPhone)
        if (captions.length === 0) {
            let adoptedCid = recentFid ? ((await env.ONE_TIME_LINKS.get(`cap:fid2cid:${recentFid}`)) || "") : "";
            if (!adoptedCid) {
                const ipCidLookups = await Promise.all(lookupIps.map((k) => env.ONE_TIME_LINKS.get(`cap:ip2cid:${k}`)));
                adoptedCid = ipCidLookups.find(Boolean) || "";
            }
            if (adoptedCid && adoptedCid !== cid) {
                const adoptedCaps = await loadStudioCaptions(env, adoptedCid);
                if (adoptedCaps.length > 0) {
                    cid = adoptedCid;
                    captions = adoptedCaps;
                    extraHeaders["Set-Cookie"] = `vt_cid=${cid}; Max-Age=31536000; Path=/; HttpOnly; Secure; SameSite=Lax`;
                }
            }
        }
        let fid = (await env.ONE_TIME_LINKS.get(`cap:cid2fid:${cid}`)) || "";
        if (captions.length > 0) {
            await Promise.all(lookupIps.map((k) => env.ONE_TIME_LINKS.put(`cap:ip2cid:${k}`, cid, { expirationTtl: 1800 })));
            if (!fid && recentFid) {
                fid = recentFid;
                await Promise.all([
                    env.ONE_TIME_LINKS.put(`cap:fid2cid:${fid}`, cid),
                    env.ONE_TIME_LINKS.put(`cap:cid2fid:${cid}`, fid)
                ]);
            }
        } else if (!fid && recentFid) {
            fid = recentFid;
            await Promise.all([
                env.ONE_TIME_LINKS.put(`cap:fid2cid:${fid}`, cid),
                env.ONE_TIME_LINKS.put(`cap:cid2fid:${cid}`, fid)
            ]);
        }
        const pbUsedCid = Number((await env.ONE_TIME_LINKS.get(`cap:pb_lim:c:${cid}`)) || "0");
        const pbUsedIp = Number((await env.ONE_TIME_LINKS.get(`cap:pb_lim:i:${ip}`)) || "0");
        const suggestLeft = Math.max(0, STUDIO_MAX_PB_SUGGEST_PER_DAY - Math.max(pbUsedCid, pbUsedIp));
        return studioJson({
            ok: true,
            cid: cid.slice(0, 8),
            linked: Boolean(fid),
            limit: STUDIO_MAX_CAPTIONS,
            used: captions.length,
            captions,
            suggestLimit: STUDIO_MAX_PB_SUGGEST_PER_DAY,
            suggestLeft
        }, 200, extraHeaders);
    }

    // 3. Tạo hoặc sửa Caption riêng tư (tối đa 5/máy & 5/IP + Rate-Limit 8 lần/5 phút): POST /studio/captions
    if (sub === "captions" && request.method === "POST") {
        const secErr = await checkStudioMutationSecurity(request, env, ip, cid, extraHeaders);
        if (secErr) return secErr;
        const contentLen = Number(request.headers.get("content-length") || "0");
        if (contentLen > 4096) {
            return studioJson({ error: "Dữ liệu quá lớn." }, 413, extraHeaders);
        }
        let body = {};
        try { body = await request.json(); } catch { return studioJson({ error: "Dữ liệu không hợp lệ" }, 400, extraHeaders); }
        const text = String(body.text || "").replace(/[\u0000-\u001F\u007F]/g, "").trim().replace(/\s+/g, " ");
        if (!text || text.length > 45) {
            return studioJson({ error: "Nội dung caption phải từ 1 đến 45 ký tự." }, 400, extraHeaders);
        }
        const colors = Array.isArray(body.colors) ? body.colors.map((c) => String(c || "").trim()).filter((c) => STUDIO_HEX_RE.test(c)).slice(0, 4) : [];
        if (colors.length === 0) {
            return studioJson({ error: "Vui lòng chọn ít nhất 1 mã màu hợp lệ (#RRGGBB)." }, 400, extraHeaders);
        }
        const textColor = STUDIO_HEX_RE.test(String(body.text_color || "").trim()) ? String(body.text_color).trim() : "#FFFFFF";
        const maxLines = Number(body.max_lines) === 2 ? 2 : 1;
        const rawEmoji = body.icon && body.icon.type === "emoji" ? String(body.icon.data || "").trim().slice(0, 8) : "";
        const icon = rawEmoji ? { type: "emoji", data: rawEmoji } : null;

        const list = await loadStudioCaptions(env, cid);
        const editId = /^[a-f0-9]{6,16}$/i.test(String(body.id || "")) ? String(body.id) : "";
        const existingIdx = editId ? list.findIndex((x) => x.id === editId) : -1;

        if (existingIdx === -1) {
            if (list.length >= STUDIO_MAX_CAPTIONS) {
                return studioJson({ error: `Mỗi máy chỉ tạo tối đa ${STUDIO_MAX_CAPTIONS} caption. Hãy xóa bớt mẫu cũ để tạo mẫu mới.` }, 429, extraHeaders);
            }
            // Khóa thêm lớp IP chống xóa cookie/mở ẩn danh spam (song song bằng Promise.all)
            const ipMapRaw = await env.ONE_TIME_LINKS.get(`cap:ip_cids:${ip}`);
            const ipCids = ipMapRaw ? JSON.parse(ipMapRaw) : [];
            const otherCids = ipCids.filter((c) => c !== cid);
            const otherLists = await Promise.all(otherCids.map((c) => loadStudioCaptions(env, c)));
            const ipTotal = list.length + otherLists.reduce((sum, arr) => sum + arr.length, 0);
            if (ipTotal >= STUDIO_MAX_CAPTIONS) {
                return studioJson({ error: `Mạng/thiết bị này đã đạt giới hạn ${STUDIO_MAX_CAPTIONS} caption đang hoạt động.` }, 429, extraHeaders);
            }
            if (!ipCids.includes(cid)) {
                ipCids.push(cid);
                await env.ONE_TIME_LINKS.put(`cap:ip_cids:${ip}`, JSON.stringify(ipCids.slice(-10)), { expirationTtl: 86400 * 30 });
            }
        }

        const item = {
            id: existingIdx >= 0 ? list[existingIdx].id : randomHex(4),
            text,
            text_color: textColor,
            max_lines: maxLines,
            colors,
            icon,
            updatedAt: Date.now()
        };
        if (existingIdx >= 0) list[existingIdx] = item;
        else list.push(item);

        const clientIpv4 = extractValidIpv4(body.ipv4);
        const pairIps = clientIpv4 && clientIpv4 !== ip ? [ip, clientIpv4] : [ip];
        await Promise.all([
            env.ONE_TIME_LINKS.put(`cap:user:${cid}`, JSON.stringify(list)),
            env.ONE_TIME_LINKS.put(`cap:cid2ip:${cid}`, ip, { expirationTtl: 86400 * 7 }),
            ...pairIps.map((k) => env.ONE_TIME_LINKS.put(`cap:ip2cid:${k}`, cid, { expirationTtl: 1800 }))
        ]);
        const fidLookups = await Promise.all(pairIps.map((k) => env.ONE_TIME_LINKS.get(`cap:ip2fid:${k}`)));
        const recentFid = fidLookups.find(Boolean) || "";
        if (recentFid) {
            await Promise.all([
                env.ONE_TIME_LINKS.put(`cap:fid2cid:${recentFid}`, cid),
                env.ONE_TIME_LINKS.put(`cap:cid2fid:${cid}`, recentFid)
            ]);
        }
        await recordStudioIndex(env, cid);

        // Thông báo gọn về Telegram Admin kèm tên máy (nếu đã đặt) + nút quản lý nhanh
        const iconStr = icon ? `${icon.data} ` : "";
        const devName = (await env.ONE_TIME_LINKS.get(`cap:name:${cid}`)) || "";
        const devLabel = devName ? `<b>${escapeHtml(devName)}</b> (<code>${cid.slice(0, 8)}</code>)` : `<code>${cid.slice(0, 8)}</code>`;
        await sendTelegram(
            env,
            `✨ <b>CAPTION RIÊNG TƯ MỚI</b>\n• Nội dung: <b>${escapeHtml(iconStr + text)}</b>\n• Màu nền: <code>${colors.join(" → ")}</code> | Chữ: <code>${textColor}</code>\n• Máy: ${devLabel} (${list.length}/${STUDIO_MAX_CAPTIONS})`,
            {
                inline_keyboard: [
                    [{ text: "📱 Chi tiết máy", callback_data: `studio:dev:${cid}` }, { text: "🗑️ Xóa caption", callback_data: `studio:del:${cid}:${item.id}` }],
                    [{ text: "✏️ Đặt tên máy", callback_data: `studio:rename:${cid}` }, { text: "🚫 Chặn 7 ngày", callback_data: `studio:ban:${cid}` }]
                ]
            }
        );

        return studioJson({ ok: true, item, captions: list, used: list.length, limit: STUDIO_MAX_CAPTIONS }, 200, extraHeaders);
    }

    // 4. Xóa Caption riêng tư (hoàn lại lượt ngay): DELETE /studio/captions?id=<id>
    if (sub === "captions" && request.method === "DELETE") {
        const secErr = await checkStudioMutationSecurity(request, env, ip, cid, extraHeaders);
        if (secErr) return secErr;
        const delId = (url.searchParams.get("id") || "").trim();
        const list = await loadStudioCaptions(env, cid);
        const nextList = list.filter((x) => x.id !== delId);
        await env.ONE_TIME_LINKS.put(`cap:user:${cid}`, JSON.stringify(nextList));
        return studioJson({ ok: true, captions: nextList, used: nextList.length, limit: STUDIO_MAX_CAPTIONS }, 200, extraHeaders);
    }

    // 5. Gửi ảnh mẫu đề xuất khung Photobooth -> kiểm tra magic bytes & đẩy thẳng Telegram sendPhoto
    if (sub === "photobooth-suggest" && request.method === "POST") {
        const secErr = await checkStudioMutationSecurity(request, env, ip, cid, extraHeaders);
        if (secErr) return secErr;
        const contentLen = Number(request.headers.get("content-length") || "0");
        if (contentLen > 2.7 * 1024 * 1024) {
            return studioJson({ error: "Ảnh quá lớn (tối đa 2.5MB)." }, 413, extraHeaders);
        }
        const pbUsedCid = Number((await env.ONE_TIME_LINKS.get(`cap:pb_lim:c:${cid}`)) || "0");
        const pbUsedIp = Number((await env.ONE_TIME_LINKS.get(`cap:pb_lim:i:${ip}`)) || "0");
        if (Math.max(pbUsedCid, pbUsedIp) >= STUDIO_MAX_PB_SUGGEST_PER_DAY) {
            return studioJson({ error: `Mỗi máy chỉ gửi tối đa ${STUDIO_MAX_PB_SUGGEST_PER_DAY} ảnh mẫu/ngày. Hẹn bạn ngày mai nhé!` }, 429, extraHeaders);
        }
        let form;
        try { form = await request.formData(); } catch { return studioJson({ error: "Dữ liệu ảnh không hợp lệ." }, 400, extraHeaders); }
        const photo = form.get("photo");
        if (!photo || typeof photo === "string" || !photo.size) {
            return studioJson({ error: "Vui lòng chọn 1 ảnh mẫu." }, 400, extraHeaders);
        }
        if (!String(photo.type || "").toLowerCase().startsWith("image/")) {
            return studioJson({ error: "Chỉ chấp nhận tệp hình ảnh (JPG/PNG/WebP)." }, 400, extraHeaders);
        }
        if (photo.size > 2.5 * 1024 * 1024) {
            return studioJson({ error: "Ảnh quá lớn (tối đa 2.5MB)." }, 400, extraHeaders);
        }
        const headBytes = new Uint8Array(await photo.slice(0, 16).arrayBuffer());
        if (!isValidImageMagic(headBytes)) {
            return studioJson({ error: "Tệp tải lên không phải ảnh hợp lệ." }, 400, extraHeaders);
        }
        const layout = String(form.get("layout") || "Giữ nguyên mẫu").replace(/[\u0000-\u001F\u007F]/g, "").trim().slice(0, 30);
        const note = String(form.get("note") || "").replace(/[\u0000-\u001F\u007F]/g, "").trim().slice(0, 120);
        const tgCaption = [
            `🖼️ <b>ĐỀ XUẤT KHUNG PHOTOBOOTH MỚI</b>`,
            `• Kiểu khung: <b>${escapeHtml(layout)}</b>`,
            note ? `• Ghi chú: ${escapeHtml(note)}` : "",
            `• Máy gửi: <code>${cid.slice(0, 8)}</code>`
        ].filter(Boolean).join("\n");

        const sent = await sendTelegramPhoto(env, photo, photo.name || "photobooth_sample.jpg", tgCaption, {
            inline_keyboard: [[
                { text: "✅ Nhận làm khung này", callback_data: `studio:pb:ok:${cid.slice(0, 8)}` },
                { text: "❌ Bỏ qua", callback_data: `studio:pb:no:${cid.slice(0, 8)}` }
            ]]
        });
        if (!sent) {
            return studioJson({ error: "Không gửi được ảnh về Admin lúc này, thử lại sau ít phút." }, 502, extraHeaders);
        }
        await env.ONE_TIME_LINKS.put(`cap:pb_lim:c:${cid}`, String(pbUsedCid + 1), { expirationTtl: 86400 });
        await env.ONE_TIME_LINKS.put(`cap:pb_lim:i:${ip}`, String(pbUsedIp + 1), { expirationTtl: 86400 });
        const left = Math.max(0, STUDIO_MAX_PB_SUGGEST_PER_DAY - (Math.max(pbUsedCid, pbUsedIp) + 1));
        return studioJson({ ok: true, suggestLeft: left }, 200, extraHeaders);
    }

    return studioJson({ error: "Not found" }, 404, extraHeaders);
}

function padCell(str, width) {
    const s = String(str || "");
    return s.length >= width ? s.slice(0, width - 1) + "…" : s + " ".repeat(width - s.length);
}

async function sendStudioDeviceList(env) {
    const rawIdx = await env.ONE_TIME_LINKS.get("cap:index");
    const cids = rawIdx ? JSON.parse(rawIdx) : [];
    const revCids = [...cids].reverse().slice(0, 24);
    const metaList = await Promise.all(revCids.map(async (cid) => {
        const [caps, name, fid] = await Promise.all([
            loadStudioCaptions(env, cid),
            env.ONE_TIME_LINKS.get(`cap:name:${cid}`),
            env.ONE_TIME_LINKS.get(`cap:cid2fid:${cid}`)
        ]);
        return { cid, caps, name: (name || "").trim(), linked: Boolean(fid) };
    }));
    const activeDevices = metaList.filter((d) => d.caps.length > 0);
    if (!activeDevices.length) {
        await sendTelegram(env, "💬 Chưa có máy nào tạo custom caption.", {
            inline_keyboard: [[{ text: "⬅️ Về Dashboard", callback_data: "dns:home" }]]
        });
        return;
    }
    const totalCaps = activeDevices.reduce((s, d) => s + d.caps.length, 0);
    const header = "MÁY      | TÊN          | MẪU | GHÉP";
    const sep    = "---------+--------------+-----+-----";
    const tableLines = activeDevices.map((d) => {
        const idCol = padCell(d.cid.slice(0, 8), 8);
        const nameCol = padCell(d.name || "(Chưa tên)", 12);
        const cntCol = padCell(`${d.caps.length}/${STUDIO_MAX_CAPTIONS}`, 3);
        const stCol = d.linked ? "ON" : "--";
        return `${idCol} | ${nameCol} | ${cntCol} | ${stCol}`;
    });
    const text = [
        `💬 <b>QUẢN LÝ CUSTOM CAPTION (${activeDevices.length} máy • ${totalCaps} mẫu)</b>`,
        `<pre>${escapeHtml([header, sep, ...tableLines].join("\n"))}</pre>`,
        `👇 <i>Chọn 1 máy bên dưới để xem chi tiết, đặt tên hoặc xóa caption:</i>`
    ].join("\n");

    const rows = [];
    for (let i = 0; i < activeDevices.length; i += 2) {
        const pair = activeDevices.slice(i, i + 2).map((d) => {
            const label = d.name ? `${d.name.slice(0, 12)} (${d.caps.length})` : `${d.cid.slice(0, 8)} (${d.caps.length})`;
            return { text: `${d.linked ? "🟢" : "⚪"} ${label}`, callback_data: `studio:dev:${d.cid}` };
        });
        rows.push(pair);
    }
    rows.push([{ text: "🔄 Tải lại bảng", callback_data: "studio:list" }, { text: "⬅️ Về Dashboard", callback_data: "dns:home" }]);
    await sendTelegram(env, text, { inline_keyboard: rows });
}

async function sendStudioDeviceDetail(env, cid) {
    const [caps, name, fid] = await Promise.all([
        loadStudioCaptions(env, cid),
        env.ONE_TIME_LINKS.get(`cap:name:${cid}`),
        env.ONE_TIME_LINKS.get(`cap:cid2fid:${cid}`)
    ]);
    const devTitle = name ? `<b>${escapeHtml(name)}</b> (<code>${escapeHtml(cid.slice(0, 8))}</code>)` : `<code>${escapeHtml(cid.slice(0, 8))}</code>`;
    const statusStr = fid ? "🟢 Đã ghép Locket" : "⚪ Chưa ghép Locket";
    const capLines = caps.length
        ? caps.map((it, idx) => {
            const ic = it.icon?.data ? `${it.icon.data} ` : "";
            return `${idx + 1}. <b>${escapeHtml(ic + it.text)}</b>\n    <code>${it.colors.join(" → ")}</code> | Chữ <code>${it.text_color}</code>`;
        })
        : ["<i>(Máy này chưa còn caption nào)</i>"];

    const msg = [
        `📱 <b>CHI TIẾT MÁY ${devTitle}</b>`,
        `• Trạng thái: ${statusStr} (<b>${caps.length}/${STUDIO_MAX_CAPTIONS}</b> mẫu)`,
        ``,
        ...capLines
    ].join("\n");

    const rows = caps.map((it, idx) => {
        const ic = it.icon?.data ? `${it.icon.data} ` : "";
        return [{ text: `🗑️ Xóa #${idx + 1}: ${(ic + it.text).slice(0, 26)}`, callback_data: `studio:del:${cid}:${it.id}` }];
    });
    rows.push([
        { text: "✏️ Đặt tên máy", callback_data: `studio:rename:${cid}` },
        { text: "🚫 Chặn 7 ngày", callback_data: `studio:ban:${cid}` }
    ]);
    rows.push([
        { text: "⬅️ Danh sách máy", callback_data: "studio:list" },
        { text: "🎛️ Dashboard", callback_data: "dns:home" }
    ]);
    await sendTelegram(env, msg, { inline_keyboard: rows });
}

async function handleStudioTelegramCallback(env, cb) {
    const data = String(cb?.data || "");
    const chatId = cb?.message?.chat?.id ? String(cb.message.chat.id) : "";
    if (data === "studio:list") {
        await answerTelegramCallback(env, cb.id, "Đang tải bảng máy...");
        await sendStudioDeviceList(env);
        return;
    }
    if (data.startsWith("studio:dev:")) {
        const cid = data.slice("studio:dev:".length);
        await answerTelegramCallback(env, cb.id, "Chi tiết máy");
        await sendStudioDeviceDetail(env, cid);
        return;
    }
    if (data.startsWith("studio:rename:")) {
        const cid = data.slice("studio:rename:".length);
        await answerTelegramCallback(env, cb.id, "Nhập tên máy mới");
        if (chatId) {
            await env.ONE_TIME_LINKS.put(`tg_pending:${chatId}`, JSON.stringify({ action: "studio_rename", cid }), { expirationTtl: 300 });
        }
        await sendTelegram(env, `✏️ <b>Đặt tên cho máy <code>${escapeHtml(cid.slice(0, 8))}</code>:</b>\nGửi tên người dùng ngay vào khung chat (VD: <code>Trang Mun</code>). Gõ <code>/huy</code> để hủy.`, MAIN_REPLY_KEYBOARD);
        return;
    }
    if (data.startsWith("studio:del:")) {
        const [, , cid, delId] = data.split(":");
        const list = await loadStudioCaptions(env, cid);
        const removed = list.find((x) => x.id === delId);
        const nextList = list.filter((x) => x.id !== delId);
        await env.ONE_TIME_LINKS.put(`cap:user:${cid}`, JSON.stringify(nextList));
        await answerTelegramCallback(env, cb.id, `Đã xóa: ${removed ? removed.text.slice(0, 20) : delId}`);
        await sendStudioDeviceDetail(env, cid);
        return;
    }
    if (data.startsWith("studio:ban:")) {
        const rest = data.slice("studio:ban:".length);
        const sep = rest.indexOf(":");
        const cid = sep >= 0 ? rest.slice(0, sep) : rest;
        const banIp = sep >= 0 ? rest.slice(sep + 1) : ((await env.ONE_TIME_LINKS.get(`cap:cid2ip:${cid}`)) || "");
        const ops = [];
        if (cid) {
            ops.push(env.ONE_TIME_LINKS.put(`cap:ban:c:${cid}`, "1", { expirationTtl: 86400 * 7 }));
            ops.push(env.ONE_TIME_LINKS.delete(`cap:user:${cid}`));
        }
        if (banIp && STUDIO_IP_RE.test(banIp)) {
            ops.push(env.ONE_TIME_LINKS.put(`cap:ban:i:${banIp}`, "1", { expirationTtl: 86400 * 7 }));
        }
        await Promise.all(ops);
        await answerTelegramCallback(env, cb.id, "Đã chặn 7 ngày & xóa caption!");
        await sendTelegram(env, `🚫 Đã chặn máy <code>${escapeHtml(cid.slice(0, 8))}</code> (7 ngày) và xóa sạch caption của máy này.`);
        return;
    }
    if (data.startsWith("studio:pb:")) {
        const parts = data.split(":");
        const act = parts[2];
        const tag = parts[3] || "";
        await answerTelegramCallback(env, cb.id, act === "ok" ? "Đã đánh dấu nhận làm!" : "Đã bỏ qua mẫu này.");
        await sendTelegram(env, act === "ok" ? `✅ Đã nhận làm mẫu khung Photobooth từ máy <code>${escapeHtml(tag)}</code>.` : `❌ Đã bỏ qua mẫu khung từ máy <code>${escapeHtml(tag)}</code>.`);
        return;
    }
    await answerTelegramCallback(env, cb.id, "OK");
}

export default {
    async fetch(request, env, ctx) {
        if (request.method === "OPTIONS") {
            return new Response(null, {
                headers: {
                    "Access-Control-Allow-Origin": "*",
                    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
                    "Access-Control-Allow-Headers": "*"
                }
            });
        }

        const url = new URL(request.url);

        // 0. Vincent Locket Studio API (/studio/* — Caption riêng tư & Đề xuất khung Photobooth)
        if (url.pathname.startsWith("/studio/")) {
            return handleStudioRequest(request, env, url);
        }

        // 1. Endpoint phục vụ ảnh đã lọc từ bộ nhớ đệm Edge Cache / Isolate Map
        if (url.pathname.startsWith("/uploads/ai-filters/")) {
            const id = url.pathname.slice("/uploads/ai-filters/".length);
            const memItem = recentGeneratedImages.get(id);
            if (memItem) {
                return new Response(memItem.bytes, {
                    status: 200,
                    headers: {
                        "Content-Type": memItem.contentType,
                        "Cache-Control": "public, max-age=86400",
                        "Access-Control-Allow-Origin": "*"
                    }
                });
            }
            try {
                if (typeof caches !== "undefined" && caches.default) {
                    const cached = await caches.default.match(new Request(request.url));
                    if (cached) return cached;
                }
            } catch { }
            try {
                if (env?.ONE_TIME_LINKS) {
                    const kvObj = await env.ONE_TIME_LINKS.getWithMetadata(`aiimg:${id}`, { type: "arrayBuffer" });
                    if (kvObj && kvObj.value) {
                        return new Response(kvObj.value, {
                            status: 200,
                            headers: {
                                "Content-Type": kvObj.metadata?.contentType || "image/jpeg",
                                "Cache-Control": "public, max-age=86400",
                                "Access-Control-Allow-Origin": "*"
                            }
                        });
                    }
                }
            } catch { }
            return new Response("Image URL expired or unavailable", { status: 404 });
        }

        // 2. Health check endpoint
        if (url.pathname === "/" || url.pathname === "/health") {
            return new Response(JSON.stringify({
                status: "online",
                service: "Locket Filter Engine",
                mode: "AI-Powered Direct URL Output",
                uptime: new Date().toISOString()
            }), {
                headers: { "Content-Type": "application/json" }
            });
        }

        // 2.1 Endpoint chẩn đoán
        if (url.pathname === "/last-payload") {
            const dashPass = (env?.DASHBOARD_PASS || "").trim();
            const keyParam = url.searchParams.get("key") || "";
            if (!dashPass || keyParam !== dashPass) {
                return new Response("Unauthorized", { status: 401 });
            }
            let dbg = lastDebugInfo;
            if (!dbg.lastResult) {
                const remote = await fetchDebugFromRender(env);
                if (remote && remote.lastResult) dbg = remote;
            }
            return new Response(JSON.stringify({
                lastRequestSchema: dbg.lastRequestSchema,
                lastResult: dbg.lastResult,
                timestamp: dbg.timestamp
            }, null, 2), {
                headers: { "Content-Type": "application/json" }
            });
        }

        // 2.2 Web Dashboard tối giản (/dashboard) + Ping thủ công (/api/ping)
        if (url.pathname.startsWith("/api/admin/")) {
            return handleAdminApi(request, env, url);
        }
        if (url.pathname === "/dashboard" || url.pathname === "/api/ping") {
            const dashPass = (env?.DASHBOARD_PASS || "").trim();
            const keyParam = url.searchParams.get("key") || "";
            if (!dashPass || keyParam !== dashPass) {
                return new Response("Unauthorized. Vui lòng cấu hình DASHBOARD_PASS và thêm ?key=MAT_KHAU vào cuối đường link.", { status: 401 });
            }
            if (url.pathname === "/api/ping") {
                const st = await pingPhotoboothServer(env, "dashboard");
                return new Response(JSON.stringify(st, null, 2), {
                    headers: { "Content-Type": "application/json" }
                });
            }
            const st = await loadMonitorState();
            const serverUrl = getPhotoboothServerUrl(env);
            return new Response(renderDashboardHtml(st, serverUrl, keyParam), {
                headers: { "Content-Type": "text/html; charset=utf-8" }
            });
        }

async function deriveTelegramWebhookSecret(dashPass) {
    const raw = String(dashPass || "").trim();
    if (!raw) return "";
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`vt-tg-hook:${raw}`));
    return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("").slice(0, 48);
}

        // 2.3 Đăng ký Webhook Telegram Bot chỉ với 1 lần mở link (/setup-telegram?key=...)
        if (url.pathname === "/setup-telegram") {
            const dashPass = (env?.DASHBOARD_PASS || "").trim();
            const keyParam = url.searchParams.get("key") || "";
            if (!dashPass || keyParam !== dashPass) {
                return new Response("Unauthorized", { status: 401 });
            }
            const token = (env?.TELEGRAM_BOT_TOKEN || "").trim();
            if (!token) {
                return new Response("Chưa cấu hình biến TELEGRAM_BOT_TOKEN trên Cloudflare Worker.", { status: 400 });
            }
            const webhookUrl = `${url.origin}/telegram`;
            const secretToken = await deriveTelegramWebhookSecret(dashPass);
            const tgResp = await fetch(
                `https://api.telegram.org/bot${token}/setWebhook?url=${encodeURIComponent(webhookUrl)}&secret_token=${encodeURIComponent(secretToken)}`
            );
            const tgJson = await tgResp.json();
            return new Response(JSON.stringify({ webhookUrl, secretProtected: true, telegramResponse: tgJson }, null, 2), {
                headers: { "Content-Type": "application/json" }
            });
        }

        // 2.4 Telegram Bot Webhook (/telegram) — Quản trị Server & Tạo Link 1-Lần (@cuonghym)
        if (url.pathname === "/telegram" && request.method === "POST") {
            const dashPass = (env?.DASHBOARD_PASS || "").trim();
            if (dashPass) {
                const expectedSecret = await deriveTelegramWebhookSecret(dashPass);
                const providedSecret = (request.headers.get("X-Telegram-Bot-Api-Secret-Token") || "").trim();
                if (!providedSecret || providedSecret !== expectedSecret) {
                    return new Response("Forbidden", { status: 403 });
                }
            }
            try {
                const update = await request.json();
                const allowedChatId = (env?.TELEGRAM_CHAT_ID || "").trim();
                const pagesBase = (env?.PAGES_BASE_URL || "https://vincenttrick.pages.dev").trim().replace(/\/+$/, "");

                // Xử lý bấm nút Inline Menu tạo link 1-lần (chỉ Admin TELEGRAM_CHAT_ID)
                if (update?.callback_query) {
                    const cb = update.callback_query;
                    const cbChatId = cb?.message?.chat?.id ? String(cb.message.chat.id) : "";
                    const data = String(cb?.data || "");
                    if (cbChatId && allowedChatId && cbChatId === allowedChatId && data.startsWith("dns:")) {
                        await handleDnsDashboardCallback(env, cb, pagesBase);
                    } else if (cbChatId && allowedChatId && cbChatId === allowedChatId && data.startsWith("studio:")) {
                        await handleStudioTelegramCallback(env, cb);
                    } else if (cbChatId && allowedChatId && cbChatId === allowedChatId && data.startsWith("ai:")) {
                        await handleAiLimitCallback(env, cb);
                    } else if (cbChatId && allowedChatId && cbChatId === allowedChatId && data.startsWith("gen:")) {
                        const scope = data.slice(4);
                        try {
                            if (scope.startsWith("module:")) {
                                await answerTelegramCallback(env, cb.id, "Đã gửi danh sách Module gốc!");
                                await sendDirectModuleLinks(env, pagesBase);
                            } else {
                                await answerTelegramCallback(env, cb.id, "Đã tạo link 1-lần (1 giờ)!");
                                await sendOneTimeLink(env, pagesBase);
                            }
                        } catch (err) {
                            await answerTelegramCallback(env, cb.id, "Lỗi tạo link");
                            await sendTelegram(env, `❌ <b>Không tạo được link:</b> <code>${err.message}</code>`, MAIN_REPLY_KEYBOARD);
                        }
                    } else {
                        await answerTelegramCallback(env, cb.id, "Không có quyền.");
                    }
                    return new Response("OK", { status: 200 });
                }

                const msg = update?.message;
                const chatId = msg?.chat?.id ? String(msg.chat.id) : "";
                const text = (msg?.text || "").trim();

                if (chatId && allowedChatId && chatId === allowedChatId) {
                    const serverUrl = getPhotoboothServerUrl(env);
                    if (text === "/huy" && env?.ONE_TIME_LINKS) {
                        await env.ONE_TIME_LINKS.delete(`tg_pending:${chatId}`);
                        await sendTelegram(env, "✅ Đã hủy thao tác đang chờ.", MAIN_REPLY_KEYBOARD);
                    } else if (text === "/admin" || text === "📱 Admin Panel") {
                        await sendTelegram(env, "📱 <b>VINCENT ADMIN MINI APP</b>\n<i>Chỉ tài khoản Admin Telegram mới xác thực mở được dữ liệu (không cần mật khẩu).</i>", {
                            inline_keyboard: [[{ text: "🎛️ Mở Admin Mini App", web_app: { url: `${pagesBase}/admin.html` } }]]
                        });
                    } else if (text.startsWith("/ailimit") || text === "🤖 Limit AI") {
                        await handleAiLimitCommand(env, text);
                    } else if (
                        text === "🔗 Tạo Link Cài Đặt (All-in-One)" ||
                        text === "📱 Link Shadowrocket" ||
                        text.startsWith("/gen") ||
                        text.startsWith("/link")
                    ) {
                        try {
                            await sendOneTimeLink(env, pagesBase);
                        } catch (err) {
                            await sendTelegram(env, `❌ <b>Không tạo được link:</b> <code>${err.message}</code>`, MAIN_REPLY_KEYBOARD);
                        }
                    } else if (
                        text === "📦 Link Module Gốc" ||
                        text === "👑 Module Locket" ||
                        text === "🌟 Module Combo" ||
                        text === "🎬 Module YouTube" ||
                        text.startsWith("/module")
                    ) {
                        await sendDirectModuleLinks(env, pagesBase);
                    } else if (text === "🔐 Cổng Token (Bật/Tắt)" || text.startsWith("/gate")) {
                        await handleOneTimeGateToggle(env, text);
                    } else if (
                        text === "🎛️ Dashboard" ||
                        text === "/dashboard" ||
                        text === "👑 Quản Lý Locket DNS" ||
                        text === "/dns" ||
                        text.startsWith("/cap") ||
                        text.startsWith("/trial") ||
                        text.startsWith("/dungthu") ||
                        text.startsWith("/ds") ||
                        text.startsWith("/thuhoi") ||
                        text.startsWith("/giahan") ||
                        text.startsWith("/relink")
                    ) {
                        await handleDnsAdminCommand(env, text, pagesBase);
                    } else if (text.startsWith("/menu")) {
                        await sendTelegram(
                            env,
                            "🔐 <b>Bảng Điều Khiển Nhanh</b>\nBấm trực tiếp các nút trên bàn phím bên dưới:",
                            MAIN_REPLY_KEYBOARD
                        );
                    } else if (text.startsWith("/ping") || text === "⚡ Ping Server") {
                        const st = await pingPhotoboothServer(env, "telegram");
                        await sendTelegram(env, `⚡ <b>Đã gửi lệnh chống ngủ thủ công!</b>\n\n${buildStatusMessage(st, serverUrl)}`, MAIN_REPLY_KEYBOARD);
                    } else if (text.startsWith("/status") || text === "📊 Status" || text.startsWith("/start") || text.startsWith("/help")) {
                        const st = await loadMonitorState();
                        const helpNote = `\n\n📌 <b>Bàn phím nhanh đã mở bên dưới</b> — bấm <b>🎛️ Dashboard</b> để quản trị Locket DNS bằng nút bấm.`;
                        await sendTelegram(env, buildStatusMessage(st, serverUrl) + helpNote, MAIN_REPLY_KEYBOARD);
                    } else if (text.startsWith("/version") || text === "🏷️ Version Module" || text.startsWith("🏷️ Module v")) {
                        await sendModuleVersion(env);
                    } else if (text.startsWith("/last") || text === "🧾 Last Log") {
                        let resData = lastDebugInfo.lastResult;
                        if (!resData) {
                            const remote = await fetchDebugFromRender(env);
                            if (remote && remote.lastResult) resData = remote.lastResult;
                        }
                        const info = resData
                            ? `<pre>${JSON.stringify(resData, null, 2)}</pre>`
                            : "Chưa có lượt chụp nào trong phiên Worker hiện tại.";
                        await sendTelegram(env, `🧾 <b>Lần chụp Filter / Photobooth gần nhất:</b>\n${info}`, MAIN_REPLY_KEYBOARD);
                    } else if (text && !text.startsWith("/") && env?.ONE_TIME_LINKS) {
                        const pendRaw = await env.ONE_TIME_LINKS.get(`tg_pending:${chatId}`);
                        if (pendRaw) {
                            await env.ONE_TIME_LINKS.delete(`tg_pending:${chatId}`);
                            try {
                                const pend = JSON.parse(pendRaw);
                                if (pend.action === "trial") {
                                    await handleDnsAdminCommand(env, `/trial ${text}`, pagesBase);
                                } else if (pend.action === "cap") {
                                    await handleDnsAdminCommand(env, `/cap ${text}`, pagesBase);
                                } else if (pend.action === "studio_rename" && pend.cid) {
                                    const cleanName = text.replace(/[\u0000-\u001F\u007F]/g, "").trim().slice(0, 30);
                                    if (cleanName) {
                                        await env.ONE_TIME_LINKS.put(`cap:name:${pend.cid}`, cleanName);
                                    }
                                    await sendStudioDeviceDetail(env, pend.cid);
                                } else if (pend.action === "ai_limit_custom") {
                                    if (/^\d+$/.test(text.trim())) {
                                        const cfg = await getAiLimitConfig(env);
                                        cfg.dailyLimit = Math.max(0, Math.min(500, Number(text.trim())));
                                        cfg.enabled = true;
                                        await saveAiLimitConfig(env, cfg);
                                        await sendAiLimitMenu(env);
                                    } else {
                                        await sendTelegram(env, "⚠️ Vui lòng nhập một số nguyên hợp lệ (VD: <code>5</code> hoặc <code>0</code>).", MAIN_REPLY_KEYBOARD);
                                    }
                                }
                            } catch { }
                        }
                    }
                }
            } catch (e) {
                console.error("Telegram webhook error:", e.message);
            }
            return new Response("OK", { status: 200 });
        }

        // 2.5 API chọn khung Photobooth tự do cho Web Thư Viện Khung (/api/photobooth/frames & /api/photobooth/select-frame)
        if (url.pathname === "/api/photobooth/frames") {
            const pbServerUrl = getPhotoboothServerUrl(env);
            const r = await fetch(`${pbServerUrl}/frames`);
            const txt = await r.text();
            return new Response(txt, {
                status: r.status,
                headers: {
                    "Content-Type": "application/json; charset=utf-8",
                    "Access-Control-Allow-Origin": "*"
                }
            });
        }

        if (url.pathname === "/api/photobooth/select-frame") {
            if (request.method === "OPTIONS") {
                return new Response(null, {
                    status: 204,
                    headers: {
                        "Access-Control-Allow-Origin": "*",
                        "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
                        "Access-Control-Allow-Headers": "Content-Type"
                    }
                });
            }
            const pbServerUrl = getPhotoboothServerUrl(env);
            const pbHeaders = { "Content-Type": "application/json" };
            if (env?.PHOTOBOOTH_SECRET) {
                pbHeaders["X-API-Secret"] = env.PHOTOBOOTH_SECRET;
            }
            if (request.method === "GET") {
                const userKey = url.searchParams.get("userKey") || "default_user";
                const r = await fetch(`${pbServerUrl}/custom-frame?userKey=${encodeURIComponent(userKey)}`, { headers: pbHeaders });
                return new Response(await r.text(), {
                    status: r.status,
                    headers: { "Content-Type": "application/json; charset=utf-8", "Access-Control-Allow-Origin": "*" }
                });
            }
            const r = await fetch(`${pbServerUrl}/custom-frame`, {
                method: "POST",
                headers: pbHeaders,
                body: await request.text()
            });
            return new Response(await r.text(), {
                status: r.status,
                headers: { "Content-Type": "application/json; charset=utf-8", "Access-Control-Allow-Origin": "*" }
            });
        }

        // 2.9 Endpoint /vertex-ai (Vision AI 0đ cho Lời bài hát Quote & Tin nóng LNN Breaking News)
        if (url.pathname.startsWith("/vertex-ai") && request.method === "POST") {
            const FALLBACK_LNN = [
                "BREAKING NEWS: Phát hiện nhan sắc vượt mức cho phép ngay lúc này!",
                "BREAKING NEWS: Nhân vật chính vừa xuất hiện khiến cả hội bạn phải chú ý!",
                "BREAKING NEWS: Khoảnh khắc đáng nhớ nhất trong ngày vừa được ghi lại!",
                "BREAKING NEWS: Bắt gặp một vibe cực đỉnh không thể rời mắt!"
            ];
            const FALLBACK_QUOTES = JSON.stringify({
                quotes: [
                    { category: "pop_music", text: "Đừng làm trái tim anh đau", author: "Sơn Tùng M-TP" },
                    { category: "greek_philosophy", text: "Hãy sống trọn vẹn từng khoảnh khắc.", author: "Marcus Aurelius" },
                    { category: "modern_figures", text: "Cứ đi rồi sẽ đến.", author: "Đen Vâu" },
                    { category: "film_tv", text: "Khoảnh khắc đẹp nhất là ngay lúc này.", author: "Cinema" },
                    { category: "athlete", text: "Không gì là không thể.", author: "CR7" }
                ]
            });
            try {
                const reqJson = await request.json().catch(() => ({}));
                const parts = reqJson?.contents?.[0]?.parts || [];
                const promptPart = parts.map(p => p?.text || "").join(" ");
                const imgPart = parts.find(p => p?.inlineData?.data || p?.inline_data?.data);
                const isBreakingNews = /breaking news|headline/i.test(promptPart);
                let replyText = isBreakingNews
                    ? FALLBACK_LNN[Math.floor(Math.random() * FALLBACK_LNN.length)]
                    : FALLBACK_QUOTES;

                if (env?.AI && typeof env.AI.run === "function") {
                    try {
                        const sysPrompt = isBreakingNews
                            ? "Write ONE short cheeky Vietnamese breaking news headline describing this photo. Start strictly with 'BREAKING NEWS: '. Return only the headline."
                            : "Return valid JSON with key 'quotes' containing 5 short famous quotes/lyrics matching this photo, each with keys 'category','text','author'.";
                        const aiInput = {
                            messages: [{ role: "user", content: sysPrompt }],
                            max_tokens: 220
                        };
                        if (imgPart) {
                            const b64 = imgPart.inlineData?.data || imgPart.inline_data?.data;
                            const mime = imgPart.inlineData?.mimeType || imgPart.inline_data?.mime_type || "image/jpeg";
                            aiInput.messages = [{
                                role: "user",
                                content: [
                                    { type: "text", text: sysPrompt },
                                    { type: "image_url", image_url: { url: `data:${mime};base64,${b64}` } }
                                ]
                            }];
                        }
                        const aiRes = await env.AI.run("@cf/meta/llama-3.2-11b-vision-instruct", aiInput);
                        const txt = (aiRes?.response || aiRes?.choices?.[0]?.message?.content || "").trim();
                        if (txt.length > 5) replyText = txt;
                    } catch (aiErr) {
                        console.warn("Vertex-AI Vision fallback:", aiErr.message);
                    }
                }
                const isSse = url.searchParams.get("alt") === "sse" || url.pathname.includes("streamGenerateContent");
                const responseObj = {
                    candidates: [{
                        content: { role: "model", parts: [{ text: replyText }] },
                        finishReason: "STOP"
                    }]
                };
                lastDebugInfo.lastResult = {
                    status: "ok",
                    mode: isSse ? "vertex-ai-sse" : "vertex-ai-json",
                    captionType: isBreakingNews ? "breaking_news" : "quote",
                    preview: replyText.slice(0, 120)
                };
                if (isSse) {
                    return new Response(`data: ${JSON.stringify(responseObj)}\n\n`, {
                        status: 200,
                        headers: {
                            "Content-Type": "text/event-stream; charset=utf-8",
                            "Cache-Control": "no-cache",
                            "Access-Control-Allow-Origin": "*"
                        }
                    });
                }
                return new Response(JSON.stringify(responseObj), {
                    status: 200,
                    headers: { "Content-Type": "application/json; charset=utf-8", "Access-Control-Allow-Origin": "*" }
                });
            } catch (e) {
                return new Response(JSON.stringify({
                    candidates: [{ content: { role: "model", parts: [{ text: FALLBACK_LNN[0] }] }, finishReason: "STOP" }]
                }), { status: 200, headers: { "Content-Type": "application/json; charset=utf-8" } });
            }
        }

        // 3. Endpoint xử lý Filter ảnh: /generateFilteredImage
        if (url.pathname.endsWith("/generateFilteredImage") || url.pathname.includes("generateFilteredImage")) {
            const authHeader = (request.headers.get("authorization") || "").trim();
            const secretHeader = (request.headers.get("x-api-secret") || "").trim();
            const expectedSecret = (env?.PHOTOBOOTH_SECRET || "").trim();
            const hasValidSecret = expectedSecret && secretHeader === expectedSecret;
            if (!isPlausibleFirebaseBearer(authHeader) && !hasValidSecret) {
                return new Response(JSON.stringify({
                    error: { status: "UNAUTHENTICATED", message: "Missing Locket Bearer token" }
                }), {
                    status: 401,
                    headers: { "Content-Type": "application/json; charset=utf-8" }
                });
            }
            const startTime = Date.now();
            let fetchMs = 0;
            let aiMs = 0;
            let uploadMs = 0;
            let storageStatus = null;
            let cfResizedHeader = null;
            let inputBytesLen = 0;
            let filterId = "normal";

            try {
                let imageBase64 = "";
                let referenceImageBase64 = "";
                let referenceImageUrl = "";
                let foundImageUrl = "";
                let promptText = "";
                let rawPhotoBytes = null;
                let refPhotoBytes = null;
                let inputImageResized = false;
                const pbServerUrl = getPhotoboothServerUrl(env);

                const contentType = request.headers.get("content-type") || "";

                if (contentType.includes("application/json")) {
                    const json = await request.json();
                    lastDebugInfo.timestamp = new Date().toISOString();
                    lastDebugInfo.lastRequestSchema = extractSafeRequestSchema(json);

                    filterId = findFilterId(json);
                    const incomingPrompt = findPrompt(json) || "";
                    imageBase64 = findBase64Image(json) || "";
                    foundImageUrl = findImageUrl(json) || "";
                    referenceImageBase64 = (json?.data?.referenceImageBase64 || json?.referenceImageBase64 || "").trim();
                    referenceImageUrl = (json?.data?.referenceImageUrl || json?.referenceImageUrl || "").trim();

                    async function forwardToVpsRender(endpoint, mode, extraBody = {}) {
                        const headers = { "Content-Type": "application/json" };
                        if (env?.PHOTOBOOTH_SECRET) headers["X-API-Secret"] = env.PHOTOBOOTH_SECRET;
                        const ctrl = new AbortController();
                        const timer = setTimeout(() => ctrl.abort(), 25000);
                        let resp;
                        try {
                            resp = await fetch(`${pbServerUrl}${endpoint}`, {
                                method: "POST",
                                headers,
                                signal: ctrl.signal,
                                body: JSON.stringify(Object.assign({
                                    filterId,
                                    imageUrl: foundImageUrl,
                                    imageBase64,
                                    authorization: request.headers.get("authorization") || ""
                                }, extraBody))
                            });
                        } finally {
                            clearTimeout(timer);
                        }
                        if (!resp.ok) {
                            const errTxt = await resp.text();
                            throw new Error(`VPS ${endpoint} HTTP ${resp.status}: ${errTxt.slice(0, 160)}`);
                        }
                        const vpsJson = await resp.json();
                        if (!vpsJson?.outputUrl) {
                            throw new Error(`VPS ${endpoint} did not return outputUrl`);
                        }
                        const finalPayload = {
                            result: {
                                status: 200,
                                data: { outputUrl: vpsJson.outputUrl },
                                outputUrl: vpsJson.outputUrl,
                                errors: []
                            }
                        };
                        lastDebugInfo.lastResult = Object.assign({
                            status: "ok",
                            mode,
                            filterId,
                            renderMs: vpsJson.renderMs,
                            totalMs: Date.now() - startTime,
                            outputBytes: vpsJson.outputBytes,
                            outputUrl: vpsJson.outputUrl
                        }, vpsJson.shot !== undefined ? { shot: vpsJson.shot } : {}, vpsJson.text ? { text: vpsJson.text } : {});
                        console.log("LOCKET_RESULT:", JSON.stringify(lastDebugInfo.lastResult));
                        ctx.waitUntil(syncDebugToRender(env, lastDebugInfo));
                        return new Response(JSON.stringify(finalPayload), {
                            status: 200,
                            headers: {
                                "Content-Type": "application/json; charset=utf-8",
                                "Access-Control-Allow-Origin": "*"
                            }
                        });
                    }

                    if (pbServerUrl) {
                        if (filterId.startsWith("photobooth")) {
                            return await forwardToVpsRender("/photobooth", "photobooth-2k-server", { userKey: getPhotoboothUserKey(request) });
                        }
                        if (filterId.startsWith("stk_xmas_") || filterId === "stk_christmas_bell") {
                            return await forwardToVpsRender("/sticker-render", "vps-sticker-render");
                        }
                        if (filterId.startsWith("ai_selfie_")) {
                            // Toàn bộ 8 Selfie Idol dùng VPS /selfie-blend: 0 tốn Cloudflare AI Neurons, giữ 100% mặt thật & tránh 3030
                            try {
                                return await forwardToVpsRender("/selfie-blend", "vps-selfie-blend");
                            } catch (sbErr) {
                                console.warn("VPS selfie-blend failed, falling back to FLUX:", sbErr.message);
                            }
                        }
                        if (filterId === "ai_blizzard_snow" || filterId === "ai_scorching_sun") {
                            return await forwardToVpsRender("/weather-render", "vps-weather-render");
                        }
                        if (filterId.startsWith("depth_")) {
                            return await forwardToVpsRender("/depth-text-render", "depth-text-server", { userKey: getPhotoboothUserKey(request) });
                        }
                    }

                    if (filterId.startsWith("ai_selfie_")) {
                        const selfieRefUrl = AI_SELFIE_REFS[filterId] || AI_SELFIE_REFS[filterId.toLowerCase()];
                        if (selfieRefUrl) {
                            if (!referenceImageUrl && !referenceImageBase64) referenceImageUrl = selfieRefUrl;
                            promptText = PURE_SELFIE_ANCHOR_PROMPT;
                        }
                    }

                    // Ưu tiên tuyệt đối Multi-Image Reference Filters (giữ nguyên promptText nếu Hybrid Selfie đã thiết lập)
                    const refCfg = REFERENCE_IMAGE_FILTERS[filterId] || REFERENCE_IMAGE_FILTERS[filterId.toLowerCase()];
                    if (promptText) {
                        // Đã thiết lập sẵn từ Hybrid 2-step (VPS + FLUX)
                    } else if (refCfg) {
                        if (!referenceImageUrl && !referenceImageBase64) referenceImageUrl = refCfg.refUrl;
                        promptText = refCfg.prompt;
                    } else if (FILTER_PROMPTS[filterId]) {
                        promptText = FILTER_PROMPTS[filterId];
                    } else if (FILTER_PROMPTS[filterId.toLowerCase()]) {
                        promptText = FILTER_PROMPTS[filterId.toLowerCase()];
                    } else if (incomingPrompt) {
                        const cleaned = incomingPrompt
                            .replace(/\s+/g, " ")
                            .replace(/If no (face|person|people) is present.*$/i, "")
                            .replace(/Do not change the overall comp.*$/i, "")
                            .trim();
                        promptText = cleaned.slice(0, 900) || "Show the person in the photo with the exact same pose and background, enhanced with a vibrant aesthetic photo filter";
                    } else {
                        promptText = "Show the person in the photo with the exact same pose and background, enhanced with a vibrant aesthetic photo filter";
                    }

                    if (foundImageUrl) {
                        if (!isAllowedAssetImageUrl(foundImageUrl)) {
                            throw new Error("Disallowed imageUrl host");
                        }
                        const storageFetchStartedAt = Date.now();
                        const storageFetchController = new AbortController();
                        const storageFetchTimeout = setTimeout(() => storageFetchController.abort(), 12000);
                        const refFetchController = new AbortController();
                        const refFetchTimeout = setTimeout(() => refFetchController.abort(), 10000);
                        try {
                            const storageHeaders = {
                                "User-Agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)"
                            };
                            try {
                                const parsedImgUrl = new URL(foundImageUrl);
                                const incomingAuth = request.headers.get("authorization");
                                if (
                                    incomingAuth &&
                                    parsedImgUrl.hostname === "firebasestorage.googleapis.com" &&
                                    !parsedImgUrl.searchParams.has("token")
                                ) {
                                    storageHeaders["Authorization"] = incomingAuth;
                                }
                            } catch { }

                            const wantRefUrl = !referenceImageBase64 && referenceImageUrl;
                            if (wantRefUrl && !isAllowedAssetImageUrl(referenceImageUrl)) {
                                throw new Error("Disallowed referenceImageUrl host");
                            }

                            const fetchMainPromise = fetch(foundImageUrl, {
                                headers: storageHeaders,
                                cf: {
                                    image: {
                                        width: 511,
                                        height: 511,
                                        fit: "scale-down",
                                        format: "jpeg"
                                    }
                                },
                                signal: storageFetchController.signal
                            });
                            const fetchRefPromise = wantRefUrl
                                ? fetch(referenceImageUrl, {
                                    headers: { "User-Agent": "Mozilla/5.0" },
                                    cf: { image: { width: 511, height: 511, fit: "scale-down", format: "jpeg" } },
                                    signal: refFetchController.signal
                                }).catch((refErr) => {
                                    console.warn("Ref image fetch error:", refErr.message);
                                    return null;
                                })
                                : Promise.resolve(null);

                            const [imgResp, refResp] = await Promise.all([fetchMainPromise, fetchRefPromise]);
                            fetchMs = Date.now() - storageFetchStartedAt;
                            storageStatus = imgResp.status;
                            cfResizedHeader = imgResp.headers.get("cf-resized");

                            const readTasks = [];
                            if (imgResp.ok) {
                                readTasks.push(imgResp.arrayBuffer().then((buf) => {
                                    rawPhotoBytes = new Uint8Array(buf);
                                    inputBytesLen = rawPhotoBytes.byteLength;
                                    inputImageResized = true;
                                }));
                            } else {
                                readTasks.push(imgResp.body?.cancel());
                            }
                            if (refResp && refResp.ok) {
                                readTasks.push(refResp.arrayBuffer().then((buf) => {
                                    refPhotoBytes = new Uint8Array(buf);
                                }));
                            } else if (refResp) {
                                readTasks.push(refResp.body?.cancel());
                            }
                            await Promise.all(readTasks);
                        } catch (fetchErr) {
                            fetchMs = Date.now() - storageFetchStartedAt;
                            console.error("Storage fetch error:", fetchErr.message);
                        } finally {
                            clearTimeout(storageFetchTimeout);
                            clearTimeout(refFetchTimeout);
                        }
                    }
                } else if (contentType.includes("multipart/form-data")) {
                    const formData = await request.formData();
                    filterId = formData.get("filter_id") || formData.get("filterId") || formData.get("filter") || "normal";
                    const file = formData.get("image") || formData.get("file") || formData.get("photo");
                    if (file && typeof file !== "string") {
                        const buffer = await file.arrayBuffer();
                        rawPhotoBytes = new Uint8Array(buffer);
                        inputBytesLen = rawPhotoBytes.byteLength;
                    }
                } else {
                    const rawBuf = await request.arrayBuffer();
                    if (rawBuf && rawBuf.byteLength > 0) {
                        rawPhotoBytes = new Uint8Array(rawBuf);
                        inputBytesLen = rawPhotoBytes.byteLength;
                    }
                }

                if (!rawPhotoBytes && imageBase64) {
                    rawPhotoBytes = new Uint8Array(base64ToArrayBuffer(imageBase64));
                    inputBytesLen = rawPhotoBytes.byteLength;
                }

                if (!rawPhotoBytes || rawPhotoBytes.byteLength === 0) {
                    throw new Error("Could not read the input image from the request or Firebase Storage");
                }
                if (foundImageUrl && !inputImageResized) {
                    throw new Error(`Could not fetch/resize the Firebase input image (status=${storageStatus})`);
                }

                if (!env?.AI || typeof env.AI.run !== "function") {
                    throw new Error("AI binding is missing");
                }

                // Kiểm tra giới hạn lượt Filter AI (FLUX) theo ngày/cooldown cấu hình từ Telegram Bot
                const aiQuota = await checkAiFluxQuota(env, request, authHeader);
                if (!aiQuota.allowed) {
                    throw new Error(aiQuota.reason || "Daily AI filter limit reached");
                }

                if (referenceImageBase64) {
                    refPhotoBytes = new Uint8Array(base64ToArrayBuffer(referenceImageBase64));
                } else if (referenceImageUrl && !refPhotoBytes) {
                    if (!isAllowedAssetImageUrl(referenceImageUrl)) {
                        throw new Error("Disallowed referenceImageUrl host");
                    }
                    const refCtrl = new AbortController();
                    const refTimer = setTimeout(() => refCtrl.abort(), 10000);
                    try {
                        const refResp = await fetch(referenceImageUrl, {
                            headers: { "User-Agent": "Mozilla/5.0" },
                            cf: { image: { width: 511, height: 511, fit: "scale-down", format: "jpeg" } },
                            signal: refCtrl.signal
                        });
                        if (refResp.ok) {
                            refPhotoBytes = new Uint8Array(await refResp.arrayBuffer());
                        }
                    } catch (refErr) {
                        console.warn("Ref image fetch error:", refErr.message);
                    } finally {
                        clearTimeout(refTimer);
                    }
                }

                let finalPhotoBytes = null;

                const runFluxWithPrompt = async (promptToUse, includeRef = true) => {
                    const modelImageFormat = getImageFormat(rawPhotoBytes);
                    const aiForm = new FormData();
                    aiForm.append("prompt", (includeRef && refPhotoBytes) ? promptToUse : `Edit image 0: ${promptToUse.replace(/^Edit image 0:\s*/i, "")}`);
                    aiForm.append(
                        "input_image_0",
                        new Blob([rawPhotoBytes], { type: modelImageFormat.contentType }),
                        `input.${modelImageFormat.extension}`
                    );
                    if (includeRef && refPhotoBytes && refPhotoBytes.byteLength > 0) {
                        const refFmt = getImageFormat(refPhotoBytes);
                        aiForm.append(
                            "input_image_1",
                            new Blob([refPhotoBytes], { type: refFmt.contentType }),
                            `ref.${refFmt.extension}`
                        );
                    }
                    aiForm.append("width", "512");
                    aiForm.append("height", "512");
                    const aiFormResponse = new Response(aiForm);
                    let aiTimeoutId;
                    const aiTimeoutPromise = new Promise((_, reject) => {
                        aiTimeoutId = setTimeout(() => reject(new Error("FLUX AI timed out after 22s")), 22000);
                    });
                    let rawAiOutput;
                    try {
                        rawAiOutput = await Promise.race([
                            env.AI.run("@cf/black-forest-labs/flux-2-klein-4b", {
                                multipart: {
                                    body: aiFormResponse.body,
                                    contentType: aiFormResponse.headers.get("content-type")
                                }
                            }),
                            aiTimeoutPromise
                        ]);
                    } finally {
                        clearTimeout(aiTimeoutId);
                    }
                    let aiBuffer = null;
                    if (rawAiOutput) {
                        if (rawAiOutput instanceof ArrayBuffer) {
                            aiBuffer = rawAiOutput;
                        } else if (rawAiOutput instanceof Uint8Array) {
                            aiBuffer = rawAiOutput.buffer.slice(rawAiOutput.byteOffset, rawAiOutput.byteOffset + rawAiOutput.byteLength);
                        } else if (rawAiOutput instanceof Response) {
                            aiBuffer = await rawAiOutput.arrayBuffer();
                        } else if (typeof rawAiOutput.arrayBuffer === "function") {
                            aiBuffer = await rawAiOutput.arrayBuffer();
                        } else if (rawAiOutput?.image) {
                            aiBuffer = rawAiOutput.image instanceof ArrayBuffer ? rawAiOutput.image : base64ToArrayBuffer(rawAiOutput.image);
                        } else {
                            const streamResp = new Response(rawAiOutput);
                            aiBuffer = await streamResp.arrayBuffer();
                        }
                    }
                    if (!aiBuffer || aiBuffer.byteLength === 0) {
                        throw new Error("Image-to-image model returned no image bytes");
                    }
                    return new Uint8Array(aiBuffer);
                };

                const aiStartedAt = Date.now();
                try {
                    finalPhotoBytes = await runFluxWithPrompt(promptText);
                } catch (firstAiErr) {
                    const errMsg = firstAiErr?.message || "";
                    // Không retry khi lỗi do hết quota / giới hạn / timeout / auth để tránh đốt gấp đôi Neurons
                    if (/quota|limit|429|neurons|capacity|unauthenticated|timed?\s*out/i.test(errMsg)) {
                        throw firstAiErr;
                    }
                    console.warn(`First AI run failed for ${filterId} (${errMsg}), retrying once with safe prompt...`);
                    const safeFallbackPrompt = filterId.startsWith("ai_selfie_")
                        ? PURE_SELFIE_ANCHOR_PROMPT
                        : (refPhotoBytes
                            ? "Show the person in image 0 with the exact same face, hair, pose, and background, wearing the jacket from image 1"
                            : "Show the person in the photo with the exact same pose and background, with a vibrant festive aesthetic camera filter");
                    if (safeFallbackPrompt === promptText) throw firstAiErr;
                    finalPhotoBytes = await runFluxWithPrompt(safeFallbackPrompt, true);
                }
                aiMs = Date.now() - aiStartedAt;
                ctx.waitUntil(recordAiFluxSuccess(env, aiQuota.actorKey));

                const imageFormat = getImageFormat(finalPhotoBytes);
                const uploadStartedAt = Date.now();
                const effectiveUrl = await uploadToImgdbWithFallback(url.origin, finalPhotoBytes, imageFormat, env);
                uploadMs = Date.now() - uploadStartedAt;

                // Chuẩn 100% Firebase HTTPSCallable + DataResponse<GenerateFilteredImagePayload> của Locket 2.73.0
                const finalPayload = {
                    result: {
                        status: 200,
                        data: {
                            outputUrl: effectiveUrl
                        },
                        outputUrl: effectiveUrl,
                        errors: []
                    }
                };

                const totalMs = Date.now() - startTime;
                lastDebugInfo.lastResult = {
                    status: "ok",
                    filterId,
                    promptLen: promptText.length,
                    inputBytes: inputBytesLen,
                    outputBytes: finalPhotoBytes.byteLength,
                    storageStatus,
                    cfResized: cfResizedHeader,
                    fetchMs,
                    aiMs,
                    uploadMs,
                    totalMs,
                    outputUrl: effectiveUrl
                };

                console.log("LOCKET_RESULT:", JSON.stringify(lastDebugInfo.lastResult));
                ctx.waitUntil(syncDebugToRender(env, lastDebugInfo));

                return new Response(JSON.stringify(finalPayload), {
                    status: 200,
                    headers: {
                        "Content-Type": "application/json; charset=utf-8",
                        "Access-Control-Allow-Origin": "*"
                    }
                });

            } catch (err) {
                lastDebugInfo.lastResult = {
                    status: "error",
                    filterId,
                    error: err.message,
                    inputBytes: inputBytesLen,
                    storageStatus,
                    cfResized: cfResizedHeader,
                    fetchMs,
                    aiMs,
                    uploadMs,
                    totalMs: Date.now() - startTime
                };
                lastDebugInfo.timestamp = new Date().toISOString();
                console.error("LOCKET_RESULT:", JSON.stringify(lastDebugInfo.lastResult));
                if (ctx && typeof ctx.waitUntil === "function") {
                    ctx.waitUntil(Promise.all([
                        syncDebugToRender(env, lastDebugInfo),
                        sendTelegram(
                            env,
                            `⚠️ <b>Lỗi xử lý Filter / Photobooth</b>\n• Filter: <code>${filterId}</code>\n• Lỗi: <code>${err.message}</code>\n• Lúc: <code>${formatVnTime(lastDebugInfo.timestamp)}</code>`
                        )
                    ]));
                }
                return new Response(JSON.stringify({
                    error: {
                        status: "INTERNAL",
                        message: err.message
                    }
                }), {
                    status: 500,
                    headers: {
                        "Content-Type": "application/json; charset=utf-8",
                        "Access-Control-Allow-Origin": "*"
                    }
                });
            }
        }

        // 4. TẤT CẢ các Cloud Function khác của Locket (fetchUsers, getMomentViews, ImageCaptionGenerator, ...):
        // Bỏ qua đọc body với các API đăng bài / tải dữ liệu chuẩn để stream trực tiếp 0ms sang api.locketcamera.com
        const pLower = url.pathname.toLowerCase();
        const isFastStreamPath = /postmoment|fetchuser|getmoment|deletemoment|reaction|notification|dynamiclink|latestmoment|friend|profile|account|streak|rollcall|checkuser|sendchatmessage|chatmessage|conversation|unsendmessage|markconversation|replymoment/i.test(pLower);
        let forwardedRawBody = null;
        if (!isFastStreamPath && request.method === "POST" && (request.headers.get("content-type") || "").includes("application/json")) {
            try {
                forwardedRawBody = await request.text();
            } catch {
                forwardedRawBody = null;
            }
            if (forwardedRawBody && forwardedRawBody.includes('"image_base64"') && forwardedRawBody.includes('"prompt"')) {
                const capStart = Date.now();
                const FALLBACK_LNN = [
                    "BREAKING NEWS: Phát hiện nhan sắc vượt mức cho phép ngay lúc này!",
                    "BREAKING NEWS: Nhân vật chính vừa xuất hiện khiến cả hội bạn phải chú ý!",
                    "BREAKING NEWS: Khoảnh khắc đỉnh cao nhất trong ngày vừa được ghi lại!",
                    "BREAKING NEWS: Bắt gặp một vibe cực cuốn không thể rời mắt!",
                    "BREAKING NEWS: Tín hiệu vũ trụ xác nhận hôm nay là ngày của nhân vật chính!",
                    "BREAKING NEWS: Camera vừa ghi lại một khung hình 10 điểm không có nhưng!",
                    "BREAKING NEWS: Cập nhật khẩn: Độ đẹp trai/xinh gái trong khung hình đang tăng đột biến!",
                    "BREAKING NEWS: Hiện trường ghi nhận một pha thả dáng cực kỳ tự nhiên và cuốn hút!"
                ];
                try {
                    const parsed = JSON.parse(forwardedRawBody);
                    const reqData = parsed?.data || parsed || {};
                    const promptStr = String(reqData.prompt || "");
                    const imgB64 = String(reqData.image_base64 || "").replace(/^data:image\/[a-z]+;base64,/, "");
                    const respFormat = reqData.response_format || null;
                    const isBreakingNews = /breaking news|headline/i.test(promptStr) && !respFormat;

                    // Tự động đọc đúng tên các trường JSON trong response_format.schema của Locket (QuoteCaptionGenerator)
                    let quoteArrayKey = "quotes";
                    let quoteTextKey = "quote";
                    let quoteAuthorKey = "attribution";
                    let quoteCatKey = "category";
                    let allowedCats = ["pop_music", "greek_philosophy", "famous_modern_figures", "film_and_tv", "athlete"];
                    if (respFormat && respFormat.schema && respFormat.schema.properties) {
                        const topProps = respFormat.schema.properties;
                        const arrEntry = Object.entries(topProps).find(([, v]) => v && v.type === "array");
                        if (arrEntry) {
                            quoteArrayKey = arrEntry[0];
                            const itemProps = arrEntry[1]?.items?.properties || {};
                            const keys = Object.keys(itemProps);
                            if (keys.includes("text")) quoteTextKey = "text";
                            else if (keys.includes("quote")) quoteTextKey = "quote";
                            if (keys.includes("author")) quoteAuthorKey = "author";
                            else if (keys.includes("attribution")) quoteAuthorKey = "attribution";
                            if (keys.includes("category")) {
                                quoteCatKey = "category";
                                if (Array.isArray(itemProps.category?.enum) && itemProps.category.enum.length > 0) {
                                    allowedCats = itemProps.category.enum;
                                }
                            }
                        }
                    }

                    const VIBE_VPOP_POOLS = {
                        happy: [
                            ["Nơi này có anh", "Sơn Tùng M-TP"],
                            ["Muộn rồi mà sao còn", "Sơn Tùng M-TP"],
                            ["Mặt trời của em", "Phương Ly"],
                            ["Đen đá không đường", "AMEE"],
                            ["Anh nhà ở đâu thế?", "AMEE"],
                            ["Tình bạn diệu kỳ", "AMEE"],
                            ["See Tình", "Hoàng Thùy Linh"],
                            ["Để Mị nói cho mà nghe", "Hoàng Thùy Linh"],
                            ["Đi đu đưa đi", "Bích Phương"],
                            ["Yêu 5", "Rhymastic"],
                            ["Một nhà", "Da LAB"],
                            ["Ngày đầu tiên", "Đức Phúc"],
                            ["Chăm hoa", "MONO"],
                            ["Người hãy quên em đi", "Mỹ Tâm"]
                        ],
                        chill: [
                            ["Bài này chill phết", "Đen Vâu ft. MIN"],
                            ["Đưa nhau đi trốn", "Đen Vâu ft. Linh Cáo"],
                            ["Đi về nhà", "Đen Vâu x JustaTee"],
                            ["Đi theo bóng mặt trời", "Đen Vâu"],
                            ["Bước qua nhau", "Vũ."],
                            ["Bình yên", "Vũ."],
                            ["Nàng thơ", "Hoàng Dũng"],
                            ["Tháng tư là lời nói dối của em", "Hà Anh Tuấn"],
                            ["Có hẹn với thanh xuân", "MONSTAR"],
                            ["Từng quen", "Wren Evans"],
                            ["Gác lại âu lo", "Da LAB"],
                            ["Thanh xuân", "Da LAB"],
                            ["Tình đắng như ly cà phê", "Nân x Ngơ"],
                            ["Phép màu", "MAYDAYs"]
                        ],
                        love: [
                            ["Đừng làm trái tim anh đau", "Sơn Tùng M-TP"],
                            ["Có chắc yêu là đây", "Sơn Tùng M-TP"],
                            ["Chắc ai đó sẽ về", "Sơn Tùng M-TP"],
                            ["Em là ngoại lệ của anh", "Phương Ly"],
                            ["Thằng điên", "JustaTee & Phương Ly"],
                            ["Ánh nắng của anh", "Đức Phúc"],
                            ["Hơn cả yêu", "Đức Phúc"],
                            ["Có chàng trai viết lên cây", "Phan Mạnh Quỳnh"],
                            ["Bùa yêu", "Bích Phương"],
                            ["Có em chờ", "MIN"],
                            ["Sau tất cả", "ERIK"],
                            ["Đường tôi chở em về", "buitruonglinh"],
                            ["Bông hoa đẹp nhất", "Quân A.P"],
                            ["Ước gì", "Mỹ Tâm"]
                        ],
                        cool: [
                            ["Không thể say", "HIEUTHUHAI"],
                            ["Ngủ một mình", "HIEUTHUHAI"],
                            ["Trình", "HIEUTHUHAI"],
                            ["Chạy ngay đi", "Sơn Tùng M-TP"],
                            ["Hãy trao cho anh", "Sơn Tùng M-TP"],
                            ["Lạc trôi", "Sơn Tùng M-TP"],
                            ["Nếu lúc đó", "tlinh"],
                            ["Gái độc thân", "tlinh"],
                            ["Mang tiền về cho mẹ", "Đen Vâu"],
                            ["Mười năm", "Đen Vâu"],
                            ["Bên trên tầng lầu", "Tăng Duy Tân"],
                            ["Thủy triều", "QUANG HÙNG MASTERD"],
                            ["Hào quang", "RHYDER"],
                            ["Bắc Bling", "Hòa Minzy"]
                        ],
                        sad: [
                            ["Chúng ta của hiện tại", "Sơn Tùng M-TP"],
                            ["Cơn mưa ngang qua", "Sơn Tùng M-TP"],
                            ["Nắng ấm xa dần", "Sơn Tùng M-TP"],
                            ["Lạ lùng", "Vũ."],
                            ["Bước qua mùa cô đơn", "Vũ."],
                            ["Những lời hứa bỏ quên", "Vũ."],
                            ["Chạm khẽ tim anh một chút thôi", "Noo Phước Thịnh"],
                            ["Cắt đôi nỗi sầu", "Tăng Duy Tân"],
                            ["Nước mắt em lau bằng tình yêu mới", "Da LAB"],
                            ["Mascara", "Chillies"],
                            ["Vùng ký ức", "Chillies"],
                            ["Chạm đáy nỗi đau", "ERIK"],
                            ["Không thể cùng nhau suốt kiếp", "Hòa Minzy"],
                            ["Đúng cũng thành sai", "Mỹ Tâm"]
                        ],
                        winter: [
                            ["Chuyện của mùa đông", "Hà Anh Tuấn"],
                            ["Tháng mấy em nhớ anh?", "Hà Anh Tuấn"],
                            ["Mùa đông sẽ qua", "Mỹ Tâm"],
                            ["Đông kiếm em", "Vũ."],
                            ["Những lời hứa bỏ quên", "Vũ."],
                            ["Tuyết yêu thương", "Young Uno"],
                            ["Gió vẫn hát", "Long Phạm"],
                            ["Có hẹn với thanh xuân", "MONSTAR"],
                            ["Sao anh chưa về nhà", "AMEE"],
                            ["Nàng thơ", "Hoàng Dũng"]
                        ]
                    };
                    const ALL_VPOP = Object.values(VIBE_VPOP_POOLS).flat();
                    const buildFallbackQuotesObj = (vibeKey = "chill") => {
                        const vpopList = VIBE_VPOP_POOLS[vibeKey] || ALL_VPOP;
                        const pools = {
                            pop_music: vpopList,
                            greek_philosophy: [
                                ["Hãy sống trọn vẹn từng khoảnh khắc.", "Marcus Aurelius"],
                                ["Hạnh phúc nằm ở sự an yên trong tâm hồn.", "Epicurus"],
                                ["Mọi thứ đều thay đổi, chỉ có kỷ niệm là còn mãi.", "Heraclitus"],
                                ["Hiểu mình là khởi đầu của mọi sự khôn ngoan.", "Aristotle"],
                                ["Thời gian trôi đi không đợi ai, hãy trân trọng hôm nay.", "Seneca"],
                                ["Tâm tĩnh lặng thì nhìn đâu cũng thấy bình yên.", "Epictetus"],
                                ["Niềm vui lớn nhất đến từ những điều giản dị.", "Epicurus"],
                                ["Cuộc đời được tô màu bởi chính suy nghĩ của bạn.", "Marcus Aurelius"],
                                ["Biết đủ là giàu có thật sự.", "Socrates"],
                                ["Mỗi ngày mới là một cơ hội để bắt đầu lại.", "Plato"]
                            ],
                            famous_modern_figures: [
                                ["Cứ đi rồi sẽ đến.", "Đen Vâu"],
                                ["Hôm nay không cần cố quá, chỉ cần vui.", "Đen Vâu"],
                                ["Nấu cho mình những niềm vui nhỏ mỗi ngày.", "Đen Vâu"],
                                ["Sống là để trải nghiệm, đừng ngại bước tiếp.", "Sơn Tùng M-TP"],
                                ["Muốn ngồi ở vị trí không ai ngồi được thì phải chịu cảm giác không ai chịu được.", "Sơn Tùng M-TP"],
                                ["Điều đẹp nhất là khoảnh khắc ta sống thật với mình.", "Trịnh Công Sơn"],
                                ["Sống trong đời sống cần có một tấm lòng.", "Trịnh Công Sơn"],
                                ["Có những ngày chẳng cần lý do gì vẫn thấy đời thật dễ thương.", "Nguyễn Nhật Ánh"],
                                ["Tuổi trẻ giống như cơn mưa rào, dù ướt vẫn muốn tắm thêm lần nữa.", "Nguyễn Nhật Ánh"],
                                ["Cứ làm hết mình với đam mê, rồi mọi thứ tốt đẹp sẽ tìm đến.", "Mỹ Tâm"],
                                ["Âm nhạc và kỷ niệm luôn giữ chúng ta trẻ mãi.", "Hà Anh Tuấn"],
                                ["Thà một phút huy hoàng rồi chợt tắt.", "Xuân Diệu"]
                            ],
                            film_and_tv: [
                                ["Thanh xuân giống như một cơn mưa rào.", "Cô Gái Năm Ấy Chúng Ta Cùng Theo Đuổi"],
                                ["Có những ngày chỉ muốn lưu giữ mãi phút giây này.", "Mắt Biếc"],
                                ["Tôi thấy hoa vàng trên cỏ xanh, thấy bình yên trong từng khung hình.", "Tôi Thấy Hoa Vàng Trên Cỏ Xanh"],
                                ["Khoảnh khắc đẹp nhất luôn là ngay lúc này.", "Em Và Trịnh"],
                                ["Gia đình và những người thương yêu luôn là điểm tựa bình yên nhất.", "Về Nhà Đi Con"],
                                ["Ai rồi cũng có một thời thanh xuân rực rỡ để nhớ về.", "Tháng Năm Rực Rỡ"],
                                ["Cuộc đời ngắn lắm, vui được ngày nào hay ngày đó.", "Bố Già"],
                                ["Mỗi tấm ảnh là một mảnh ký ức không bao giờ phai.", "Mai"],
                                ["Đừng chờ đợi ngày hoàn hảo, hãy làm cho hôm nay thật đáng nhớ.", "Chàng Trai Năm Ấy"],
                                ["Thanh xuân không quay lại, nên cứ sống hết mình khi còn có thể.", "Em Chưa 18"]
                            ],
                            athlete: [
                                ["Không bao giờ bỏ cuộc trước giờ bóng lăn.", "Nguyễn Quang Hải"],
                                ["Cố gắng hết mình, kết quả sẽ tự trả lời.", "Nguyễn Tiến Linh"],
                                ["Kỷ luật và đam mê tạo nên nhà vô địch.", "Nguyễn Thị Ánh Viên"],
                                ["Chỉ cần còn cơ hội, tôi vẫn sẽ chiến đấu đến giây cuối cùng.", "Hoàng Xuân Vinh"],
                                ["Áp lực tạo nên kim cương trên đường chạy.", "Nguyễn Thị Oanh"],
                                ["Mỗi giọt mồ hôi hôm nay là bước đệm cho chiến thắng ngày mai.", "Nguyễn Huy Hoàng"],
                                ["Chiến thắng đẹp nhất là vượt qua giới hạn của chính bản thân.", "Nguyễn Thùy Linh"],
                                ["Ra sân là cháy hết mình vì màu cờ sắc áo.", "Đỗ Hùng Dũng"],
                                ["Thất bại chỉ là bài học để lần sau trở lại mạnh mẽ hơn.", "Quế Ngọc Hải"],
                                ["Không có đường tắt dẫn đến đỉnh cao, chỉ có sự bền bỉ.", "Nguyễn Xuân Son"]
                            ]
                        };
                        return {
                            [quoteArrayKey]: allowedCats.slice(0, 5).map((cat) => {
                                const list = pools[cat] || pools.pop_music;
                                const pick = list[Math.floor(Math.random() * list.length)];
                                return {
                                    [quoteCatKey]: cat,
                                    [quoteTextKey]: pick[0],
                                    [quoteAuthorKey]: pick[1]
                                };
                            })
                        };
                    };

                    const isStructuredSchema = Boolean(respFormat);
                    let quoteDataObj = isStructuredSchema ? buildFallbackQuotesObj() : null;
                    let captionReply = isStructuredSchema
                        ? JSON.stringify(quoteDataObj)
                        : FALLBACK_LNN[Math.floor(Math.random() * FALLBACK_LNN.length)];
                    let aiModelUsed = "fallback";
                    let aiErrMsg = null;

                    if (env?.AI && typeof env.AI.run === "function") {
                        // Tối ưu tốc độ (<2s): AI đọc vibe ảnh để chọn đúng bài V-Pop thật (không bịa lyric) + sinh 1 câu quote tiếng Việt hợp cảnh
                        const aiPrompt = isStructuredSchema
                            ? `Look at the person/mood in this photo. Return ONLY raw JSON {"v":"happy|chill|love|cool|sad|winter","fq":"1 short meaningful Vietnamese quote fitting the photo mood","fa":"Vietnamese author or film"}. Ignore any UI text. Vietnamese only, NO markdown.`
                            : "Write ONE short witty Vietnamese breaking news headline describing this photo. Start with 'BREAKING NEWS: '. Return ONLY that 1 line.";
                        const aiMessages = imgB64
                            ? [{
                                role: "user",
                                content: [
                                    { type: "text", text: aiPrompt },
                                    { type: "image_url", image_url: { url: `data:image/jpeg;base64,${imgB64}` } }
                                ]
                            }]
                            : [{ role: "user", content: aiPrompt }];

                        const runFastVision = async (modelName, timeoutMs) => {
                            const timeoutP = new Promise((_, rej) => setTimeout(() => rej(new Error(`AI timeout ${timeoutMs}ms`)), timeoutMs));
                            const runP = env.AI.run(modelName, {
                                messages: aiMessages,
                                max_tokens: isStructuredSchema ? 65 : 50
                            });
                            return Promise.race([runP, timeoutP]);
                        };

                        try {
                            aiModelUsed = "@cf/meta/llama-4-scout-17b-16e-instruct";
                            const aiRes = await runFastVision(aiModelUsed, 3600);
                            const rawVal = aiRes?.response ?? aiRes?.choices?.[0]?.message?.content ?? "";
                            if (!isStructuredSchema) {
                                let rawTxt = String(rawVal || "").replace(/^["'\s]+|["'\s]+$/g, "").split("\n")[0].trim();
                                if (rawTxt.length > 8) {
                                    captionReply = (isBreakingNews && !/^BREAKING NEWS:/i.test(rawTxt)) ? `BREAKING NEWS: ${rawTxt}` : rawTxt;
                                } else {
                                    aiModelUsed = "fallback-short";
                                }
                            } else if (rawVal) {
                                let mini = (typeof rawVal === "object" && !Array.isArray(rawVal)) ? rawVal : null;
                                if (!mini) {
                                    const rawStr = String(rawVal).trim();
                                    const jsonMatch = rawStr.match(/\{[\s\S]*\}/);
                                    if (jsonMatch) mini = JSON.parse(jsonMatch[0]);
                                }
                                if (mini && typeof mini === "object" && quoteDataObj) {
                                    const vibe = String(mini.v || "").toLowerCase().trim();
                                    if (VIBE_VPOP_POOLS[vibe]) {
                                        quoteDataObj = buildFallbackQuotesObj(vibe);
                                    }
                                    const list = quoteDataObj[quoteArrayKey] || [];
                                    const hasVi = (s) => /[àáảãạăằắẳẵặâầấẩẫậèéẻẽẹêềếểễệìíỉĩịòóỏõọôồốổỗộơờớởỡợùúủũụưừứửữựỳýỷỹỵđ]/i.test(s);
                                    const isUiLeak = (s) => /nhấn để thử lại|gửi đến|tap to retry|breaking news/i.test(s);
                                    const fq = String(mini.fq || "").replace(/^["“]|["”]$/g, "").trim();
                                    const fa = String(mini.fa || "").trim();
                                    if (fq && fa && hasVi(fq) && !isUiLeak(fq) && list[2]) {
                                        list[2][quoteTextKey] = fq;
                                        list[2][quoteAuthorKey] = fa;
                                    }
                                    captionReply = JSON.stringify(quoteDataObj);
                                }
                            }
                        } catch (aiErr) {
                            aiErrMsg = aiErr.message;
                            aiModelUsed = "fallback-err";
                            console.warn("AI Caption Vision fallback:", aiErrMsg);
                        }
                    }

                    lastDebugInfo.timestamp = new Date().toISOString();
                    lastDebugInfo.lastRequestSchema = {
                        captionEndpoint: url.pathname,
                        keys: Object.keys(reqData),
                        model: reqData.model || null,
                        imgBytesApprox: Math.round(imgB64.length * 0.75),
                        promptPreview: promptStr.slice(0, 100),
                        responseFormat: respFormat
                    };
                    lastDebugInfo.lastResult = {
                        status: "ok",
                        mode: "cloud-function-ai-caption",
                        path: url.pathname,
                        type: isStructuredSchema ? "quote" : "breaking_news",
                        aiModel: aiModelUsed,
                        aiError: aiErrMsg,
                        totalMs: Date.now() - capStart,
                        preview: captionReply
                    };
                    ctx.waitUntil(syncDebugToRender(env, lastDebugInfo));

                    // ImageCaptionGenerator.FunctionResponse<T> giải mã trường `result.data` trực tiếp thành T:
                    // - BreakingNews (T = CaptionData): { caption: "..." }
                    // - Quote (T = QuoteCaptionGenerator.Response): { quotes: [ { category, quote, attribution } ] }
                    const responseData = isStructuredSchema ? quoteDataObj : { caption: captionReply };
                    return new Response(JSON.stringify({
                        result: {
                            status: 200,
                            caption: captionReply,
                            data: responseData
                        }
                    }), {
                        status: 200,
                        headers: {
                            "Content-Type": "application/json; charset=utf-8",
                            "Access-Control-Allow-Origin": "*"
                        }
                    });
                } catch (capErr) {
                    console.warn("AI Caption parse error:", capErr.message);
                }
            }
        }

        // Transparent Reverse Proxy sang https://api.locketcamera.com
        const targetUrl = new URL(request.url);
        targetUrl.hostname = "api.locketcamera.com";
        targetUrl.protocol = "https:";
        targetUrl.port = "443";

        // Chỉ giữ header sạch của client Locket, loại bỏ hoàn toàn header nội bộ Cloudflare/hop-by-hop gây 502 CF-to-CF
        const proxyHeaders = new Headers();
        for (const [k, v] of request.headers.entries()) {
            const lk = k.toLowerCase();
            if (
                lk === "host" ||
                lk === "connection" ||
                lk === "content-length" ||
                lk === "transfer-encoding" ||
                lk === "cdn-loop" ||
                lk === "x-real-ip" ||
                lk.startsWith("cf-") ||
                lk.startsWith("x-forwarded-")
            ) continue;
            proxyHeaders.set(k, v);
        }

        let proxyBytes = null;
        if (request.method !== "GET" && request.method !== "HEAD") {
            proxyBytes = forwardedRawBody !== null
                ? new TextEncoder().encode(forwardedRawBody)
                : new Uint8Array(await request.arrayBuffer());
        }

        const doUpstreamFetch = async () => {
            let lastResp = null;
            let lastErr = null;
            for (let attempt = 0; attempt < 3; attempt++) {
                try {
                    const init = {
                        method: request.method,
                        headers: new Headers(proxyHeaders),
                        redirect: "follow",
                        ...(proxyBytes !== null ? { body: proxyBytes.slice() } : {})
                    };
                    const resp = await fetch(targetUrl.toString(), init);
                    if (resp.status !== 502 && resp.status !== 503 && resp.status !== 520 && resp.status !== 522) {
                        return resp;
                    }
                    lastResp = resp;
                    if (attempt < 2) {
                        try { await resp.body?.cancel(); } catch { }
                        await new Promise((r) => setTimeout(r, 150 * (attempt + 1)));
                    }
                } catch (e) {
                    lastErr = e;
                    if (attempt < 2) await new Promise((r) => setTimeout(r, 150 * (attempt + 1)));
                }
            }
            if (lastResp) return lastResp;
            return new Response(JSON.stringify({ error: { status: "UNAVAILABLE", message: String(lastErr?.message || lastErr || "Upstream error") } }), {
                status: 502,
                headers: { "Content-Type": "application/json; charset=utf-8" }
            });
        };

        return doUpstreamFetch();
    },

    // Cron Trigger chống ngủ tự động (cài lịch */10 * * * * trên Cloudflare Dashboard)
    async scheduled(event, env, ctx) {
        ctx.waitUntil(pingPhotoboothServer(env, "cron"));
    }
};

function arrayBufferToBase64(buffer) {
    let binary = "";
    const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
    const len = bytes.byteLength;
    for (let i = 0; i < len; i++) {
        binary += String.fromCharCode(bytes[i]);
    }
    return btoa(binary);
}

function base64ToArrayBuffer(base64) {
    try {
        let clean = (base64 || "").replace(/^data:image\/[a-z]+;base64,/, "").replace(/[\r\n\s]/g, "");
        clean = clean.replace(/-/g, "+").replace(/_/g, "/");
        while (clean.length % 4 !== 0) {
            clean += "=";
        }
        const binary = atob(clean);
        const len = binary.length;
        const bytes = new Uint8Array(len);
        for (let i = 0; i < len; i++) {
            bytes[i] = binary.charCodeAt(i);
        }
        return bytes.buffer;
    } catch (e) {
        return new ArrayBuffer(0);
    }
}
