// Cloudflare Pages Function: RFC 8484 Split-DNS DoH for Vincent Locket Gold (Zero-Shadowrocket)
// Endpoint: https://vincenttrick.pages.dev/locket-dns

const MITM_IP = [168, 138, 183, 200];
const MITM_IP_STR = "168.138.183.200";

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
  const qEnd = pos + 4;
  return {
    qname: labels.join(".").toLowerCase(),
    qtype,
    questionSection: queryBytes.slice(12, qEnd),
  };
}

function buildDnsResponse(queryBytes, questionSection, qtype, mode) {
  let answerBytes = new Uint8Array(0);
  let anCount = 0;

  if (mode === "mitm") {
    if (qtype === 1) {
      // Type A -> 168.138.183.200 (TTL 300s)
      anCount = 1;
      answerBytes = new Uint8Array([
        0xc0, 0x0c,
        0x00, 0x01,
        0x00, 0x01,
        0x00, 0x00, 0x01, 0x2c,
        0x00, 0x04,
        MITM_IP[0], MITM_IP[1], MITM_IP[2], MITM_IP[3],
      ]);
    }
    // AAAA (28) & HTTPS/SVCB (65): empty NOERROR -> forces IPv4 TCP 443 (no QUIC)
  } else if (mode === "block") {
    if (qtype === 1) {
      anCount = 1;
      answerBytes = new Uint8Array([
        0xc0, 0x0c,
        0x00, 0x01,
        0x00, 0x01,
        0x00, 0x00, 0x0e, 0x10,
        0x00, 0x04,
        0, 0, 0, 0,
      ]);
    } else if (qtype === 28) {
      anCount = 1;
      answerBytes = new Uint8Array([
        0xc0, 0x0c,
        0x00, 0x1c,
        0x00, 0x01,
        0x00, 0x00, 0x0e, 0x10,
        0x00, 0x10,
        0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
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

function classifyDomain(qname) {
  if (MITM_DOMAINS.has(qname)) return "mitm";
  if (BLOCK_DOMAINS.has(qname)) return "block";
  return "passthrough";
}

export async function onRequest(context) {
  const { request } = context;
  const url = new URL(request.url);
  const accept = request.headers.get("Accept") || "";

  if (url.searchParams.has("name") || accept.includes("application/dns-json")) {
    const name = (url.searchParams.get("name") || "api.revenuecat.com").toLowerCase().replace(/\.$/, "");
    const mode = classifyDomain(name);
    if (mode === "mitm" || mode === "block") {
      const ip = mode === "mitm" ? MITM_IP_STR : "0.0.0.0";
      const ttl = mode === "mitm" ? 300 : 3600;
      return new Response(
        JSON.stringify({
          Status: 0,
          TC: false,
          RD: true,
          RA: true,
          Question: [{ name, type: 1 }],
          Answer: [{ name, type: 1, TTL: ttl, data: ip }],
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
  if (!parsed) {
    return new Response("Bad DNS Request", { status: 400 });
  }

  const mode = classifyDomain(parsed.qname);
  if (mode === "mitm" || mode === "block") {
    const packet = buildDnsResponse(queryBytes, parsed.questionSection, parsed.qtype, mode);
    return new Response(packet, {
      status: 200,
      headers: { "Content-Type": "application/dns-message", "Cache-Control": "no-store" },
    });
  }

  // Fallback for any other domain: forward transparently to 1.1.1.1
  return fetch("https://cloudflare-dns.com/dns-query", {
    method: "POST",
    headers: { "Content-Type": "application/dns-message", Accept: "application/dns-message" },
    body: queryBytes,
  });
}
