# termix-mcp

Plugin cho Claude Code giúp Claude điều khiển [Termix](https://github.com/Termix-SSH/Termix) (trình quản lý SSH): xem host, chạy lệnh trên server, quản lý file qua SFTP, Docker, snippets, fleets và các action của plugin Termix.

Server là một file Node duy nhất, không cần cài thư viện. Nó nói chuyện với Termix qua **Termix CLI chính thức** (đi kèm plugin *AI Assistant* của Termix) và giao tiếp với Claude bằng giao thức MCP qua stdio.

*English: a Claude Code plugin (MCP server) that controls Termix through the official Termix CLI. Single file, zero dependencies.*

## Yêu cầu

- Node.js 18 trở lên
- Termix đang chạy (bản desktop dùng backend `http://127.0.0.1:30001`)
- Plugin **AI Assistant** đã cài trong Termix (để có `termix-cli.mjs`), hoặc tự trỏ `TERMIX_CLI_PATH` tới CLI
- Một API key của Termix (Settings → API keys). Chọn scope **full** nếu muốn chạy lệnh trên host; scope **read** chỉ xem được thông tin

## Cài đặt

### Cách 1: cài như plugin Claude Code

```bash
claude plugin marketplace add ntu254/termix-mcp
claude plugin install termix@termix-mcp
```

### Cách 2: chỉ đăng ký MCP server

```bash
git clone https://github.com/ntu254/termix-mcp.git
claude mcp add --scope user termix -- node /đường/dẫn/termix-mcp/server.mjs
```

Server cũng dùng được với bất kỳ client MCP nào khác (Claude Desktop, Cursor…) với lệnh `node server.mjs`.

## Cấu hình

| Biến môi trường | Mặc định | Ý nghĩa |
| --- | --- | --- |
| `TERMIX_API_KEY` | *(bắt buộc)* | API key `tmx_...` |
| `TERMIX_URL` | `http://127.0.0.1:30001` | Địa chỉ server Termix |
| `TERMIX_CLI_PATH` | CLI trong plugin AI của Termix | Đường dẫn tới `termix-cli.mjs` |
| `TERMIX_MCP_TIMEOUT_MS` | `120000` | Thời gian chờ tối đa mỗi lệnh |

Trên Windows, nếu biến không có trong môi trường của tiến trình, server đọc từ biến môi trường của user (`HKCU\Environment`) ở mỗi lần gọi, nên đặt key xong là dùng được ngay, không phải khởi động lại:

```powershell
[Environment]::SetEnvironmentVariable("TERMIX_API_KEY", "tmx_...", "User")
```

Đừng commit API key vào repo.

## Các tool

| Nhóm | Tool |
| --- | --- |
| Tài khoản, trạng thái | `termix_whoami`, `termix_status`, `termix_plugins_list` |
| Host | `termix_hosts_list`, `termix_host_get` |
| Chạy lệnh | `termix_exec`, `termix_fleets_list`, `termix_fleet_members`, `termix_fleet_exec` |
| File (SFTP) | `termix_files_ls`, `termix_files_cat`, `termix_files_get`, `termix_files_put`, `termix_files_mkdir`, `termix_files_rm` |
| Docker | `termix_docker_ps`, `termix_docker_logs`, `termix_docker_action` (start/stop/restart/pause/unpause) |
| Snippets | `termix_snippets_list`, `termix_snippet_run` |
| Action của plugin | `termix_ops_list`, `termix_ops_describe`, `termix_ops_run`, `termix_ops_status` |
| Khác | `termix_api` (gọi thẳng API Termix), `termix_cli` (chạy lệnh CLI bất kỳ) |

Tool chỉ đọc được đánh dấu `readOnlyHint`, tool xoá được đánh dấu `destructiveHint`, để client hỏi người dùng đúng lúc.

## Bảo mật

- Lệnh được truyền thẳng cho `node` dưới dạng mảng tham số, không qua shell, nên không bị chèn lệnh ở máy local.
- `termix_cli` từ chối `login`, `logout`, `inject`, `ssh`, `api-keys` và `hosts export` (lệnh in ra thông tin đăng nhập đã giải mã).
- Key scope **full** cho phép chạy mọi lệnh trên host như user SSH của host đó. Chỉ cấp scope này khi bạn cần.

## Giấy phép

MIT
