// Cloudflare Pages Function: Tokenized RFC 8484 Split-DNS DoH for Vincent Locket Gold
// Endpoints:
//   - https://vincenttrick.pages.dev/locket-dns          (portal default)
//   - https://vincenttrick.pages.dev/locket-dns/<token>  (per-customer managed via Telegram Bot)

const MITM_IP = [168, 138, 183, 200];
const MITM_IP_STR = "168.138.183.200";
const TOKEN_CACHE_TTL_MS = 15000;
const tokenMemCache = new Map();

const MITM_DOMAINS = new Set([
  "api.revenuecat.com",
  "rc-cdn.revenuecat.com",
  "sdk.revenuecat.com",
  "revenuecat.com",
  "firebaseremoteconfig.googleapis.com",
]);

const BLOCK_DOMAINS = new Set([
  "firebaseremoteconfigrealtime.googleapis.com",
  "appattest.apple.com",
  "firebaselogging.googleapis.com",
  "firebaselogging-pa.googleapis.com",
]);

function base64UrlToBytes(b64url) {
  const b64 = b64url.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((b64url.length + 3) % 4);
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

function parseDnsQuestion(queryBytes) {
  if (!queryBytes || queryBytes.length < 17) return null;
  const labels = [];
  let pos = 12;
  while (pos < queryBytes.length && queryBytes[pos] !== 0) {
    const len = queryBytes[pos];
    if ((len & 0xc0) === 0xc0) {
      pos += 2;
      break;
    }
    if (pos + 1 + len > queryBytes.length) return null;
    labels.push(String.fromCharCode(...queryBytes.slice(pos + 1, pos + 1 + len)));
    pos += 1 + len;
  }
  if (pos < queryBytes.length && queryBytes[pos] === 0) pos += 1;
  if (pos + 4 > queryBytes.length) return null;
  const qtype = (queryBytes[pos] << 8) | queryBytes[pos + 1];
  return {
    qname: labels.join(".").toLowerCase(),
    qtype,
    questionSection: queryBytes.slice(12, pos + 4),
  };
}

function buildDnsResponse(queryBytes, questionSection, qtype, mode, ttlSec) {
  let answerBytes = new Uint8Array(0);
  let anCount = 0;
  const t0 = (ttlSec >>> 24) & 0xff;
  const t1 = (ttlSec >>> 16) & 0xff;
  const t2 = (ttlSec >>> 8) & 0xff;
  const t3 = ttlSec & 0xff;

  if (mode === "mitm") {
    if (qtype === 1) {
      anCount = 1;
      answerBytes = new Uint8Array([
        0xc0, 0x0c, 0x00, 0x01, 0x00, 0x01, t0, t1, t2, t3,
        0x00, 0x04, MITM_IP[0], MITM_IP[1], MITM_IP[2], MITM_IP[3],
      ]);
    }
  } else if (mode === "block") {
    if (qtype === 1) {
      anCount = 1;
      answerBytes = new Uint8Array([
        0xc0, 0x0c, 0x00, 0x01, 0x00, 0x01, t0, t1, t2, t3,
        0x00, 0x04, 0, 0, 0, 0,
      ]);
    } else if (qtype === 28) {
      anCount = 1;
      answerBytes = new Uint8Array([
        0xc0, 0x0c, 0x00, 0x1c, 0x00, 0x01, t0, t1, t2, t3,
        0x00, 0x10, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
      ]);
    }
  }

  const resp = new Uint8Array(12 + questionSection.length + answerBytes.length);
  resp[0] = queryBytes[0];
  resp[1] = queryBytes[1];
  resp[2] = 0x85;
  resp[3] = 0x80;
  resp[4] = 0x00;
  resp[5] = 0x01;
  resp[6] = 0x00;
  resp[7] = anCount;
  resp.set(questionSection, 12);
  if (answerBytes.length > 0) resp.set(answerBytes, 12 + questionSection.length);
  return resp;
}

async function isTokenActive(env, token) {
  if (!token) return true; // Legacy /locket-dns without token
  if (!/^[a-f0-9]{16,64}$/i.test(token)) return false;
  if (!env?.ONE_TIME_LINKS) return false;

  const now = Date.now();
  const cached = tokenMemCache.get(token);
  if (cached && cached.until > now) return cached.active;

  let active = false;
  try {
    const raw = await env.ONE_TIME_LINKS.get(`dns_user:${token}`);
    if (raw) {
      const u = JSON.parse(raw);
      active = u.status === "active" && (!u.expiresAt || Number(u.expiresAt) > now);
    }
  } catch {
    active = false;
  }

  if (tokenMemCache.size > 1000) tokenMemCache.clear();
  tokenMemCache.set(token, { active, until: now + TOKEN_CACHE_TTL_MS });
  return active;
}

function classifyDomain(qname) {
  if (MITM_DOMAINS.has(qname)) return "mitm";
  if (BLOCK_DOMAINS.has(qname)) return "block";
  return "passthrough";
}

export async function onRequest(context) {
  const { request, env, params } = context;
  const url = new URL(request.url);
  const accept = request.headers.get("Accept") || "";
  const tokenSeg = Array.isArray(params?.token) ? params.token[0] : (params?.token || "");
  const active = await isTokenActive(env, tokenSeg);
  const ttlSec = tokenSeg ? 30 : 300; // Short 30s TTL for per-user tokens so revoke/renew applies fast

  if (url.searchParams.has("name") || accept.includes("application/dns-json")) {
    const name = (url.searchParams.get("name") || "api.revenuecat.com").toLowerCase().replace(/\.$/, "");
    const mode = active ? classifyDomain(name) : "passthrough";
    if (mode === "mitm" || mode === "block") {
      return new Response(
        JSON.stringify({
          Status: 0,
          TC: false,
          RD: true,
          RA: true,
          Question: [{ name, type: 1 }],
          Answer: [{ name, type: 1, TTL: ttlSec, data: mode === "mitm" ? MITM_IP_STR : "0.0.0.0" }],
        }),
        { status: 200, headers: { "Content-Type": "application/dns-json", "Cache-Control": "no-store" } }
      );
    }
    return fetch(`https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(name)}&type=A`, {
      headers: { Accept: "application/dns-json" },
    });
  }

  let queryBytes = null;
  if (request.method === "GET" && url.searchParams.has("dns")) {
    queryBytes = base64UrlToBytes(url.searchParams.get("dns"));
  } else if (request.method === "POST") {
    queryBytes = new Uint8Array(await request.arrayBuffer());
  }

  const parsed = parseDnsQuestion(queryBytes);
  if (!parsed) return new Response("Bad DNS Request", { status: 400 });

  const mode = active ? classifyDomain(parsed.qname) : "passthrough";
  if (mode === "mitm" || mode === "block") {
    const packet = buildDnsResponse(queryBytes, parsed.questionSection, parsed.qtype, mode, ttlSec);
    return new Response(packet, {
      status: 200,
      headers: { "Content-Type": "application/dns-message", "Cache-Control": "no-store" },
    });
  }

  // Expired/revoked or non-Locket domain -> forward transparently to 1.1.1.1 (never breaks internet)
  return fetch("https://cloudflare-dns.com/dns-query", {
    method: "POST",
    headers: { "Content-Type": "application/dns-message", Accept: "application/dns-message" },
    body: queryBytes,
  });
}
