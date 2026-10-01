# Build & cài TVapp lên TV Samsung

Hướng dẫn cho macOS (Apple Silicon). Toàn bộ quy trình từ máy trắng đến app chạy trên TV.

---

## ⚠️ Đọc trước: file `TVapp.wgt` trong repo KHÔNG cài được lên TV thật

README gốc nói *"sideload the pre-built `TVapp.wgt` directly without building anything yourself"*.
Điều này **chỉ đúng với emulator**, không đúng với TV Samsung bán lẻ.

Giải mã chữ ký trong package cho thấy:

| Chữ ký | Certificate | Trạng thái |
|---|---|---|
| `author-signature.xml` | `CN=KaashDev` — Samsung VD Author CA | Hợp lệ (nhưng là cert của tác giả gốc) |
| `signature1.xml` | `CN=Tizen Public Distributor Signer` — **Tizen Test CA** | ❌ Hết hạn **27/10/2022**, là cert test dành cho emulator |

TV Samsung thật yêu cầu **distributor certificate do Samsung cấp, có nhúng DUID của chính chiếc TV đó**.
Cert test trong file này không chứa DUID nào → TV từ chối cài.

**Kết luận: bắt buộc build và ký lại bằng certificate của riêng bạn.**
`tizen build-web` chỉ là copy file; phần certificate mới là phần chiếm phần lớn thời gian.

Cách kiểm tra lại chữ ký của một file `.wgt` bất kỳ:

```bash
mkdir -p /tmp/wgtcheck && cd /tmp/wgtcheck
unzip -o -q /đường/dẫn/TVapp.wgt signature1.xml author-signature.xml
python3 - <<'EOF'
import re, base64, subprocess
for f in ("signature1.xml", "author-signature.xml"):
    certs = re.findall(r'<(?:ds:)?X509Certificate>(.*?)</(?:ds:)?X509Certificate>', open(f).read(), re.S)
    print("=====", f)
    for c in certs:
        der = base64.b64decode(re.sub(r'\s', '', c))
        out = subprocess.run(["openssl", "x509", "-inform", "DER", "-noout",
                              "-subject", "-issuer", "-dates"], input=der, capture_output=True)
        print(out.stdout.decode().strip())
EOF
```

---

## Yêu cầu môi trường

| Thành phần | Ghi chú |
|---|---|
| macOS | Tizen Studio là binary **x86_64** → Apple Silicon cần **Rosetta 2**<br>Cài nếu thiếu: `softwareupdate --install-rosetta --agree-to-license`<br>Kiểm tra: `pgrep -q oahd && echo OK` |
| Java | **Không cần cài gì.** Tizen Studio ≥ 3.7 tự bundle JDK riêng |
| Samsung account | Miễn phí, bắt buộc để phát hành author certificate |
| TV | Tizen 2.3+, cùng mạng LAN với máy Mac |

---

## Bước 1 — Cài Tizen Studio + 2 extension bắt buộc

Tải **Tizen Studio with IDE installer** (bản macOS) từ mirror chính thức:

```
https://download.tizen.org/sdk/Installer/tizen-studio_6.1/web-ide_Tizen_Studio_6.1_macos-64.dmg
```

> ⚠️ Không dùng link `developer.tizen.org/development/tizen-studio/download` — tính đến 2026-10 nó
> 301-redirect sang `samsungtizenos.com`, **không phải domain của Samsung hay Tizen**.
> Chỉ tải từ `download.tizen.org` hoặc `developer.samsung.com`.

Các bản có sẵn trong `tizen-studio_6.1/`:

| File | Dung lượng | Dùng khi |
|---|---|---|
| `web-ide_Tizen_Studio_6.1_macos-64.dmg` | 623 MB | **Chọn cái này** — có Certificate Manager GUI, bắt buộc để tạo Samsung certificate |
| `web-cli_Tizen_Studio_6.1_macos-64.bin` | 267 MB | Chỉ CLI — **không tạo được** Samsung certificate |
| `Baseline_Tizen_Studio_6.1_macos-64.dmg` | 1.5 GB | Full baseline, không cần cho việc này |

Cài vào đường dẫn mặc định `~/tizen-studio`.

Installer là app GUI (`java -jar installer.jar`), **không có chế độ cài im lặng** — phải click qua.
Nó tự giải nén JDK riêng vào `~/.package-manager/jdk`, nên Java hệ thống không liên quan.

Xác minh installer chính hãng trước khi chạy:

```bash
codesign -dv --verbose=2 /Volumes/Tizen_Studio_6.1/installer.app 2>&1 | grep Authority
# Phải thấy: Authority=Developer ID Application: SAMSUNG R&D INSTITUTE INDIA ... (GF2Y9MCP5N)
```

Trong installer: accept license → **giữ nguyên đường dẫn mặc định `~/tizen-studio`** → Install.

Xong thì mở **Package Manager** và cài thêm — thiếu 2 cái này thì không ký được app:

- **Samsung Certificate Extension**
- **Samsung TV Extensions**

Cả hai nằm ở tab *Extension SDK* (một số bản xếp Samsung Certificate Extension ở tab *Main SDK* — nếu
không thấy ở tab này thì xem tab kia).

Thêm CLI vào `PATH`:

```bash
echo 'export PATH="$HOME/tizen-studio/tools/ide/bin:$HOME/tizen-studio/tools:$PATH"' >> ~/.zshrc
source ~/.zshrc
tizen version && sdb version   # xác nhận cả hai chạy được
```

---

## Bước 2 — Bật Developer Mode trên TV

1. Trên TV: **Home → Apps** (màn hình danh sách app)
2. Bấm dãy số **1 2 3 4 5** trên remote → hộp thoại *Developer mode* hiện ra
3. Bật **On**, nhập **IP của máy Mac**

   ```bash
   ipconfig getifaddr en0   # lấy IP máy Mac
   ```

4. **Tắt nguồn TV rồi bật lại** — bắt buộc, không chỉ thoát app

Lấy IP của TV: *Settings → General → Network → Network Status → IP Settings*.

---

## Bước 3 — Kết nối tới TV

```bash
sdb connect <IP_CỦA_TV>      # cổng mặc định 26101
sdb devices                   # TV phải xuất hiện với trạng thái "device"
```

---

## Bước 4 — Tạo security profile (bước quan trọng nhất)

**Tizen Studio → Tools → Certificate Manager → “+” → chọn `Samsung`**

> Tuyệt đối không chọn `Tizen` — đó chính là loại cert test đã làm file `.wgt` sẵn có trở nên vô dụng.

1. Device type: **TV**
2. **Author certificate** → đăng nhập **Samsung account** → đặt tên + mật khẩu cho certificate
3. **Distributor certificate** → chọn **Public**.
   Phần DUID: nếu TV đang kết nối qua `sdb` từ Bước 3 thì **DUID tự được điền**.

Lấy DUID bằng CLI (nhanh và chắc hơn mò menu trên TV):

```bash
sdb shell 0 getduid        # vd: MTCEYX5A6PQVO
```

> ⚠️ **Bẫy:** API `http://<ip-tv>:8001/api/v2/` cũng trả về field tên `duid`, nhưng đó là
> **UPnP UUID** (dạng `uuid:7af4c8aa-...`), **không phải** Samsung DUID. Nhập chuỗi đó vào
> certificate sẽ làm `tizen install` fail với lỗi signature và phải tạo lại distributor certificate.
> Chỉ tin giá trị từ `sdb shell 0 getduid`, hoặc *Settings → Support → About This TV → Unique Device ID*.

Mở Certificate Manager trực tiếp, không cần bật cả IDE:

```bash
open ~/tizen-studio/tools/certificate-manager/Certificate-manager.app
```

Ghi nhớ tên profile vừa tạo (ví dụ `TVappProfile`) để dùng ở Bước 5.

Kiểm tra:

```bash
tizen security-profiles list
```

> Certificate này gắn chặt với DUID. Muốn cài lên TV khác → phải tạo lại distributor certificate với DUID của TV đó.

---

## Bước 5 — Build, đóng gói, cài đặt

```bash
cd /Users/nguyentu/workspace/TVapp

# 1. Build web content vào .buildResult/
tizen build-web -- .

# 2. Đóng gói + ký bằng profile của bạn
tizen package -t wgt -s TVappProfile -- .buildResult

# 3. Cài lên TV
tizen install -n TVapp.wgt -t $(sdb devices | awk 'NR==2{print $1}') -- .buildResult
```

App xuất hiện ở cuối danh sách Apps trên TV, tên **TVapp**.

### Các lệnh hữu ích khác

```bash
# Xem log runtime của app (thay cho DevTools console)
sdb dlog -v time | grep -i tvapp

# Gỡ app
tizen uninstall -p wAKjt4yhqx -t <device-id>

# Mở Web Inspector để debug trên TV thật
sdb forward tcp:7011 tcp:7011   # rồi mở http://localhost:7011 trên Chrome
```

---

## Lỗi thường gặp

| Lỗi | Nguyên nhân / cách xử lý |
|---|---|
| `Failed to install ... [sig]`, *Invalid signature* | Dùng cert Tizen test, hoặc DUID trong distributor cert không khớp TV → tạo lại profile ở Bước 4 |
| `sdb connect` timeout | Chưa tắt-bật lại nguồn TV sau khi bật Developer Mode, hoặc IP máy Mac nhập trên TV bị sai |
| `Bad CPU type in executable` | Thiếu Rosetta 2 → `softwareupdate --install-rosetta --agree-to-license` |
| `error: closed` khi `sdb install` | TV đã ngắt Developer Mode (thường do factory reset / cập nhật firmware) → bật lại Bước 2 |
| App cài được nhưng kênh không phát | Playlist URL ngoài cần TV có internet. Playlist bundled `playlists/index.country.m3u` không cần mạng ngoài, **nhưng** `hls.js` được nạp từ CDN jsdelivr nên việc phát HLS vẫn cần internet |

---

## Test trước khi build (không cần Tizen Studio)

App là web thuần — chạy thử được ngay trong Chrome trên máy Mac:

```bash
cd /Users/nguyentu/workspace/TVapp
python3 -m http.server 8080
# mở http://localhost:8080
```

Điều khiển bằng bàn phím: **mũi tên** = D-pad, **Enter** = OK.

Giới hạn khi test trong browser (không ảnh hưởng tới TV thật):

- Nút **Back** của remote (keyCode `10009`) không có phím tương ứng trên bàn phím
- `tizen.application.getCurrentApplication().exit()` sẽ lỗi khi xác nhận Exit — trong browser không có object `tizen`
- Phím **Channel Up/Down**, **Play/Pause** của remote không có trên bàn phím
