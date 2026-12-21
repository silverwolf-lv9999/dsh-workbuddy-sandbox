# WorkBuddy 云端沙箱接入（dsh-workbuddy-sandbox）

把 WorkBuddy 官方云端沙箱（E2B envd + ACP）接进 DeepSeek Harness：DSH 的模型可以直接在
那条沙箱里跑命令、读写文件、来回同步产物，也可以把整段任务交给云端 agent。

参考实现与协议笔记来自 [CloudBuddy](https://github.com/silverwolf-lv9999/CloudBuddy)
（GPL-3.0）——本插件只借用它复原出来的**接口形状**（URL、请求头、帧格式），代码为独立重写。

## 为什么不是「把工作区直接换成云端沙箱」

DSH 的文件与进程都走两个可替换的服务缝：

| 服务 | 事实 |
| --- | --- |
| `ctx.fs` | 抽象 provider，注释里明确写了「a remote/sandboxed backend may need a round-trip」，即设计上支持远端后端 |
| `ctx.subprocess` | 「choosing local or **remote** execution according to where commands must run」 |
| `ctx.workingDirectory` | 全程只调 `ctx.fs.resolve / stat / processPath`，不碰本机 `node:fs`，只要求路径是绝对路径 |

也就是说：**把工作目录指向 `/workspace` 在机制上是成立的**。但一个 context 只能挂一个
`fs` / `subprocess` 实现（Cordis 的 one service per context），而 `fs` 被 Host 侧插件消费
（working-directory、tool-fs、workspace-files、fs-observation-policy、sandbox-policy）。
按 DSH 的插件规则，被 Host 消费的服务必须放在 **Host composition** 里，不能按 agent preset
隔离。结果是：

1. 真做远端工作区 = 改 Host 组合，整个 profile 的每一个会话都会变成云端工作区，
   不是「这条会话选云端」；
2. 还要一并替换 / 适配 `subprocess`（bash、PTY、terminal backend）、`sandbox` / `sandboxPolicy`
   （OS 级隔离对远端无意义）、`dsh-tool-fs-search`（grep/glob 是本机 ripgrep 二进制，
   在远端沙箱里没有那个路径）、workspace registry 与目录选择器（都假设本机路径）。

这是一件改 Host 的活，不是一个 bundle。所以本插件走的是文档里那条退路：**把云端沙箱做成
一组工具**，让沙箱成为第二个显式寻址的执行世界，本地工作区保持不变。需要「整条会话都在云端」
时，用 `wb_sync` 在两端之间搬运，或者按下面「下一步」另开一个 profile。

## 装完就能用的东西

绑定是**按 DSH 会话**记的，存在凭据记录里（`dsh-workbuddy-sandbox/session`），重启还在；
Cookie 与沙箱 token 只进凭据记录，不进 `cordis.patch.yml`。

1. **登录**（二选一）
   - 贴 Cookie：在已登录的 workbuddy 网页里复制 `Cookie:` 头 →
     `wb_auth action=cookie cookie="session=...; ..."`（或 `/workbuddy cookie <整行>`）；
     UA 必须是登录时那个 UA，不一致就 `wb_auth action=ua userAgent="..."` 再 `check`。
   - 短信登录：`wb_auth action=send-code phone=138...` → `wb_auth action=verify phone=138... code=123456`。
     这条链路按 CloudBuddy 复原的 auth-v2 序列实现，**已在真实手机号上跑通**（send-code → verify → 登录态有效）。
2. **拿沙箱**：`wb_sessions action=list` 看已有会话，或 `wb_sessions action=create` / `wb_use target=new` 新建。
   登录后 `wb_exec / wb_read / wb_write / wb_edit / wb_ls / wb_sync / wb_chat` 就出现在工具列表里。
   每次调用用 `target=<会话 id>` 指定沙箱；不填则用 `wb_use` 给本 DSH 会话设的默认值（可选）。
3. **干活**：`wb_exec target=<id> command="python3 -V && ls"`、`wb_write target=<id> path=/workspace/app.py content=...`、
   产物回本机 `wb_sync direction=down localPath=cloud-out remotePath=/workspace/out`。
   多台一起干：`wb_exec targets=[id1, id2] command="..."`（`wb_exec / wb_ls / wb_read / wb_write / wb_edit` 支持 `targets`，按机器分段输出）。

## 工具

| 工具 | 作用 | 通道 |
| --- | --- | --- |
| `wb_auth` | 凭据状态 / 贴 Cookie / 设 UA / 短信登录 / 清空 | console + auth-v2 |
| `wb_sessions` | 云端会话 list / detail / create / rename / delete | `/console/as/conversations/` |
| `wb_use` | 给本 DSH 会话设默认沙箱（可选；`new` = 新建） | `GET .../{id}/session` |
| `wb_exec` | 沙箱里跑 `/bin/sh -c`，不扣积分、不留云端记录 | `process.Process/Start`（Connect 帧流） |
| `wb_ls` | 列目录 | `filesystem.Filesystem/ListDir` |
| `wb_read` / `wb_write` / `wb_edit` | 读、写（含追加）、字面替换 | `GET/POST /files` |
| `wb_sync` | 本机会话工作目录 ↔ 沙箱互传，目录递归 | 同上 |
| `wb_chat` | 把指令交给云端 agent：默认作为 DSH 后台任务（子代理模式）立即返回 job id，`job_output` 读进度/结果、`job_kill` 取消；`wait:true` 可同步等待这一轮 | ACP（SSE + JSON-RPC） + `ctx.jobs` |
| `wb_keepalive` | 看接入点到期、敲活沙箱、开关后台心跳、读沙箱内 uptime 自证；`action=deploy` 一键在沙箱内安装并启动自 Ping 保活（supervisord + profile.d + boot.sh 兜底，默认同时开启外部定时器作双保险） | `ListDir` + `.../session` + `Process/Start` |

命令/文件调用遇到 401/403 会**自动重取一次接入点**再重试——沙箱重建后旧的 49983 网关会失效，
这是官方客户端的恢复方式。

每个沙箱工具都接受 `target=<会话 id>`，没传时回落到 `wb_use` 设的默认沙箱。
`wb_exec / wb_ls / wb_read / wb_write / wb_edit` 还接受 `targets=[id, ...]` 并发扇出，输出按 `### <id>` 分段；
`wb_sync / wb_chat` 只接受单个 target（多个目标会撞本地路径或变成多条后台任务，交给调用方自己控制）。

## 配置

在 **Plugins** 里编辑这个 bundle 的 row config（或 profile patch 的 `workbuddy-cloud` 行），全部可省：

| 键 | 默认 | 含义 |
| --- | --- | --- |
| `baseUrl` | `https://www.workbuddy.cn` | console 站点，企业站不同 |
| `userAgent` | Windows Chrome UA | 所有请求共用；必须与 Cookie 签发时一致 |
| `roots` | `["/workspace"]` | 文件类工具允许碰的沙箱目录（`wb_exec` 不受限） |
| `execTimeoutMs` | `180000` | `wb_exec` 默认超时 |
| `maxOutputChars` | `24000` | 单次命令输出保留字符数 |
| `maxFileBytes` | `4194304` | 单次 `/files` 传输上限 |
| `requireBinding` | `false` | `true` = 旧行为：只有已绑定的会话才显示沙箱工具；`false` = 登录后即可见，用 `target` 指定沙箱 |
| `sandboxPrompt` | `true` | 绑定会话后是否在系统提示里补充沙箱公网端口模板、生命周期和产物回本机等说明 |
| `allowAnyLocalPath` | `false` | 允许 `wb_sync` 碰工作区之外的本机路径 |
| `chatTimeoutMs` | `600000` | `wb_chat` 等云端这一轮的上限 |
| `keepaliveSec` | `0` | >0 时开机即对所有已绑定沙箱按这个秒数敲活；0 = 关（只用 `wb_keepalive action=on`） |

## 沙箱生命周期与保活

实测出来的模型（2026-12-05，账号自建沙箱 A/B/C/D，`hb.log` 每 5 秒自记 uptime）：

- **沙箱不是 E2B 官方托管**，容器里 `E2B_SANDBOX=false`、PID 1 是 `supervisord`、主机名 `cubebox-*`、
  环境变量带 `SCF_POD_ID` / `CUBE_CONTAINER_ID_SANDBOX` / `IDE_APP_ACCESS_URL_DOMAIN=preview.cloudstudio.work`。
  也就是说 WorkBuddy 复用的是**腾讯云开发 CloudStudio 的 cubebox**，只把 envd 的文件/进程接口
  按 E2B Connect 协议形状暴露出来（`49983-<会话id>.workbuddy.agentos-worker.net`）。
- **没有任何定时器在沙箱内部**：容器里读不到 idle/timeout/TTL 相关环境变量，`supervisord.conf` 与
  `start-sandbox-componentd` 只管组件自举。回收决策完全在控制面（`codebuddy.cn/v2/agentos`）那边。
- **接入点带滑动 72h 窗口**：`GET /console/as/conversations/{id}/session` 返回 `expireAt`，JWT 的
  `exp - iat = 259200s = 72h`。实测每次重新取接入点都会把 `expireAt` 重置为「现在 + 72h」
  （两台内容与活动完全不同的沙箱同一秒取值只差 1 秒）。只要还会重新取接入点，这个窗口就续。
- **空闲拆除实测发生在约 12–15 分钟无活动之后**（一次 11m07s 的空闲活了下来，
  12m45s–14m24s 的空闲被拆）。拆除 = **计算单元重建**：进程全丢（`nohup` 心跳循环消失）、
  `/proc/uptime` 归零、inode 设备号变化；**`/workspace` 数据卷原样保留**（marker 文件与全部
  心跳日志都在新 VM 里），且约 90 秒后新 VM 自动就绪，旧 token 仍可用。
- **容器内部的任何活动都救不了它**：`hb.sh` 每 5 秒写盘直到被拆的那一刻——控制面看不见容器里的 I/O。
- **控制台/ACP 层的活动才算数**：实测两件事有效——
  1. 持有 ACP SSE 流 45 分钟（仅 4.4KB 的 SSE comment 心跳）沙箱零缺口存活；
  2. 「取接入点 + envd 心跳」间隔小于阈值时沙箱持续存活（A 组每 5 分钟，51 分钟零缺口）。
  纯 envd 流量（不带控制台调用）能否独立保活由 D 组实验判定（`wb_keepalive` 已按最稳妥设计：
  每次心跳都含控制台接入点刷新，节流 10 分钟一次）。
- 可以用的保活杠杆，按代价从低到高：
  1. **envd 轻量心跳**（`wb_keepalive action=ping|on`）：depth-1 `ListDir` + 最多 10 分钟一次的
     接入点刷新，不计费、不留云端记录。
  1.5 **沙箱自 Ping 保活**（`wb_keepalive action=deploy`）：在沙箱内安装 `/workspace/keepalive/keepalive.sh`，
     每 60s 从本地环回敲 envd 49983 `ListDir` + ACP 65225 + 公网探活；supervisord 托管 + `/etc/profile.d` 兜底，
     容器/VM 重建后自动拉起；同时默认开启外部定时器作双保险。
  2. **持有 ACP SSE 流**：实测 45 分钟有效；代价是占一条长连接。
  3. **让云端 agent 持续出活**（`wb_chat` 定时发指令）：能保活但扣积分、污染会话记录，最差选项。
  4. **重取接入点**是「复活」手段：拆除后旧 token 仍能走新 VM，`wb_keepalive` 的 401/403/404
     恢复逻辑会自动重取并重试。
- **取证方式**：`wb_keepalive action=probe` 读 `/proc/uptime` 与沙箱内 `/workspace/.probe/hb.log`。
  uptime 归零 ⇒ VM 被重建（文件还在、进程全没）；日志有缺口但 uptime 连续 ⇒ 期间被暂停过；
  无缺口 ⇒ 一直活着。重要产物仍建议 `wb_sync direction=down` 落本机。

## 已知限制

- **没有实现云端提问卡片的全自动应答**：`wb_chat` 会把 `session/request_permission` / AskUser
  原样列出（含 option id），下一次调用带 `answer=<optionId>` 走 `_codebuddy.ai/resolveInterruption`。
- 命令通道是 `sh -c` 且整条命令是一个 argv，**不支持交互式命令**（`vim` / `top` / 要密码的 `sudo`）。
- 文件类工具受 `roots` 限制，默认只在 `/workspace`；`/root` 下读写要把 `roots` 加上 `/root`
  （envd 对 `/root` 用 `username=root`，其余用 `user`，缺这个参数网关直接 404）。
- 沙箱 JWT 实测约 72 小时有效，过期后重取接入点即可；Cookie 过期需要重新贴或重新登录。
- `wb_chat`、短信登录、`Move` 这三条**没有在真实账号上验证过**（照 CloudBuddy 的协议笔记实现）；
  `wb_exec` / `ListDir` / `/files` 的报文形状与 CloudBuddy 的实测结论逐字对齐。
- 只支持个人账号手机号；企业 SSO / 企微登录、云文档、插件市场都不在范围内。

## 下一步：真正的远端工作区（需要改 Host）

如果确实要「DSH 会话的工作区 = 云端沙箱」，路线是把 envd 做成 Host 级 provider，
单独开一个 profile（例如 `dsh --profile workbuddy`）挂它，而不是挂进日常 profile：

1. `FileSystem` 实现：`resolve` 直接返回 `{targetKey: path, displayPath: path}`（沙箱内路径天然稳定，
   省掉文档警告的「remote backend 两次往返」）；`editText` / `patchText` 在网关侧没有 CAS，
   就 read → 本机算 → write，并在 `fs/write-intent` 上挂观察策略。
2. `SubprocessRuntime` 实现：`spawn` 走 `process.Process/Start`，`terminalEnvironment()` 报
   `{platform:'posix'}`；`resolveExecutable` 用沙箱里的 `command -v`。
3. `grep` / `glob` 要么换成远端 `rg`/`grep -rn` 的自建工具，要么 `ctx.tools.restrict` 隐藏。
4. `sandbox` / `sandboxPolicy` 报「不隔离」——隔离边界就是沙箱本身。
5. workspace registry、目录选择器、终端面板都按本机路径写死，需要逐项核对。

这一版先把 1、2 的报文层（`lib/sandbox.js`）准备好了：`SandboxGateway` 就是 provider 的底座。

## 合规

只用自己账号的凭据；遵守 WorkBuddy 服务条款。Cookie 与 token 只落本机凭据记录，
不写日志、不进工作区、不上传。
