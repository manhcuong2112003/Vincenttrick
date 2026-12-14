// spotify_json.js - Chuyển platform=iphone -> ipad để mở chọn bài tùy ý trên Spotify iOS
let url = ($request && $request.url) || "";
if (url.includes("com:443")) url = url.replace("com:443", "com");
if (url.includes("platform=iphone")) url = url.replace("platform=iphone", "platform=ipad");
$done({ url });
