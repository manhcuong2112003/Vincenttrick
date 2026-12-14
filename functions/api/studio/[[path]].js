// Same-origin proxy: /api/studio/* -> Cloudflare Worker /studio/*
// Cô lập hoàn toàn với cổng Token 1 lần của trang chính (/) và chỉ cho phép đúng 4 endpoint Studio hợp lệ.
const WORKER_ORIGIN = "https://vincenttrick.manhcuong2112003.workers.dev";
const ALLOWED_PATHS = new Set(["me", "captions", "photobooth-suggest", "sync"]);

export async function onRequest(context) {
    const { request, params } = context;
    const url = new URL(request.url);
    const subPath = Array.isArray(params.path) ? params.path.join("/") : (params.path || "");

    if (!ALLOWED_PATHS.has(subPath)) {
        return new Response(JSON.stringify({ error: "Endpoint không hợp lệ" }), {
            status: 404,
            headers: { "Content-Type": "application/json; charset=utf-8" }
        });
    }

    // Chặn CSRF / gọi POST-DELETE từ domain lạ bên ngoài
    if (request.method !== "GET" && request.method !== "HEAD") {
        const origin = (request.headers.get("origin") || "").trim();
        if (origin && origin !== url.origin) {
            return new Response(JSON.stringify({ error: "Origin không được phép" }), {
                status: 403,
                headers: { "Content-Type": "application/json; charset=utf-8" }
            });
        }
    }

    const targetUrl = `${WORKER_ORIGIN}/studio/${subPath}${url.search}`;
    const hdrs = new Headers();
    const ct = request.headers.get("content-type");
    if (ct) hdrs.set("content-type", ct);
    const cl = request.headers.get("content-length");
    if (cl) hdrs.set("content-length", cl);
    const cookie = request.headers.get("cookie");
    if (cookie) hdrs.set("cookie", cookie);
    const origin = request.headers.get("origin");
    if (origin) hdrs.set("origin", origin);
    const ip = request.headers.get("cf-connecting-ip") || "";
    if (ip) {
        hdrs.set("x-studio-client-ip", ip);
        hdrs.set("x-studio-hop", "vincent-pages-v1");
    }

    const init = { method: request.method, headers: hdrs };
    if (request.method !== "GET" && request.method !== "HEAD") {
        init.body = request.body;
    }

    const upstream = await fetch(targetUrl, init);
    const outHdrs = new Headers(upstream.headers);
    outHdrs.set("Cache-Control", "no-store");
    outHdrs.set("X-Content-Type-Options", "nosniff");
    return new Response(upstream.body, {
        status: upstream.status,
        headers: outHdrs
    });
}
