# Hướng dẫn cài đặt và cấu hình package `llm-local-pi` (`subtrees/custom-pi`)

Tài liệu này mô tả chi tiết cách cài đặt package `llm-local-pi` cho cả hai chế độ:
- **Máy Client chạy từ xa (Standalone Remote Client)** — chỉ cần `git clone https://github.com/ducknem2086/custom-pi.git` và chạy `pi install ./custom-pi`, không cần cài Decision Monitor hay GPU cục bộ.
- **Máy Host chạy cục bộ cùng Decision Monitor (`:1111`)** — tương đương pipeline 6 bước của nút **Reload Pi** ở tab **Pi**.

---

## 1. Tổng quan về package `llm-local-pi`

- **Tên package**: `llm-local-pi` (`v0.1.0`) — khai báo trong `package.json` (`"keywords": ["pi-package"]`).
- **Entry extension**: `./extensions/llm-local.ts`.
- **Dependencies**: `peerDependencies` (`@earendil-works/pi-coding-agent`, `@earendil-works/pi-tui`) do Pi CLI cung cấp trực tiếp ở runtime → **không cần chạy `npm install` hay build bên trong `custom-pi`**.
- **Provider hỗ trợ** (Ollama đã được loại bỏ hoàn toàn):
  | Provider ID trong Pi | Nguồn (`source`) | Tên hiển thị | Phạm vi endpoint |
  | --- | --- | --- | --- |
  | `llm-local` | `local-llm` | `local-llm` | Local loopback (`http://127.0.0.1:8080/v1`) **hoặc** Remote Tunnel/Docker (`https://.../v1` kèm `LLM_ALLOW_ORIGIN` + `LLM_API_KEY`) |
  | `llm-local-lmstudio` | `lm-studio` | `LM Studio` | Chỉ loopback (`http://127.0.0.1:1234/v1`) |
- **Slash commands trong Pi TUI**:
  1. `/llm-local-setup` — luôn kiểm tra trạng thái kết nối hiện tại khi khởi chạy; nhận object JSON key-value (`LLM_LOCAL_BASE_URL`, `LLM_API_KEY`) trong 1 bước để kích hoạt hoặc cập nhật endpoint (Origin được tự động suy ra từ URL); kiểm tra kết nối có xác thực thực tế (trả lỗi rõ ràng và giữ nguyên cấu hình cũ nếu thất bại); tự động lưu default vào `<pi-agent-dir>/llm-local-env.json`, `llm-local-bridge.json` và `settings.json` (`defaultProvider` + `defaultModel`) để tái sử dụng cho cả `/new` và lệnh `pi` mới từ terminal idle.
  2. `/llm-local-model` — tự động đọc cấu hình từ `llm-local-env.json` & `llm-local-bridge.json`, đính kèm Bearer API Key + `Origin`, đánh dấu `● active` cho toàn bộ model đang chạy đồng thời (`loaded_models`), chuyển model và hỗ trợ `unload`.
- **Telemetry & Usage tracking**:
  - TUI widget (`llm-local-metrics`) và footer status (`llm-local-status`).
  - Ghi log tracking bất đồng bộ tự động che `LLM_API_KEY` và mọi Bearer token:
    - `<pi-agent-dir>/llm-local-usage/YYYY-MM-DD.jsonl`
    - `<pi-agent-dir>/llm-local-state.json`

---

## 2. Cài đặt trên máy Client từ xa (không cần Decision Monitor)

### Bước 1 — Cài Node.js 22+ và Pi CLI

```powershell
node --version
pi --version
```

Nếu chưa có Pi CLI:

```powershell
npm install -g @earendil-works/pi-coding-agent
```

### Bước 2 — Clone và cài package `custom-pi`

Clone repo độc lập trên máy client rồi đăng ký vào Pi:

```powershell
git clone https://github.com/ducknem2086/custom-pi.git
pi install ./custom-pi
pi list
```

Khi cần cập nhật phiên bản mới trên máy client:

```powershell
git -C ./custom-pi pull --ff-only
```

### Bước 3 — Cấu hình 1 bước bằng `/llm-local-setup`

1. Trên máy host mở Decision Monitor (`http://127.0.0.1:1111` → **Model Manager** → thẻ **Cấu hình Remote Endpoint & API Key (`local-llm`)**), nhập URL Tunnel/Docker và `LLM_API_KEY`, bấm **Lưu & Kích hoạt Remote**, rồi bấm **📋 Copy JSON**.
   - Hoặc tham khảo file mẫu [`llm-local-remote.example.json`](./llm-local-remote.example.json):
     ```json
     {
       "LLM_LOCAL_BASE_URL": "https://llm.example.com",
       "LLM_API_KEY": "sk-local-replace-with-strong-secret-key"
     }
     ```
2. Trên máy client, mở `pi` và chạy:
   ```text
   /llm-local-setup
   ```
   - Lệnh sẽ kiểm tra và in trạng thái kết nối hiện tại trước.
   - Sau đó dán thẳng object JSON vào hộp nhập liệu (hoặc truyền inline: `/llm-local-setup {"LLM_LOCAL_BASE_URL":"https://llm.example.com","LLM_API_KEY":"sk-local-..."}`).
   - Nếu kết nối/xác thực hợp lệ, Pi tự động ghi:
     - `<pi-agent-dir>/llm-local-env.json` (quyền `0600`)
     - `<pi-agent-dir>/llm-local-bridge.json` (kèm snapshot danh sách model đã phát hiện)
     - `<pi-agent-dir>/settings.json` (`defaultProvider: "llm-local"` và `defaultModel`)
   - Từ lần kế tiếp, gõ `/new` trong Pi hoặc mở mới lệnh `pi` từ terminal idle đều tự động dùng ngay endpoint và model mặc định đã lưu.
   - Khi cần đổi URL hoặc API key mới, chỉ cần chạy lại `/llm-local-setup` và dán object JSON mới.

---

## 3. Sử dụng `/llm-local-model` trong Pi TUI

- `/llm-local-model` — làm mới danh sách model bằng thông tin trong `llm-local-env.json`, hiển thị trạng thái `● active` (kể cả khi nhiều model GGUF single-slot đang chạy song song), chọn model mới và tự động lưu thành mặc định.
- `/llm-local-model <model-id>` hoặc `/llm-local-model llm-local/<model-id>` — chuyển nhanh sang model chỉ định.
- `/llm-local-model unload all` — gỡ toàn bộ model đang nạp (hỗ trợ cả `local-llm` từ xa qua Bearer key + Origin).
- `/llm-local-model unload llm-local/<model-id>` — chỉ gỡ 1 model cụ thể.

---

## 4. Cài đặt thủ công trên máy Host (kèm Decision Monitor)

Chạy từ thư mục gốc workspace (`v2`):

```powershell
pi install ./subtrees/custom-pi
```

Đồng bộ provider cục bộ (`local-llm`, `lm-studio`) qua API của Decision Monitor (`:1111`):

```powershell
Invoke-RestMethod -Method Put -Uri "http://127.0.0.1:1111/api/pi/config" `
  -ContentType "application/json" `
  -Body '{"activeProviders":["local-llm","lm-studio"]}'

Invoke-RestMethod -Method Post -Uri "http://127.0.0.1:1111/api/pi/reload"
```

---

## 5. Xác minh & Kiểm thử

```powershell
# Kiểm tra model mà Pi nhận diện được ngay khi khởi động
pi --list-models llm-local

# Chạy bộ unit/integration test độc lập ngay trong repo custom-pi (Node.js 22.6+)
npm --prefix ./custom-pi test

# Hoặc chạy từ thư mục gốc decision-project (khi gắn làm submodule subtrees/custom-pi)
node --test subtrees/custom-pi/tests/llm-local.test.ts
```

### Bảng biến môi trường hỗ trợ

| Biến môi trường | Mặc định | Tác dụng |
| --- | --- | --- |
| `PI_CODING_AGENT_DIR` | `~/.pi/agent` | Thư mục cấu hình Pi chứa `settings.json`, `llm-local-env.json`, `llm-local-bridge.json`, `llm-local-state.json`, `llm-local-usage/`. |
| `LLM_LOCAL_BASE_URL` | Đọc từ `llm-local-env.json` hoặc `http://127.0.0.1:8080/v1` | Ghi đè endpoint cho provider `llm-local` nếu cần. |
| `LLM_ALLOW_ORIGIN` | Đọc từ `llm-local-env.json` | Ghi đè header `Origin` gửi kèm khi gọi remote `local-llm`. |
| `LLM_API_KEY` | Đọc từ `llm-local-env.json` | Ghi đè Bearer API key gửi kèm khi gọi remote `local-llm`. |
| `MONITOR_URL` / `MONITOR_PORT` | `http://127.0.0.1:1111` | URL loopback của Decision Monitor (chỉ dùng khi unload LM Studio cục bộ). |

---

## 6. Gỡ cài đặt

```powershell
pi remove ./subtrees/custom-pi
```

Dọn file cấu hình (tùy chọn):

```powershell
$PiAgentDir = if ($env:PI_CODING_AGENT_DIR) { $env:PI_CODING_AGENT_DIR } else { Join-Path $HOME ".pi\agent" }
Remove-Item -Force (Join-Path $PiAgentDir "llm-local-env.json") -ErrorAction SilentlyContinue
Remove-Item -Force (Join-Path $PiAgentDir "llm-local-bridge.json") -ErrorAction SilentlyContinue
Remove-Item -Force (Join-Path $PiAgentDir "llm-local-state.json") -ErrorAction SilentlyContinue
Remove-Item -Recurse -Force (Join-Path $PiAgentDir "llm-local-usage") -ErrorAction SilentlyContinue
```
