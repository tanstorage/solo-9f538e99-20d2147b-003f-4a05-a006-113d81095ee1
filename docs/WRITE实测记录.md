# WRITE 优化 · 分段覆盖写并发语义实测记录

- 运行时间：2026-12-06 07:44:41 +0000
- 服务地址：`http://127.0.0.1:8000`（dir_version=60）
- Python：3.11.2（Linux-7.0.0-44-generic-x86_64-with-glibc2.36）
- 导出目录：`/workspace/.runtime/export`
- 分段大小：256 B；演示载荷：864 B
- 环境说明：gunicorn 27.0.1 gthread -w1 --threads 8（与 Dockerfile CMD 同形）；沙箱无 Docker，用同版本同形命令等价验证

## 实测序列与断言


### 步骤 0 · 清理残留写会话并重置样例目录

`POST /api/reset` -> HTTP 200；播种 `['a', 'b', 'c', 'd']`；gen=`61`
- ✅ 通过 **重置成功**

### 步骤 1 · 记录写前句柄与正文

- 目标文件：`a`；fileid=`18395965`；size=`147` B
- 句柄：`4e46533353494d31000000000000fc00000000000118b33d`
- ✅ 通过 **写前正文含 A-CONTENT-v1**

### 步骤 2 · start 分段覆盖写（写首段后暂停）

```json
{
  "ok": true,
  "op": "WRITE_START",
  "name": "a",
  "state": "paused",
  "first_chunk_bytes": 256,
  "session": {
    "bytes_done": 256,
    "bytes_total": 864,
    "cancel_reason": null,
    "chunk_size": 256,
    "created_at": "2026-12-06T07:44:41+00:00",
    "error": null,
    "fh": "4e46533353494d31000000000000fc00000000000118b33d",
    "fileid": 18395965,
    "finished_at": null,
    "name": "a",
    "pre_size": 147,
    "remaining": 608,
    "session_id": "747958707f6c492fa06b9dc5906bc223",
    "state": "paused"
  },
  "message": "首段 256 字节已落盘，覆盖写暂停（256/864 B）；会话 74795870 状态 paused，点继续写下一段，暂停期间其他文件可正常读写"
}
```
- ✅ 通过 **start 返回 paused 且首段恰为 chunk_size** — done=256/864

### 步骤 3 · 暂停期间其他文件 b 的 READ / WRITE 不被阻塞

- ✅ 通过 **其他文件 b 的 READ 在 1s 内完成** — 1.2 ms
- ✅ 通过 **其他文件 b 的 WRITE 在 1s 内完成** — 2.5 ms
- ✅ 通过 **b 的覆盖写入逐次生效（读到新正文）**

### 步骤 4 · 同一文件的并发覆盖写报文件忙

- ✅ 通过 **第二次 start 返回 HTTP 409 + JUKEBOX(10008)** — HTTP 409 开始覆盖写 与文件 'a' 上正在进行的覆盖写冲突 -> NFS3ERR_JUKEBOX(10008) 文件忙；可等其写完后重试（on_conflict=wait），目录保持原状
- ✅ 通过 **一次性 WRITE 返回 HTTP 409 + JUKEBOX(10008)** — HTTP 409 开始覆盖写 与文件 'a' 上正在进行的覆盖写冲突 -> NFS3ERR_JUKEBOX(10008) 文件忙；可等其写完后重试（on_conflict=wait），目录保持原状

### 步骤 5 · 在写文件的 snapshot READ（写前内容 + 写前属性 + 范围）

```json
{
  "resolved_name": "a",
  "content_view": "pre-write-snapshot",
  "write_state": "paused",
  "size": 147,
  "offset": 0,
  "bytes_read": 147,
  "eof": true,
  "note": "文件 'a' 正在分段覆盖写入（会话 747958707f6c492fa06b9dc5906bc223，已写 256/864 B）；on_write=snapshot：本次 READ 不等待，返回会话开始时冻结的写前正文与写前属性"
}
```
- ✅ 通过 **snapshot 立即返回写前正文（逐字一致）**
- ✅ 通过 **snapshot 返回写前属性（size/fileid 不变）**
- ✅ 通过 **snapshot 支持 offset/count 范围读取** — offset=2,count=6 -> 'CONTEN'

### 步骤 6 · wait READ 暂停期间等待，写完后读到新正文

- ✅ 通过 **wait READ 在暂停期间保持阻塞** — 0.4s 后线程仍在等待
continue 状态序列：`['paused', 'paused', 'done']`
```json
{
  "bytes_done": 864,
  "bytes_total": 864,
  "cancel_reason": null,
  "chunk_size": 256,
  "created_at": "2026-12-06T07:44:41+00:00",
  "error": null,
  "fh": "4e46533353494d31000000000000fc00000000000118b33d",
  "fileid": 18395965,
  "finished_at": "2026-12-06T07:44:41+00:00",
  "name": "a",
  "pre_size": 147,
  "remaining": 0,
  "session_id": "747958707f6c492fa06b9dc5906bc223",
  "state": "done"
}
```
- ✅ 通过 **continue 逐段写完，会话 done**
- ✅ 通过 **wait READ 在线程结束后成功返回** — 总等待 420 ms
- ✅ 通过 **wait READ 读到完整新正文**

### 步骤 7 · 写完后原句柄读到新正文，inode/句柄不变

- ✅ 通过 **旧句柄 READ 到新正文**
- ✅ 通过 **覆盖写前后 fileid 相同（原地 O_TRUNC）** — before=18395965 after=18395965

### 步骤 8 · RENAME / reset 与在写文件的冲突语义

- ✅ 通过 **对 d 开始第二个并发写会话（不同文件互不阻塞）**
- ✅ 通过 **改名源在写：busy 返回 409 JUKEBOX** — 改名源正在写入 与文件 'd' 上正在进行的覆盖写冲突 -> NFS3ERR_JUKEBOX(10008) 文件忙；可等其写完后重试（on_conflict=wait），目录保持原
- ✅ 通过 **报忙后目录原状不变（d 在、d2 不存在）** — 目录项=['a', 'b', 'c', 'd']
- ✅ 通过 **对 c 开始第三个并发写会话**
- ✅ 通过 **改名目标在写（被覆盖目标 c）：busy 报 JUKEBOX** — 改名目标正在写入 与文件 'c' 上正在进行的覆盖写冲突 -> NFS3ERR_JUKEBOX(10008) 文件忙；可等其写完后重试（on_conflict=wait），目录保持
- ✅ 通过 **reset 需移除在写文件：busy 报 JUKEBOX** — 重置需要移除正在写入的文件 与文件 'd' 上正在进行的覆盖写冲突 -> NFS3ERR_JUKEBOX(10008) 文件忙；可等其写完后重试（on_conflict=wait）
- ✅ 通过 **reset 报忙后目录保持原状** — 目录项=['a', 'b', 'c', 'd']
- ✅ 通过 **CREATE 落在在写文件名上报忙**
- ✅ 通过 **wait 改名在写期间排队**
- ✅ 通过 **d 写完后排队的 rename 成功** — HTTP 200
- ✅ 通过 **目录按预期变化（d2 在、d 不在）** — 目录项=['a', 'b', 'c', 'd2']
- ✅ 通过 **reset wait 在无在写文件后执行成功** — 播种=['a', 'b', 'c', 'd']

### 步骤 9 · cancel 取消会话并回滚写前正文

- ✅ 通过 **cancel 返回 cancelled**
- ✅ 通过 **回滚后正文与写前逐字一致**

### 步骤 10 · wait READ 超时返回 JUKEBOX

- ✅ 通过 **wait 超时返回 NFS3ERR_JUKEBOX(10008)** — NFS3ERR_JUKEBOX

### 步骤 11 · 旧的一次性 WRITE 接口端到端

- ✅ 通过 **一次性 WRITE 成功且同 inode**
- ✅ 通过 **一次性写入可被读回**

---

## 结论汇总

全部断言通过：暂停期间其他文件读写不阻塞、同文件覆盖逐次生效（忙则 JUKEBOX）、snapshot/wait 两种读语义、范围读与写前属性、rename/reset 冲突报忙且目录原状不动、wait 排队执行、旧句柄读到新正文且 inode 不变、cancel 回滚均符合要求。
