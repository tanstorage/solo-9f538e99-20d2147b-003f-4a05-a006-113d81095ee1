# NFSv3 READDIRPLUS 分批扫描 · Flask 本地演练

备份程序分批扫描共享目录时，目录可能在两页之间被改名、旧名被新文件占用。
本项目用一个 Flask 网页 + JSON API，把 NFSv3 `READDIRPLUS` / `LOOKUP` / `READ`
的关键语义做成可复现的本地演练：

- 样例目录固定为 **`a`、`b`、`c`、`d`** 四个文件，网页按**文件名字典序**、
  **每页 2 条**列出文件名与不透明句柄（fileid = inode，fh 编码 dev+ino）；
- 分页严格使用**成对的 `cookie` 与 `cookieverf`** 续读（首页 cookie=0 + 零 verifier）；
- 网页可执行 `b → 0-b` 改名、在旧名 `b` 上新建不同正文的文件；
- 随后用旧游标续读，可观察到两种 NFS 语义分支：
  - **strict（严格代际，默认）**：cookieverf 绑定目录代际，目录一变，旧成对游标
    返回 **`NFS3ERR_BAD_COOKIE`（10003）**，客户端必须从 cookie=0 重扫，
    新顺序为 `[0-b, a, b, c, d]`（3 页）；
  - **snapshot（快照一致）**：首次扫描冻结整版目录，旧 cookie+verifier 继续取
    同一版原列表，第二页返回 `[c, d]` 并 EOF，完整扫描仍是 `[a, b, c, d]`；
- 无论哪种策略，凭首页捕获的 **b 旧句柄 READ** 都解析到改名后的 `0-b`，
  读到改名前的原始正文；新建的 `b` 是全新 inode / 全新句柄 / 新正文。
- **大文件覆盖写并发优化**：WRITE 拆成“写首段后暂停、逐段继续”的分段会话，
  暂停期间其他文件的 READ/WRITE 不被阻塞；同文件覆盖逐次生效（忙则
  `NFS3ERR_JUKEBOX`），在写文件的 READ 可等写完或读写前快照，改名/重置涉及
  在写文件时报忙且目录原状不变或排队等待，写完后旧句柄读到新正文。

> 这是**语义演练台**，不是真正的 NFS 服务器（不监听 2049、无 RPC/XDR）。
> 实现细节与边界见 [`docs/实现说明.md`](docs/实现说明.md)；
> 双策略端到端实测记录（含完整报文、列表、正文与断言）见
> [`docs/实测记录.md`](docs/实测记录.md)。

## 快速开始（Docker Compose，推荐交付方式）

```bash
docker compose up --build
# 浏览器打开 http://localhost:8000
```

- 样例目录与游标状态保存在命名卷 `nfs-readdirplus-drill-data`（容器内 `/data`），
  首次启动由 `docker/entrypoint.sh` 把镜像内 `seed/` 的 a/b/c/d 播种到 `/data/export`；
- 网页默认策略为 `strict`（可在页面顶部切换为 `snapshot`）；
- 页面右侧「🎬 规定场景一键演练」提供 **按当前策略执行** 与 **双策略对照** 两个按钮，
  自动跑完题目规定的全部步骤并输出核对时间线；
- 停止：`docker compose down`（加 `-v` 可同时清除数据卷、恢复全新样例）。

容器内跑无头实测脚本（仅标准库）：

```bash
docker compose exec web python scripts/run_scenario.py \
  --base-url http://127.0.0.1:8000 \
  --out /data/实测记录-in-container.md
```

宿主机跑（需要先 `docker compose up`，宿主机有 Python 3 即可，脚本零第三方依赖）：

```bash
python3 scripts/run_scenario.py
# 默认连接 http://127.0.0.1:8000，报告写到 docs/实测记录.md
```

脚本退出码 0 表示两轮全部断言通过；它会重置样例并依次执行：
首页 → 读 b 旧句柄/原文 → 改名 → 新建 b → 句柄对照 → 旧游标续读
（BAD_COOKIE+重扫 / 快照续完）→ 逐句柄读取最终全部正文。

## 不用 Docker，本地直接运行

```bash
pip install -r requirements.txt          # 或 pip install flask gunicorn
python wsgi.py                            # 默认 127.0.0.1:8000
# 然后另开终端：
python3 scripts/run_scenario.py
```

可用环境变量覆盖路径与端口：

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `NFS_EXPORT_DIR` | `<repo>/.runtime/export` | 演练用真实导出目录（a/b/c/d 所在） |
| `NFS_STATE_DIR` | `<repo>/.runtime/state` | `meta.json`（目录代际）与 `events.jsonl` |
| `NFS_SEED_DIR` | `<repo>/seed` | 重置/首启播种来源 |
| `NFS_SCAN_POLICY` | `strict` | 网页首次扫描默认策略 |
| `NFS_PAGE_SIZE` | `2` | 默认每页条数 |
| `NFS_HOST` / `NFS_PORT` | `127.0.0.1` / `8000` | 监听地址（容器内由 compose 设为 `0.0.0.0:8000`） |

## 网页使用指引

1. 顶部选择游标策略（严格代际 / 快照一致），每页条数保持 **2**；
2. 点 **「▶ 开始 / 回到首页」**：表格出现 `a、b`，游标栏显示本次 `cookie=0`
   与返回的 16 位十六进制 `cookieverf`，下方可查看完整 RPC 请求/响应 JSON；
3. 点 **「下一页 →」**：用 `next_cookie=2` + 同一 verifier 续出 `c、d`，显示 EOF；
   「← 上一页」会用原成对游标重放该页；
4. 右侧表单执行 **b → 0-b** 改名、**新建 b**（正文已预填新内容）；
5. 回到扫描区点「开始」重扫，或直接点「下一页」用**旧游标**续读，观察
   BAD_COOKIE 红行 / 快照第二页；
6. 表格每行「读正文」或在③区粘贴句柄点 READ，验证旧句柄解析到 `0-b` 且为原文；
7. ④区实时显示当前目录项、冻结快照与事件流。

## 主要 HTTP API

| 方法/路径 | 对应 NFS 过程 | 说明 |
| --- | --- | --- |
| `POST /api/nfs/readdirplus` | READDIRPLUS(18) | 入参 `{cookie, cookieverf, page_size, policy, dir_fh}`；返回 `status/status_name/cookieverf/entries/eof/next_cookie`；NFS 级错误（如 10003）HTTP 仍为 200，体现在 `status` |
| `POST /api/nfs/lookup` | LOOKUP(3) | `{name}` → 当前名字的 `{fileid, fh, attributes}` |
| `POST /api/nfs/read` | READ(6) | `{fh, offset?, count?, on_write?, wait_timeout?}` → `resolved_name/text_utf8/data_b64/size/eof`；命中在写文件时 `on_write=wait`（默认，等写完读新正文，超时 JUKEBOX）或 `snapshot`（立刻读写前内容/属性，支持范围） |
| `POST /api/ops/rename` | RENAME | `{src,dst,overwrite?,on_conflict?,wait_timeout?}`，返回 `handle_unchanged`；源/目标在写时 `on_conflict=busy` 报 JUKEBOX 且目录原状不动，或 `wait` 排队 |
| `POST /api/ops/create` | CREATE（O_EXCL） | `{name,content}`，重名返回 409 / NFS3ERR_EXIST；名字正在被覆盖写时返回 JUKEBOX |
| `POST /api/ops/write/start` | WRITE（分段） | `{name,content,chunk_size?}` 写首段后 `paused`，小载荷直接 `done`；同文件已有会话返回 409/JUKEBOX |
| `POST /api/ops/write/continue` | WRITE（分段） | `{session_id? 或 name?}` 续写一段，末段返回 `done` |
| `POST /api/ops/write/cancel` | WRITE（分段） | 取消会话并把写前正文回滚到同一 inode |
| `POST /api/ops/write` | WRITE（一次性） | 覆盖已存在文件（同 inode，不动目录代际）；内部走分段会话，遇活动会话报 JUKEBOX |
| `POST /api/reset` | — | 清空导出目录并重新播种；`on_conflict=busy`（默认）遇在写文件报 JUKEBOX 保留目录，或 `wait` 等写完再重置 |
| `GET /api/state` | — | 当前目录项（含在写状态）、活动/最近写会话、代际、verifier、快照列表、事件流 |
| `GET /api/config` / `/api/health` | — | 场景常量、配置与健康检查 |

## 仓库结构

```
.
├── app/
│   ├── __init__.py        # Flask 工厂 + 环境变量配置
│   ├── nfs_sim.py         # 核心引擎：cookie/verifier/代际/快照/句柄/inode 解析
│   ├── server.py          # HTTP 路由（NFS 过程 JSON 信封 + 变更操作）
│   ├── templates/index.html
│   └── static/app.js, style.css
├── seed/                  # a b c d 四个样例文件（重置/容器首启播种源）
├── scripts/run_scenario.py# 零依赖无头双策略实测 + 生成 docs/实测记录.md
├── scripts/run_write_scenario.py # WRITE 分段覆盖写并发语义实测 + docs/WRITE实测记录.md
├── docker/entrypoint.sh   # 容器播种 + 启动 gunicorn
├── Dockerfile             # python:3.12-slim + gunicorn 单 worker/8 gthread
├── docker-compose.yml     # 端口 8000 + 命名卷 /data + 健康检查
├── requirements.txt
├── docs/实现说明.md        # 实现、语义映射、并发模型、核对结果、待补项
├── docs/实测记录.md        # 由 scripts/run_scenario.py 生成的实测记录
└── docs/WRITE实测记录.md   # 由 scripts/run_write_scenario.py 生成的 WRITE 并发实测
```

## WRITE 分段覆盖写（并发优化）

旧实现用一把全局锁包住整个覆盖写，归档程序写大文件时同目录其他文件的读写都在
等。现在覆盖写拆成可暂停/继续的分段会话：

- 在网页「② 分段覆盖写入」选目标文件与每段字节，点 **① 开始覆盖写**：服务端先
  截断并写完首段，会话进入 `paused`；点 **② 继续写入一段** 逐段落盘，末段写完
  `done`；也可 **取消并回滚**（恢复写前正文）。
- **暂停期间**，其他文件的 READ/WRITE 立即完成；同一文件的第二次覆盖写返回
  `NFS3ERR_JUKEBOX(10008)` 文件忙，保证同文件覆盖逐次生效、不交叉。
- 对在写文件的 READ：③区选 `wait`（等写完读新正文）或 `snapshot`（立刻返回写前
  内容与写前属性，支持 offset/count 范围）。
- 改名（源或被覆盖目标在写）与重置（要移除在写文件）：选 **报忙** 立即返回
  JUKEBOX 且目录原状不动，或选 **等写完** 排队执行。
- 覆盖写原地进行（同 inode/句柄、目录代际不变），写完后写入前拿到的旧句柄能读到
  新正文。右侧 **🧪 WRITE 并发自测** 一键自动跑全部断言并在时间线给出 ✓/✗。

无头实测（仅标准库，34 项断言，退出码 0 为全过）：

```bash
python3 scripts/run_write_scenario.py
# 报告写到 docs/WRITE实测记录.md
```
