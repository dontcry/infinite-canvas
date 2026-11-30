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
