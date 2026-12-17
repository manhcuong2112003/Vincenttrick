// Shared DNS customer CRUD (used by both Telegram Bot and Admin Mini App)

export function randomHex(len = 16) {
    const bytes = new Uint8Array(Math.ceil(len / 2));
    crypto.getRandomValues(bytes);
    return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("").slice(0, len);
}

export async function loadDnsUsers(env) {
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

export async function saveDnsIndex(env, tokens) {
    await env.ONE_TIME_LINKS.put("dns_index", JSON.stringify(Array.from(new Set(tokens))));
}

export async function saveDnsUser(env, user, isNew = false) {
    await env.ONE_TIME_LINKS.put(`dns_user:${user.token}`, JSON.stringify(user));
    if (isNew) {
        const existing = await loadDnsUsers(env);
        await saveDnsIndex(env, [...existing.map((u) => u.token), user.token]);
    }
}

export async function createDnsDownloadLink(env, user, pagesBase) {
    const code = randomHex(16);
    const expAt = Date.now() + 30 * 60 * 1000;
    await env.ONE_TIME_LINKS.put(
        `dns_dl:${code}`,
        JSON.stringify({ token: user.token, name: user.name, left: 3, expAt }),
        { expirationTtl: 1800 }
    );
    return `${pagesBase}/dl-dns/${code}`;
}

export function formatDnsExpiry(user) {
    if (user.status !== "active") return "🚫 Đã thu hồi";
    if (!user.expiresAt) return "♾️ Vĩnh viễn";
    const diffMs = Number(user.expiresAt) - Date.now();
    if (diffMs <= 0) return "⏳ Hết hạn";
    const hrs = Math.ceil(diffMs / 3600000);
    return hrs <= 48 ? `✅ Còn ${hrs}h` : `✅ Còn ${Math.ceil(hrs / 24)} ngày`;
}

export function findDnsUser(users, query) {
    const q = String(query || "").trim().toLowerCase();
    if (!q) return null;
    return users.find((u) => u.id.toLowerCase() === q || u.name.toLowerCase() === q)
        || users.find((u) => u.name.toLowerCase().includes(q));
}

export async function createDnsUserRecord(env, { name, days = 30, isTrial = false, pagesBase }) {
    const cleanName = String(name || "").trim().slice(0, 40);
    if (!cleanName) throw new Error("Thiếu tên khách");
    const cleanDays = Math.max(0, Math.floor(Number(days) || 0));
    const token = randomHex(16);
    const now = Date.now();
    const user = {
        id: token.slice(0, 6),
        name: cleanName,
        token,
        status: "active",
        plan: isTrial || cleanDays === 1 ? "trial_24h" : (cleanDays === 0 ? "lifetime" : `${cleanDays}d`),
        createdAt: now,
        expiresAt: cleanDays === 0 ? 0 : now + cleanDays * 86400000
    };
    await saveDnsUser(env, user, true);
    const url = await createDnsDownloadLink(env, user, pagesBase);
    return { user, url };
}

export async function renewDnsUserRecord(env, query, days) {
    const users = await loadDnsUsers(env);
    const user = findDnsUser(users, query);
    if (!user) return null;
    const cleanDays = Math.max(0, Math.floor(Number(days) || 0));
    const baseTime = user.expiresAt && user.expiresAt > Date.now() ? user.expiresAt : Date.now();
    user.status = "active";
    user.expiresAt = cleanDays === 0 ? 0 : baseTime + cleanDays * 86400000;
    user.plan = cleanDays === 0 ? "lifetime" : `${cleanDays}d`;
    await saveDnsUser(env, user, false);
    return user;
}

export async function revokeDnsUserRecord(env, query) {
    const users = await loadDnsUsers(env);
    const user = findDnsUser(users, query);
    if (!user) return null;
    user.status = "revoked";
    await saveDnsUser(env, user, false);
    return user;
}
