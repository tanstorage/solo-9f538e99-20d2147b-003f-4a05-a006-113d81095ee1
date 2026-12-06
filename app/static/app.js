/* NFSv3 READDIRPLUS 演练台前端（零依赖原生 JS） */
"use strict";

const CFG = JSON.parse(document.getElementById("boot-config").textContent);
const SC = CFG.scenario;

const $ = (id) => document.getElementById(id);

const scan = { history: [], viewIndex: -1 };
let pollTimer = null;

/* ------------------------------------------------------------- utilities */
function esc(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[c]));
}
function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

let toastTimer = null;
function toast(msg, kind = "") {
  const t = document.createElement("div");
  t.className = `toast ${kind}`;
  t.textContent = msg;
  document.body.appendChild(t);
  requestAnimationFrame(() => t.classList.add("show"));
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.classList.remove("show"); setTimeout(() => t.remove(), 300); }, 3200);
}

async function api(path, options = {}) {
  const resp = await fetch(path, {
    headers: { "Content-Type": "application/json" },
    ...options,
    body: options.body ? JSON.stringify(options.body) : undefined,
  });
  let data = null;
  try { data = await resp.json(); } catch (_) { /* non-json */ }
  if (!resp.ok) {
    throw new Error(data?.error || `HTTP ${resp.status} ${resp.statusText}`);
  }
  return data;
}

async function rpcReadDirPlus(payload) {
  return api("/api/nfs/readdirplus", { method: "POST", body: payload });
}
async function rpcRead(fh, extra = {}) {
  return api("/api/nfs/read", { method: "POST", body: { fh, ...extra } });
}
async function rpcLookup(name) {
  return api("/api/nfs/lookup", { method: "POST", body: { name } });
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    toast("句柄 hex 已复制", "ok");
  } catch (_) {
    const ta = document.createElement("textarea");
    ta.value = text; document.body.appendChild(ta); ta.select();
    document.execCommand("copy"); ta.remove();
    toast("句柄 hex 已复制（降级方式）", "ok");
  }
}

function currentPolicy() {
  return document.querySelector('input[name="policy"]:checked')?.value || CFG.default_policy;
}
function currentPageSize() { return parseInt($("page-size").value, 10) || 2; }

/* ------------------------------------------------------------- scan panel */
function renderRaw(req, res) {
  $("raw-request").textContent = JSON.stringify(req, null, 2);
  $("raw-response").textContent = JSON.stringify(res, null, 2);
}

function renderCursor(req, res) {
  $("cur-cookie").textContent = String(req.cookie ?? 0);
  $("cur-verf").textContent = res?.cookieverf || "（零 verifier，首页）";
  $("cur-mode").textContent = res?.verifier_mode
    ? `${res.verifier_mode}${res.verifier_mode === "snapshot" ? ` #${res.snapshot_seq}` : ""}`
    : (res?.status_name || "—");
  $("cur-version").textContent = res?.dir_version != null ? `gen=${res.dir_version}` : "—";
}

function renderEntriesTable(res) {
  const tbody = $("entries-body");
  tbody.innerHTML = "";
  if (!res || res.ok === false) {
    const tr = document.createElement("tr");
    tr.className = "row-bad-cookie";
    tr.innerHTML = `<td colspan="6">
      <strong style="color:var(--bad)">${esc(res?.status_name || "NFS 错误")}（status=${esc(res?.status)}）</strong><br>
      ${esc(res?.error || "请求失败")}<br>
      <span class="hint">${esc(res?.next_action || "请从 cookie=0 重新扫描")}</span>
    </td>`;
    tbody.appendChild(tr);
    return;
  }
  if (!res.entries || res.entries.length === 0) {
    tbody.innerHTML = `<tr class="placeholder"><td colspan="6">本页没有条目（eof=${res.eof}）。</td></tr>`;
    return;
  }
  for (const e of res.entries) {
    const tr = document.createElement("tr");
    const shortFh = e.fh.length > 20 ? `${e.fh.slice(0, 12)}…${e.fh.slice(-8)}` : e.fh;
    tr.innerHTML = `
      <td><span class="cookie-badge">${esc(e.cookie)}</span></td>
      <td class="name-cell">${esc(e.name)}</td>
      <td>${esc(e.fileid)}</td>
      <td><span class="fh-cell" title="${esc(e.fh)}">${esc(shortFh)}</span>
          <button class="btn ghost small copy-fh" data-fh="${esc(e.fh)}">复制</button></td>
      <td>${esc(e.attributes.size)} B</td>
      <td><button class="btn small primary read-fh" data-fh="${esc(e.fh)}" data-name="${esc(e.name)}">读正文</button></td>`;
    tbody.appendChild(tr);
  }
  tbody.querySelectorAll(".read-fh").forEach((btn) => {
    btn.addEventListener("click", () => {
      $("read-fh").value = btn.dataset.fh;
      readHandle(btn.dataset.fh);
    });
  });
  tbody.querySelectorAll(".copy-fh").forEach((btn) => {
    btn.addEventListener("click", () => copyText(btn.dataset.fh));
  });
}

function renderScanView() {
  const item = scan.history[scan.viewIndex];
  if (!item) {
    $("page-indicator").textContent = "尚未扫描";
    $("btn-prev").disabled = true;
    $("btn-next").disabled = true;
    return;
  }
  const { req, res } = item;
  renderCursor(req, res);
  renderEntriesTable(res);
  renderRaw(req, res);
  const totalPagesHint = res.ok && res.total_in_version != null
    ? `版本内共 ${res.total_in_version} 条` : "";
  if (res.ok === false) {
    $("page-indicator").textContent = `第 ${scan.viewIndex + 1} 次请求 · ${res.status_name} —— 需重扫`;
  } else {
    const pageNo = scan.viewIndex + 1;
    const tail = res.eof
      ? "EOF（列表结束）"
      : `下一页 cookie=${res.next_cookie}`;
    $("page-indicator").textContent = `第 ${pageNo} 页 · 本页 ${res.returned} 条 · ${totalPagesHint} · ${tail}`;
  }
  $("btn-prev").disabled = scan.viewIndex <= 0;
  $("btn-next").disabled = !(res.ok && !res.eof);
}

async function startScan() {
  const req = { cookie: 0, cookieverf: "", page_size: currentPageSize(), policy: currentPolicy() };
  const res = await rpcReadDirPlus(req);
  scan.history = [{ req, res }];
  scan.viewIndex = 0;
  renderScanView();
  return res;
}

async function nextPage() {
  const cur = scan.history[scan.viewIndex];
  if (!cur || cur.res.ok === false || cur.res.eof) return;
  const req = {
    cookie: cur.res.next_cookie,
    cookieverf: cur.res.cookieverf,
    page_size: currentPageSize(),
  };
  const res = await rpcReadDirPlus(req);
  scan.history.push({ req, res });
  scan.viewIndex = scan.history.length - 1;
  renderScanView();
  if (res.ok === false && res.status === 10003) {
    toast("旧游标被拒：NFS3ERR_BAD_COOKIE，请点「开始 / 回到首页」重扫", "err");
  }
}

async function prevPage() {
  if (scan.viewIndex <= 0) return;
  scan.viewIndex -= 1;
  const item = scan.history[scan.viewIndex];
  // 用原成对游标重新发一次请求（幂等），刷新原始报文
  try {
    const res = await rpcReadDirPlus(item.req);
    scan.history[scan.viewIndex] = { req: item.req, res };
  } catch (e) { /* 保留缓存渲染 */ }
  renderScanView();
}

/* ------------------------------------------------------------- reader */
function readOptions() {
  const offset = parseInt($("read-offset").value, 10);
  const countRaw = $("read-count").value.trim();
  const opts = { on_write: $("read-on-write").value };
  if (Number.isFinite(offset) && offset > 0) opts.offset = offset;
  if (countRaw !== "") opts.count = parseInt(countRaw, 10);
  return opts;
}

async function readHandle(fh) {
  const box = $("reader-result");
  const opts = readOptions();
  box.innerHTML = `<p class="hint">正在 READ ${esc(fh.slice(0, 24))}（on_write=${esc(opts.on_write)}）…</p>`;
  try {
    const res = await rpcRead(fh, opts);
    if (res.ok === false) {
      box.innerHTML = `<div class="error-box">${esc(res.status_name)}（${esc(res.status)}）<br>${esc(res.error)}</div>`;
      return;
    }
    const content = res.text_utf8 != null ? res.text_utf8 : `（非 UTF-8 数据，${res.bytes_read} 字节，base64 已在 API 响应中）`;
    const snapChip = res.content_view === "pre-write-snapshot"
      ? `<span class="chip snap-chip">写前快照（不等待）${esc(res.write_state)} ${esc(res.write_session_id?.slice(0, 8))}</span>` : "";
    box.innerHTML = `
      <div class="reader-meta">
        <span class="chip">解析到当前名: ${esc(res.resolved_name)}</span>
        <span class="chip">fileid/inode: ${esc(res.fileid)}</span>
        <span class="chip">size: ${esc(res.size)} B</span>
        <span class="chip">offset: ${esc(res.offset)}</span>
        <span class="chip">读了: ${esc(res.bytes_read)} B</span>
        <span class="chip">eof: ${esc(res.eof)}</span>
        ${snapChip}
        <button class="btn ghost small" id="reader-copy-fh">复制句柄</button>
      </div>
      <pre class="content">${esc(content)}</pre>
      <p class="hint">${esc(res.note || "")}</p>`;
    $("reader-copy-fh").addEventListener("click", () => copyText(fh));
  } catch (e) {
    box.innerHTML = `<div class="error-box">READ 失败：${esc(e.message)}</div>`;
  }
}

/* ------------------------------------------------------------- state panel */
async function refreshState() {
  try {
    const s = await api("/api/state");
    const badge = $("health-badge");
    badge.className = "health ok";
    $("health-text").textContent = `服务正常 · 目录代际 ${s.dir_version} · ${s.entries.length} 个目录项`;

    // 页面刷新后恢复服务端仍在暂停的写会话，使继续/取消按钮仍可用
    const active = s.write_sessions?.[0] || null;
    if (active && (!writeCtx.session || writeCtx.session.session_id !== active.session_id)) {
      writeCtx.session = active;
      writeCtx.name = active.name;
      renderWriteProgress();
    } else if (!active && writeCtx.session && writeCtx.session.state !== "done"
               && writeCtx.session.state !== "cancelled") {
      writeCtx.session = null;
      renderWriteProgress();
    }
    const live = $("live-body");
    live.innerHTML = "";
    for (const e of s.entries) {
      const tr = document.createElement("tr");
      let writeCell = "—";
      if (e.write_in_progress) {
        const pct = e.write_bytes_total ? Math.round((e.write_bytes_done / e.write_bytes_total) * 100) : 0;
        writeCell = `<span class="wp-badge ${esc(e.write_state)}">${esc(e.write_state)} ${pct}%（${esc(e.write_bytes_done)}/${esc(e.write_bytes_total)} B）</span>`;
      }
      tr.innerHTML = `<td>${esc(e.name)}</td><td>${esc(e.fileid)}</td>
        <td><span class="cookie-badge">${esc(e.cookie ?? "—")}</span></td><td>${esc(e.attributes.size)}</td>
        <td>${writeCell}</td>`;
      live.appendChild(tr);
    }

    const snap = $("snap-list");
    if (!s.snapshots.length) {
      snap.innerHTML = `<p class="hint">暂无快照（选择「快照一致扫描」并开始后出现）。</p>`;
    } else {
      snap.innerHTML = "";
      for (const sn of s.snapshots.slice(0, 8)) {
        const div = document.createElement("div");
        div.className = "snap-item";
        div.innerHTML = `<strong>快照 #${sn.seq}</strong> <span class="tl-tag">${esc(sn.verifier)}</span>
          <div class="hint">${esc(sn.created_at)} · 创建于 gen=${sn.dir_version_at_create} · 冻结 ${sn.count} 条：${esc(sn.names.join(", "))}</div>`;
        snap.appendChild(div);
      }
    }

    const ev = $("event-list");
    ev.innerHTML = "";
    for (const e of [...s.events].reverse().slice(0, 40)) {
      const li = document.createElement("li");
      li.className = `kind-${esc(e.kind)}`;
      li.innerHTML = `<span class="ev-ts">${esc(e.ts.slice(11, 19))}</span>${esc(e.message)}`;
      ev.appendChild(li);
    }
  } catch (e) {
    $("health-badge").className = "health bad";
    $("health-text").textContent = `连接失败：${e.message}`;
  }
}

/* ------------------------------------------------------------- timeline */
function addTlStep(tl, title, kind = "info", body = "", payload = null) {
  const div = document.createElement("div");
  div.className = `tl-step ${kind}`;
  const titleEl = document.createElement("div");
  titleEl.className = "tl-title";
  titleEl.textContent = title;
  div.appendChild(titleEl);
  if (body) {
    const b = document.createElement("div");
    b.className = "tl-body";
    b.textContent = body;
    div.appendChild(b);
  }
  if (payload != null) {
    const pre = document.createElement("pre");
    pre.textContent = typeof payload === "string" ? payload : JSON.stringify(payload, null, 2);
    div.appendChild(pre);
  }
  tl.appendChild(div);
  tl.scrollTop = tl.scrollHeight;
  return div;
}

function addConclusion(tl, pass, text) {
  const div = document.createElement("div");
  div.className = `tl-conclusion ${pass ? "pass" : "fail"}`;
  div.textContent = `${pass ? "✅ 核对通过" : "❌ 核对失败"}：${text}`;
  tl.appendChild(div);
  tl.scrollTop = tl.scrollHeight;
}

function setScenarioButtonsBusy(busy) {
  $("btn-run-selected").disabled = busy;
  $("btn-run-dual").disabled = busy;
  $("btn-run-selected").textContent = busy ? "执行中…" : "按当前策略执行";
}

async function freshFullScan(policy) {
  const pages = [];
  const reqs = [];
  let cookie = 0;
  let verf = "";
  for (let i = 0; i < 20; i++) {
    const req = { cookie, cookieverf: verf, page_size: 2, policy: i === 0 ? policy : undefined };
    const res = await rpcReadDirPlus(req);
    reqs.push(req);
    if (res.ok === false) { pages.push(res); break; }
    pages.push(res);
    if (res.eof) break;
    cookie = res.next_cookie;
    verf = res.cookieverf;
  }
  return { pages, reqs, names: pages.filter((p) => p.ok).flatMap((p) => p.entries.map((e) => e.name)) };
}

async function runOneRound(policy, tl) {
  const checks = [];
  const check = (name, ok, detail) => { checks.push({ name, ok, detail }); };

  addTlStep(tl, `■ 第一轮 / 策略=${policy}：重置并准备 a/b/c/d`, "info", `标准场景：${SC.files.join(", ")}，每页 ${SC.page_size} 条`);
  const resetRes = await api("/api/reset", { method: "POST", body: {} });
  addTlStep(tl, "步骤 0 · POST /api/reset", "ok",
    `已播种 ${resetRes.seeded.join(", ")}；dir_version=${resetRes.dir_version}；旧快照已清空`);
  await sleep(80);

  // 1) 首页
  const p1Req = { cookie: 0, cookieverf: "", page_size: SC.page_size, policy };
  const p1 = await rpcReadDirPlus(p1Req);
  scan.history = [{ req: p1Req, res: p1 }]; scan.viewIndex = 0; renderScanView();
  const page1Names = (p1.entries || []).map((e) => e.name);
  check("首页返回 [a, b]", p1.ok && page1Names.join(",") === "a,b", `实际：[${page1Names.join(", ")}]，verf=${p1.cookieverf}`);
  addTlStep(tl, "步骤 1 · 读首页 READDIRPLUS(cookie=0)", p1.ok ? "ok" : "bad",
    `条目 [${page1Names.join(", ")}]；next_cookie=${p1.next_cookie}；cookieverf=${p1.cookieverf}（${p1.verifier_mode}）；eof=${p1.eof}`,
    p1);
  const bOld = p1.entries.find((e) => e.name === SC.rename_src);
  const fhOld = bOld.fh;
  const oldRead = await rpcRead(fhOld);
  const oldText = oldRead.text_utf8 || "";
  check("旧 b 句柄可 READ 且含原始标记", oldRead.ok && oldText.includes(SC.old_b_marker),
    `fh=${fhOld.slice(0, 20)}… resolved=${oldRead.resolved_name}，含标记=${oldText.includes(SC.old_b_marker)}`);
  addTlStep(tl, "步骤 2 · 凭 b 旧句柄 READ（变异前）", "ok",
    `fileid=${oldRead.fileid}，${oldRead.size} 字节；正文首行：${oldText.split("\n")[0]}`);

  // 2) 改名
  const ren = await api("/api/ops/rename", { method: "POST", body: { src: SC.rename_src, dst: SC.rename_dst } });
  check("rename 后句柄不变", ren.ok && ren.handle_unchanged === true,
    `${SC.rename_src} -> ${SC.rename_dst}；handle_unchanged=${ren.handle_unchanged}；dir_version=${ren.dir_version}`);
  addTlStep(tl, `步骤 3 · RENAME ${SC.rename_src} -> ${SC.rename_dst}`, "warn",
    `inode/fileid=${ren.dst_entry.fileid} 不变，句柄 ${ren.handle_after_rename.slice(0, 20)}… 与旧句柄相同；目录代际 -> ${ren.dir_version}`);

  // 3) 新建 b
  const cre = await api("/api/ops/create", { method: "POST", body: { name: SC.recreate_name, content: SC.new_b_content } });
  check("新建 b 成功（O_EXCL）", cre.ok && cre.entry.name === "b",
    `新 b fileid=${cre.entry.fileid}，fh=${cre.entry.fh.slice(0, 20)}…，${cre.entry.attributes.size} 字节`);
  addTlStep(tl, `步骤 4 · CREATE 新 ${SC.recreate_name}（不同正文）`, "warn",
    `新 inode=${cre.entry.fileid}；内容标记 ${SC.new_b_marker}`);

  // 4) 句柄对照
  const readOldAfter = await rpcRead(fhOld);
  const lookup0b = await rpcLookup(SC.rename_dst);
  const lookupB = await rpcLookup(SC.recreate_name);
  const readNewB = await rpcRead(lookupB.entry.fh);
  const oldKept = readOldAfter.ok && readOldAfter.resolved_name === SC.rename_dst && readOldAfter.text_utf8 === oldText;
  check("旧句柄读到原文件（现名 0-b，正文逐字不变）", oldKept,
    `resolved=${readOldAfter.resolved_name}；正文与变异前完全一致=${readOldAfter.text_utf8 === oldText}`);
  check("0-b 的句柄 == b 旧句柄", lookup0b.ok && lookup0b.entry.fh === fhOld,
    `lookup(${SC.rename_dst}).fh == 首页 b.fh`);
  check("新 b 的句柄 != 旧 b 句柄", lookupB.ok && lookupB.entry.fh !== fhOld,
    `新 b fh=${lookupB.entry.fh.slice(0, 20)}… vs 旧 fh=${fhOld.slice(0, 20)}…`);
  check("新 b 正文是新内容标记", readNewB.ok && (readNewB.text_utf8 || "").includes(SC.new_b_marker),
    `新 b 正文首行：${(readNewB.text_utf8 || "").split("\n")[0]}`);
  addTlStep(tl, "步骤 5 · 打开 b 的旧句柄 + 对照新 b / 0-b", oldKept ? "ok" : "bad",
    `旧句柄 READ -> 当前名「${readOldAfter.resolved_name}」，正文仍是 ${SC.old_b_marker}\n` +
    `lookup(0-b) 句柄 == 旧句柄；lookup(b) 是新 inode ${lookupB.entry.fileid}，正文含 ${SC.new_b_marker}`,
    { old_handle_read: readOldAfter, lookup_0b: lookup0b, lookup_new_b: lookupB, read_new_b: readNewB });

  // 5) 旧游标续读（关键分叉）
  const contReq = { cookie: p1.next_cookie, cookieverf: p1.cookieverf, page_size: SC.page_size };
  const cont = await rpcReadDirPlus(contReq);
  let rescanHappened = false;
  let cursorPathNames = null; // 走旧游标路径得到的完整列表
  let rescanNames = null;

  if (policy === "strict") {
    const bad = cont.ok === false && cont.status === 10003;
    check("旧 cookie+verf 续读返回 NFS3ERR_BAD_COOKIE(10003)", bad,
      cont.ok ? `意外成功：[${(cont.entries||[]).map(e=>e.name).join(",")}]` : `${cont.status_name}：${cont.error}`);
    addTlStep(tl, "步骤 6 · 用旧成对游标续读（cookie=2 + 旧 verifier）", bad ? "bad" : "warn",
      bad ? `收到 ${cont.status_name}（${cont.status}）：${cont.error}` : "未返回 BAD_COOKIE",
      cont);
    if (bad) {
      rescanHappened = true;
      const fresh = await freshFullScan("strict");
      rescanNames = fresh.names;
      cursorPathNames = null; // 旧游标被拒，原列表未能续完
      scan.history = fresh.reqs.map((req, i) => ({ req, res: fresh.pages[i] }));
      scan.viewIndex = 0; renderScanView();
      const expected = ["0-b", "a", "b", "c", "d"];
      check("重扫完整列表 == [0-b, a, b, c, d]（字典序，0-b 排最前）",
        JSON.stringify(rescanNames) === JSON.stringify(expected),
        `实际重扫列表：[${rescanNames.join(", ")}]`);
      addTlStep(tl, "步骤 7 · 客户端从 cookie=0 重扫并逐页读完", "info",
        `重扫共 ${fresh.pages.filter(p=>p.ok).length} 页，完整列表：[${rescanNames.join(", ")}]\n` +
        `首页即 [0-b, a]（改名后的 0-b 因 '0' < 'a' 排在最前），新 b 与 c、d 在后。`,
        fresh.pages);
    }
  } else {
    const okCont = cont.ok === true && cont.status === 0;
    const contNames = (cont.entries || []).map((e) => e.name);
    check("快照旧游标续读成功，返回原版第二页 [c, d] 且 eof=true",
      okCont && contNames.join(",") === "c,d" && cont.eof === true,
      `实际：[${contNames.join(", ")}] eof=${cont.eof} mode=${cont.verifier_mode}`);
    addTlStep(tl, "步骤 6 · 用旧成对游标续读快照（cookie=2 + 快照 verifier）", okCont ? "ok" : "bad",
      okCont ? `返回 [${contNames.join(", ")}]，eof=true；${cont.note}` : JSON.stringify(cont), cont);
    if (okCont) {
      scan.history.push({ req: contReq, res: cont });
      scan.viewIndex = scan.history.length - 1; renderScanView();
      cursorPathNames = [...page1Names, ...contNames];
      check("一次扫描完整取自同一版目录 == [a, b, c, d]",
        cursorPathNames.join(",") === "a,b,c,d", `旧游标拼出的完整列表：[${cursorPathNames.join(", ")}]`);
      const fresh = await freshFullScan("snapshot");
      rescanNames = fresh.names;
      check("变更后全新扫描反映新目录 == [0-b, a, b, c, d]",
        JSON.stringify(rescanNames) === JSON.stringify(["0-b", "a", "b", "c", "d"]),
        `新扫描列表：[${rescanNames.join(", ")}]`);
      addTlStep(tl, "步骤 7 · 另起全新快照扫描对照当前目录", "info",
        `新列表：[${rescanNames.join(", ")}]；旧快照 #${cont.snapshot_seq} 仍冻结 [a,b,c,d]。`,
        fresh.pages);
    }
  }

  const pass = checks.every((c) => c.ok);
  const summary = { policy, checks, pass, rescanHappened, cursorPathNames, rescanNames,
    oldText, newText: readNewB.text_utf8 || "", fhOld, fhNew: lookupB.entry?.fh };
  addConclusion(tl, pass,
    `策略 ${policy}：${rescanHappened ? "旧游标被拒 → 已重扫" : "旧游标继续原列表，未重扫"}；` +
    `关键核对 ${checks.filter((c) => c.ok).length}/${checks.length} 通过。`);
  return summary;
}

function renderDualConclusion(tl, r1, r2) {
  const allPass = r1.pass && r2.pass;
  const div = document.createElement("div");
  div.className = `tl-conclusion ${allPass ? "pass" : "fail"}`;
  div.innerHTML = "";
  div.textContent =
    `双策略对照完成：严格模式 ${r1.pass ? "✓" : "✗"}（${r1.rescanHappened ? "发生重扫，新列表 [" + r1.rescanNames.join(", ") + "]" : "未重扫"}）；` +
    `快照模式 ${r2.pass ? "✓" : "✗"}（旧游标续完原列表 [${(r2.cursorPathNames || []).join(", ")}]，未重扫；新扫描 [${r2.rescanNames.join(", ")}]）。` +
    `两种模式下旧 b 句柄都读到原始正文，新 b 都是新 inode。`;
  tl.appendChild(div);
}

/* ------------------------------------------------------------- WRITE 分段覆盖 */
const writeCtx = { session: null, name: null };

function renderWriteProgress() {
  const fill = $("wp-fill");
  const text = $("wp-text");
  const ws = writeCtx.session;
  if (!ws) {
    fill.style.width = "0%";
    text.textContent = "尚无活动写会话。";
    $("btn-write-continue").disabled = true;
    $("btn-write-cancel").disabled = true;
    return;
  }
  const pct = ws.bytes_total ? Math.round((ws.bytes_done / ws.bytes_total) * 100) : 0;
  fill.style.width = `${pct}%`;
  fill.className = ws.state === "done" ? "done" : ws.state === "cancelled" ? "cancelled" : "";
  text.innerHTML = `文件 <code>${esc(ws.name)}</code> · 会话 <code>${esc(ws.session_id.slice(0, 8))}</code> · `
    + `状态 <strong>${esc(ws.state)}</strong> · ${esc(ws.bytes_done)}/${esc(ws.bytes_total)} B（${pct}%）`
    + (ws.state === "paused" ? " · 已暂停，可继续/取消" : ws.state === "done" ? " · 已写完，旧句柄可读新正文" : "");
  const active = ws.state === "paused" || ws.state === "writing";
  $("btn-write-continue").disabled = !(ws.state === "paused");
  $("btn-write-cancel").disabled = !active;
}

async function startWrite(ev) {
  if (ev) ev.preventDefault();
  try {
    const r = await api("/api/ops/write/start", {
      method: "POST",
      body: {
        name: $("write-name").value,
        content: $("write-content").value,
        chunk_size: parseInt($("write-chunk").value, 10),
      },
    });
    writeCtx.session = r.session;
    writeCtx.name = r.name;
    renderWriteProgress();
    toast(r.message, r.state === "done" ? "ok" : "");
    refreshState();
  } catch (e) { toast(e.message, "err"); }
}

async function continueWrite() {
  if (!writeCtx.session) return;
  try {
    const r = await api("/api/ops/write/continue", {
      method: "POST", body: { session_id: writeCtx.session.session_id },
    });
    writeCtx.session = r.session;
    renderWriteProgress();
    toast(r.message, r.state === "done" ? "ok" : "");
    if (r.state === "done") writeCtx.session = null;
    refreshState();
  } catch (e) { toast(e.message, "err"); }
}

async function cancelWrite() {
  if (!writeCtx.session) return;
  try {
    const r = await api("/api/ops/write/cancel", {
      method: "POST", body: { session_id: writeCtx.session.session_id },
    });
    writeCtx.session = r.session;
    renderWriteProgress();
    writeCtx.session = null;
    renderWriteProgress();
    toast(r.message, "ok");
    refreshState();
  } catch (e) { toast(e.message, "err"); }
}

async function oneShotWrite() {
  try {
    const r = await api("/api/ops/write", {
      method: "POST",
      body: { name: $("write-name").value, content: $("write-content").value },
    });
    writeCtx.session = null;
    renderWriteProgress();
    toast(r.message, "ok");
    refreshState();
  } catch (e) { toast(e.message, "err"); }
}

/* ----------------------------------------------------- WRITE 并发自测 */
async function runWriteDrill(tl) {
  tl.innerHTML = "";
  const checks = [];
  const check = (name, ok, detail) => {
    checks.push({ name, ok });
    addTlStep(tl, `${ok ? "✓" : "✗"} ${name}`, ok ? "ok" : "bad", detail || "");
  };
  const btn = $("btn-run-write-drill");
  btn.disabled = true;
  try {
    const target = SC.write_target;
    const chunk = SC.write_chunk_size;
    const newBody = SC.write_demo_content;
    addTlStep(tl, "■ WRITE 并发自测开始：重置样例目录", "info");
    const reset = await api("/api/reset", { method: "POST", body: { on_conflict: "busy" } });
    addTlStep(tl, "步骤 0 · /api/reset", "ok", `播种 ${reset.seeded.join(", ")}，gen=${reset.dir_version}`);

    // 记录写前句柄/属性/正文
    const lk0 = await rpcLookup(target);
    const fh0 = lk0.entry.fh;
    const preAttr = lk0.entry.attributes;
    const preRead = await rpcRead(fh0);
    const preText = preRead.text_utf8;
    check("写前拿到目标句柄与正文", !!fh0 && preText.includes("A-CONTENT-v1"),
      `fileid=${lk0.entry.fileid}，size=${preAttr.size}`);

    // 1) start：首段后暂停
    const tStart = performance.now();
    const start = await api("/api/ops/write/start", {
      method: "POST", body: { name: target, content: newBody, chunk_size: chunk },
    });
    check("start 写首段后进入 paused", start.state === "paused" && start.session.bytes_done === chunk,
      `done=${start.session.bytes_done}/${start.session.bytes_total}，耗时 ${Math.round(performance.now() - tStart)}ms`);
    writeCtx.session = start.session; renderWriteProgress();
    const sid = start.session_id;

    // 2) 暂停期间：其他文件 b 的 READ / WRITE 立即完成
    const lkB = await rpcLookup("b");
    const t0 = performance.now();
    const rdB = await rpcRead(lkB.entry.fh);
    const readMs = performance.now() - t0;
    check("暂停期间其他文件 b 的 READ 立即完成", rdB.ok !== false && readMs < 1000,
      `${Math.round(readMs)}ms，读到 ${rdB.bytes_read} B`);
    const t1 = performance.now();
    const wrB = await api("/api/ops/write", { method: "POST", body: { name: "b", content: "并发写入 b 的新正文\n" } });
    const writeMs = performance.now() - t1;
    check("暂停期间其他文件 b 的 WRITE 立即完成", wrB.ok === true && writeMs < 1000,
      `${Math.round(writeMs)}ms，b 新大小 ${wrB.entry.attributes.size} B`);
    const rdB2 = await rpcRead(lkB.entry.fh);
    check("b 的写入逐次生效（可读到新正文）", rdB2.text_utf8 === "并发写入 b 的新正文\n");

    // 3) 同文件二次 start / 一次性 write 报忙
    let busy1 = null;
    try { await api("/api/ops/write/start", { method: "POST", body: { name: target, content: "x" } }); }
    catch (e) { busy1 = e; }
    check("同文件第二次 start 报文件忙 JUKEBOX(10008)", !!busy1 && /10008|JUKEBOX/.test(busy1.message), busy1?.message);
    let busy2 = null;
    try { await api("/api/ops/write", { method: "POST", body: { name: target, content: "x" } }); }
    catch (e) { busy2 = e; }
    check("同文件一次性 WRITE 报文件忙", !!busy2 && /10008|JUKEBOX/.test(busy2.message), busy2?.message);

    // 4) 本文件 snapshot 读：写前内容 + 写前属性 + 范围
    const snap = await rpcRead(fh0, { on_write: "snapshot" });
    check("snapshot READ 立即返回写前正文", snap.text_utf8 === preText && snap.content_view === "pre-write-snapshot",
      `size=${snap.size}（写前 ${preAttr.size}）`);
    check("snapshot 返回写前属性", snap.attributes.size === preAttr.size && snap.attributes.fileid === preAttr.fileid);
    const rng = await rpcRead(fh0, { on_write: "snapshot", offset: 2, count: 6 });
    check("snapshot 支持请求范围读取", rng.text_utf8 === preText.slice(2, 8),
      `offset=2,count=6 -> ${JSON.stringify(rng.text_utf8)}`);

    // 5) wait READ：先发起，应阻塞；继续写完后读到新正文
    const waitPromise = rpcRead(fh0, { on_write: "wait", wait_timeout: 20 });
    await sleep(300);
    let settled = false;
    const probe = waitPromise.then(() => { settled = true; });
    check("wait READ 在暂停期间保持等待", settled === false, "300ms 后请求仍未返回");
    const states = [];
    let last = start;
    while (last.state !== "done") {
      last = await api("/api/ops/write/continue", { method: "POST", body: { session_id: sid } });
      states.push(last.state);
      writeCtx.session = last.state === "done" ? null : last.session;
      renderWriteProgress();
    }
    check("continue 逐段写完（同文件覆盖逐次生效）", last.state === "done",
      `状态序列 ${states.join(" -> ")}，总 ${last.session.bytes_total} B`);
    const waited = await waitPromise;
    await probe;
    check("写完后 wait READ 读到新正文", waited.text_utf8 === newBody,
      `size=${waited.size}，首行=${waited.text_utf8.split("\n")[0]}`);

    // 6) 旧句柄读到新正文且 inode 不变
    const after = await rpcRead(fh0);
    check("写完后原句柄读到新正文", after.text_utf8 === newBody);
    check("覆盖写前后 inode/句柄不变", after.fileid === preAttr.fileid, `fileid=${after.fileid}`);

    // 7) 目录操作冲突：再开一个 d 的暂停写
    const dStart = await api("/api/ops/write/start", {
      method: "POST", body: { name: "d", content: "D".repeat(500), chunk_size: 128 },
    });
    check("第二个文件 d 的写会话与 a 互不阻塞", dStart.state === "paused");
    let renBusy = null;
    try {
      await api("/api/ops/rename", { method: "POST", body: { src: "d", dst: "d2", on_conflict: "busy" } });
    } catch (e) { renBusy = e; }
    check("改名源在写：busy 报 JUKEBOX", !!renBusy && /10008|JUKEBOX/.test(renBusy.message), renBusy?.message);
    const state1 = await api("/api/state");
    check("报忙后目录原状不变（d 仍在、d2 不存在）",
      state1.entries.some((e) => e.name === "d") && !state1.entries.some((e) => e.name === "d2"));
    let rstBusy = null;
    try { await api("/api/reset", { method: "POST", body: { on_conflict: "busy" } }); }
    catch (e) { rstBusy = e; }
    check("重置遇在写文件：busy 报 JUKEBOX 且保留目录", !!rstBusy && /10008|JUKEBOX/.test(rstBusy.message), rstBusy?.message);
    const state2 = await api("/api/state");
    check("报忙后重置未执行（目录项未变）", state2.entries.length === state1.entries.length);

    // wait 模式：rename 排队，写完后执行
    const renP = api("/api/ops/rename", { method: "POST", body: { src: "d", dst: "d2", on_conflict: "wait", wait_timeout: 20 } });
    await sleep(300);
    let renDone = false;
    const renProbe = renP.then((r) => { renDone = r.ok; });
    check("wait 改名在写期间排队", renDone === false);
    let dLast = dStart;
    while (dLast.state !== "done") {
      dLast = await api("/api/ops/write/continue", { method: "POST", body: { session_id: dStart.session_id } });
    }
    const renOk = await renP;
    await renProbe;
    check("写完后 wait 改名成功，目录按预期变化", renOk.ok === true && renOk.dst === "d2", renOk.message);

    // 8) 取消回滚
    const cStart = await api("/api/ops/write/start", {
      method: "POST", body: { name: "c", content: "C".repeat(400), chunk_size: 128 },
    });
    const cLk = await rpcLookup("c");
    const cPre = (await rpcRead(cLk.entry.fh, { on_write: "snapshot" })).text_utf8;
    const cancel = await api("/api/ops/write/cancel", { method: "POST", body: { session_id: cStart.session_id } });
    const cAfter = await rpcRead(cLk.entry.fh);
    check("取消会话并回滚写前正文", cancel.state === "cancelled" && cAfter.text_utf8 === cPre,
      `回滚后 ${cAfter.size} B`);

    const pass = checks.every((c) => c.ok);
    addConclusion(tl, pass,
      `WRITE 并发自测 ${checks.filter((c) => c.ok).length}/${checks.length} 项通过：`
      + (pass ? "暂停期间读写不阻塞、同文件逐次生效、快照/等待读、目录冲突与回滚全部符合预期"
        : `失败项：${checks.filter((c) => !c.ok).map((c) => c.name).join("；")}`));
    return pass;
  } finally {
    btn.disabled = false;
    refreshState();
  }
}

/* ------------------------------------------------------------- wiring */
function init() {
  $("create-content").value = SC.new_b_content;
  $("write-content").value = SC.write_demo_content;
  renderWriteProgress();

  $("btn-start").addEventListener("click", async () => {
    try { await startScan(); toast("首页已加载：a、b（每页 2 条）", "ok"); }
    catch (e) { toast(e.message, "err"); }
  });
  $("btn-next").addEventListener("click", () => nextPage().catch((e) => toast(e.message, "err")));
  $("btn-prev").addEventListener("click", () => prevPage().catch((e) => toast(e.message, "err")));
  $("btn-reset-scan").addEventListener("click", () => {
    scan.history = []; scan.viewIndex = -1;
    $("entries-body").innerHTML = `<tr class="placeholder"><td colspan="6">游标显示已清空。点击「开始 / 回到首页」重新扫描。</td></tr>`;
    $("raw-request").textContent = "// 尚无请求";
    $("raw-response").textContent = "// 尚无响应";
    $("cur-cookie").textContent = "—"; $("cur-verf").textContent = "—";
    $("cur-mode").textContent = "—"; $("cur-version").textContent = "—";
    $("page-indicator").textContent = "尚未扫描";
    $("btn-prev").disabled = true; $("btn-next").disabled = true;
  });

  $("btn-read-fh").addEventListener("click", () => {
    const fh = $("read-fh").value.trim();
    if (!fh) return toast("请先填写或选择一个句柄", "err");
    readHandle(fh);
  });
  $("read-fh").addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); $("btn-read-fh").click(); } });

  $("form-rename").addEventListener("submit", async (e) => {
    e.preventDefault();
    try {
      const r = await api("/api/ops/rename", {
        method: "POST",
        body: {
          src: $("rename-src").value,
          dst: $("rename-dst").value,
          on_conflict: $("rename-conflict").value,
        },
      });
      toast(r.message, "ok"); refreshState();
    } catch (err) { toast(err.message, "err"); }
  });
  $("form-create").addEventListener("submit", async (e) => {
    e.preventDefault();
    try {
      const r = await api("/api/ops/create", { method: "POST", body: { name: $("create-name").value, content: $("create-content").value } });
      toast(r.message, "ok"); refreshState();
    } catch (err) { toast(err.message, "err"); }
  });
  $("form-write").addEventListener("submit", startWrite);
  $("btn-write-continue").addEventListener("click", () => continueWrite().catch((e) => toast(e.message, "err")));
  $("btn-write-cancel").addEventListener("click", () => cancelWrite().catch((e) => toast(e.message, "err")));
  $("btn-write-oneshot").addEventListener("click", () => oneShotWrite().catch((e) => toast(e.message, "err")));
  $("btn-reset").addEventListener("click", async () => {
    try {
      const r = await api("/api/reset", {
        method: "POST", body: { on_conflict: $("reset-conflict").value },
      });
      writeCtx.session = null; renderWriteProgress();
      toast(r.message, "ok");
      scan.history = []; scan.viewIndex = -1; renderScanView();
      refreshState();
    } catch (err) { toast(err.message, "err"); }
  });
  $("btn-refresh-state").addEventListener("click", refreshState);

  $("btn-run-selected").addEventListener("click", async () => {
    const tl = $("timeline");
    try { setScenarioButtonsBusy(true); await runOneRound(currentPolicy(), tl); }
    catch (e) { addTlStep(tl, "场景执行异常", "bad", e.stack || String(e)); }
    finally { setScenarioButtonsBusy(false); refreshState(); }
  });
  $("btn-run-dual").addEventListener("click", async () => {
    const tl = $("timeline");
    tl.innerHTML = "";
    try {
      setScenarioButtonsBusy(true);
      const r1 = await runOneRound("strict", tl);
      await sleep(200);
      const r2 = await runOneRound("snapshot", tl);
      renderDualConclusion(tl, r1, r2);
    } catch (e) { addTlStep(tl, "双策略执行异常", "bad", e.stack || String(e)); }
    finally { setScenarioButtonsBusy(false); refreshState(); }
  });

  $("btn-run-write-drill").addEventListener("click", () => {
    const tl = $("write-timeline");
    runWriteDrill(tl).catch((e) => addTlStep(tl, "WRITE 自测异常", "bad", e.stack || String(e)));
  });

  refreshState();
  pollTimer = setInterval(refreshState, 3000);
}

document.addEventListener("DOMContentLoaded", init);
