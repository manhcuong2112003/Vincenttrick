# Quy Tắc Làm Việc Với Hình Ảnh & Thiết Kế Khung (`AGENTS.md`)

1. **Phân Tích Đầy Đủ Cả Hình Ảnh & Hình Người (Không Chỉ Đọc Text):**
   - Mỗi khi người dùng gửi ảnh mẫu (khung Photobooth, meme, khung ghép cùng idol/nghệ sĩ, giao diện app), **bắt buộc phải quan sát và phân tích trọn vẹn bố cục hình ảnh, nhân vật/hình người thật, vị trí chủ thể và khoảng trống ghép ảnh** — không bao giờ chỉ đọc chữ trong ảnh rồi tự vẽ khung màu + chữ trống trơn để thay thế.
2. **Bắt Buộc Dùng Hình Người / Ảnh Meme Thật Cho Khung Ghép:**
   - Với **khung meme** (như *Trước & Sau*, *Khen & Chê*): bắt buộc dùng đúng ảnh meme thật làm phần cố định của khung và đục trong suốt đúng các ô ghép ảnh của người dùng.
   - Với **khung Idol / Nghệ sĩ** (như *Martin • Cortis*, *Anh Trai Say Hi*): bắt buộc có **hình người thật đã tách nền** lồng trực tiếp vào từng ô ảnh (để người dùng chụp chung cùng idol), hỗ trợ đủ **2 biến thể bố cục**: **4 ảnh dọc (1×4 strip)** và **4 ảnh 4 góc hình vuông (2×2 grid)**.
   - Nếu chưa có ảnh thật của nghệ sĩ nào, **tuyệt đối không tự tạo khung trống chỉ có màu và tên chữ** — phải chủ động xin ảnh nguồn thật từ người dùng trước khi đưa vào bộ sưu tập.
3. **Bắt Buộc Kiểm Tra Đầy Đủ Các Cờ Quan Trọng Trong `locket_gold_30s.js` (Tránh Cờ = `false` / `undefined`):**
   - Trước mỗi lần cập nhật module, **bắt buộc rà soát và xác thực tự động trong `sync_locket_captions.js`** rằng toàn bộ các cờ tính năng cốt lõi & mở rộng đã được bật `"true"` / `"enabled"`, tuyệt đối không để bị sót (`undefined`) hoặc bị lỡ đặt `"false"` (trừ các cờ cố tình tắt theo yêu cầu người dùng như `profile_badge_enabled` hay `camera_viewfinder_shop_button_hidden`):
     - **Gold VIP & Video 30s:** `is_gold`, `can_record_30s_video`, `video_30s`.
     - **Rep bằng ảnh (Photo Reply):** `photo_reply_enabled`, `reply_moment_photo_enabled`, `direct_message_camera_enabled`.
     - **Caption tùy biến (`static_content`):** Mọi mục tự thêm (như *⏳ Đếm Ngược Sự Kiện*, *Trích dẫn*, *Tin nóng*) bắt buộc dùng `"source": "remote"` (không dùng `"source": "local"` vì Locket sẽ bỏ qua nếu ID không nằm trong enum gốc).
     - **Filter UI an toàn:** Tuyệt đối không bật `camera_viewfinder_shop_button_hidden = "true"` gây mất nút Filter.
     - **Đồng bộ Telegram:** `MODULE_VERSION` trong `worker.js` bắt buộc khớp 100% với `?v=` trong cả `locket.module` và `combo.module`.
4. **Không Đẩy Khóa SSH (`*.key`, `*.pub`) Lên Git / Deploy:**
   - Giữ nguyên các file khóa SSH cục bộ (`ssh-key-*.key`, `ssh-key-*.pub`) trong thư mục workspace (không di chuyển hoặc xóa), nhưng **tuyệt đối không commit lên Git hay đẩy lên Cloudflare Pages khi deploy**. Luôn đảm bảo `*.key` và `*.pub` nằm trong `.gitignore`.
5. **Chữ Ký `vincent` Ở Góc Trên Bên Phải & Làm Sạch Thương Hiệu Khác Trên Mọi Khung Photobooth:**
   - Mọi khung Photobooth (cả khung tạo mới lẫn khung chuyển thể từ mẫu tham khảo) bắt buộc được đóng dấu chữ ký viết tay `vincent` (`RAGE.TTF`, độ tương phản sáng/tối tự động theo màu nền) tại **góc trên bên phải** trên phần viền khung (không che vào ô ảnh của người dùng).
   - Luôn loại bỏ/thay thế các chữ/logo của bên thứ ba từ ảnh mẫu (như `may`, `snapboxvietnam`, `PHOTOISM`) trước khi phát hành.
