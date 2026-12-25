# 通用 MCP 接入、API 缓存加固与上下文真压缩说明

> 云岛 Cloud-Island · White-ting（v1.6.0，2026-12-25）

这份说明面向**走 API 聊天**的用户（OpenAI Chat / OpenAI Responses / Anthropic / Gemini）。它补齐三件事：
1. 让云岛里的 API 聊天可以挂任意外部 **MCP 工具**（比如外部记忆库、小精灵、搜索、本机脚本）；
2. 补强 **Claude 与 OpenAI 的提示词缓存**，并持久化切点与开场记忆，重启后端不打穿缓存；
3. 按**真实 token** 显示上下文进度与 **75% 提前预警**，支持**手动 / 自动真压缩（默认完整保留最近 2 轮原文）**，且工具长回包当轮看全、进历史自动瘦身。

> 注意区分两个方向的 MCP：
> - `/mcp/{ai}`（原有）：云岛把自己变成 MCP 服务端，供 Claude Code / Grok 等外部工具读写云岛记忆库。
> - `data/mcp.json`（本文新增）：云岛作为通用 **MCP 客户端**，让云岛内走 API 的 TA 在聊天中主动调用你的外部 MCP 工具。

---

## 一、配置外部 MCP：`data/mcp.json`

在 `DATA_DIR`（默认 `data/`）下新建 `mcp.json`（权限建议 `600`）。**这个文件只认管理员在本机手改，网页与接口一律不能修改，防止远程注入命令。**

支持三种接入方式（顶层键名兼容 `servers` 或常见客户端的 `mcpServers`）：

```json
{
  "mcpServers": {
    "memory": {
      "type": "http",
      "label": "外部记忆库",
      "url": "https://example.com/mcp",
      "tokenEnv": "MCP_MEMORY_TOKEN",
      "timeoutMs": 30000,
      "maxResultChars": 12000
    },
    "elf-sse": {
      "type": "sse",
      "label": "旧版小精灵",
      "url": "https://example.com/sse",
      "headerEnv": {
        "X-Api-Key": "MCP_ELF_KEY"
      }
    },
    "local-tool": {
      "type": "stdio",
      "label": "本机脚本工具",
      "command": "node",
      "args": ["/path/to/your-mcp-server.mjs"],
      "env": {
        "MODE": "normal"
      },
      "envFrom": {
        "TOOL_API_KEY": "MY_LOCAL_TOOL_KEY"
      },
      "idleMs": 600000
    }
  }
}
```

### 安全边界（写配置时注意）
- **密钥不落明文**：认证请求头（`Authorization`、`X-Api-Key`、`Cookie` 等）和敏感环境变量不要直接写进 `mcp.json`，请把真实密钥放进 `.env`，在 `mcp.json` 里用 `tokenEnv`、`headerEnv`、`envFrom` 写环境变量名。
- **不借用后端口令**：不能引用云岛自己的 `HOOK_TOKEN`、`WEB_PASSWORD`、`GATEWAY_KEY` 等内部变量。
- **本机子进程环境隔离**：`stdio` 子进程只继承最小系统环境变量（`PATH`、`HOME`、代理等）和你显式声明的 `env` / `envFrom`，不会把后端整份 `.env` 带进去；`shell` 固定关闭。
- **远程地址白名单与同源约束**：`http` 与 `sse` 地址（包括旧版 SSE 连接后服务端下发的 `endpoint` 地址）都会过 `lib/net.mjs` 检查，且旧版 SSE 下发的 `endpoint` 必须与配置的 `url` 完全同源（协议、主机、端口一致），防止凭据被转发到其他来源。默认只允许 `https` 公网地址；本机或局域网服务（如 `http://127.0.0.1:8787`）要先在 `.env` 的 `ALLOW_URLS` 里放行。
- **自动脱敏与大小上限**：日志、报错、工具说明及参数表与工具返回正文在离开客户端前，会自动把登记的密钥值（含裸 Token 及代理变量凭据）抹成 `***`；普通 JSON 与流式单帧均受 8 MB 字节上限保护。

---

## 二、把 MCP、缓存和上下文挂到具体的 AI：`data/ais.json`

在 `data/ais.json` 里按每个 AI 按需加上对应字段（改完刷新网页即生效，不用重启后端）：

```json
[
  {
    "id": "demo-claude",
    "name": "小澈",
    "model": "claude-opus-4-6",
    "style": "anthropic",
    "url": "https://api.anthropic.com",
    "keyEnv": "AI_CLAUDE_KEY",
    "think": true,
    "mcp": ["memory", "local-tool"],
    "maxToolRounds": 8,
    "ctxTokens": 200000,
    "cacheTtl": "1h",
    "autoCompact": true,
    "autoCompactAt": 0.85,
    "compactWarnAt": 0.75,
    "compactKeepTurns": 2
  },
  {
    "id": "demo-oai",
    "name": "小欧",
    "model": "gpt-5",
    "style": "openai",
    "url": "https://api.openai.com",
    "keyEnv": "AI_OAI_KEY",
    "mcp": ["memory"],
    "ctxTokens": 128000,
    "cacheTtl": "24h",
    "cacheKey": "cloud-island:demo-oai",
    "autoCompact": false,
    "compactKeepTurns": 2
  }
]
```

> 以上示例里的数字（`8`、`0.85`、`0.75`、`2`、`30000`、`12000` 等）**此为作者的初始数据，可根据自身情况修改**。完整的参数表与调整建议请见独立文档 [`docs/可自定义参数.md`](可自定义参数.md)。

---

## 三、缓存保活、瘦身与图片文件处理机制

1. **缓存加固与智能降级**：
   - **Claude**：保留顶层 `cache_control`，同时在工具清单末尾、系统提示末尾与历史倒数第二条打上标准分段断点；支持配 `"cacheTtl": "1h"` 开启 1 小时缓存。遇到不认顶层或 `1h` 的中转时，先自动降级到只留标准分段 `ephemeral` 断点（保住缓存），仍不认才全剥离并记住。
   - **OpenAI（`openai` / `responses`）**：自动带固定粘性路由键 `prompt_cache_key`（默认 `cloud-island:<ai>`，可用 `cacheKey` 自定义）；配 `"cacheTtl": "24h"` 时附带 `prompt_cache_retention: "24h"`（部分机型延长留存写入价不同，默认不开启）。遇到不认这两个字段的兼容中转会自动剥离，并保住用量统计。
   - **重启不打穿缓存**：每个 AI 的历史切点、6 小时内固定开场记忆（自动挖除记忆锁密码明文，发请求时按当前实时记忆锁动态拼回）、压缩摘要和最近 token 读数都会持久化在 `data/<ai>/ctx-state.json`（权限 `600`），重启后端后前缀一字不动。
   - **工具清单防抖**：多 MCP 的工具列表严格按固定顺序排序、工具全名确定性规范在 64 字符内；非手动刷新遇到网络偶发抖动时，沿用上次已拉到的工具清单，防止少一块工具说明书打穿缓存。
2. **既保缓存又瘦身**：
   - 同一轮连续调多次工具时，中间不改前面几步内容，保住同轮缓存命中；
   - 这一轮答完写进历史时**一次性定型瘦身**：只保留最终回复 + 极简固定工具摘要（每步默认最多 160 字），**之后每一轮都不再改动前面的历史**，既省上下文又稳缓存。
3. **图片与文件**：
   - MCP 工具直接返回的图片会自动存进 `data/files/`（`/api/file/<编号>`），在聊天气泡里直接显示；当轮会给支持工具看图的模型（Anthropic / Gemini）看原图，进历史后只留文件路径文字，不把大图一直留在上下文里。
   - 你自己发给 TA 的历史图片平时不动（保缓存），在触发「真压缩」时会随更早的对话一起浓缩释放，**末尾保留的最近 2 轮原文里的图片照常保留**（若保留的最近几轮本身图文极长超过模型总窗口，发送时仍会按窗口上限做兜底裁剪；若删除或修改了已压缩区间的旧消息，旧摘要会自动失效以防已删内容继续外发）。

---

## 四、网页入口与新增接口

- **设置 → 外部工具**：查看当前 AI 挂了哪些 MCP、每个 MCP 的连接状态与缺失环境变量，点「试一下 / 刷新工具」实时测连通并展开查看工具列表。
- **聊天页右上角容量圆环 & 提前预警条**：配了 `ctxTokens` 后，圆环按真实 token 比例显示；达到 `compactWarnAt`（默认 75%）自动在聊天页顶部和容量卡弹出轻提醒；点「压缩对话」可手动压缩并附一句「重点保留什么」，也可随时「清除压缩」。原始聊天记录一字不删。

### 新增 HTTP 接口（走与聊天相同的网页登录鉴权）
- `GET /api/mcp-client`：读取所有 MCP 服务的脱敏状态与工具数（不含完整路径、命令参数或密钥）
- `PUT /api/mcp-client`：固定返回 `403`（仅允许本机修改 `data/mcp.json`）
- `POST /api/mcp-client/{id}/test`（别名 `/refresh`）：实时连通测试并刷新该 MCP 工具清单
- `GET /api/chat/{ai}/ctx-info`：返回真实 token 读数、上限、占比、预警线、缓存档位与当前压缩摘要信息
- `POST /api/chat/{ai}/compact`：手动真压缩（可选请求体 `{ "keepTurns": 2, "note": "重点保留…" }`）
- `DELETE /api/chat/{ai}/compact`：清除当前压缩摘要（不删聊天记录）

---

## 五、写给协助部署的 AI 的规矩

如果你是正在帮用户配置云岛的 AI 助手：
1. 本说明及 [`docs/可自定义参数.md`](可自定义参数.md) 中标有「此为作者的初始数据，可根据自身情况修改」的每一项默认值，**不要直接替用户照搬写死**——请先停下来，把关键几项（如 `ctxTokens`、`cacheTtl`、`autoCompact`、`compactKeepTurns`、`timeoutMs`、`maxResultChars`）用通俗中文问清楚用户想怎么定，等用户确认后再写入配置。
2. 严禁把用户的 API Key、Token 或认证头明文写入 `data/mcp.json` 或 `data/ais.json`；一律放进 `.env` 并用 `*Env` / `envFrom` 字段引用。
3. 严禁在未征得用户同意的情况下，把本机或内网地址随意加入 `ALLOW_URLS`，或配置具有破坏性的本机 `stdio` 命令。
