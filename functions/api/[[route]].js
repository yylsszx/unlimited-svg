/**
 * Unlimited-SVG Web Studio — Cloudflare Pages Function (API 代理)
 *
 * 作用：大陆浏览器无法直连 huggingface.co / *.hf.space（被阻断），
 *       本函数运行在 Cloudflare Pages 边缘节点上（pages.dev 域名，大陆一般可达），
 *       在服务端把请求转发给 HF ZeroGPU Space，并把 SSE 流原样透传回浏览器。
 *
 * 路由（全部挂在 /api/* 下，与静态资源同域，无需独立 Worker）：
 *   GET  /api/status?upstream=primary|official   → 上游 Space 健康状态
 *   POST /api/upload?upstream=primary|official    → 转发浏览器预处理好的 2048² JPEG
 *   POST /api/convert?upstream=primary|official    → 发起生成并把 SSE 流透传回来
 *
 * 请求头 x-hf-authorization: Bearer hf_xxx（可选）
 *   → 前端把用户自己的 Hugging Face Token 放在这里，本函数转发为
 *     authorization 头给上游 Space，使 ZeroGPU 把 GPU 配额记到用户自己的
 *     HF 账户上（匿名请求走 Cloudflare 出口共享 IP 配额，高峰期容易受限）。
 *     Token 不落任何持久存储，只在单次请求生命周期内存在。
 */

const UPSTREAMS = {
  primary: "https://akhaliq-unlimited-svg-zerogpu.hf.space", // akhaliq 维护的 ZeroGPU 部署
  official: "https://baidu-unlimited-svg.hf.space",          // baidu 官方 Space
};

const MAX_UPLOAD_BYTES = 33 * 1024 * 1024; // 上游 Space 的限制是 32MB，留一点余量
const MAX_PARTIAL_SVG = 4 * 1024 * 1024;
const MAX_TAKE_TOKENS = 30000;

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

/** 解析上游：优先 query 参数，其次 body 字段；支持自定义 *.hf.space。 */
function pickUpstream(query, body) {
  const key = query.get("upstream") || (body && body.upstream) || "primary";
  if (Object.prototype.hasOwnProperty.call(UPSTREAMS, key)) return UPSTREAMS[key];
  const host = body && typeof body.host === "string" ? body.host : null;
  if (host) {
    try {
      const u = new URL(host.startsWith("http") ? host : `https://${host}`);
      if (u.protocol === "https:" && u.hostname.endsWith(".hf.space")) {
        return u.origin;
      }
    } catch (_) { /* fallthrough */ }
  }
  return null;
}

/** 轻量防滥用：跨站调用一律拒绝（浏览器 POST 会带 Origin）。 */
function sameOriginOk(request) {
  const origin = request.headers.get("origin") || request.headers.get("referer");
  if (!origin) return true; // 无 Origin/Referer（如 curl、部分代理）视为非浏览器直连，放行
  try {
    const o = new URL(origin);
    return o.host === request.headers.get("host");
  } catch (_) {
    return false;
  }
}

function authHeaders(request) {
  const h = { "content-type": "application/json" };
  const auth = request.headers.get("x-hf-authorization");
  if (auth) h.authorization = auth; // 透传给上游，让 ZeroGPU 把配额记到用户账户
  return h;
}

/** GET /api/status — 上游探活 + 模型信息 */
async function handleStatus(request) {
  const query = new URL(request.url).searchParams;
  const results = {};
  const wanted = query.get("upstream");
  const keys = wanted && wanted !== "all" ? [wanted] : Object.keys(UPSTREAMS);
  await Promise.all(
    keys.filter((k) => UPSTREAMS[k]).map(async (k) => {
      try {
        const r = await fetch(`${UPSTREAMS[k]}/api/status`, {
          headers: { accept: "application/json" },
          signal: AbortSignal.timeout(10000),
        });
        results[k] = r.ok ? { online: true, ...(await r.json()) } : { online: false, http: r.status };
      } catch (e) {
        results[k] = { online: false, error: String(e && e.message ? e.message : e).slice(0, 120) };
      }
    })
  );
  return json({ proxy: "unlimited-svg-pages/1.0", upstreams: results });
}

/** POST /api/upload — 把浏览器预处理好的 2048² JPEG 原样转发到上游 /upload */
async function handleUpload(request) {
  const query = new URL(request.url).searchParams;
  const upstream = pickUpstream(query, null);
  if (!upstream) return json({ error: "未知上游线路" }, 400);

  const declared = Number(request.headers.get("content-length") || 0);
  if (declared > MAX_UPLOAD_BYTES) return json({ error: "图片超过 32MB 上限" }, 413);

  const body = await request.arrayBuffer();
  if (!body || body.byteLength === 0) return json({ error: "空请求体" }, 400);
  if (body.byteLength > MAX_UPLOAD_BYTES) return json({ error: "图片超过 32MB 上限" }, 413);

  const headers = { "content-type": "image/jpeg" };
  const auth = request.headers.get("x-hf-authorization");
  if (auth) headers.authorization = auth;

  let r;
  try {
    r = await fetch(`${upstream}/upload`, {
      method: "POST",
      body,
      headers,
      signal: AbortSignal.timeout(60000),
    });
  } catch (e) {
    return json({ error: "上游上传失败（Space 可能休眠或重启中）", detail: String(e && e.message).slice(0, 200) }, 502);
  }
  const text = await r.text();
  if (!r.ok) {
    return json({ error: "上游拒绝上传", upstream_status: r.status, detail: text.slice(0, 300) }, 502);
  }
  let data;
  try {
    data = JSON.parse(text);
  } catch (_) {
    return json({ error: "上游返回异常（非 JSON）", detail: text.slice(0, 200) }, 502);
  }
  if (typeof data.path !== "string" || !/^\/app\/uploads\/[A-Za-z0-9._-]+\.jpe?g$/.test(data.path)) {
    return json({ error: "上游返回了意外的文件路径", detail: text.slice(0, 200) }, 502);
  }
  return json({ path: data.path, upstream: new URL(upstream).hostname });
}

/**
 * POST /api/convert — { path, temperature, max_tokens, partial_svg }
 * 1. 向上游 POST /gradio_api/call/v2/generate 领取 event_id
 * 2. GET 上游 /gradio_api/call/v2/generate/{event_id} 拿到 SSE 流
 * 3. 把 SSE 流原样透传给浏览器（浏览器负责解析增量并自动续写）
 */
async function handleConvert(request) {
  const query = new URL(request.url).searchParams;
  let body;
  try {
    body = await request.json();
  } catch (_) {
    return json({ error: "请求体不是有效 JSON" }, 400);
  }
  const upstream = pickUpstream(query, body);
  if (!upstream) return json({ error: "未知上游线路" }, 400);

  const path = String(body.path || "");
  if (!/^\/app\/uploads\/[A-Za-z0-9._-]+\.jpe?g$/.test(path)) {
    return json({ error: "无效的图片路径（请先通过 /api/upload 上传）" }, 400);
  }
  const temperature = Number.isFinite(Number(body.temperature)) ? Math.max(0, Math.min(1, Number(body.temperature))) : 0;
  const maxTokens = Number.isFinite(Number(body.max_tokens)) ? Math.max(0, Math.min(MAX_TAKE_TOKENS, Math.floor(Number(body.max_tokens)))) : 0;
  let partialSvg = typeof body.partial_svg === "string" ? body.partial_svg : "";
  if (partialSvg.length > MAX_PARTIAL_SVG) return json({ error: "partial_svg 过大" }, 413);
  partialSvg = partialSvg.trimStart();

  const headers = authHeaders(request);

  // 1) 领取 event_id
  let join;
  try {
    join = await fetch(`${upstream}/gradio_api/call/v2/generate`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        image_path: path,
        temperature,
        max_tokens: maxTokens,
        partial_svg: partialSvg,
        data: null,
      }),
      signal: AbortSignal.timeout(30000),
    });
  } catch (e) {
    return json({ error: "连接上游失败（Space 可能休眠/重启中，稍后自动恢复）", detail: String(e && e.message).slice(0, 200) }, 502);
  }
  if (!join.ok) {
    const t = await join.text().catch(() => "");
    // 常见：401/429 配额问题、500 Space 内部错误——把上游原文带回给前端展示
    return json({ error: "上游拒绝了生成请求", upstream_status: join.status, detail: t.slice(0, 400) }, 502);
  }
  let ev;
  try {
    ev = JSON.parse(await join.text());
  } catch (_) {
    return json({ error: "上游返回异常（无法解析 event_id）" }, 502);
  }
  if (!ev || typeof ev.event_id !== "string" || !ev.event_id) {
    return json({ error: "上游未返回 event_id", detail: JSON.stringify(ev).slice(0, 200) }, 502);
  }

  // 2) 打开 SSE 流
  const sseHeaders = { accept: "text/event-stream" };
  const auth = request.headers.get("x-hf-authorization");
  if (auth) sseHeaders.authorization = auth;
  let sse;
  try {
    sse = await fetch(`${upstream}/gradio_api/call/v2/generate/${encodeURIComponent(ev.event_id)}`, {
      headers: sseHeaders,
    });
  } catch (e) {
    return json({ error: "无法建立生成流", detail: String(e && e.message).slice(0, 200) }, 502);
  }
  if (!sse.ok || !sse.body) {
    const t = await sse.text().catch(() => "");
    return json(
      { error: "生成流建立失败（任务可能已被上游回收）", upstream_status: sse.status, detail: t.slice(0, 400) },
      502
    );
  }

  // 3) 原样透传 SSE
  return new Response(sse.body, {
    status: 200,
    headers: {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-store",
      "x-accel-buffering": "no",
      "x-upstream": new URL(upstream).hostname,
    },
  });
}

export async function onRequest(context) {
  const { request } = context;
  const url = new URL(request.url);
  const route = url.pathname.replace(/^\/api\/?/, "").replace(/\/+$/, "");

  if (!sameOriginOk(request)) {
    return json({ error: "跨站调用被拒绝" }, 403);
  }

  if (request.method === "GET" && (route === "status" || route === "")) {
    return handleStatus(request);
  }
  if (request.method === "POST" && route === "upload") {
    return handleUpload(request);
  }
  if (request.method === "POST" && route === "convert") {
    return handleConvert(request);
  }
  return json({ error: "Not Found", route }, 404);
}
