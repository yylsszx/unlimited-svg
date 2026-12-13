#!/usr/bin/env node
/**
 * Unlimited-SVG Web 工作台 · 自宿主 Node 服务器（零依赖）
 *
 * 与 Cloudflare Pages 部署完全同一套代码：
 *   - 静态资源：public/（index.html / app.js / style.css / favicon.svg）
 *   - API 代理：functions/api/[[route]].js 的 onRequest()（纯 Web 标准 API，
 *     Node ≥18 原生兼容：fetch / Request / Response / ReadableStream / AbortSignal.timeout）
 *
 * 用途：
 *   1. z.ai 沙箱预览（0.0.0.0:3000，网关对外）
 *   2. 任意自有服务器自托管：node server.js（无需 Cloudflare 账号）
 *
 * 运行：node server.js   （环境变量 PORT 默认 3000）
 */

import http from "node:http";
import { readFile, stat } from "node:fs/promises";
import { extname, join, normalize, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Readable } from "node:stream";

const __dirname = fileURLToPath(new URL(".", import.meta.url));
const PUBLIC_DIR = join(__dirname, "public");
const FUNCTION_FILE = join(__dirname, "functions", "api", "[[route]].js");
const PORT = Number(process.env.PORT || 3000);
const HOST = "0.0.0.0"; // 必须监听 0.0.0.0：沙箱网关只转发本机 3000 端口

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".txt": "text/plain; charset=utf-8",
  ".map": "application/json; charset=utf-8",
};

/** 懒加载 Pages Function（文件名含 [[ ]]，用 pathToFileURL 规避 ESM 说明符解析问题） */
let onRequest = null;
async function loadFunction() {
  if (onRequest) return onRequest;
  const mod = await import(pathToFileURL(FUNCTION_FILE).href);
  onRequest = mod.onRequest;
  if (typeof onRequest !== "function") throw new Error("functions/api/[[route]].js 未导出 onRequest");
  return onRequest;
}

/** 静态资源：路径安全化后从 public/ 读取；`/` 直接 200 返回 index.html（不重定向） */
async function serveStatic(pathname, res) {
  let rel = decodeURIComponent(pathname);
  if (rel === "/" || rel === "") rel = "/index.html";
  const safe = normalize(rel).replace(/^(\.\.[/\\])+/, "");
  const file = resolve(PUBLIC_DIR, "." + safe);
  if (!file.startsWith(PUBLIC_DIR + "/") && file !== PUBLIC_DIR) {
    res.writeHead(403, { "content-type": "text/plain; charset=utf-8" });
    return res.end("Forbidden");
  }
  let info;
  try {
    info = await stat(file);
  } catch {
    res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
    return res.end("Not Found");
  }
  if (!info.isFile()) {
    res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
    return res.end("Not Found");
  }
  const data = await readFile(file);
  res.writeHead(200, {
    "content-type": MIME[extname(file).toLowerCase()] || "application/octet-stream",
    "content-length": info.size,
    "cache-control": "no-store", // 热更新语义：改文件刷新即生效
  });
  res.end(data);
}

/** 把 http.IncomingMessage 转成 Web Request 并调用 Pages Function 的 onRequest */
async function handleApi(req, res) {
  const handler = await loadFunction();
  // 完整读入请求体（≤32MB，浏览器上传场景完全可控）
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const bodyBuf = Buffer.concat(chunks);

  // 构造绝对 URL（handler 内部会 new URL(request.url) 解析 query）
  const host = req.headers.host || `${HOST}:${PORT}`;
  const url = `http://${host}${req.url}`;

  // 复制请求头，去掉 origin/referer（自宿主场景必然同源，避免网关改写 Host 造成误判）
  const headers = {};
  for (const [k, v] of Object.entries(req.headers)) {
    if (k === "origin" || k === "referer") continue;
    if (typeof v === "string") headers[k] = v;
  }

  const hasBody = req.method === "POST" && bodyBuf.length > 0;
  const request = new Request(url, {
    method: req.method,
    headers,
    ...(hasBody ? { body: bodyBuf } : {}),
  });

  let out;
  try {
    out = await handler({ request, env: {}, params: {}, waitUntil() {}, next() {}, data: {} });
  } catch (e) {
    res.writeHead(500, { "content-type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ error: "代理内部错误", detail: String(e && e.message) }));
    return;
  }

  // Response 头透传（剔除可能引起冲突的分帧/压缩头）
  const outHeaders = {};
  for (const [k, v] of out.headers) {
    if (k === "transfer-encoding" || k === "content-encoding" || k === "content-length") continue;
    outHeaders[k] = v;
  }
  res.writeHead(out.status, outHeaders);
  if (!out.body) return res.end();
  // Web 流 → Node 流（SSE 增量透传的关键）
  Readable.fromWeb(out.body).pipe(res).on("error", () => res.destroy());
}

const server = http.createServer((req, res) => {
  const pathname = new URL(req.url, `http://${req.headers.host || "localhost"}`).pathname;
  const started = Date.now();
  const done = (code) => {
    if (pathname.startsWith("/api/")) {
      console.log(`${new Date().toISOString()} ${req.method} ${pathname} → ${code} (${Date.now() - started}ms)`);
    }
  };
  res.on("finish", () => done(res.statusCode));

  if (pathname.startsWith("/api/") || pathname === "/api") {
    handleApi(req, res).catch((e) => {
      console.error("API error:", e);
      if (!res.headersSent) {
        res.writeHead(500, { "content-type": "application/json; charset=utf-8" });
      }
      try { res.end(JSON.stringify({ error: "代理内部错误", detail: String(e && e.message) })); } catch (_) {}
    });
    return;
  }
  serveStatic(pathname, res).catch((e) => {
    console.error("Static error:", e);
    if (!res.headersSent) res.writeHead(500, { "content-type": "text/plain; charset=utf-8" });
    try { res.end("Internal Server Error"); } catch (_) {}
  });
});

server.keepAliveTimeout = 300_000; // SSE 长连接场景放宽
server.headersTimeout = 310_000;

server.listen(PORT, HOST, () => {
  console.log(`Unlimited-SVG Web 工作台已启动：http://${HOST}:${PORT}`);
  console.log(`静态目录：${PUBLIC_DIR}`);
  console.log(`API 代理：${FUNCTION_FILE} → /api/status | /api/upload | /api/convert`);
});

process.on("SIGTERM", () => server.close(() => process.exit(0)));
process.on("SIGINT", () => server.close(() => process.exit(0)));
