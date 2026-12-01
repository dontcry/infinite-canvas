#!/usr/bin/env node
/**
 * Infinite Canvas - Direct MCP Server (fork 改造版，零外部依赖)
 *
 * 与官方 canvas-agent 的区别：
 *  - 官方 MCP 依赖浏览器画布页作为 SSE 执行代理，tools/list 动态拉 /tools，
 *    无浏览器注册时 tools/list=0；arrange_nodes 还被前端 pE(userText) 门控拦截。
 *  - 本直连版：认证后直接调用画布后端 Go API（/api/v1/canvas/projects），
 *    tools/list 硬编码恒非空，arrange_nodes 用与前端一致的 4 列网格算法本地计算后写回，
 *    完全不依赖浏览器、CDP、SSH 隧道、session 注册，也不依赖任何 npm 包（纯 Node 实现 MCP JSON-RPC over stdio）。
 *
 * 配置（环境变量）：
 *  - CANVAS_BASE_URL   画布服务地址，默认 http://192.168.3.88:3010
 *  - CANVAS_USERNAME / CANVAS_PASSWORD  登录账号（优先，自动换 JWT）
 *  - CANVAS_TOKEN      预置 JWT（若提供则优先于账密登录）
 *  - CANVAS_PROJECT_ID 默认项目 ID（可选）
 */

const BASE_URL = (process.env.CANVAS_BASE_URL || "http://192.168.3.88:3010").replace(/\/$/, "");
const PROJECT_ID = process.env.CANVAS_PROJECT_ID || "";

let token = process.env.CANVAS_TOKEN || "";

async function api(path, { method = "GET", body, requireAuth = true } = {}) {
    const headers = { "Content-Type": "application/json" };
    if (requireAuth && token) headers["Authorization"] = "Bearer " + token;
    const res = await fetch(BASE_URL + path, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(30_000),
    });
    const text = await res.text();
    let data;
    try { data = JSON.parse(text); } catch { data = text; }
    if (!res.ok) throw new Error(`HTTP ${res.status}: ${typeof data === "string" ? data.slice(0, 200) : JSON.stringify(data).slice(0, 200)}`);
    return data;
}

async function ensureAuth() {
    if (token) return;
    const { CANVAS_USERNAME: username, CANVAS_PASSWORD: password } = process.env;
    if (!username || !password) throw new Error("请设置 CANVAS_TOKEN 或 CANVAS_USERNAME/CANVAS_PASSWORD");
    const r = await api("/api/auth/login", { method: "POST", body: { username, password }, requireAuth: false });
    if (r.code !== 0 || !r.data?.token) throw new Error("登录失败: " + (r.msg || JSON.stringify(r).slice(0, 200)));
    token = r.data.token;
}

async function listProjects() {
    const r = await api("/api/v1/canvas/projects");
    if (r.code !== 0) throw new Error("读取项目失败: " + (r.msg || ""));
    return Array.isArray(r.data) ? r.data : (r.data?.list || []);
}

async function getProject(projectId) {
    const projects = await listProjects();
    const p = projects.find((x) => x.id === projectId) || (projects.length === 1 ? projects[0] : null);
    if (!p) throw new Error(`项目不存在: ${projectId || "(未指定)"}（可用: ${projects.map((x) => x.id).join(", ")}）`);
    return p;
}

async function saveProject(project) {
    const r = await api("/api/v1/canvas/projects", { method: "POST", body: { data: project } });
    if (r.code !== 0) throw new Error("保存项目失败: " + (r.msg || ""));
    return r.data;
}

// 读取用户全局模型配置（图片渠道 / 模型），作为出图默认值
async function getImageConfig() {
    const r = await api("/api/v1/user-config");
    if (r.code !== 0) throw new Error("读取用户配置失败: " + (r.msg || ""));
    const mc = r.data?.modelConfig || {};
    return {
        channelId: mc.imageChannelId || mc.activeChannelId || "",
        model: mc.imageModel || "",
        size: mc.imageSize || "1024x1024",
        count: Number(mc.canvasImageCount || mc.count || 1) || 1,
    };
}

// 判断是否为 Agnes 系图片/视频模型（AI-Coding 渠道）。前端对 agnes-image 的参考图
// 使用 extra_body.image=[dataUrl...]；对 agnes-video 使用 mode/seconds/aspect_ratio。
function isAgnesModel(m) {
    return /^agnes-(image|video)/i.test(String(m || ""));
}

// 提交画布图片生成任务。关键：本地渠道必须走 X-User-Model-Channel-ID 头，
// 否则 admin 账号会被当成 remote 渠道而报「没有可用模型渠道」。
// 后端 readCanvasTaskAIRequest 是透明代理：request 内任意字段原样透传上游，
// 因此参考图/图生图参数（image / extra_body.image）可直接在此构造，无需改后端。
async function submitImageTask({ prompt, channelId, model, size, count, nodeId, sourceId, clientTaskId, imageUrls, image }) {
    const cfg = await getImageConfig();
    const ch = channelId || cfg.channelId;
    const mdl = model || cfg.model;
    const sz = size || cfg.size;
    const n = count || cfg.count;
    if (!ch) throw new Error("未配置图片渠道（imageChannelId）");
    if (!mdl) throw new Error("未配置图片模型（imageModel）");
    if (!prompt) throw new Error("缺少 prompt");
    const cid = clientTaskId || ("mcp-" + Date.now() + "-" + Math.random().toString(36).slice(2, 8));
    const refs = (Array.isArray(imageUrls) && imageUrls.length) ? imageUrls : (image ? [image] : []);
    let aiRequest = { model: mdl, prompt, size: sz, n };
    if (refs.length) {
        if (isAgnesModel(mdl)) {
            // AI-Coding(agnes-image) 上游实测只认顶层 image=<dataUrl>；extra_body.image 会被忽略走 t2i。
            // 顶层 image 与 extra_body.image 同时给出，兼顾画布前端语义与其他 agnes 上游。
            aiRequest = {
                model: mdl,
                prompt,
                image: refs[0],
                ...(refs.length > 1 ? { image_urls: refs } : {}),
                extra_body: { image: refs },
            };
        } else {
            // 通用 OpenAI 兼容图生图：顶层 image=<dataUrl>（已实测上游支持）
            aiRequest = { model: mdl, prompt, image: refs[0], ...(refs.length > 1 ? { image_urls: refs } : {}) };
        }
    }
    const body = {
        endpoint: "/images/generations",
        source: "canvas",
        nodeId: nodeId || "",
        sourceId: sourceId || PROJECT_ID || "",
        clientTaskId: cid,
        prompt,
        request: aiRequest,
    };
    const headers = { "X-User-Model-Channel-ID": ch };
    const res = await fetch(BASE_URL + "/api/v1/canvas/image-tasks", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: "Bearer " + token, ...headers },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(30_000),
    });
    const text = await res.text();
    let data;
    try { data = JSON.parse(text); } catch { data = text; }
    if (!res.ok || data?.code !== 0) {
        throw new Error("提交出图失败: " + (typeof data === "string" ? data.slice(0, 300) : (data?.msg || JSON.stringify(data).slice(0, 300))));
    }
    return { taskId: data.data?.id || data.data?.task_id || cid, ...data.data };
}

async function getImageTask(taskId) {
    if (!taskId) throw new Error("缺少 taskId");
    const r = await api("/api/v1/canvas/image-tasks/" + encodeURIComponent(taskId));
    if (r.code !== 0) throw new Error("查询任务失败: " + (r.msg || ""));
    const d = r.data || {};
    return {
        taskId: d.id || taskId,
        status: d.status || null,
        progress: d.progress ?? null,
        url: d.url || d.image_url || null,
        prompt: d.prompt || null,
        model: d.model || null,
        error: d.error || d.errorDetails || d.error_message || null,
        raw: d,
    };
}

// 读取账号视频配置，作为视频工具默认值
async function getVideoConfig() {
    const r = await api("/api/v1/user-config");
    if (r.code !== 0) throw new Error("读取用户配置失败: " + (r.msg || ""));
    const mc = r.data?.modelConfig || {};
    const size = String(mc.videoSize || "");
    return {
        channelId: mc.videoChannelId || mc.activeChannelId || "",
        model: mc.videoModel || "",
        seconds: Number(mc.videoSeconds || 5) || 5,
        aspectRatio: size === "720x1280" ? "9:16" : size === "1080x1920" ? "9:16" : "16:9",
        size,
    };
}

// 递归提取视频 URL（兼容 video_url / url / data[].url / metadata.url / video_result[].url）
function findVideoURL(value, depth = 0) {
    if (depth > 8 || value == null) return null;
    if (typeof value === "string") {
        const s = value.trim();
        return /^https?:\/\//i.test(s) || s.startsWith("data:video/") ? s : null;
    }
    if (Array.isArray(value)) {
        for (const item of value) { const u = findVideoURL(item, depth + 1); if (u) return u; }
        return null;
    }
    if (typeof value === "object") {
        for (const key of ["video_url", "url", "video", "data", "metadata", "video_result", "result", "output"]) {
            const u = findVideoURL(value[key], depth + 1); if (u) return u;
        }
    }
    return null;
}

// 通过画布后端代理 POST /api/v1/videos 提交视频任务（统一走画布，与前端 accountProxy 模式一致）
async function submitVideoTask({ prompt, channelId, model, seconds, aspectRatio, imageUrls, firstFrame, lastFrame, mode, extraBody, clientTaskId, sourceId }) {
    const cfg = await getVideoConfig();
    const ch = channelId || cfg.channelId;
    const mdl = model || cfg.model;
    if (!ch) throw new Error("未配置视频渠道（videoChannelId）");
    if (!mdl) throw new Error("未配置视频模型（videoModel）");
    if (!prompt) throw new Error("缺少 prompt");
    const cid = clientTaskId || ("client_video_task_" + Date.now() + "-" + Math.random().toString(36).slice(2, 8));
    const refs = (Array.isArray(imageUrls) ? imageUrls : []).filter(Boolean);
    const hasFrames = Boolean(firstFrame || lastFrame);
    // qnaigc/七牛 Kling 上游 mode 只接受 std/pro/4k；画布通用语义 text/reference/keyframe 会被 oneof 校验拒绝。
    // 与前端 normalizeKlingV3Mode 对齐：仅保留 4k/pro，其余一律 std。
    const isKling = /kling/i.test(mdl);
    let resolvedMode = mode || (hasFrames ? "keyframe" : refs.length ? "reference" : "text");
    if (isKling) {
        const m = String(resolvedMode).toLowerCase();
        resolvedMode = m === "4k" || m === "pro" ? m : "std";
    }
    const body = {
        model: mdl,
        prompt,
        mode: resolvedMode,
        seconds: String(Math.min(12, Math.max(4, Math.floor(Number(seconds) || cfg.seconds)))),
        aspect_ratio: aspectRatio || cfg.aspectRatio,
        ...(refs.length ? { images: refs } : {}),
        ...(firstFrame ? { first_frame: firstFrame } : {}),
        ...(lastFrame ? { last_frame: lastFrame } : {}),
        ...(extraBody && typeof extraBody === "object" ? extraBody : {}),
    };
    const res = await fetch(BASE_URL + "/api/v1/videos", {
        method: "POST",
        headers: {
            "Content-Type": "application/json",
            Authorization: "Bearer " + token,
            "X-User-Model-Channel-ID": ch,
            "X-Client-Video-Task-ID": cid,
            "X-Video-Task-Source": "canvas",
            "X-Video-Task-Source-ID": sourceId || PROJECT_ID || "",
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(60_000),
    });
    const text = await res.text();
    let data;
    try { data = JSON.parse(text); } catch { data = text; }
    if (!res.ok || data?.code !== 0) {
        throw new Error("提交视频失败: " + (typeof data === "string" ? data.slice(0, 300) : (data?.msg || JSON.stringify(data).slice(0, 300))));
    }
    const d = data.data || {};
    return { taskId: d.id || d.task_id || cid, requestBody: body, ...d };
}

async function getVideoTask(taskId) {
    if (!taskId) throw new Error("缺少 taskId");
    const r = await api("/api/v1/videos/" + encodeURIComponent(taskId));
    if (r.code !== 0) throw new Error("查询视频任务失败: " + (r.msg || ""));
    const d = r.data || {};
    return {
        taskId: d.id || taskId,
        status: d.status || null,
        progress: d.progress ?? null,
        url: findVideoURL(d),
        model: d.model || null,
        error: d.error || d.errorDetails || null,
        raw: d,
    };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// 与前端 canvas-client-page.tsx 一致的 4 列网格算法
function arrangePositions(nodes, nodeIds) {
    const byId = new Map(nodes.map((n) => [n.id, n]));
    const requested = (nodeIds || []).filter((id) => byId.has(id));
    const targets = requested.length
        ? requested.map((id) => byId.get(id))
        : nodes.filter((n) => !n.metadata?.groupId && !n.metadata?.batchRootId);
    if (!targets.length) return { positions: new Map(), arrangedIds: [] };

    const startX = Math.min(...targets.map((n) => n.position?.x ?? 0));
    const startY = Math.min(...targets.map((n) => n.position?.y ?? 0));
    const positions = new Map();
    let x = startX, y = startY, rowHeight = 0;
    targets.forEach((node, index) => {
        if (index > 0 && index % 4 === 0) {
            x = startX;
            y += rowHeight + 72;
            rowHeight = 0;
        }
        positions.set(node.id, { x, y });
        x += (node.width || 0) + 72;
        rowHeight = Math.max(rowHeight, node.height || 0);
    });
    targets.filter((n) => n.type === "group").forEach((group) => {
        const gp = positions.get(group.id);
        if (!gp) return;
        const offsetX = gp.x - (group.position?.x ?? 0);
        const offsetY = gp.y - (group.position?.y ?? 0);
        nodes.filter((n) => n.metadata?.groupId === group.id && !positions.has(n.id))
            .forEach((n) => positions.set(n.id, {
                x: (n.position?.x ?? 0) + offsetX,
                y: (n.position?.y ?? 0) + offsetY,
            }));
    });
    return { positions, arrangedIds: targets.map((n) => n.id) };
}

const TOOLS = [
    {
        name: "list_projects",
        description: "列出当前账号下所有无限画布项目（id、标题、节点数）。",
        inputSchema: { type: "object", properties: {} },
    },
    {
        name: "get_project",
        description: "读取画布项目完整对象（含全部节点、连线、配置）。不传 projectId 且账号下只有一个项目时返回它。",
        inputSchema: { type: "object", properties: { projectId: { type: "string", description: "画布项目 ID，可选" } } },
    },
    {
        name: "list_nodes",
        description: "列出画布中的全部节点摘要（id、类型、标题、坐标、状态）。",
        inputSchema: { type: "object", properties: { projectId: { type: "string", description: "画布项目 ID，可选" } } },
    },
    {
        name: "arrange_nodes",
        description: "自动排列画布节点（与画布原生一致的 4 列网格算法，间距 72px，group 成员随组偏移）。传 nodeIds 整理指定节点；不传则整理全部顶层节点。直连后端 API，无需浏览器、不受前端 pE 门控拦截。",
        inputSchema: {
            type: "object",
            properties: {
                projectId: { type: "string", description: "画布项目 ID，可选" },
                nodeIds: { type: "array", items: { type: "string" }, description: "要排列的节点 ID；不传则排列全部顶层节点" },
                dryRun: { type: "boolean", description: "为 true 时只预览新坐标不写回，默认 false" },
            },
        },
    },
    {
        name: "set_nodes_position",
        description: "按给定坐标直接设置指定节点位置（自定义布局）。positions 为 [{id, x, y}]。",
        inputSchema: {
            type: "object",
            properties: {
                projectId: { type: "string", description: "画布项目 ID，可选" },
                positions: {
                    type: "array",
                    description: "节点坐标数组",
                    items: {
                        type: "object",
                        properties: { id: { type: "string" }, x: { type: "number" }, y: { type: "number" } },
                        required: ["id", "x", "y"],
                    },
                },
            },
            required: ["positions"],
        },
    },
    {
        name: "get_image_config",
        description: "读取当前画布账号的图片出图配置（图片渠道 ID、模型、尺寸、数量）。用于出图前确认渠道与模型。",
        inputSchema: { type: "object", properties: {} },
    },
    {
        name: "generate_image",
        description: "通过无限画布后端提交图片生成任务（走当前账号渠道与计费，统一走画布）。不指定 channel/model/size 时使用用户全局配置默认值。返回 taskId，随后用 get_image_task 查询。这是真正提交生成（会产生计费），不是创建 idle 节点。",
        inputSchema: {
            type: "object",
            properties: {
                prompt: { type: "string", description: "出图提示词（必填）" },
                channelId: { type: "string", description: "图片渠道 ID，可选；默认取用户配置的 imageChannelId" },
                model: { type: "string", description: "图片模型名，可选；默认取用户配置的 imageModel（如 Tongyi-MAI/Z-Image-Turbo、glm-image）" },
                size: { type: "string", description: "图片尺寸，可选；默认取用户配置，如 1024x1024" },
                count: { type: "number", description: "生成数量 1-4，可选；默认取用户配置" },
                nodeId: { type: "string", description: "关联画布节点 ID，可选" },
                sourceId: { type: "string", description: "来源项目 ID，可选；默认取 CANVAS_PROJECT_ID" },
                imageUrls: { type: "array", items: { type: "string" }, description: "参考图 data URL 数组（图生图）。Agnes 模型走 extra_body.image；其他模型走顶层 image/image_urls。与 image 二选一。" },
                image: { type: "string", description: "单张参考图 data URL（图生图，顶层 image 字段）。与 imageUrls 二选一。" },
            },
            required: ["prompt"],
        },
    },
    {
        name: "get_image_task",
        description: "查询图片生成任务状态与结果图片 URL。status 为 completed 时 url 字段为出图地址。",
        inputSchema: {
            type: "object",
            properties: { taskId: { type: "string", description: "generate_image 返回的 taskId" } },
            required: ["taskId"],
        },
    },
    {
        name: "generate_image_wait",
        description: "提交图片生成并轮询直到完成（一步到位）。返回最终 status、图片 URL、模型与提示词。默认最多等待 180 秒。会产生计费。",
        inputSchema: {
            type: "object",
            properties: {
                prompt: { type: "string", description: "出图提示词（必填）" },
                channelId: { type: "string", description: "图片渠道 ID，可选" },
                model: { type: "string", description: "图片模型名，可选" },
                size: { type: "string", description: "图片尺寸，可选" },
                count: { type: "number", description: "生成数量 1-4，可选" },
                timeoutSeconds: { type: "number", description: "最长等待秒数，默认 180" },
                pollIntervalMs: { type: "number", description: "轮询间隔毫秒，默认 3000" },
                imageUrls: { type: "array", items: { type: "string" }, description: "参考图 data URL 数组（图生图），同 generate_image" },
                image: { type: "string", description: "单张参考图 data URL（图生图），同 generate_image" },
            },
            required: ["prompt"],
        },
    },
    {
        name: "get_video_config",
        description: "读取当前画布账号的视频生成配置（视频渠道 ID、模型、时长、画幅）。用于视频生成前确认。",
        inputSchema: { type: "object", properties: {} },
    },
    {
        name: "generate_video",
        description: "通过无限画布后端代理 POST /api/v1/videos 提交视频生成任务（统一走画布渠道与计费，与前端工作台 accountProxy 模式一致）。支持文生视频、图生视频/参考图、首尾帧。返回 taskId，随后用 get_video_task 查询。会产生计费。",
        inputSchema: {
            type: "object",
            properties: {
                prompt: { type: "string", description: "视频提示词（必填）" },
                channelId: { type: "string", description: "视频渠道 ID，可选；默认取用户配置 videoChannelId" },
                model: { type: "string", description: "视频模型名，可选；默认取用户配置 videoModel（如 cogvideox-flash、agnes-video-2.5-flash）" },
                seconds: { type: "number", description: "时长秒数 4-12，可选；默认取用户配置" },
                aspectRatio: { type: "string", description: "画幅，如 16:9 / 9:16，可选；默认取用户配置" },
                mode: { type: "string", description: "模式 text/reference/keyframe，可选；默认按参考图/首尾帧自动推断" },
                imageUrls: { type: "array", items: { type: "string" }, description: "参考图 data URL 数组（图生视频），可选" },
                firstFrame: { type: "string", description: "首尾帧之首帧 data URL，可选" },
                lastFrame: { type: "string", description: "首尾帧之尾帧 data URL，可选" },
                extraBody: { type: "object", description: "额外透传给上游的字段（如 size、seconds 特殊枚举），可选" },
                sourceId: { type: "string", description: "来源项目 ID，可选" },
            },
            required: ["prompt"],
        },
    },
    {
        name: "get_video_task",
        description: "查询视频生成任务状态与结果视频 URL。status 为 completed/succeeded 时 url 字段为视频地址（兼容 video_url/data[].url/metadata.url/video_result[].url）。",
        inputSchema: {
            type: "object",
            properties: { taskId: { type: "string", description: "generate_video 返回的 taskId" } },
            required: ["taskId"],
        },
    },
    {
        name: "generate_video_wait",
        description: "提交视频生成并轮询直到完成（一步到位）。视频耗时较长，默认最多等待 600 秒。返回最终 status、视频 URL、模型与提示词。会产生计费。",
        inputSchema: {
            type: "object",
            properties: {
                prompt: { type: "string", description: "视频提示词（必填）" },
                channelId: { type: "string", description: "视频渠道 ID，可选" },
                model: { type: "string", description: "视频模型名，可选" },
                seconds: { type: "number", description: "时长秒数 4-12，可选" },
                aspectRatio: { type: "string", description: "画幅，可选" },
                mode: { type: "string", description: "模式，可选" },
                imageUrls: { type: "array", items: { type: "string" }, description: "参考图 data URL 数组，可选" },
                firstFrame: { type: "string", description: "首帧 data URL，可选" },
                lastFrame: { type: "string", description: "尾帧 data URL，可选" },
                extraBody: { type: "object", description: "额外透传字段，可选" },
                timeoutSeconds: { type: "number", description: "最长等待秒数，默认 600" },
                pollIntervalMs: { type: "number", description: "轮询间隔毫秒，默认 5000" },
            },
            required: ["prompt"],
        },
    },
];

function textResult(obj) {
    return { content: [{ type: "text", text: JSON.stringify(obj, null, 2) }], isError: obj?.ok === false };
}

async function handleCall(name, args) {
    await ensureAuth();
    const pid = args.projectId || PROJECT_ID;

    if (name === "list_projects") {
        const projects = await listProjects();
        return textResult({ ok: true, projects: projects.map((p) => ({ id: p.id, title: p.title, nodeCount: (p.nodes || []).length })) });
    }
    if (name === "get_project") {
        return textResult({ ok: true, project: await getProject(pid) });
    }
    if (name === "list_nodes") {
        const p = await getProject(pid);
        return textResult({
            ok: true, projectId: p.id, title: p.title,
            nodes: (p.nodes || []).map((n) => ({
                id: n.id, type: n.type, title: n.title, position: n.position,
                width: n.width, height: n.height, status: n.metadata?.status || null,
            })),
        });
    }
    if (name === "arrange_nodes") {
        const p = await getProject(pid);
        const before = (p.nodes || []).map((n) => ({ id: n.id, position: n.position }));
        const { positions, arrangedIds } = arrangePositions(p.nodes || [], args.nodeIds);
        const after = arrangedIds.map((id) => ({ id, position: positions.get(id) }));
        if (args.dryRun === true) return textResult({ ok: true, dryRun: true, projectId: p.id, arrangedCount: arrangedIds.length, before, after });
        const nextNodes = (p.nodes || []).map((n) => positions.has(n.id) ? { ...n, position: positions.get(n.id) } : n);
        const saved = await saveProject({ ...p, nodes: nextNodes });
        return textResult({ ok: true, projectId: p.id, arrangedCount: arrangedIds.length, arrangedNodeIds: arrangedIds, updatedAt: saved?.updatedAt || null, before, after });
    }
    if (name === "set_nodes_position") {
        const p = await getProject(pid);
        const map = new Map((args.positions || []).map((x) => [x.id, { x: x.x, y: x.y }]));
        const missing = [...map.keys()].filter((id) => !(p.nodes || []).some((n) => n.id === id));
        if (missing.length) return textResult({ ok: false, error: "节点不存在: " + missing.join(", ") });
        const nextNodes = (p.nodes || []).map((n) => map.has(n.id) ? { ...n, position: map.get(n.id) } : n);
        const saved = await saveProject({ ...p, nodes: nextNodes });
        return textResult({ ok: true, projectId: p.id, updatedCount: map.size, updatedAt: saved?.updatedAt || null });
    }
    if (name === "get_image_config") {
        return textResult({ ok: true, config: await getImageConfig() });
    }
    if (name === "generate_image") {
        const t = await submitImageTask({
            prompt: args.prompt, channelId: args.channelId, model: args.model, size: args.size,
            count: args.count, nodeId: args.nodeId, sourceId: args.sourceId || pid,
            imageUrls: args.imageUrls, image: args.image,
        });
        return textResult({ ok: true, submitted: true, taskId: t.taskId, task: t });
    }
    if (name === "get_image_task") {
        return textResult({ ok: true, ...(await getImageTask(args.taskId)) });
    }
    if (name === "generate_image_wait") {
        const t = await submitImageTask({
            prompt: args.prompt, channelId: args.channelId, model: args.model, size: args.size, count: args.count,
            imageUrls: args.imageUrls, image: args.image,
        });
        const timeoutMs = (args.timeoutSeconds || 180) * 1000;
        const interval = args.pollIntervalMs || 3000;
        const deadline = Date.now() + timeoutMs;
        let last = null;
        while (Date.now() < deadline) {
            await sleep(interval);
            last = await getImageTask(t.taskId);
            if (["completed", "succeeded", "success", "failed", "error"].includes(String(last.status || "").toLowerCase())) break;
        }
        const ok = ["completed", "succeeded", "success"].includes(String(last?.status || "").toLowerCase());
        return textResult({
            ok, taskId: t.taskId, status: last?.status || "timeout", progress: last?.progress ?? null,
            url: last?.url || null, prompt: args.prompt, model: args.model || (await getImageConfig()).model,
            error: last?.error || null,
        });
    }
    if (name === "get_video_config") {
        return textResult({ ok: true, config: await getVideoConfig() });
    }
    if (name === "generate_video") {
        const t = await submitVideoTask({
            prompt: args.prompt, channelId: args.channelId, model: args.model, seconds: args.seconds,
            aspectRatio: args.aspectRatio, mode: args.mode, imageUrls: args.imageUrls, firstFrame: args.firstFrame,
            lastFrame: args.lastFrame, extraBody: args.extraBody, sourceId: args.sourceId || pid,
        });
        return textResult({ ok: true, submitted: true, taskId: t.taskId, requestBody: t.requestBody, task: t });
    }
    if (name === "get_video_task") {
        return textResult({ ok: true, ...(await getVideoTask(args.taskId)) });
    }
    if (name === "generate_video_wait") {
        const t = await submitVideoTask({
            prompt: args.prompt, channelId: args.channelId, model: args.model, seconds: args.seconds,
            aspectRatio: args.aspectRatio, mode: args.mode, imageUrls: args.imageUrls, firstFrame: args.firstFrame,
            lastFrame: args.lastFrame, extraBody: args.extraBody,
        });
        const timeoutMs = (args.timeoutSeconds || 600) * 1000;
        const interval = args.pollIntervalMs || 5000;
        const deadline = Date.now() + timeoutMs;
        let last = null;
        while (Date.now() < deadline) {
            await sleep(interval);
            last = await getVideoTask(t.taskId);
            if (["completed", "succeeded", "success", "failed", "error"].includes(String(last.status || "").toLowerCase())) break;
        }
        const ok = ["completed", "succeeded", "success"].includes(String(last?.status || "").toLowerCase());
        return textResult({
            ok, taskId: t.taskId, status: last?.status || "timeout", progress: last?.progress ?? null,
            url: last?.url || null, prompt: args.prompt, model: args.model || (await getVideoConfig()).model,
            error: last?.error || null,
        });
    }
    return textResult({ ok: false, error: "未知工具: " + name });
}

// ---------- 极简 MCP JSON-RPC over stdio（零依赖） ----------
let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", async (chunk) => {
    buffer += chunk;
    let idx;
    while ((idx = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, idx).trim();
        buffer = buffer.slice(idx + 1);
        if (!line) continue;
        let msg;
        try { msg = JSON.parse(line); } catch { continue; }
        if (!msg.id && !msg.method) continue;
        // 通知类消息无 id，不回复
        if (msg.id === undefined) continue;
        let result;
        try {
            if (msg.method === "initialize") {
                result = {
                    protocolVersion: msg.params?.protocolVersion || "2024-11-05",
                    capabilities: { tools: { listChanged: false } },
                    serverInfo: { name: "infinite-canvas-direct", version: "1.0.0" },
                };
            } else if (msg.method === "tools/list") {
                result = { tools: TOOLS };
            } else if (msg.method === "tools/call") {
                result = await handleCall(msg.params?.name, msg.params?.arguments || {});
            } else if (msg.method === "ping") {
                result = {};
            } else {
                result = { error: { code: -32601, message: "Method not found: " + msg.method } };
            }
        } catch (error) {
            result = { content: [{ type: "text", text: JSON.stringify({ ok: false, error: error instanceof Error ? error.message : String(error) }) }], isError: true };
        }
        process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }) + "\n");
    }
});
