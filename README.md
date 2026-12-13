# Unlimited-SVG · Web 工作台

> **把百度开源的图像转 SVG 模型 [baidu/Unlimited-SVG](https://github.com/baidu/Unlimited-SVG) 变成一个大陆可直接访问的网页工具**：无需本机 GPU、无需科学上网、无需安装任何东西——打开网页，拖图进去，实时看着模型一笔一画把图片临摹成可编辑的分层 SVG。

- **在线使用**：<https://unlimited-svg.pages.dev>
- **模型**：[baidu/Unlimited-SVG](https://huggingface.co/baidu/Unlimited-SVG)（百度 ERNIE 多模态团队，MIT 协议，约 3B 总参 / 0.5B 激活参数 MoE）
- **推理**：Hugging Face **ZeroGPU**（免费 GPU 池，由本站服务端代理调用）
- **托管**：Cloudflare **Pages**（静态资源 + Pages Functions，无独立 Worker）

---

## 为什么做这个项目

`baidu/Unlimited-SVG` 官方要求「支持 BF16 的 NVIDIA GPU」本地部署，而它的在线演示托管在 Hugging Face Space（`*.hf.space`），**大陆网络无法直接访问**；Cloudflare Workers 的 `*.workers.dev` 域名同样在大陆被阻断。本项目用两条腿解决：

1. **Cloudflare Pages**（`*.pages.dev`，大陆一般可达，且是纯 Pages 部署、不依赖独立 Worker 服务）
2. **服务端代理**：Pages Functions 运行在 Cloudflare 边缘节点（出境不受限），把大陆浏览器的请求转发给 HF ZeroGPU Space，并把 **SSE 流原样透传**回来。

```
大陆浏览器 ──► unlimited-svg.pages.dev（Cloudflare Pages，大陆可达）
                    │
                    ├─ 静态资源：前端工作台（上传/参数/实时预览/导出/历史）
                    └─ Pages Functions（/api/*，同域、无独立 Worker）
                            │  服务端转发（边缘节点出境不受限）
                            ▼
              ┐
```

**整个推理链路已在生产环境实测**（2026-12-13，详见下方[实测记录](#实测记录)）。

## 功能

- 拖拽 / 点击 / `Ctrl+V` 粘贴上传（JPG/PNG/WEBP，≤32MB）
- **官方同款预处理**（与 `infer_hf.py` 完全一致）：EXIF 转正 → 透明像素合成白底 → 等比缩放居中到 2048×2048 灰(127)画布 → JPEG 0.92
- **实时流式生成**：SSE 增量返回，边生成边预览、边看代码
- **自动多轮续写**：GPU 时间窗到点、**连接被网关超时切断（300s）、网络断流**等所有未闭合情形，均自动带 `partial_svg` 从断点接力，直到 `</svg>` 闭合（官方 studio 同款逻辑）
- **「继续接力」按钮**：手动停止 / 上游报错 / 自动续写关闭时一键从断点续写，接力轮失败也不静默死掉
- **官方同款容错**：断流快速恢复（≤2 次/轮）、模型从头重画自动跟随（≤10 次）、45s 静默/8min 排队看门狗、重启循环熔断（防配额空转）、上游时窗限制自动降档（≤5 次），配额 runs-limit 不空烧重试
- 参数：采样温度（0–0.8，带场景提示）、单轮生成长度上限（2048–30000）
- 双上游线路：主线（akhaliq ZeroGPU 部署）/ 官方（baidu Space），可一键切换
- **HF Token 支持**（可选，强烈建议）：配额记到自己的 Hugging Face 账户，比匿名共享配额稳定得多
- 结果操作：实时预览对比（原图 vs SVG）、复制源码、下载 `.svg`、栅格化导出 `.png`、重新生成
- 历史记录（仅存本浏览器 localStorage）

## 使用建议（官方模型卡同款）

| 图片类型 | 采样温度 | 说明 |
|---|---|---|
| 图表 / CAD / 架构图 / UI 线框 | **0 – 0.3**（贪婪解码） | 几何与文字位置严格精准 |
| 照片 / 自然风景 / 插画 | **0.5 – 0.8** | 避免笔触死循环，层次更自然 |

- 单轮长度默认 8192 tokens；复杂插画可到 16384；模型上限 30000。
- **上游时窗限制自动降档**：ZeroGPU 按上游实测速度估算每轮 GPU 时长，请求过长时会拒绝（`ZeroGPUIllegalDuration`）。前端检测到该错误会**自动把单轮长度减半重试**（≤5 次），缺失部分由自动续写接力补完，用户无需任何操作。
- 输出是**矢量插画风格**的可编辑 SVG（元素分组、图层结构），不是照片级位图。
- 提示配额（quota）不足时：到「设置」里填自己的 [Hugging Face Token](https://huggingface.co/settings/tokens)（免费注册即可），或切换另一条线路。

## 同步部署（GitHub → Cloudflare Pages）

本仓库 push 到 `main` 分支后，GitHub Actions 会自动执行 `wrangler pages deploy`（直传模式），把 `public/`（静态）与 `functions/`（Pages Functions）一起部署到 Cloudflare Pages。**不是** Workers 部署，也**不依赖** Cloudflare 的 GitHub App 集成。

部署凭证放在 GitHub 环境密钥（Settings → Environments → **production** → Environment secrets），job 通过 `environment: production` 引用。首次在新环境使用时需要配置两个：

| Secret | 值 |
|---|---|
| `CLOUDFLARE_API_TOKEN` | 具有 **Cloudflare Pages: Edit** 权限的 API Token |
| `CLOUDFLARE_ACCOUNT_ID` | Cloudflare 账户 ID（Dashboard 右侧可见） |

手动部署（本地）：

```bash
npm i -g wrangler@4
export CLOUDFLARE_API_TOKEN=xxx
export CLOUDFLARE_ACCOUNT_ID=xxx
wrangler pages project create unlimited-svg --production-branch=main  # 仅首次
wrangler pages deploy public --project-name=unlimited-svg --branch=main --commit-dirty=true
```

## 自托管（任意 Linux / Node ≥ 18，一行命令）

除 Cloudflare Pages 外，本仓库自带一个**零依赖 Node 服务器**（`server.js`），直接复用同一份前端与同一份代理代码，适合自有 VPS / 内网机 / 本地试用：

```bash
node server.js   # 默认 0.0.0.0:3000，可用 PORT 环境变量改端口
```

- 静态前端：`public/`；API 代理：`functions/api/[[route]].js`（与 Pages 部署**同一份代码**，纯 Web 标准 API）
- 需要服务器可访问 `*.hf.space`（境外主机或代理网络环境均可）

## 目录结构

```
├── public/                 # 静态资源（Pages 根目录）
│   ├── index.html          # 单页工作台（全中文、零外部依赖、大陆网络友好）
│   ├── app.js              # 前端核心：预处理、SSE 流解析、链式续写、导出、历史
│   ├── style.css
│   └── favicon.svg
├── functions/
│   └── api/[[route]].js     # Pages Function 代理（/api/status /api/upload /api/convert）
├── .github/workflows/deploy.yml   # push → main 自动同步部署到 Cloudflare Pages
├── server.js               # 自托管 Node 服务器（零依赖，同一套代码）
├── package.json            # npm start 入口
├── wrangler.toml           # Pages 项目配置（项目名、输出目录、兼容日期）
└── LICENSE                  # MIT
```

### API 说明（Pages Functions）

| 端点 | 方法 | 说明 |
|---|---|---|
| `/api/status?upstream=primary\|official` | GET | 上游 Space 探活与模型信息 |
| `/api/upload?upstream=…` | POST | 转发预处理好的 2048² JPEG，返回上游文件路径 |
| `/api/convert?upstream=…` | POST | `{path, temperature, max_tokens, partial_svg}` → 透传上游 SSE 流 |

- 请求头 `x-hf-authorization: Bearer hf_xxx`（可选）：转发给上游，使 ZeroGPU 配额记在用户自己的 HF 账户上；**不做任何持久存储**。
- 轻量防护：跨站 Origin 校验、上传体积限制（32MB）、`partial_svg` 体积限制、上游主机白名单（`*.hf.space`）。

## 实测记录（2026-12-13，生产环境）

经 `https://unlimited-svg.pages.dev` 全链路实测：

| 场景 | 结果 |
|---|---|
| 简单图形（圆/矩形） | 97 tokens / 628 字符，**11.2s** 完成，结构分层正确 |
| 柱状图表（含文字） | 164 tokens / 1557 字符，10.9s，`<g id="background">`、`<g id="revenue-bars">`、`<text>` 分组齐全 |
| 人为压低单轮上限触发续写 | 第 1 轮 1283 字符未闭合 → `partial_svg` 续写 → 第 2 轮无缝闭合 `</svg>` |
| `/api/status` | 两条上游线路均在线 |

上游协议细节（`call/v2` + SSE + `{"add":…}` 增量 + done/error 载荷 + 续写机制）均与官方 ZeroGPU Space 的 studio 实现逐一核对。

### 续写机制回归实测（2026-12-13，无头浏览器协议级模拟）

经真实浏览器 + 上游协议 mock 验证（每项均为完整闭环）：

| 场景 | 结果 |
|---|---|
| 第 1 轮 done 未闭合 | 自动发起第 2 轮（partial_svg 248 字符传参），2 轮闭合，计数正确 |
| 生成中途点「停止」 | 未闭合暂停 + 「继续接力」按钮亮出，点击后从断点续写至闭合，完成后按钮隐藏 |
| 关闭自动续写停止 | 同上，按钮一键续写成功 |
| 历史根因 | done 载荷触发 finalize 后 SSE 读流结束处会二次 finalize 把 state.done 置回 true，令预定的接力轮被跳过 —— 已用本轮 complete 事件标记修复 |

发布后在 https://unlimited-svg-6ny0.zai.site 复测真实链路：897 字符完整 SVG 生成成功。

## 常见问题

<details>
<summary><b>为什么不用 Cloudflare Worker？</b></summary>

`*.workers.dev` 域名在大陆被 DNS/SNI 阻断，页面打不开。本站是纯 <b>Pages</b> 部署：静态资源与 Functions 都挂在 <code>pages.dev</code>（大陆一般可达）域名下，没有创建任何 Worker 服务。

</details>

<details>
<summary><b>pages.dev 偶尔也慢/抽风怎么办？</b></summary>

1. 刷新重试（CF 边缘节点众多，换个节点往往就通）；
2. 若有自己的域名，可在 Cloudflare Pages 项目设置里绑定自定义域名（Pages → unlimited-svg → Custom domains），大陆访问通常更稳；
3. 网页本身纯静态 + 同域 API，重试成本低。

</details>

<details>
<summary><b>安全说明</b></summary>

- 你的 HF Token 只存放在<b>你自己的浏览器 localStorage</b>，只在请求头里经本站同域 API 转发给上游 Space，服务端不落盘、不打日志。
- 代理不请求、不存储你的图片；图片直接由浏览器发给上游 Space（经服务端转发）。
- 跨站调用（其他网站直接调你的 `/api`）会被 Origin 校验拒绝。

</details>

<details>
<summary><b>已知限制</b></summary>

- 上游是免费公共算力（ZeroGPU），高峰期可能排队或限配额；填写自己的 HF Token 可显著缓解。
- Space 偶尔休眠/重启（几分钟），此时前端会提示，稍等即可；无需你做任何事。
- 极复杂图像可能超出 30000 token 上限，生成的 SVG 会被截断（可下载半成品）。
- 写实照片的还原是「矢量插画级」，不是照片级。

</details>

## 致谢

- [baidu/Unlimited-SVG](https://github.com/baidu/Unlimited-SVG) — 百度 ERNIE 多模态团队开源的模型（MIT）
- [akhaliq/Unlimited-SVG-ZeroGPU](https://huggingface.co/spaces/akhaliq/Unlimited-SVG-ZeroGPU) 与 [baidu/Unlimited-SVG](https://huggingface.co/spaces/baidu/Unlimited-SVG) — 公共 ZeroGPU 推理端点
- 本项目仅为上述模型的网页前端与网络代理，模型所有权归其作者所有。

## 许可

[MIT](LICENSE) © 2026 yylsszx
