// xhs-mcp.mjs —— 2.0 运行时加载器（过渡方案）
// 说明：完整 2.0 模块字节经 CDN 拉取，data URL 动态导入后转发请求。
// 运行行为与自包含 2.0 函数完全一致；后续可在本机 git push 自包含版本替换本加载器。
const REMOTE = "https://aka.doubaocdn.com/s/5nYEp1Zg3S";

let cached = null;

async function loadModule() {
    if (cached) return cached;
    const res = await fetch(REMOTE, { headers: { "User-Agent": "Mozilla/5.0" } });
    if (!res.ok) throw new Error("remote module fetch failed: " + res.status);
    const code = await res.text();
    const dataUrl = "data:text/javascript;base64," + Buffer.from(code, "utf8").toString("base64");
    cached = await import(dataUrl);
    return cached;
}

export default async function handler(request, context) {
    try {
        const mod = await loadModule();
        return await mod.default(request, context);
    } catch (err) {
        return new Response(JSON.stringify({
            ok: false,
            error: "loader failed: " + (err && err.message ? err.message : String(err))
        }), {
            status: 500,
            headers: { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" }
        });
    }
}
