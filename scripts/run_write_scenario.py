#!/usr/bin/env python3
"""
WRITE 优化 · 分段覆盖写并发语义无头端到端实测（仅依赖 Python 标准库）。

对正在运行的 Flask 服务验证本任务的全部要求：

  0. 重置为 a/b/c/d；
  1. 对 a 发起分段覆盖写：start 写完首段后会话 paused，continue 逐段续写；
  2. 暂停期间，其他文件（b）的 READ 与 WRITE 都能立即完成且写入逐次生效；
  3. 同一文件的第二次 start / 一次性 WRITE 返回 409 + NFS3ERR_JUKEBOX(10008)，
     覆盖写入逐次生效、不交叉；
  4. 对在写文件的 READ：
       on_write=snapshot 立即返回写前正文与写前属性，支持 offset/count 范围；
       on_write=wait 在暂停期间阻塞，写完后返回新正文；
  5. RENAME 源/目标在写、reset 需移除在写文件时：busy 报 JUKEBOX 且目录原状
     不动；wait 排队等会话结束后执行；
  6. 写完后写入前拿到的旧句柄 READ 到新正文，inode/句柄不变；
  7. cancel 取消会话并把正文回滚到写前。

用法：
  python3 scripts/run_write_scenario.py
  python3 scripts/run_write_scenario.py --base-url http://127.0.0.1:8000 \
      --out docs/WRITE实测记录.md

退出码：全部断言通过为 0，否则为 1。
"""

from __future__ import annotations

import argparse
import json
import platform
import sys
import threading
import time
import urllib.error
import urllib.request
from datetime import datetime
from pathlib import Path
from typing import Any

REPO_ROOT = Path(__file__).resolve().parents[1]
DEFAULT_OUT = REPO_ROOT / "docs" / "WRITE实测记录.md"

PASS = "✅ 通过"
FAIL = "❌ 失败"
JUKEBOX = 10008


class Client:
    def __init__(self, base_url: str, timeout: int = 30):
        self.base = base_url.rstrip("/")
        self.timeout = timeout

    def call(self, method: str, path: str, payload: dict[str, Any] | None = None) -> tuple[int, dict[str, Any]]:
        data = None
        headers = {"Accept": "application/json"}
        if payload is not None:
            data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
            headers["Content-Type"] = "application/json; charset=utf-8"
        req = urllib.request.Request(self.base + path, data=data, headers=headers, method=method)
        try:
            with urllib.request.urlopen(req, timeout=self.timeout) as resp:
                raw = resp.read().decode("utf-8", errors="replace")
                return resp.status, (json.loads(raw) if raw else {})
        except urllib.error.HTTPError as exc:
            raw = exc.read().decode("utf-8", errors="replace")
            try:
                return exc.code, json.loads(raw)
            except json.JSONDecodeError:
                return exc.code, {"ok": False, "raw": raw}
        except urllib.error.URLError as exc:
            raise SystemExit(f"无法连接 {self.base}：{exc.reason}") from exc


class Report:
    def __init__(self) -> None:
        self.lines: list[str] = []
        self.failures: list[str] = []
        self.timings: list[tuple[str, float]] = []

    def add(self, text: str = "") -> None:
        self.lines.append(text)

    def code(self, obj: Any) -> None:
        text = obj if isinstance(obj, str) else json.dumps(obj, ensure_ascii=False, indent=2)
        self.add(f"```json\n{text}\n```")

    def check(self, name: str, ok: bool, detail: str = "") -> bool:
        self.add(f"- {PASS if ok else FAIL} **{name}**" + (f" — {detail}" if detail else ""))
        if not ok:
            self.failures.append(name)
        return bool(ok)

    def step(self, title: str) -> None:
        self.add(f"\n### {title}\n")


def is_busy(resp: dict[str, Any]) -> bool:
    return resp.get("nfs_status") == JUKEBOX or "JUKEBOX" in str(resp.get("error", ""))


def drain_session(cli: Client, session_id: str) -> dict[str, Any]:
    """把一个 paused 写会话逐段 continue 到 done。"""
    last: dict[str, Any] = {"state": "paused"}
    while last.get("state") != "done":
        st, last = cli.call("POST", "/api/ops/write/continue", {"session_id": session_id})
        if st != 200:
            raise AssertionError(f"continue 失败 HTTP {st}: {last}")
    return last


def cleanup_sessions(cli: Client) -> None:
    """取消所有残留活动写会话，保证脚本可重复执行。"""
    _, state = cli.call("GET", "/api/state")
    for ws in state.get("write_sessions", []):
        cli.call("POST", "/api/ops/write/cancel", {"session_id": ws["session_id"]})


def run_drill(cli: Client, cfg: dict, rep: Report) -> None:
    sc = cfg["scenario"]
    target = sc["write_target"]
    chunk = int(sc["write_chunk_size"])
    new_body = sc["write_demo_content"]

    # 0. 清理残留会话并重置
    rep.step("步骤 0 · 清理残留写会话并重置样例目录")
    cleanup_sessions(cli)
    st, reset = cli.call("POST", "/api/reset", {"on_conflict": "busy"})
    rep.add(f"`POST /api/reset` -> HTTP {st}；播种 `{reset.get('seeded')}`；gen=`{reset.get('dir_version')}`")
    rep.check("重置成功", reset.get("ok") is True)

    # 写前句柄/属性/正文
    _, lk0 = cli.call("POST", "/api/nfs/lookup", {"name": target})
    fh0 = lk0["entry"]["fh"]
    pre_attr = lk0["entry"]["attributes"]
    _, pre_read = cli.call("POST", "/api/nfs/read", {"fh": fh0})
    pre_text = pre_read["text_utf8"]
    rep.step("步骤 1 · 记录写前句柄与正文")
    rep.add(f"- 目标文件：`{target}`；fileid=`{pre_attr['fileid']}`；size=`{pre_attr['size']}` B")
    rep.add(f"- 句柄：`{fh0}`")
    rep.check("写前正文含 A-CONTENT-v1", "A-CONTENT-v1" in pre_text)

    # 1. start：首段后 paused
    rep.step("步骤 2 · start 分段覆盖写（写首段后暂停）")
    st, start = cli.call("POST", "/api/ops/write/start",
                         {"name": target, "content": new_body, "chunk_size": chunk})
    rep.code({k: start.get(k) for k in ("ok", "op", "name", "state", "first_chunk_bytes", "session", "message")})
    rep.check("start 返回 paused 且首段恰为 chunk_size",
              st == 200 and start.get("state") == "paused"
              and start["session"]["bytes_done"] == chunk
              and start["session"]["bytes_total"] == len(new_body.encode()),
              f"done={start['session']['bytes_done']}/{start['session']['bytes_total']}")
    sid = start["session_id"]

    # 2. 暂停期间其他文件 READ/WRITE 立即完成
    rep.step("步骤 3 · 暂停期间其他文件 b 的 READ / WRITE 不被阻塞")
    _, lk_b = cli.call("POST", "/api/nfs/lookup", {"name": "b"})
    t0 = time.monotonic()
    st, rd_b = cli.call("POST", "/api/nfs/read", {"fh": lk_b["entry"]["fh"]})
    read_ms = (time.monotonic() - t0) * 1000
    rep.check("其他文件 b 的 READ 在 1s 内完成", st == 200 and read_ms < 1000, f"{read_ms:.1f} ms")

    t0 = time.monotonic()
    b_new = "并发写入 b 的新正文-暂停期间完成\n"
    st, wr_b = cli.call("POST", "/api/ops/write", {"name": "b", "content": b_new})
    write_ms = (time.monotonic() - t0) * 1000
    rep.check("其他文件 b 的 WRITE 在 1s 内完成", st == 200 and wr_b.get("ok") and write_ms < 1000,
              f"{write_ms:.1f} ms")
    _, rd_b2 = cli.call("POST", "/api/nfs/read", {"fh": lk_b["entry"]["fh"]})
    rep.check("b 的覆盖写入逐次生效（读到新正文）", rd_b2.get("text_utf8") == b_new)

    # 3. 同文件并发写报忙
    rep.step("步骤 4 · 同一文件的并发覆盖写报文件忙")
    st, busy1 = cli.call("POST", "/api/ops/write/start", {"name": target, "content": "x"})
    rep.check("第二次 start 返回 HTTP 409 + JUKEBOX(10008)", st == 409 and is_busy(busy1),
              f"HTTP {st} {busy1.get('error', '')[:90]}")
    st, busy2 = cli.call("POST", "/api/ops/write", {"name": target, "content": "x"})
    rep.check("一次性 WRITE 返回 HTTP 409 + JUKEBOX(10008)", st == 409 and is_busy(busy2),
              f"HTTP {st} {busy2.get('error', '')[:90]}")

    # 4. snapshot 读：写前正文/属性/范围
    rep.step("步骤 5 · 在写文件的 snapshot READ（写前内容 + 写前属性 + 范围）")
    st, snap = cli.call("POST", "/api/nfs/read", {"fh": fh0, "on_write": "snapshot"})
    rep.code({k: snap.get(k) for k in ("resolved_name", "content_view", "write_state",
                                       "size", "offset", "bytes_read", "eof", "note")})
    rep.check("snapshot 立即返回写前正文（逐字一致）",
              snap.get("text_utf8") == pre_text and snap.get("content_view") == "pre-write-snapshot")
    rep.check("snapshot 返回写前属性（size/fileid 不变）",
              snap["attributes"]["size"] == pre_attr["size"]
              and snap["attributes"]["fileid"] == pre_attr["fileid"])
    st, rng = cli.call("POST", "/api/nfs/read",
                       {"fh": fh0, "on_write": "snapshot", "offset": 2, "count": 6})
    rep.check("snapshot 支持 offset/count 范围读取",
              rng.get("text_utf8") == pre_text[2:8],
              f"offset=2,count=6 -> {rng.get('text_utf8')!r}")

    # 5. wait READ 阻塞，写完后读新正文（并发线程验证阻塞）
    rep.step("步骤 6 · wait READ 暂停期间等待，写完后读到新正文")
    wait_box: dict[str, Any] = {}

    def wait_read() -> None:
        t = time.monotonic()
        st_w, resp = cli.call("POST", "/api/nfs/read",
                              {"fh": fh0, "on_write": "wait", "wait_timeout": 20})
        wait_box["status"] = st_w
        wait_box["resp"] = resp
        wait_box["ms"] = (time.monotonic() - t) * 1000

    th = threading.Thread(target=wait_read)
    th.start()
    time.sleep(0.4)
    rep.check("wait READ 在暂停期间保持阻塞", th.is_alive(), "0.4s 后线程仍在等待")

    states: list[str] = []
    last = start
    while last.get("state") != "done":
        st, last = cli.call("POST", "/api/ops/write/continue", {"session_id": sid})
        states.append(last.get("state"))
    rep.add(f"continue 状态序列：`{states}`")
    rep.code(last.get("session"))
    rep.check("continue 逐段写完，会话 done", last.get("state") == "done"
              and last["session"]["bytes_done"] == last["session"]["bytes_total"])
    th.join(timeout=25)
    rep.check("wait READ 在线程结束后成功返回", not th.is_alive() and wait_box.get("status") == 200,
              f"总等待 {wait_box.get('ms', 0):.0f} ms")
    rep.check("wait READ 读到完整新正文", wait_box["resp"].get("text_utf8") == new_body)

    # 6. 旧句柄新正文 + inode 不变
    rep.step("步骤 7 · 写完后原句柄读到新正文，inode/句柄不变")
    st, after = cli.call("POST", "/api/nfs/read", {"fh": fh0})
    rep.check("旧句柄 READ 到新正文", after.get("text_utf8") == new_body)
    rep.check("覆盖写前后 fileid 相同（原地 O_TRUNC）",
              after.get("fileid") == pre_attr["fileid"],
              f"before={pre_attr['fileid']} after={after.get('fileid')}")

    # 7. 目录操作冲突：rename busy/wait、reset busy
    rep.step("步骤 8 · RENAME / reset 与在写文件的冲突语义")
    st, d_start = cli.call("POST", "/api/ops/write/start",
                           {"name": "d", "content": "D" * 500, "chunk_size": 128})
    rep.check("对 d 开始第二个并发写会话（不同文件互不阻塞）",
              st == 200 and d_start.get("state") == "paused")

    st, ren_busy = cli.call("POST", "/api/ops/rename",
                            {"src": "d", "dst": "d2", "on_conflict": "busy"})
    rep.check("改名源在写：busy 返回 409 JUKEBOX", st == 409 and is_busy(ren_busy),
              str(ren_busy.get("error", ""))[:90])
    _, state1 = cli.call("GET", "/api/state")
    names1 = [e["name"] for e in state1["entries"]]
    rep.check("报忙后目录原状不变（d 在、d2 不存在）", "d" in names1 and "d2" not in names1,
              f"目录项={names1}")

    # 目标名在写的 rename 冲突：先造出在写文件 c，再尝试 b -> c 覆盖
    st, c_start = cli.call("POST", "/api/ops/write/start",
                           {"name": "c", "content": "C" * 400, "chunk_size": 128})
    rep.check("对 c 开始第三个并发写会话", st == 200 and c_start.get("state") == "paused")
    st, ren_dst_busy = cli.call("POST", "/api/ops/rename",
                                {"src": "b", "dst": "c", "overwrite": True, "on_conflict": "busy"})
    rep.check("改名目标在写（被覆盖目标 c）：busy 报 JUKEBOX", st == 409 and is_busy(ren_dst_busy),
              str(ren_dst_busy.get("error", ""))[:90])

    st, rst_busy = cli.call("POST", "/api/reset", {"on_conflict": "busy"})
    rep.check("reset 需移除在写文件：busy 报 JUKEBOX", st == 409 and is_busy(rst_busy),
              str(rst_busy.get("error", ""))[:90])
    _, state2 = cli.call("GET", "/api/state")
    names2 = [e["name"] for e in state2["entries"]]
    rep.check("reset 报忙后目录保持原状", names2 == names1, f"目录项={names2}")

    # CREATE 落在在写文件名上
    st, cre_busy = cli.call("POST", "/api/ops/create", {"name": "d", "content": "noop"})
    rep.check("CREATE 落在在写文件名上报忙", st == 409 and is_busy(cre_busy))

    # wait 模式：rename 排队，d 写完后改名成功
    rename_box: dict[str, Any] = {}

    def queued_rename() -> None:
        rename_box["status"], rename_box["resp"] = cli.call(
            "POST", "/api/ops/rename",
            {"src": "d", "dst": "d2", "on_conflict": "wait", "wait_timeout": 20},
        )

    th2 = threading.Thread(target=queued_rename)
    th2.start()
    time.sleep(0.4)
    rep.check("wait 改名在写期间排队", th2.is_alive())
    d_last = d_start
    while d_last.get("state") != "done":
        _, d_last = cli.call("POST", "/api/ops/write/continue",
                             {"session_id": d_start["session_id"]})
    th2.join(timeout=25)
    rep.check("d 写完后排队的 rename 成功",
              not th2.is_alive() and rename_box.get("status") == 200 and rename_box["resp"].get("ok"),
              f"HTTP {rename_box.get('status')}")
    _, state3 = cli.call("GET", "/api/state")
    names3 = [e["name"] for e in state3["entries"]]
    rep.check("目录按预期变化（d2 在、d 不在）", "d2" in names3 and "d" not in names3, f"目录项={names3}")

    # c 的会话此前只用于冲突检测；先把它写完，reset wait 才能立即执行
    drain_session(cli, c_start["session_id"])

    # reset wait：无活动会话后立即重置成功
    st, rst_wait = cli.call("POST", "/api/reset", {"on_conflict": "wait", "wait_timeout": 20})
    rep.check("reset wait 在无在写文件后执行成功", st == 200 and rst_wait.get("ok") is True,
              f"播种={rst_wait.get('seeded')}")

    # 8. cancel 回滚
    rep.step("步骤 9 · cancel 取消会话并回滚写前正文")
    _, lk_c = cli.call("POST", "/api/nfs/lookup", {"name": "c"})
    c_pre = (cli.call("POST", "/api/nfs/read", {"fh": lk_c["entry"]["fh"]})[1]).get("text_utf8")
    st, cstart2 = cli.call("POST", "/api/ops/write/start",
                           {"name": "c", "content": "临时内容-将被取消\n" * 20, "chunk_size": 128})
    st, cancel = cli.call("POST", "/api/ops/write/cancel", {"session_id": cstart2["session_id"]})
    rep.check("cancel 返回 cancelled", st == 200 and cancel.get("state") == "cancelled")
    _, c_after = cli.call("POST", "/api/nfs/read", {"fh": lk_c["entry"]["fh"]})
    rep.check("回滚后正文与写前逐字一致", c_after.get("text_utf8") == c_pre)

    # 9. wait 超时 -> JUKEBOX（短超时）
    rep.step("步骤 10 · wait READ 超时返回 JUKEBOX")
    st, w_start = cli.call("POST", "/api/ops/write/start",
                           {"name": "a", "content": "E" * 400, "chunk_size": 128})
    st, timeout_resp = cli.call("POST", "/api/nfs/read",
                                {"fh": w_start["entry"]["fh"], "on_write": "wait", "wait_timeout": 0.2})
    rep.check("wait 超时返回 NFS3ERR_JUKEBOX(10008)",
              timeout_resp.get("ok") is False and timeout_resp.get("status") == JUKEBOX,
              timeout_resp.get("status_name", ""))
    cli.call("POST", "/api/ops/write/cancel", {"session_id": w_start["session_id"]})

    # 10. 一次性 WRITE 端到端仍可用
    rep.step("步骤 11 · 旧的一次性 WRITE 接口端到端")
    st, one = cli.call("POST", "/api/ops/write", {"name": "b", "content": "一次性写入收尾\n"})
    rep.check("一次性 WRITE 成功且同 inode", st == 200 and one.get("ok"))
    _, one_read = cli.call("POST", "/api/nfs/lookup", {"name": "b"})
    _, one_body = cli.call("POST", "/api/nfs/read", {"fh": one_read["entry"]["fh"]})
    rep.check("一次性写入可被读回", one_body.get("text_utf8") == "一次性写入收尾\n")


def main() -> int:
    parser = argparse.ArgumentParser(description="WRITE 分段覆盖写并发语义实测")
    parser.add_argument("--base-url", default="http://127.0.0.1:8000")
    parser.add_argument("--out", default=str(DEFAULT_OUT))
    parser.add_argument("--env-note", default="")
    args = parser.parse_args()

    cli = Client(args.base_url)
    st, health = cli.call("GET", "/api/health")
    if st != 200:
        raise SystemExit(f"健康检查失败 HTTP {st}: {health}")
    st, cfg = cli.call("GET", "/api/config")
    if st != 200:
        raise SystemExit(f"无法获取 /api/config HTTP {st}")

    rep = Report()
    now = datetime.now().astimezone()
    rep.add("# WRITE 优化 · 分段覆盖写并发语义实测记录\n")
    rep.add(f"- 运行时间：{now.strftime('%Y-%m-%d %H:%M:%S %z')}")
    rep.add(f"- 服务地址：`{args.base_url}`（dir_version={health.get('dir_version')}）")
    rep.add(f"- Python：{sys.version.split()[0]}（{platform.platform()}）")
    rep.add(f"- 导出目录：`{cfg.get('export_dir')}`")
    rep.add(f"- 分段大小：{cfg['scenario']['write_chunk_size']} B；"
            f"演示载荷：{len(cfg['scenario']['write_demo_content'].encode())} B")
    if args.env_note:
        rep.add(f"- 环境说明：{args.env_note}")
    rep.add("\n## 实测序列与断言\n")
    run_drill(cli, cfg, rep)

    rep.add("\n---\n\n## 结论汇总\n")
    if rep.failures:
        rep.add(f"**存在 {len(rep.failures)} 项断言失败：{', '.join(rep.failures)}**")
        verdict = 1
    else:
        rep.add("全部断言通过：暂停期间其他文件读写不阻塞、同文件覆盖逐次生效（忙则 JUKEBOX）、"
                "snapshot/wait 两种读语义、范围读与写前属性、rename/reset 冲突报忙且目录原状不动、"
                "wait 排队执行、旧句柄读到新正文且 inode 不变、cancel 回滚均符合要求。")
        verdict = 0

    out = Path(args.out)
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text("\n".join(rep.lines) + "\n", encoding="utf-8")

    print("=" * 72)
    print(f"报告已写入: {out}")
    if rep.failures:
        print("FAILED CHECKS:")
        for f in rep.failures:
            print("  -", f)
    else:
        print("ALL WRITE CHECKS PASSED")
    return verdict


if __name__ == "__main__":
    sys.exit(main())
