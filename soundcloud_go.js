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
            obj.features = Array.isArray(obj.features)
                ? obj.features.map((f) => {
                      if (!f || typeof f !== "object") return f;
                      const n = String(f.name || "");
                      if (n === "no_audio_ads" || n === "hq_audio" || n === "offline_sync" || n === "high_tier") {
                          return Object.assign({}, f, { enabled: true, plans: ["high_tier", "mid_tier"] });
                      }
                      if (n === "ads" || n === "audio_ads" || n === "display_ads") {
                          return Object.assign({}, f, { enabled: false });
                      }
                      return f;
                  })
                : [
                      { name: "offline_sync", enabled: true, plans: ["high_tier", "mid_tier"] },
                      { name: "no_audio_ads", enabled: true, plans: ["high_tier", "mid_tier"] },
                      { name: "hq_audio", enabled: true, plans: ["high_tier"] },
                      { name: "system_playlist_in_library", enabled: true, plans: [] },
                      { name: "ads_krux", enabled: false, plans: [] },
                      { name: "new_home", enabled: true, plans: [] },
                      { name: "spotlight", enabled: false, plans: [] }
                  ];
        }
        $done({ body: JSON.stringify(obj) });
    } catch {
        $done({});
    }
}
