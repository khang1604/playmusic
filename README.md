# PlayMusic Pro

> **Phần mềm phát nhạc sự kiện, sân khấu, Soundboard & Audio Cue chạy lõi Rust Streaming Audio & EventLink cho Ubuntu Linux & Windows**

[Tải về / Downloads (v2.2.2)](#-tải-về--cài-đặt--downloads-latest-release-v222) · [Hiệu năng đo thực tế](#-hiệu-năng-đo-thực-tế-rust-release) · [Hướng dẫn sử dụng](#-hướng-dẫn-sử-dụng-nhanh)

---

## 🇻🇳 Giới thiệu

**PlayMusic Pro** (`v2.2.2`) là phần mềm phát âm thanh, nhạc sự kiện và soundboard mã nguồn mở được tối ưu cho **kỹ thuật viên âm thanh (Soundman), đạo diễn sự kiện, hội nghị, nhà hát và DJ**, chạy ổn định trên **Ubuntu Linux** và **Windows 10 / 11**.

Phiên bản Pro sử dụng **lõi âm thanh viết bằng Rust (`symphonia` + `cpal` + `ringbuf`)** và cài đặt song song hoàn toàn độc lập với PlayMusic Studio 2.0 (`com.playmusic.pro` / `playmusic-pro`, không ghi đè app hay dữ liệu cũ).

---

## ✨ Điểm nổi bật (`v2.2.2`)

- ⚡ **Lõi Rust Streaming Audio siêu nhẹ RAM:** Chỉ giải mã trước **1.5 giây pre-buffer** ngay tại điểm `Cue In` (kích hoạt dưới 1ms) và stream phần còn lại từ cache SHA-256 trên ổ đĩa, tự động chuyển sang `WebAudioBackend` khi chạy phát triển trên trình duyệt.
- 🎛️ **Lưới 10 thẻ mặc định gọn gàng & tự mở rộng (35+ bài):** Mặc định `10` ô phím `1–9, 0` (tự động mở rộng theo hàng phím `Q–P`, `A–L`, `Z–M` khi nạp hàng loạt); bấm trực tiếp vào nút số phím trên ô trống để chọn file nhạc mà không cần nút Upload thừa.
- 🔀 **Kéo thả sắp xếp lại vị trí thẻ card:** Nhấn giữ biểu tượng tay cầm `⋮⋮` trên từng thẻ để kéo thả đổi thứ tự bố trí trực tiếp trên lưới (hỗ trợ Pointer Events ổn định trong WebView2; tắt kéo thả file vào cửa sổ để tránh nạp nhầm khi đang điều khiển show).
- ✂️ **`Cue In`, `Cue Out` ngắt cứng (0ms) & `"Gỡ bài nhạc"`:** Cài đặt mốc cắt đầu/cuối gọn trong hộp thoại Cài đặt (`Cue Out = 0` để phát hết bài), hỗ trợ Loop khép kín đúng khoảng `[Cue In → Cue Out]`, nút **Gỡ bài nhạc** đưa thẻ về trạng thái trống tức thì, 8 màu sân khấu có chấm màu nhận diện rõ ràng và bảo toàn tên bài hát gốc (chống lỗi biến thành `"Slot 1"`).
- 📻 **Playlist phát nối tiếp (`PL#n`) & Sắp xếp theo phím tắt:** Thêm bài vào hàng đợi phát tự động chuyển tiếp (tương thích điểm ngắt `Cue Out`), đảo thứ tự, lặp danh sách hoặc sắp xếp toàn bộ bảng theo chuẩn bàn phím vật lý.
- 🔄 **2 Chế độ phát linh hoạt:**
  - **Đa âm (Polyphonic):** Bật nhiều track, hiệu ứng, nhạc nền đè lên nhau cùng lúc.
  - **Độc quyền (Exclusive):** Kích hoạt bài mới tự động làm mờ dần (Fade Out `0.2s–4.0s`) và dừng bài đang phát.
- 🎚️ **Master Console & Cột VU Meter Canvas 2D:** Đo Stereo L/R (`+3dB` tới `-∞`, tự ngủ 0% CPU/GPU khi im lặng), hỗ trợ chỉnh âm lượng Master bằng phím `↑` / `↓` (5%), `Shift + ↑` / `↓` (1%) và lăn chuột riêng trên cụm Fader.
- 💾 **Định dạng Show `.pmshow` 1 file duy nhất (hỗ trợ ZIP64 tới `4 GiB`):** Đóng gói cả show gồm nhạc nguồn theo luồng `64 KB` trực tiếp ra ổ đĩa (~0 MB JS RAM, tự bật ZIP64 khi gói `>= 2 GiB`), mở ngược được toàn bộ preset `.json` v1.0/v2.0/v2.1; trên trình duyệt tự đóng gói `Blob` tuần tự từng bài để tránh tràn giới hạn chuỗi V8.
- 🔗 **Đồng bộ nền EventLink (`127.0.0.1:45720`):** Tự động kết nối và gửi trạng thái phát sang LEDStage khi chạy chung hệ sinh thái.

---

## 📊 Hiệu năng đo thực tế (Rust `--release`)

Đo trực tiếp với **6 file `.mp3` thật (`33.10 MB`, tổng thời lượng `1,031.47s` ≈ `17m11s`)** và bài test mở rộng **35 slot (`192.73 MB` tổng nhạc nguồn)** ở chế độ `--release` trên Windows (`rustc 1.100.1`):

| Hạng mục đo | Kết quả đo được | Ghi chú |
| :--- | :--- | :--- |
| Cache đĩa SHA-256 (6 file `33.10 MB`) | **`119.90 ms`** (lần đầu) · **`25.15 ms`** (trùng cache) | Stream chunk `64 KB` chống rút USB giữa show |
| Nạp & giải mã prebuffer `1.5s` (6 bài) | **`11.03 ms`** tổng (`1.84 ms/bài`) | Web Audio giải mã toàn bộ trên trình duyệt mất ~`9.5s` |
| RAM PCM giữ sẵn (6 bài) | **`3.30 MB`** vs `377.74 MB` (Full PCM) | **Nhẹ RAM hơn `114.6x`** |
| Nạp 35 bài (`192.73 MB`) | **`64.37 ms`** giải mã · **`19.23 MB`** prebuffer RAM | Sẵn sàng kích hoạt <1ms toàn bộ 35 bài |
| Đóng gói / mở `.pmshow` 35 bài (`192.73 MB`) | Ghi **`140.46 ms`** (`192.77 MB`) · Đọc **`271.04 ms`** | Nhẹ hơn Base64 JSON (`~256.98 MB`), hỗ trợ tới `4 GiB` |
| CPU Mixer trộn 6 bài cùng lúc (48 kHz) | **`15.48 µs / block 10 ms`** (`0.155%` real-time CPU) | Render `1,000` block stereo liên tục (`10s` âm thanh) |

---

## 📖 Hướng dẫn sử dụng nhanh

1. **Nạp nhạc:** Bấm nút **"Nạp nhiều file nhạc"** ở cột phải hoặc click trực tiếp vào **nút phím số** trên thẻ trống (`1`–`9`, `0`...).
2. **Phát / Tạm dừng:** Bấm phím tắt tương ứng trên bàn phím hoặc click vào nút phím số màu xanh trên thẻ; click **`STOP`** để dừng toàn bộ (an toàn sân khấu, không dùng `Space`/`Esc`).
3. **Sắp xếp lại vị trí thẻ:** Nhấn giữ biểu tượng **`⋮⋮`** ở góc trên bên trái mỗi thẻ rồi kéo thả sang vị trí mong muốn.
4. **Cài đặt tên, màu sắc, `Cue In` / `Cue Out` & Gỡ bài:** Click vào tên bài hát hoặc biểu tượng bánh răng `⚙` để đổi nhãn, chọn màu có chấm nhận diện, đặt điểm vào/ngắt cứng hoặc bấm **"Gỡ bài nhạc"** / **"Xóa ô"**.
5. **Tua & chỉnh âm lượng nhanh:** Click hoặc lăn chuột trên thanh tiến trình để tua; lăn chuột trên thanh trượt loa của từng thẻ hoặc cụm `MASTER` để chỉnh âm lượng (`giữ Shift` để chỉnh mịn).
6. **Lưu & chuyển Show sang máy khác:** Bấm **"Lưu Preset"** ở cột phải để xuất ra file **`.pmshow`** duy nhất mang theo toàn bộ nhạc nguồn (hoặc `.json` trên trình duyệt).

---

## 📥 Tải về & Cài đặt / Downloads (Latest Release v2.2.2)

Tải bộ cài đặt dựng sẵn cho Ubuntu và Windows trực tiếp tại [GitHub Releases v2.2.2](https://github.com/khang1604/playmusic/releases/tag/v2.2.2):

| Nền tảng | Định dạng | Tải về |
| :--- | :--- | :--- |
| **Ubuntu Linux (24.04 / 26.04)** | `.deb` *(Khuyên dùng)* | [Xem file `.deb` trong Release v2.2.2](https://github.com/khang1604/playmusic/releases/tag/v2.2.2) |
| **Linux Portable** | `.AppImage` | [Xem file `.AppImage` trong Release v2.2.2](https://github.com/khang1604/playmusic/releases/tag/v2.2.2) |
| **Windows 10 / 11** | `.exe` Setup / `.msi` | [Xem file `.exe` & `.msi` trong Release v2.2.2](https://github.com/khang1604/playmusic/releases/tag/v2.2.2) |

---

## 🛠️ Phát triển & Kiểm thử từ mã nguồn

Yêu cầu **Node.js 22+** và **Rust stable (`rustc` / `cargo`)** (trên Ubuntu cần thêm `libwebkit2gtk-4.1-dev libgtk-3-dev libappindicator3-dev librsvg2-dev libssl-dev libasound2-dev`).

```bash
# 1. Cài dependencies
npm install
npm --prefix packages/eventlink-protocol/ts install
npm --prefix frontend install

# 2. Chạy web UI dev server (http://localhost:5173)
npm run dev

# 3. Chạy kiểm thử & build toàn bộ dự án
npm --prefix packages/eventlink-protocol/ts run build
npm --prefix packages/eventlink-protocol/ts test
npm --prefix frontend run test
npm --prefix frontend run build
cargo test --manifest-path packages/eventlink-protocol/Cargo.toml
cargo test --manifest-path src-tauri/Cargo.toml
cargo check --manifest-path src-tauri/Cargo.toml --release
```

### Cấu trúc thư mục
- `frontend/` — Giao diện React 19, TypeScript, Tailwind CSS, pointer card drag-reorder & `WebAudioBackend` fallback.
- `src-tauri/` — Tauri v2 Desktop host, lõi streaming `symphonia`/`cpal`/`ringbuf`, đóng gói `.pmshow` ZIP64 & EventLink bridge.
- `packages/eventlink-protocol/` — Giao thức đồng bộ EventLink dùng chung cho cả TypeScript và Rust.

---

Developed by **Khangdev**
