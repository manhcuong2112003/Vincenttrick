// soundcloud_go.js - Vá cấu hình SoundCloud Go+ (tắt quảng cáo, mở cờ Go+ client-side, giữ nguyên session gốc)
// shortcut: không thể mở khóa tải offline DRM hoặc bài preview 30s do server SoundCloud khóa cứng.
const raw = ($response && $response.body) || "";
if (!raw) {
    $done({});
} else {
    try {
        const obj = JSON.parse(raw);
        if (obj && typeof obj === "object") {
            obj.plan = Object.assign({}, obj.plan, {
                vendor: "apple",
                id: "high_tier",
                manageable: true,
                plan_upsells: [],
                plan_id: "go-plus",
                upsells: [],
                plan_name: "SoundCloud Go+"
            });
            const ENABLE_FEATURES = ["no_audio_ads", "hq_audio", "offline_sync", "high_tier"];
            const DISABLE_FEATURES = new Set(["ads", "audio_ads", "display_ads", "ads_krux", "spotlight"]);
            const seen = new Set();
            const list = Array.isArray(obj.features)
                ? obj.features.map((f) => {
                      if (!f || typeof f !== "object") return f;
                      const n = String(f.name || "");
                      seen.add(n);
                      if (ENABLE_FEATURES.includes(n)) {
                          return Object.assign({}, f, { enabled: true, plans: ["high_tier", "mid_tier"] });
                      }
                      if (DISABLE_FEATURES.has(n)) {
                          return Object.assign({}, f, { enabled: false });
                      }
                      return f;
                  })
                : [];
            // Bổ sung các cờ Go+ nếu server không trả sẵn cho tài khoản Free
            for (const name of ENABLE_FEATURES) {
                if (!seen.has(name)) list.push({ name, enabled: true, plans: ["high_tier", "mid_tier"] });
            }
            obj.features = list;
        }
        $done({ body: JSON.stringify(obj) });
    } catch {
        $done({});
    }
}
