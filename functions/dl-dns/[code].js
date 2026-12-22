// Cloudflare Pages Function: Short-lived Personalized Locket Gold DNS Profile Downloader
// URL: https://vincenttrick.pages.dev/dl-dns/<code> (30 min expiry, max 3 downloads)

const ROOT_CA_B64 =
  "MIID4TCCAsmgAwIBAgICEAAwDQYJKoZIhvcNAQELBQAwgYAxCzAJBgNVBAYTAlZO" +
  "MQwwCgYDVQQIDANIQ00xDDAKBgNVBAcMA0hDTTEVMBMGA1UECgwMVmluY2VudHRy" +
  "aWNrMRgwFgYDVQQLDA9WaW5jZW50IFJvb3QgQ0ExJDAiBgNVBAMMG1ZpbmNlbnQg" +
  "TG9ja2V0IEdvbGQgUm9vdCBDQTAeFw0yNTEyMDEwMDAwMDBaFw0zNjEyMDEwMDAw" +
  "MDBaMIGAMQswCQYDVQQGEwJWTjEMMAoGA1UECAwDSENNMQwwCgYDVQQHDANIQ00x" +
  "FTATBgNVBAoMDFZpbmNlbnR0cmljazEYMBYGA1UECwwPVmluY2VudCBSb290IENB" +
  "MSQwIgYDVQQDDBtWaW5jZW50IExvY2tldCBHb2xkIFJvb3QgQ0EwggEiMA0GCSqG" +
  "SIb3DQEBAQUAA4IBDwAwggEKAoIBAQCtOWqh0OAnqKghYiClk9l9TJmBHE4I3KXT" +
  "+s4LYDCwBxASI9bATT8dasJ5H3R6y86Ntf8yTE2jKEU27RG864gYB5VtIwyDx4E+" +
  "BbxfUJfvoTIZKlc62TXD9uaOTOVNglbFpcqymQVrskkTS+XocylHugm6nKZGDqoI" +
  "d16yJGXk17I2xGWaA/ax1OE83GKOFadhAQ4/EZ8cZLhzISEyFTmW/3cWFUU5Ywp4" +
  "afEnB+mKnS+2aDscZKPgfFPsOEOYFLyaTEB+sV+JIIkaKJjHCJR9vxaRVTK2UzUz" +
  "JF9QjeInMKbG1BtwHr7xayy6P0UljWju73t7z0ANhrJWVaw1ECaLAgMBAAGjYzBh" +
  "MB0GA1UdDgQWBBTmj6nTySyfsSJIx2VQjlosexdVaTAfBgNVHSMEGDAWgBTmj6nT" +
  "ySyfsSJIx2VQjlosexdVaTAPBgNVHRMBAf8EBTADAQH/MA4GA1UdDwEB/wQEAwIB" +
  "BjANBgkqhkiG9w0BAQsFAAOCAQEAOwFijVKzJ6FJV9PVMaSfAulDHp1lU6yEhq0F" +
  "9HEzmRIn9YluraBflFsh448mPQi5nsOKW0XTD2YbncN9yYdkrP2H0ufFs/hlco6y" +
  "YsnCUn3QMwlkYJjRWRBN60+rQjuSZuvJTgAF1p//XnA7FfYZHT7qoWst0DNReeu1" +
  "54A4NF0mXPnOaegY+eei53jmYZnK8vFVpFR0KbfauSzgTx7PrurfO5sDL4nWuvoJ" +
  "+HFMe/LaO9xdN6OaCLALf6FwZcb9gAkmcZIVZlsSQJQvmpIfYSICTUvYGSknAukc" +
  "MydziLwqUQwCEOGEeIU9y0PTMxTwdT/bLBjIO0eDrARkFhdDFQ==";

function escapeXml(str) {
  return String(str || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function makeUuid(hex32, salt) {
  const h = (hex32 + salt).replace(/[^a-f0-9]/gi, "0").slice(0, 32).toUpperCase();
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-A${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

function renderExpiredHtml(title, msg) {
  return `<!DOCTYPE html><html lang="vi"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title><style>body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#0b0f19;color:#f8fafc;font-family:-apple-system,sans-serif;padding:20px}.box{max-width:380px;width:100%;background:#131a2a;border:1px solid #24304a;border-radius:18px;padding:26px 22px;text-align:center}h1{margin:0 0 10px;font-size:20px}p{margin:0 0 20px;color:#94a3b8;font-size:14px;line-height:1.55}a{display:inline-block;padding:12px 20px;border-radius:12px;background:#2563eb;color:#fff;font-weight:700;text-decoration:none;font-size:14px}</style></head><body><div class="box"><div style="font-size:40px;margin-bottom:10px">⏳</div><h1>${title}</h1><p>${msg}</p><a href="https://t.me/cuonghym" target="_blank" rel="noopener">Liên hệ Telegram @cuonghym</a></div></body></html>`;
}

const LINK_PREVIEW_BOTS = /TelegramBot|facebookexternalhit|Facebot|WhatsApp|Zalo|Twitterbot|Discordbot|Slackbot|LinkedInBot/i;

export async function onRequestGet(context) {
  const { request, env, params } = context;
  const ua = request.headers.get("user-agent") || "";
  if (LINK_PREVIEW_BOTS.test(ua)) {
    return new Response("Vincent Locket Gold DNS Profile — Liên hệ @cuonghym", {
      status: 200,
      headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" },
    });
  }
  const code = String(params?.code || "").trim();

  if (!env?.ONE_TIME_LINKS || !/^[a-f0-9]{24,64}$/i.test(code)) {
    return new Response(renderExpiredHtml("Link tải không hợp lệ", "Vui lòng liên hệ <b>@cuonghym</b> để nhận link tải mới."), {
      status: 404,
      headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" },
    });
  }

  const raw = await env.ONE_TIME_LINKS.get(`dns_dl:${code}`);
  if (!raw) {
    return new Response(
      renderExpiredHtml("Link tải đã hết hạn", "Mỗi link chỉ có hiệu lực 30 phút (tối đa 3 lượt tải). Vui lòng liên hệ <b>@cuonghym</b> để cấp lại link."),
      { status: 410, headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } }
    );
  }

  let dl;
  try {
    dl = JSON.parse(raw);
  } catch {
    return new Response("Invalid download metadata", { status: 500 });
  }

  const remaining = Number(dl.left || 0) - 1;
  if (remaining <= 0) {
    await env.ONE_TIME_LINKS.delete(`dns_dl:${code}`);
  } else {
    const ttlLeft = Math.max(60, Math.floor(((dl.expAt || Date.now() + 600000) - Date.now()) / 1000));
    await env.ONE_TIME_LINKS.put(`dns_dl:${code}`, JSON.stringify({ ...dl, left: remaining }), { expirationTtl: ttlLeft });
  }

  const name = escapeXml(dl.name || "VIP");
  const token = String(dl.token || "");
  const wrappedCert = ROOT_CA_B64.match(/.{1,64}/g).map((l) => `\t\t\t${l}`).join("\n");
  const safeFile = String(dl.name || "vip").replace(/[^a-zA-Z0-9_-]+/g, "-").replace(/^-|-$/g, "") || "vip";

  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
\t<key>PayloadDisplayName</key>
\t<string>Vincent Locket Gold — ${name}</string>
\t<key>PayloadDescription</key>
\t<string>Hồ sơ Locket Gold DNS riêng cho ${name}. Sau khi cài xong, vào Cài đặt &gt; Cài đặt chung &gt; Giới thiệu &gt; Cài đặt tin cậy chứng nhận và bật xanh Vincent Locket Gold Root CA.</string>
\t<key>PayloadIdentifier</key>
\t<string>com.vincenttrick.locketgold.dns.${token.slice(0, 12)}</string>
\t<key>PayloadOrganization</key>
\t<string>Vincenttrick</string>
\t<key>PayloadRemovalDisallowed</key>
\t<false/>
\t<key>PayloadType</key>
\t<string>Configuration</string>
\t<key>PayloadUUID</key>
\t<string>${makeUuid(token, "1111")}</string>
\t<key>PayloadVersion</key>
\t<integer>1</integer>
\t<key>PayloadContent</key>
\t<array>
\t\t<dict>
\t\t\t<key>PayloadType</key>
\t\t\t<string>com.apple.dnsSettings.managed</string>
\t\t\t<key>PayloadVersion</key>
\t\t\t<integer>1</integer>
\t\t\t<key>PayloadIdentifier</key>
\t\t\t<string>com.vincenttrick.locketgold.dns.${token.slice(0, 12)}.doh</string>
\t\t\t<key>PayloadUUID</key>
\t\t\t<string>${makeUuid(token, "2222")}</string>
\t\t\t<key>PayloadDisplayName</key>
\t\t\t<string>Vincent Locket DNS (${name})</string>
\t\t\t<key>DNSSettings</key>
\t\t\t<dict>
\t\t\t\t<key>DNSProtocol</key>
\t\t\t\t<string>HTTPS</string>
\t\t\t\t<key>ServerURL</key>
\t\t\t\t<string>https://vincenttrick.pages.dev/locket-dns/${token}</string>
\t\t\t\t<key>SupplementalMatchDomains</key>
\t\t\t\t<array>
\t\t\t\t\t<string>api.revenuecat.com</string>
\t\t\t\t\t<string>rc-cdn.revenuecat.com</string>
\t\t\t\t\t<string>sdk.revenuecat.com</string>
\t\t\t\t\t<string>revenuecat.com</string>
\t\t\t\t\t<string>firebaseremoteconfig.googleapis.com</string>
\t\t\t\t\t<string>firebaseremoteconfigrealtime.googleapis.com</string>
\t\t\t\t\t<string>appattest.apple.com</string>
\t\t\t\t\t<string>firebaselogging.googleapis.com</string>
\t\t\t\t\t<string>firebaselogging-pa.googleapis.com</string>
\t\t\t\t</array>
\t\t\t</dict>
\t\t\t<key>OnDemandRules</key>
\t\t\t<array>
\t\t\t\t<dict>
\t\t\t\t\t<key>Action</key>
\t\t\t\t\t<string>Connect</string>
\t\t\t\t</dict>
\t\t\t</array>
\t\t</dict>
\t\t<dict>
\t\t\t<key>PayloadType</key>
\t\t\t<string>com.apple.security.root</string>
\t\t\t<key>PayloadVersion</key>
\t\t\t<integer>1</integer>
\t\t\t<key>PayloadIdentifier</key>
\t\t\t<string>com.vincenttrick.locketgold.dns.rootca</string>
\t\t\t<key>PayloadUUID</key>
\t\t\t<string>${makeUuid(token, "3333")}</string>
\t\t\t<key>PayloadDisplayName</key>
\t\t\t<string>Vincent Locket Gold Root CA</string>
\t\t\t<key>PayloadContent</key>
\t\t\t<data>
${wrappedCert}
\t\t\t</data>
\t\t</dict>
\t</array>
</dict>
</plist>`;

  return new Response(xml, {
    status: 200,
    headers: {
      "Content-Type": "application/x-apple-aspen-config",
      "Content-Disposition": `attachment; filename="Vincent-Locket-${safeFile}.mobileconfig"`,
      "Cache-Control": "no-store",
    },
  });
}
