/* ============================================================
 * Unlimited-SVG Web 工作台 — 前端核心
 *
 * 与官方 ZeroGPU Space 的通信全部经同域 /api/* 代理（Pages Functions），
 * 浏览器不直连 huggingface.co / hf.space，因此大陆网络可直接使用。
 *
 * 流式协议（与官方 studio 同款，已实测）：
 *   POST /api/convert  {path, temperature, max_tokens, partial_svg}
 *   →  SSE 流，每行 data: ["{...json...}"]
 *      {"add": "…", "tokens": n}   增量 SVG 片段
 *      {"heartbeat": …}            排队/GPU 状态
 *      {"done": true, tokens, limit, prompt_tokens}
 *      {"error": "…"}
 *   → done 但未闭合 </svg> 时，带 partial_svg 自动续写下一轮（take），
 *     官方规则：模型偶尔从头重画时跟随新版本（≤10 次），断流自动恢复（≤2 次）。
 *   → SSE 被平台网关超时切断（如 300s）或网络断流时，同样带 partial_svg 自动接力；
 *     手动停止/上游报错则亮出「继续接力」按钮，一键从断点续写。
 * ============================================================ */
"use strict";

(() => {
  const $ = (id) => document.getElementById(id);
  const INPUT_SIZE = 2048;

  const CFG_KEY = "usvg.cfg.v2";
  const HIST_KEY = "usvg.hist.v2";
  const MAX_TAKES = 15;
  const MAX_RESTARTS = 10;
  const MAX_RESUMES = 2; // 每轮断流自动恢复次数
  const HIST_MAX = 12;
  const HIST_SVG_CAP = 500 * 1024;

  const cfg = {
    hfToken: "",
    upstream: "primary",
    temperature: 0,
    tokens: 8192,
    autoChain: true,
  };

  const state = {
    blob: null,      // 预处理后的 2048² JPEG
    name: "",
    path: null,      // 上游返回的服务器路径
    raw: "",         // 累计 SVG 文本
    tokens: 0,       // 全程累计 tokens（显示用）
    takeBytes: 0,
    chain: 0,
    restarts: 0,
    resumes: 0,
    running: false,
    done: false,
    chainBlocked: false,
    ctrl: null,
    watch: null,
    previewTimer: 0,
    previewUrl: null,
    t0: 0,
    tFirst: 0,
    lastMsg: 0,
    sawAny: false,
    sawComplete: false,
    finalInfo: null,
    effectiveTokens: 0,  // 当前实际使用的单轮长度（可能因上游 GPU 时窗限制自动降档）
    durationHalvings: 0, // 自动降档次数
  };

  /* ---------------- 配置 ---------------- */
  function loadCfg() {
    try {
      const c = JSON.parse(localStorage.getItem(CFG_KEY) || "{}");
      Object.assign(cfg, {
        hfToken: typeof c.hfToken === "string" ? c.hfToken : "",
        upstream: c.upstream === "official" ? "official" : "primary",
        temperature: Number.isFinite(+c.temperature) ? Math.min(1, Math.max(0, +c.temperature)) : 0,
        tokens: [2048, 8192, 16384, 30000].includes(+c.tokens) ? +c.tokens : 8192,
        autoChain: c.autoChain !== false,
      });
    } catch (_) { /* 默认 */ }
  }
  function saveCfg() {
    try { localStorage.setItem(CFG_KEY, JSON.stringify(cfg)); } catch (_) {}
  }

  function hfHeaders() {
    const h = {};
    if (cfg.hfToken) h["x-hf-authorization"] = `Bearer ${cfg.hfToken}`;
    return h;
  }

  /* ---------------- 小工具 ---------------- */
  let toastTimer = 0;
  function toast(msg, isErr) {
    const t = $("toast");
    t.textContent = msg;
    t.classList.toggle("err", !!isErr);
    t.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { t.hidden = true; }, 3200);
  }

  function fmtBytes(n) {
    if (n > 1024 * 1024) return (n / 1048576).toFixed(1) + " MB";
    return Math.max(1, Math.round(n / 1024)) + " KB";
  }
  function fmtTime(ms) {
    const s = Math.floor(ms / 1000);
    return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m${s % 60}s`;
  }

  function setNote(msg, kind) {
    const n = $("note");
    n.textContent = msg || "";
    n.className = "note" + (kind ? " " + kind : "");
  }

  function setChip(kind, text) {
    const c = $("chip");
    c.className = "chip " + kind;
    c.textContent = text;
  }

  function setRunning(on) {
    state.running = on;
    $("goBtn").hidden = on;
    $("stopBtn").hidden = !on;
    $("rerunBtn").hidden = on || !state.path;
    const bar = $("barFill");
    if (on) { bar.classList.add("indeterminate"); bar.style.width = ""; }
    else {
      bar.classList.remove("indeterminate");
      bar.style.width = state.done && state.raw ? "100%" : "0%";
    }
    ["tempRange", "tokensSelect", "autoChain", "fileInput", "sampleBtn"].forEach((id) => {
      const el = $(id); if (el) el.disabled = on;
    });
    $("dropzone").style.pointerEvents = on ? "none" : "";
  }

  function metricsLine() {
    const el = $("metrics");
    if (!state.raw) { el.textContent = "—"; return; }
    const now = state.tFirst ? performance.now() - state.tFirst : 0;
    const cps = now > 1000 ? (state.raw.length / (now / 1000)).toFixed(0) : "…";
    el.textContent =
      `take ${state.chain + 1} · ${state.tokens} 增量 · ${(state.raw.length / 1000).toFixed(1)}k 字符 · ` +
      `${cps} 字符/s · ${fmtTime(state.tFirst ? now : performance.now() - state.t0)}`;
  }

  /* ---------------- 图片预处理（官方同款配方）----------------
   * EXIF 转正 → 透明像素合成白底 → 等比缩放居中到 2048×2048 灰(127)画布
   * → JPEG 0.92。与 infer_hf.py 的 ImageOps.pad / flatten_alpha 完全一致。 */
  async function loadBitmap(file) {
    if (window.createImageBitmap) {
      try { return await createImageBitmap(file, { imageOrientation: "from-image" }); } catch (_) { /* 降级 */ }
    }
    return new Promise((resolve, reject) => {
      const url = URL.createObjectURL(file);
      const img = new Image();
      img.onload = () => { URL.revokeObjectURL(url); resolve(img); };
      img.onerror = () => { URL.revokeObjectURL(url); reject(new Error("图片解码失败")); };
      img.src = url;
    });
  }

  async function prepareImage(file) {
    const bmp = await loadBitmap(file);
    const w = bmp.width, h = bmp.height;
    if (!w || !h) throw new Error("图片尺寸无效");

    // 透明像素 → 白底
    const flat = document.createElement("canvas");
    flat.width = w; flat.height = h;
    const fctx = flat.getContext("2d");
    fctx.fillStyle = "#ffffff";
    fctx.fillRect(0, 0, w, h);
    fctx.drawImage(bmp, 0, 0);
    if (bmp.close) bmp.close();

    // 等比缩放 + 居中放到 2048² 灰画布（官方 ImageOps.pad 同款）
    const canvas = document.createElement("canvas");
    canvas.width = INPUT_SIZE; canvas.height = INPUT_SIZE;
    const ctx = canvas.getContext("2d");
    const scale = Math.min(INPUT_SIZE / w, INPUT_SIZE / h);
    const dw = Math.round(w * scale), dh = Math.round(h * scale);
    ctx.fillStyle = "#7f7f7f";
    ctx.fillRect(0, 0, INPUT_SIZE, INPUT_SIZE);
    ctx.imageSmoothingEnabled = true;
    ctx.drawImage(flat, Math.round((INPUT_SIZE - dw) / 2), Math.round((INPUT_SIZE - dh) / 2), dw, dh);

    const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/jpeg", 0.92));
    if (!blob) throw new Error("画布导出失败");
    return blob;
  }

  /* ---------------- 上传 ---------------- */
  async function upload(blob) {
    const q = new URLSearchParams({ upstream: cfg.upstream });
    const resp = await fetch(`/api/upload?${q}`, {
      method: "POST",
      headers: { "content-type": "image/jpeg", ...hfHeaders() },
      body: blob,
    });
    const text = await resp.text();
    let data = null;
    try { data = JSON.parse(text); } catch (_) { /* below */ }
    if (!resp.ok || !data || !data.path) {
      throw new Error((data && (data.error || data.detail)) || `上传失败（HTTP ${resp.status}）`);
    }
    state.path = data.path;
    return data.path;
  }

  /* ---------------- SSE 解析 ---------------- */
  function parsePayload(line) {
    // 形如 data: ["{...json...}"] 或 data : ["{...}"]
    let s = line.slice(4).trim();
    if (s.startsWith(":")) s = s.slice(1).trim();
    if (!s) return null;
    try {
      const arr = JSON.parse(s);
      const item = Array.isArray(arr) ? arr[0] : arr;
      if (typeof item === "string") return JSON.parse(item);
      return item;
    } catch (_) { return null; }
  }

  function extractSvg(raw) {
    const m = raw.match(/<svg[\s\S]*?<\/svg>/);
    return m ? m[0] : null;
  }

  /* ---------------- 预览渲染 ---------------- */
  function previewSvg(text) {
    let t = text;
    // 去掉末尾未写完的标签
    if (t.lastIndexOf("<") > t.lastIndexOf(">")) t = t.slice(0, t.lastIndexOf("<"));
    // 补齐未闭合的 <g>
    const opens = (t.match(/<g[\s>]/g) || []).length;
    const closes = (t.match(/<\/g>/g) || []).length;
    for (let i = 0; i < Math.max(0, opens - closes); i++) t += "</g>";
    if (!/<\/svg>\s*$/.test(t)) t += "</svg>";
    return t;
  }

  function schedulePreview() {
    if (state.previewTimer) return;
    state.previewTimer = setTimeout(() => {
      state.previewTimer = 0;
      if (!state.raw) return;
      const svg = previewSvg(state.raw);
      const url = URL.createObjectURL(new Blob([svg], { type: "image/svg+xml" }));
      const img = $("cmpSvg");
      if (state.previewUrl) URL.revokeObjectURL(state.previewUrl);
      state.previewUrl = url;
      img.src = url;
    }, 650);
  }

  /** 上游偶发输出不闭合标记时兜底：解析失败就用 previewSvg 自动修复后再渲染 */
  function wellFormed(svgText) {
    try {
      const doc = new DOMParser().parseFromString(svgText, "image/svg+xml");
      return !doc.querySelector("parsererror");
    } catch (_) { return false; }
  }

  function renderFinal() {
    let svg = extractSvg(state.raw);
    if (svg && !wellFormed(svg)) svg = previewSvg(state.raw);
    if (svg) {
      const url = URL.createObjectURL(new Blob([svg], { type: "image/svg+xml" }));
      if (state.previewUrl) URL.revokeObjectURL(state.previewUrl);
      state.previewUrl = url;
      $("cmpSvg").src = url;
    }
  }

  /* ---------------- 单轮生成 ---------------- */
  async function runTake(isContinue) {
    $("contRow").hidden = true;
    state.takeBytes = 0;
    state.sawComplete = false;
    state.sawAny = false;
    state.tFirst = 0;
    state.t0 = performance.now();
    state.lastMsg = performance.now();

    const ctrl = new AbortController();
    state.ctrl = ctrl;

    setRunning(true);
    setChip("live", `output.svg · take ${state.chain + 1}${isContinue ? "（续写）" : ""}`);
    setNote(isContinue
      ? `第 ${state.chain + 1} 轮：从已生成的 ${state.raw.length.toLocaleString()} 字符处接力续写…`
      : "已提交生成请求，等待 ZeroGPU 分配显存（通常几秒到 1 分钟）…");

    const q = new URLSearchParams({ upstream: cfg.upstream });
    const join = (async () => {
      const resp = await fetch(`/api/convert?${q}`, {
        method: "POST",
        headers: { "content-type": "application/json", ...hfHeaders() },
        body: JSON.stringify({
          path: state.path,
          temperature: cfg.temperature,
          max_tokens: state.effectiveTokens || cfg.tokens,
          partial_svg: isContinue ? state.raw : "",
        }),
        signal: ctrl.signal,
      });
      const ct = resp.headers.get("content-type") || "";
      if (!resp.ok || ct.includes("application/json")) {
        const text = await resp.text();
        let d = null; try { d = JSON.parse(text); } catch (_) { /* below */ }
        const err = new Error((d && (d.error || d.detail)) || `代理返回 HTTP ${resp.status}`);
        err.apiError = d || text.slice(0, 300);
        throw err;
      }
      if (!resp.body) throw new Error("代理未返回数据流");
      return resp;
    })();

    const watch = setInterval(() => {
      if (!state.running || state.done) { clearInterval(watch); return; }
      const now = performance.now();
      if (!state.sawAny) {
        if (now - state.t0 > 480000) { clearInterval(watch); abortTake(); recover("排队超时（8 分钟无响应）"); }
      } else if (now - state.lastMsg > 45000) {
        clearInterval(watch); abortTake(); recover("数据流静默超过 45 秒");
      }
    }, 5000);
    state.watch = watch;

    let resp;
    try {
      resp = await join;
    } catch (e) {
      clearInterval(watch); state.watch = null;
      setRunning(false);
      throw e;
    }

    const reader = resp.body.getReader();
    const decoder = new TextDecoder();
    let buf = "";
    let streamEnded = false;

    const processLine = (line) => {
      if (!line) return;
      if (line.startsWith("event")) {
        if (/complete/i.test(line)) state.sawComplete = true;
        return;
      }
      if (!line.startsWith("data")) return;
      const payload = parsePayload(line);
      if (!payload) return;
      state.lastMsg = performance.now();
      if (payload.add) {
        if (!state.sawAny) { state.sawAny = true; state.tFirst = performance.now(); setNote("GPU 运行中：模型正在逐笔临摹你的图片…", "warn"); }
        // 官方规则：续写轮开头出现新的 <svg 视为模型从头重画 → 跟随新版本
        if (payload.add.includes("<svg") && state.raw.includes("<svg") && state.takeBytes < 400) {
          state.restarts += 1;
          if (state.restarts >= MAX_RESTARTS) {
            state.chainBlocked = true;
            abortTake();
            finalize("restart-loop");
            return;
          }
          const abandoned = state.raw.length;
          state.raw = "";
          setNote(`模型选择从头重画（第 ${state.restarts} 次），已跟随新版本，旧稿 ${abandoned.toLocaleString()} 字符作废。`, "warn");
        }
        state.raw += payload.add;
        state.takeBytes += payload.add.length;
        state.tokens += 1; // 与官方 studio 一致：计数增量事件
        streamToCode();
        schedulePreview();
        metricsLine();
      } else if (payload.heartbeat) {
        setNote("已在 GPU 队列/显存预热中，请稍候…", "warn");
      } else if (payload.done) {
        state.finalInfo = payload;
        abortTake();
        clearInterval(watch); state.watch = null;
        finalize(payload.error ? "error" : "done");
      } else if (payload.error) {
        clearInterval(watch); state.watch = null;
        abortTake();
        upstreamError(String(payload.error), payload.traceback);
      }
    };

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        state.sawAny = true; // 连接已建立（SSE 行为空时至少证明流活着）
        buf += decoder.decode(value, { stream: true });
        let nl;
        while ((nl = buf.indexOf("\n")) >= 0) {
          processLine(buf.slice(0, nl).replace(/\r$/, ""));
          buf = buf.slice(nl + 1);
          if (state.done || !state.running) { streamEnded = true; break; }
        }
        if (streamEnded) break;
      }
    } catch (e) {
      clearInterval(watch); state.watch = null;
      if (e && (e.name === "AbortError" || state.done)) return; // 我们主动 abort（完成/停止/看门狗）
      recover("网络流中断");
      return;
    }

    clearInterval(watch); state.watch = null;

    // 流结束但没有收到 complete 事件才按中断处理。
    // （注意：finalize 的自动接力分支会把 state.done 复位为 false，
    //  这里必须用 sawComplete 判断本轮是否已正常收尾，否则会二次 finalize，
    //  把 state.done 重新置 true、令已排定的接力轮被跳过 —— 历史上“不续写”的根因。）
    if (!state.done && !state.sawComplete) {
      if (state.raw) finalize("interrupted");
      else recover("连接建立后没有返回任何数据");
      return;
    }
    setRunning(false);
  }

  function abortTake() {
    if (state.ctrl) { try { state.ctrl.abort(); } catch (_) {} state.ctrl = null; }
  }

  /*
   * 上游时窗/配额自动降档：
   * - ZeroGPUIllegalDuration / duration quota（秒数余额不足）→ 请求时长过长导致，
   *   把单轮长度减半重试，让请求时长逐渐逼近可用额度，链式续写接力补完。
   * - ZeroGPUQuotaExceeded 的 runs limit（调用次数用尽）→ 减半无意义（每 run 都计数），
   *   不重试，直接提示填 HF Token 或切换线路。
   */
  function tryDurationDowngrade(msg) {
    const s = String(msg);
    if (/ZeroGPUQuotaExceeded/i.test(s) && /runs limit/i.test(s)) return false; // 次数配额：降档无效
    if (!/ZeroGPUIllegalDuration|GPU duration|IllegalDuration|ZeroGPUQuotaExceeded|quota \(/i.test(s)) return false;
    if (state.durationHalvings >= 5) return false;
    state.durationHalvings += 1;
    const prev = state.effectiveTokens || cfg.tokens;
    state.effectiveTokens = Math.max(512, Math.floor(prev / 2));
    setNote(`上游 GPU 时窗/配额限制（${prev} tokens 请求时长过长），已自动降到 ${state.effectiveTokens} tokens 重试（第 ${state.durationHalvings}/5 次）；仍受限时建议在设置里填自己的 Hugging Face Token，缺失部分由自动续写接力。`, "warn");
    setChip("live", "自动降档重试");
    state.done = true;
    setTimeout(() => {
      if (!state.running) {
        state.done = false;
        runTake(!!state.raw).catch(handleChainFailure);
      }
    }, 800);
    return true;
  }

  /* 断流自动恢复：同一轮用 partial_svg 重排（≤2 次） */
  function recover(reason) {
    if (state.done) return;
    setRunning(false);
    if (state.resumes < MAX_RESUMES) {
      state.resumes += 1;
      setNote(`${reason} —— 正在从断点自动续写（第 ${state.resumes}/${MAX_RESUMES} 次）…`, "warn");
      setTimeout(() => {
        if (!state.running && !state.done && state.path) safeRunTake();
      }, 1200);
    } else {
      setNote(`${reason}，且自动恢复已达上限。已生成部分保留在代码页，可点「重新生成」从头再来。`, "err");
      if (state.raw) finalize("interrupted");
      else setChip("err", "生成失败");
    }
  }

  function upstreamError(msg, tb) {
    state.done = true;
    abortTake();
    setRunning(false);
    if (tryDurationDowngrade(msg)) return; // 时窗/配额限制：自动降档重试
    const q = /quota|429|exceed|limit/i.test(msg);
    if (state.raw) {
      finalize("error");
      setNote("上游返回错误：" + msg + "。可点「继续接力」从断点重试。", "err");
    } else {
      setChip("err", "生成失败");
      setNote("上游错误：" + msg, "err");
      $("rerunBtn").hidden = false;
    }
    if (q) {
      toast("看起来是 ZeroGPU 配额问题：请在右上角「设置」填写你自己的 Hugging Face Token，或切换另一条线路。", true);
      openDrawer();
    }
  }

  /* ---------------- 完成与链式续写 ---------------- */
  /* 接力轮的失败兑底：join/SSE 阶段失败不能让应用死掉 —— 回到未闭合暂停态并亮出按钮 */
  function handleChainFailure(e) {
    if (state.done) return;
    setRunning(false);
    const msg = e && e.message ? e.message : String(e);
    const canCont = state.raw && state.path && !state.chainBlocked && state.chain < MAX_TAKES;
    setNote("接力请求失败：" + msg + "。" + (canCont ? "点「继续接力」可重试（上游可能正在重启，稍候亦可）。" : "可点「重新生成」从头再来。"), "err");
    if (state.raw) { setChip("live", "未闭合 · 已暂停"); renderFinal(); saveHistory(null); }
    else setChip("err", "生成失败");
    $("contRow").hidden = !canCont;
    $("contBtn").disabled = !canCont;
  }

  function safeRunTake() {
    runTake(true).catch(handleChainFailure);
  }

  function finalize(kind) {
    state.done = true;
    abortTake();
    clearInterval(state.watch); state.watch = null;
    setRunning(false);
    state.chain += 1;
    const svg = extractSvg(state.raw);
    syncCode();

    if (svg) {
      renderFinal();
      setChip("done", `完成 · ${svg.length.toLocaleString()} 字符 · ${state.chain} 轮`);
      setNote(`SVG 生成完毕（共 ${state.chain} 轮接力）。左侧为原图，右侧为矢量结果，可直接下载或复制。`, "ok");
      saveHistory(svg);
      $("contRow").hidden = true;
    } else if ((kind === "done" || kind === "interrupted") && state.raw && cfg.autoChain && !state.chainBlocked && state.chain < MAX_TAKES) {
      // done：GPU 时间窗到点；interrupted：SSE 被平台网关超时（300s）或网络断流切断。
      // 两种情况都自动带 partial_svg 从断点接力，直到 </svg> 闭合。
      const cause = kind === "interrupted"
        ? "本轮连接被切断（平台网关超时或网络波动）"
        : `GPU 时间窗到点（第 ${state.chain} 轮 ${state.tokens} 增量）`;
      setNote(`${cause}，SVG 未闭合。即将自动从 ${state.raw.length.toLocaleString()} 字符断点处接力（${state.chain}/${MAX_TAKES} 轮）…`, "warn");
      setChip("live", `take ${state.chain + 1}（自动接力）`);
      state.done = false;
      state.resumes = 0; // 新一轮重置断流恢复配额
      setTimeout(() => { if (!state.running && !state.done) safeRunTake(); }, kind === "interrupted" ? 1000 : 300);
      return;
    } else if (state.raw) {
      renderFinal();
      setChip("live", "未闭合 · 已暂停");
      const canCont = !!state.path && !state.chainBlocked && state.chain < MAX_TAKES;
      let why;
      if (kind === "stopped") why = "已手动停止。";
      else if (kind === "error") why = "上游返回错误。";
      else if (state.chainBlocked) why = "模型连续从头重画已达上限，链式续写已停（防配额空转）。";
      else if (!cfg.autoChain) why = "「自动多轮续写」未开启。";
      else why = `已达 ${MAX_TAKES} 轮接力上限。`;
      setNote(why + (canCont
        ? `已生成 ${state.raw.length.toLocaleString()} 字符，点下方「继续接力」从断点续写（剩余 ${MAX_TAKES - state.chain} 轮）。`
        : "已生成的部分保留在代码页，可下载半成品或点「重新生成」。"), "warn");
      $("contRow").hidden = !canCont;
      $("contBtn").disabled = !canCont;
      saveHistory(null);
    } else {
      setChip("err", "未生成内容");
      if (kind === "restart-loop") setNote("模型反复从头重画，已停止（保护配额）。请换一张图或调整温度后重试。", "err");
      $("contRow").hidden = true;
    }

    ["copyBtn", "dlSvgBtn", "dlPngBtn", "rerunBtn"].forEach((id) => { $(id).hidden = !state.raw; });
    if (!svg) $("dlSvgBtn").hidden = false; // 半成品也可下载
    $("rerunBtn").hidden = false;
  }

  /* ---------------- 代码页 ---------------- */
  function syncCode() {
    const box = $("codeBox");
    box.textContent = state.raw || "（暂无内容）";
    if (state.running) box.scrollTop = box.scrollHeight;
  }
  let codeTimer = 0;
  function streamToCode() {
    if (codeTimer) return;
    codeTimer = setTimeout(() => { codeTimer = 0; syncCode(); }, 400);
  }

  /* ---------------- 主流程 ---------------- */
  async function startFresh() {
    if (state.running) return;
    if (!state.blob) { toast("请先上传一张图片", true); return; }
    state.raw = ""; state.tokens = 0; state.resumes = 0;
    state.chain = 0; state.restarts = 0; state.done = false;
    state.chainBlocked = false; state.finalInfo = null;
    state.effectiveTokens = cfg.tokens; state.durationHalvings = 0;
    $("progressSection").hidden = false;
    $("contRow").hidden = true;
    $("workSection").hidden = false;
    selectTab("preview");
    $("cmpOrig").src = URL.createObjectURL(state.blob);
    ["copyBtn", "dlSvgBtn", "dlPngBtn"].forEach((id) => { $(id).hidden = true; });
    metricsLine();
    state.path = null; // 每次重新上传，确保路径有效
    try {
      setNote("正在上传预处理图（2048²）到上游…", "warn");
      setChip("live", "上传中");
      await upload(state.blob);
    } catch (e) {
      setChip("err", "上传失败");
      setNote("上传失败：" + e.message + "（上游 Space 可能在休眠重启，稍等 1–2 分钟再试，或切换设置里的线路）", "err");
      toast("上传失败：" + e.message, true);
      return;
    }
    try {
      await runTake(false);
    } catch (e) {
      setRunning(false);
      if (e && e.name === "AbortError") return;
      // join 阶段也可能收到上游时窗限制错误：自动降档重试
      if (e && e.apiError && tryDurationDowngrade(JSON.stringify(e.apiError) + " " + e.message)) return;
      setChip("err", "生成失败");
      setNote("请求失败：" + (e.apiError ? JSON.stringify(e.apiError).slice(0, 400) : e.message), "err");
      $("rerunBtn").hidden = false;
      if (/quota|429/i.test(String(e.apiError))) { toast("疑似配额不足：请在设置中填写 Hugging Face Token。", true); openDrawer(); }
    }
  }

  /* ---------------- 历史 ---------------- */
  function loadHist() {
    try { return JSON.parse(localStorage.getItem(HIST_KEY) || "[]"); } catch (_) { return []; }
  }
  function storeHist(list) {
    try { localStorage.setItem(HIST_KEY, JSON.stringify(list)); }
    catch (_) { // 配额满：丢最旧的再试
      try { list.pop(); localStorage.setItem(HIST_KEY, JSON.stringify(list)); } catch (_) {}
    }
  }
  function saveHistory(closedSvg) {
    if (!state.raw || state.raw.length < 500) return;
    const item = {
      id: Date.now() + "-" + Math.random().toString(36).slice(2, 7),
      ts: Date.now(),
      name: state.name || "image",
      chars: state.raw.length,
      tokens: state.tokens,
      takes: state.chain,
      temp: cfg.temperature,
      closed: !!closedSvg,
      svg: state.raw.length <= HIST_SVG_CAP ? state.raw : state.raw.slice(0, HIST_SVG_CAP),
    };
    const list = loadHist();
    list.unshift(item);
    storeHist(list.slice(0, HIST_MAX));
    renderHistory();
  }
  function renderHistory() {
    const list = loadHist();
    const box = $("histList");
    box.innerHTML = "";
    if (!list.length) {
      box.innerHTML = '<div class="hist-empty">还没有历史记录。完成的 SVG 会自动存到这里（仅保存在本浏览器）。</div>';
      return;
    }
    for (const it of list) {
      const row = document.createElement("div");
      row.className = "hist-item";
      const meta = document.createElement("div");
      meta.innerHTML =
        `<span class="h-name">${escapeHtml(it.name)}.svg</span>` +
        `<span class="h-meta">${new Date(it.ts).toLocaleString("zh-CN")} · ${(it.chars / 1000).toFixed(1)}k 字符 · ` +
        `${it.tokens} tokens · ${it.takes} 轮 · ${it.closed ? "完整" : "未闭合"}</span>`;
      row.appendChild(meta);
      const actions = document.createElement("div");
      actions.className = "h-actions";
      mkBtn(actions, "预览", () => showHistSvg(it));
      mkBtn(actions, "下载", () => downloadSvg(it.svg, it.name));
      mkBtn(actions, "删除", () => {
        storeHist(loadHist().filter((x) => x.id !== it.id));
        renderHistory();
      });
      row.appendChild(actions);
      box.appendChild(row);
    }
  }
  function mkBtn(parent, label, fn) {
    const b = document.createElement("button");
    b.type = "button"; b.className = "btn ghost"; b.textContent = label;
    b.addEventListener("click", fn);
    parent.appendChild(b);
  }
  function showHistSvg(it) {
    const url = URL.createObjectURL(new Blob([previewSvg(it.svg)], { type: "image/svg+xml" }));
    if (state.previewUrl) URL.revokeObjectURL(state.previewUrl);
    state.previewUrl = url;
    $("cmpSvg").src = url;
    $("codeBox").textContent = it.svg;
    selectTab("preview");
    toast("已载入历史 SVG（" + (it.closed ? "完整" : "未闭合") + "）");
  }
  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  }

  /* ---------------- 导出 ---------------- */
  function downloadSvg(svgText, name) {
    const url = URL.createObjectURL(new Blob([svgText], { type: "image/svg+xml" }));
    const a = document.createElement("a");
    a.href = url;
    a.download = (name || state.name || "output") + ".svg";
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 4000);
  }

  async function downloadPng() {
    const svg = extractSvg(state.raw) || (state.raw ? previewSvg(state.raw) : "");
    if (!svg) { toast("还没有可导出的 SVG", true); return; }
    const url = URL.createObjectURL(new Blob([svg], { type: "image/svg+xml" }));
    try {
      const img = await new Promise((res, rej) => {
        const i = new Image();
        i.onload = () => res(i);
        i.onerror = () => rej(new Error("SVG 栅格化失败"));
        i.src = url;
      });
      const vb = svg.match(/viewBox\s*=\s*["']\s*([\d.eE+-]+)[ ,]+([\d.eE+-]+)[ ,]+([\d.eE+-]+)[ ,]+([\d.eE+-]+)/);
      let w = img.naturalWidth || (vb ? +vb[3] : 2048);
      let h = img.naturalHeight || (vb ? +vb[4] : 2048);
      const cap = 4096;
      if (Math.max(w, h) > cap) { const s = cap / Math.max(w, h); w = Math.round(w * s); h = Math.round(h * s); }
      const canvas = document.createElement("canvas");
      canvas.width = w; canvas.height = h;
      const ctx = canvas.getContext("2d");
      ctx.fillStyle = "#ffffff";
      ctx.fillRect(0, 0, w, h);
      ctx.drawImage(img, 0, 0, w, h);
      canvas.toBlob((b) => {
        if (!b) { toast("PNG 导出失败", true); return; }
        const u = URL.createObjectURL(b);
        const a = document.createElement("a");
        a.href = u; a.download = (state.name || "output") + ".png";
        document.body.appendChild(a); a.click(); a.remove();
        setTimeout(() => URL.revokeObjectURL(u), 4000);
      }, "image/png");
    } catch (e) {
      toast("PNG 导出失败：" + e.message, true);
    } finally {
      URL.revokeObjectURL(url);
    }
  }

  /* ---------------- Tab 切换 ---------------- */
  function selectTab(which) {
    for (const v of ["preview", "code", "history"]) {
      $("tab" + v[0].toUpperCase() + v.slice(1)).classList.toggle("active", which === v);
    }
    $("panePreview").hidden = which !== "preview";
    $("paneCode").hidden = which !== "code";
    $("paneHistory").hidden = which !== "history";
  }

  /* ---------------- 上游状态 ---------------- */
  async function pollStatus() {
    const label = $("upstreamLabel"), dot = $("upstreamDot");
    try {
      const r = await fetch(`/api/status?upstream=${cfg.upstream}`, { headers: hfHeaders() });
      const d = await r.json();
      const u = d.upstreams && d.upstreams[cfg.upstream];
      if (u && u.online) {
        dot.className = "upstream-dot ok";
        label.textContent = `${cfg.upstream === "primary" ? "主线" : "官方"} Space 在线`;
      } else {
        dot.className = "upstream-dot bad";
        label.textContent = "上游离线（Space 休眠/重启中）";
      }
    } catch (_) {
      dot.className = "upstream-dot bad";
      label.textContent = "代理不可达";
    }
  }

  /* ---------------- 交互绑定 ---------------- */
  function acceptFile(file) {
    if (!file || !file.type.startsWith("image/")) { toast("请选择图片文件", true); return; }
    if (file.size > 32 * 1024 * 1024) { toast("图片超过 32MB 上限", true); return; }
    state.name = (file.name || "pasted-image").replace(/\.[^.]+$/, "").slice(0, 60);
    (async () => {
      setNote("正在做官方同款预处理（EXIF 转正 / 白底合成 / 2048² 画布）…", "warn");
      try {
        state.blob = await prepareImage(file);
      } catch (e) {
        setNote("图片预处理失败：" + e.message, "err");
        toast("图片预处理失败：" + e.message, true);
        return;
      }
      $("paramsSection").hidden = false;
      $("dropzone").style.display = "none";
      $("hero").style.display = "none";
      $("inputImg").src = URL.createObjectURL(state.blob);
      $("imgName").textContent = state.name + "（预处理后）";
      $("imgBytes").textContent = `${fmtBytes(file.size)} → 2048² JPEG ${fmtBytes(state.blob.size)}`;
      setNote("就绪：点击「开始矢量化」。", "ok");
      setChip("live", "就绪");
      $("progressSection").hidden = false;
      $("workSection").hidden = true;
      window.scrollTo({ top: $("paramsSection").offsetTop - 70, behavior: "smooth" });
    })();
  }

  function bindEvents() {
    const dz = $("dropzone");
    dz.addEventListener("click", () => $("fileInput").click());
    dz.addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); $("fileInput").click(); } });
    ["dragenter", "dragover"].forEach((ev) => dz.addEventListener(ev, (e) => { e.preventDefault(); dz.classList.add("drag"); }));
    ["dragleave", "drop"].forEach((ev) => dz.addEventListener(ev, (e) => { e.preventDefault(); dz.classList.remove("drag"); }));
    dz.addEventListener("drop", (e) => {
      const f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
      if (f) acceptFile(f);
    });
    $("fileInput").addEventListener("change", (e) => { if (e.target.files[0]) acceptFile(e.target.files[0]); });
    document.addEventListener("paste", (e) => {
      if (state.running) return;
      const items = e.clipboardData && e.clipboardData.items;
      if (!items) return;
      for (const it of items) {
        if (it.type.startsWith("image/")) {
          const f = it.getAsFile();
          if (f) { acceptFile(f); break; }
        }
      }
    });
    $("removeImg").addEventListener("click", () => {
      state.blob = null; state.path = null;
      $("paramsSection").hidden = true;
      $("workSection").hidden = true;
      $("progressSection").hidden = true;
      $("dropzone").style.display = "";
      $("hero").style.display = "";
    });

    $("sampleBtn").addEventListener("click", () => {
      // 现画一张示例图表图（与官方示例同量级）
      const c = document.createElement("canvas");
      c.width = 640; c.height = 400;
      const x = c.getContext("2d");
      x.fillStyle = "#ffffff"; x.fillRect(0, 0, 640, 400);
      x.strokeStyle = "#111827"; x.lineWidth = 2;
      x.beginPath(); x.moveTo(60, 40); x.lineTo(60, 350); x.lineTo(600, 350); x.stroke();
      const hs = [120, 200, 90, 260, 150, 300, 110];
      x.fillStyle = "#4472c4";
      hs.forEach((h, i) => {
        const bx = 80 + i * 75;
        x.fillRect(bx, 350 - h, 40, h);
        x.strokeStyle = "#111827"; x.strokeRect(bx, 350 - h, 40, h);
      });
      x.fillStyle = "#111827"; x.font = "bold 20px sans-serif";
      x.fillText("Quarterly Revenue", 240, 24);
      x.font = "13px sans-serif";
      hs.forEach((h, i) => { x.fillText(String(h), 88 + i * 75, 350 - h - 6); x.fillText("Q" + (i + 1), 90 + i * 75, 368); });
      c.toBlob((b) => acceptFile(new File([b], "sample-chart.png", { type: "image/png" })), "image/png");
    });

    $("tempRange").addEventListener("input", (e) => {
      cfg.temperature = +e.target.value;
      $("tempValue").textContent = cfg.temperature.toFixed(2);
      $("tempHint").textContent = cfg.temperature <= 0.3
        ? "0–0.3：图表 / CAD / UI 线框（几何精准）"
        : "0.5–0.8：照片 / 自然风景（笔触更自然）";
    });
    $("tokensSelect").addEventListener("change", (e) => { cfg.tokens = +e.target.value; saveCfg(); });
    $("autoChain").addEventListener("change", (e) => { cfg.autoChain = e.target.checked; saveCfg(); });

    $("goBtn").addEventListener("click", startFresh);
    $("stopBtn").addEventListener("click", () => {
      abortTake();
      if (!state.done) finalize("stopped");
      toast("已停止；点「继续接力」可从断点续写");
    });
    $("rerunBtn").addEventListener("click", () => { if (!state.running) startFresh(); });
    $("contBtn").addEventListener("click", () => {
      if (state.running) return;
      if (!state.path) { toast("上游文件已过期，请点「重新生成」", true); return; }
      state.done = false;
      state.resumes = 0;
      safeRunTake();
    });

    $("copyBtn").addEventListener("click", async () => {
      const svg = extractSvg(state.raw) || state.raw;
      if (!svg) return;
      try { await navigator.clipboard.writeText(svg); toast("SVG 源码已复制"); }
      catch (_) { toast("复制失败（浏览器限制），请到代码页手动复制", true); }
    });
    $("dlSvgBtn").addEventListener("click", () => downloadSvg(extractSvg(state.raw) || state.raw, state.name));
    $("dlPngBtn").addEventListener("click", downloadPng);

    $("tabPreview").addEventListener("click", () => selectTab("preview"));
    $("tabCode").addEventListener("click", () => selectTab("code"));
    $("tabHistory").addEventListener("click", () => selectTab("history"));

    // 设置抽屉
    $("settingsBtn").addEventListener("click", openDrawer);
    $("closeDrawerBtn").addEventListener("click", closeDrawer);
    $("drawerMask").addEventListener("click", closeDrawer);
    $("saveCfgBtn").addEventListener("click", () => {
      cfg.hfToken = $("hfTokenInput").value.trim();
      const up = document.querySelector('input[name="upstream"]:checked');
      if (up) cfg.upstream = up.value;
      saveCfg();
      closeDrawer();
      toast("设置已保存");
      pollStatus();
    });
  }

  function openDrawer() {
    $("hfTokenInput").value = cfg.hfToken || "";
    const r = document.querySelector(`input[name="upstream"][value="${cfg.upstream}"]`);
    if (r) r.checked = true;
    $("drawer").hidden = false;
    $("drawerMask").hidden = false;
  }
  function closeDrawer() {
    $("drawer").hidden = true;
    $("drawerMask").hidden = true;
  }

  /* ---------------- 启动 ---------------- */
  function init() {
    loadCfg();
    $("tempRange").value = cfg.temperature;
    $("tempValue").textContent = cfg.temperature.toFixed(2);
    $("tokensSelect").value = String(cfg.tokens);
    $("autoChain").checked = cfg.autoChain;
    bindEvents();
    renderHistory();
    pollStatus();
    setInterval(pollStatus, 5 * 60 * 1000);
  }

  init();
})();
