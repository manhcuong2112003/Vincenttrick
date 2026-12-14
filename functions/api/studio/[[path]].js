// Same-origin proxy: /api/studio/* -> Cloudflare Worker /studio/*
// Giữ cookie vt_cid same-origin trên Safari iOS và tận dụng sẵn KV + TELEGRAM_BOT_TOKEN trên Worker.
const WORKER_ORIGIN = "https://vincenttrick.manhcuong2112003.workers.dev";

export async function onRequest(context) {
    const { request, params } = context;
    const url = new URL(request.url);
    const subPath = Array.isArray(params.path) ? params.path.join("/") : (params.path || "");
    const targetUrl = `${WORKER_ORIGIN}/studio/${subPath}${url.search}`;

    const hdrs = new Headers();
    const ct = request.headers.get("content-type");
    if (ct) hdrs.set("content-type", ct);
    const cookie = request.headers.get("cookie");
    if (cookie) hdrs.set("cookie", cookie);
    const ip = request.headers.get("cf-connecting-ip") || "";
    if (ip) {
        hdrs.set("x-studio-client-ip", ip);
        hdrs.set("x-studio-hop", "vincent-pages-v1");
    }

    const init = {
        method: request.method,
        headers: hdrs
    };
    if (request.method !== "GET" && request.method !== "HEAD") {
        init.body = request.body;
    }

    const upstream = await fetch(targetUrl, init);
    const outHdrs = new Headers(upstream.headers);
    outHdrs.set("Cache-Control", "no-store");
    return new Response(upstream.body, {
        status: upstream.status,
        headers: outHdrs
    });
}
