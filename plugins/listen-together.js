// 一起听 · 聊天插件（apiVersion 1）
// 复用宿主音乐播放器（music-control-bridge）与网易云 API 配置，不改宿主代码。
// 安装：聊天设置 → 扩展插件 → 导入插件 → 选本文件。入口：聊天输入栏「+」面板 → 一起听。
export default {
  manifest: {
    id: "listen-together",
    name: "一起听",
    apiVersion: 1,
    version: "1.1.0",
    author: "小坊",
    description: "和角色一起听歌：黑胶唱片、心跳波形、聊天选歌、氛围动效",
    permissions: ["chat.read", "ai", "ui", "storage", "network"],
    settings: [
      { key: "ecgColor", label: "心电颜色", type: "select", default: "silver",
        options: [
          { value: "silver", label: "银白" }, { value: "ice", label: "冰蓝" },
          { value: "violet", label: "雾紫" }, { value: "sage", label: "灰绿" },
          { value: "sand", label: "淡黄" }, { value: "custom", label: "自定义" },
        ] },
      { key: "ecgCustom", label: "自定义颜色", type: "text", default: "#e58aa6", description: "心电颜色选「自定义」时生效，填 CSS 颜色" },
      { key: "distanceKm", label: "与 TA 的距离", type: "number", default: 13.14 },
      { key: "ambient", label: "环境动效", type: "boolean", default: true, description: "雪、冰晶、星点与微尘" },
      { key: "saveMode", label: "省电模式", type: "boolean", default: false, description: "停止高耗能装饰动效，保留心电和唱片" },
    ],
  },

  setup(ctx) {
    const STORAGE_KEY = "state";
    const ECG_COLORS = { silver: "#d8d8dc", ice: "#9ec5d8", violet: "#b3a6cf", sage: "#a9bda8", sand: "#d8c9a2" };
    const FALLBACK_AVATAR = "/images/default-moment-avatar.png";

    function loadState() {
      const s = ctx.system.storage.get(STORAGE_KEY) || {};
      return {
        favorites: Array.isArray(s.favorites) ? s.favorites : [],
        history: Array.isArray(s.history) ? s.history : [],
        totalListenMs: Number(s.totalListenMs) || 0,
      };
    }
    function saveState(patch) { ctx.system.storage.set(STORAGE_KEY, { ...loadState(), ...patch }); }

    const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
    const fmtTime = (sec) => { sec = Math.max(0, Math.floor(sec || 0)); const m = Math.floor(sec / 60), s = sec % 60; return `${m}:${String(s).padStart(2, "0")}`; };
    const fmtMinutes = (ms) => { const m = Math.floor(ms / 60000); return m < 1 ? "不到 1 分钟" : `${m} 分钟`; };
    const setting = (key, fallback) => { const v = ctx.system.settings.get(key); return v === undefined || v === null || v === "" ? fallback : v; };
    const ecgColor = () => { const v = setting("ecgColor", "silver"); if (v === "custom") return String(setting("ecgCustom", "#e58aa6")).trim() || "#e58aa6"; return ECG_COLORS[v] || ECG_COLORS.silver; };

    // ───────────────────────── 宿主音乐桥接 ─────────────────────────
    // 宿主 MusicProvider 通过 React Context 下发 value（playTrack/pause/resume/next/prev/currentTime…）。
    // 沿 fiber 树找到形状匹配的 Context Provider / hooks 值。
    function isBridgeLike(v) { return !!v && typeof v === "object" && typeof v.playTrack === "function" && typeof v.pause === "function" && typeof v.resume === "function"; }
    function getFiberRoot() {
      const rootEl = document.getElementById("__next") || document.body.firstElementChild;
      if (!rootEl) return null;
      const key = Object.keys(rootEl).find((k) => k.startsWith("__reactContainer$") || k.startsWith("__reactFiber$"));
      return key ? rootEl[key] : null;
    }
    function readBridgeFromProvider() {
      try {
        let fiber = getFiberRoot();
        if (!fiber) return null;
        const stack = []; const seen = new Set(); let steps = 0;
        while (fiber && steps < 6000) {
          steps++; stack.push(fiber); fiber = fiber.child;
          while (!fiber && stack.length) fiber = stack.pop().sibling;
          if (!fiber || seen.has(fiber)) break;
          seen.add(fiber);
          const t = fiber.type, props = fiber.memoizedProps, value = props && props.value;
          if (t && (t._context || (typeof t === "object" && t.Provider)) && isBridgeLike(value)) return value;
          let st = fiber.memoizedState;
          for (let j = 0; j < 30 && st && typeof st === "object"; j++) { if (isBridgeLike(st.memoizedState)) return st.memoizedState; st = st.next; }
        }
      } catch { /* ignore */ }
      return null;
    }
    function resolveBridge() {
      if (window.__aiPhoneMusicBridge) return window.__aiPhoneMusicBridge;
      const b = readBridgeFromProvider();
      if (b) window.__aiPhoneMusicBridge = b;
      return b;
    }
    let bridgeTimer = null;
    function ensureBridge() {
      if (window.__aiPhoneMusicBridge) return window.__aiPhoneMusicBridge;
      const b = resolveBridge();
      if (b) return b;
      if (!bridgeTimer) bridgeTimer = ctx.system.timers.setInterval(() => { if (resolveBridge()) { bridgeTimer(); bridgeTimer = null; } }, 1500);
      return null;
    }

    // ───────────────────────── 网易云 API（复用音乐 APP 的配置） ─────────────────────────
    let cachedApiBase = null;
    async function getNeteaseBase() {
      if (cachedApiBase) return cachedApiBase;
      try {
        const raw = localStorage.getItem("ai_phone_music_api_v1");
        if (raw) { const cfg = JSON.parse(raw); if (cfg.baseUrl) { cachedApiBase = cfg.baseUrl.replace(/\/+$/, ""); return cachedApiBase; } }
      } catch { /* ignore */ }
      try {
        const db = await new Promise((resolve, reject) => { const req = indexedDB.open("AiPhoneKvDB"); req.onsuccess = () => resolve(req.result); req.onerror = () => reject(req.error); });
        const tx = db.transaction("entries", "readonly");
        const row = await new Promise((resolve, reject) => { const r = tx.objectStore("entries").get("ai_phone_music_api_v1"); r.onsuccess = () => resolve(r.result); r.onerror = () => reject(r.error); });
        db.close();
        if (row && row.value) { const cfg = JSON.parse(row.value); if (cfg.baseUrl) { cachedApiBase = cfg.baseUrl.replace(/\/+$/, ""); return cachedApiBase; } }
      } catch { /* ignore */ }
      return null;
    }
    async function neteaseSearch(query, limit = 20) {
      const base = await getNeteaseBase();
      if (!base) return { ok: false, error: "未配置网易云 API，请先到音乐 APP 设置里填写", songs: [] };
      try {
        const resp = await ctx.system.fetch(`${base}/cloudsearch?keywords=${encodeURIComponent(query)}&limit=${limit}`, { signal: AbortSignal.timeout(12000) });
        const data = await resp.json();
        const songs = (data?.result?.songs || []).map((s) => ({ id: s.id, name: s.name || "", artists: (s.ar || []).map((a) => a.name).join("/"), album: s.al?.name || "", duration: s.dt || 0, coverUrl: (s.al?.picUrl || "").replace(/^http:\/\//, "https://") }));
        return { ok: true, songs };
      } catch (e) { return { ok: false, error: e?.message || "搜索失败", songs: [] }; }
    }

    // ───────────────────────── 角色 & 会话 ─────────────────────────
    function currentCharacter(sessionId) {
      try {
        const session = sessionId ? ctx.data.sessions.get(sessionId) : null;
        let charId = session?.contactId;
        if (session?.isGroup) return null;
        if (!charId) {
          const sessions = ctx.data.sessions.list();
          const latest = [...sessions].sort((a, b) => (b.updatedAt || "").localeCompare(a.updatedAt || "")).find((s) => !s.isGroup);
          charId = latest?.contactId;
        }
        if (!charId) return null;
        const contact = ctx.data.contacts.list().find((c) => c.id === charId);
        const char = ctx.data.characters.get(contact?.characterId || charId);
        if (char) return { id: char.id, name: char.name, avatar: char.avatar };
        if (contact) return { id: contact.id, name: contact.nickname || "TA", avatar: null };
        return null;
      } catch { return null; }
    }

    // ───────────────────────── 样式 ─────────────────────────
    ctx.ui.injectCSS(`
@keyframes lt-spin{to{transform:rotate(360deg)}}
@keyframes lt-snow{to{transform:translateY(110vh)}}
@keyframes lt-twinkle{0%,100%{opacity:.15}50%{opacity:.9}}
@keyframes lt-dash{to{stroke-dashoffset:-400}}
@keyframes lt-fadein{from{opacity:0;transform:translateY(8px)}to{opacity:1;transform:none}}
.lt-root{position:fixed;inset:0;z-index:2147483000;background:#141218;color:#f3f1f6;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,"PingFang SC","Noto Sans SC",sans-serif;display:flex;flex-direction:column;overflow:hidden;-webkit-tap-highlight-color:transparent}
.lt-bg{position:absolute;inset:0;background:radial-gradient(120% 80% at 50% 0%,rgba(180,120,150,.35) 0%,transparent 60%),radial-gradient(90% 70% at 50% 110%,rgba(80,60,110,.35) 0%,transparent 60%),#141218}
.lt-bg::after{content:"";position:absolute;inset:0;backdrop-filter:blur(2px)}
.lt-fx{position:absolute;inset:0;pointer-events:none;overflow:hidden}
.lt-fx.snow i,.lt-fx.stars i,.lt-fx.dust i{position:absolute;display:block;border-radius:50%;background:#fff}
.lt-fx.snow i{opacity:.6;animation:lt-snow linear infinite}
.lt-fx.stars i{width:2px;height:2px;animation:lt-twinkle ease-in-out infinite}
.lt-fx.dust i{width:1.5px;height:1.5px;opacity:.35;animation:lt-twinkle ease-in-out infinite}
.lt-top{position:relative;display:flex;justify-content:space-between;align-items:center;padding:calc(env(safe-area-inset-top,44px) + 10px) 18px 0}
.lt-iconbtn{width:40px;height:40px;border-radius:50%;border:none;background:rgba(255,255,255,.08);color:#fff;display:flex;align-items:center;justify-content:center;cursor:pointer;font-size:20px}
.lt-iconbtn:active{transform:scale(.94)}
.lt-pair{position:relative;display:flex;flex-direction:column;align-items:center;gap:10px;margin-top:10px}
.lt-avatars{display:flex}
.lt-avatar{width:58px;height:58px;border-radius:50%;border:2px solid rgba(255,255,255,.85);overflow:hidden;background:#2a2530}
.lt-avatar img{width:100%;height:100%;object-fit:cover}
.lt-avatar.me{margin-left:-14px;transform:translateY(8px)}
.lt-pair-name{font-size:16px;font-weight:600;letter-spacing:.5px}
.lt-pair-meta{font-size:12px;opacity:.65}
.lt-ecg{width:100%;max-width:360px;height:36px;margin-top:4px}
.lt-ecg path{stroke:var(--lt-ecg,#d8d8dc);stroke-width:1.6;fill:none;stroke-dasharray:400;animation:lt-dash 6s linear infinite;filter:drop-shadow(0 0 6px var(--lt-ecg,#d8d8dc))}
.lt-ecg circle{fill:var(--lt-ecg,#d8d8dc);opacity:.8;animation:lt-twinkle 1.6s ease-in-out infinite}
.lt-stage{position:relative;flex:1;display:flex;align-items:center;justify-content:center;min-height:0;padding:10px 0}
.lt-turntable{position:relative;width:min(76vw,330px);aspect-ratio:1}
.lt-disc{position:absolute;inset:0;border-radius:50%;background:repeating-radial-gradient(circle at 50% 50%,#0c0b10 0px,#0c0b10 1.5px,#17151c 2px,#17151c 3.5px);box-shadow:0 30px 60px rgba(0,0,0,.55),inset 0 0 0 1px rgba(255,255,255,.05)}
.lt-disc-spin{position:absolute;inset:0;border-radius:50%;overflow:hidden}
.lt-disc.playing .lt-disc-spin{animation:lt-spin 18s linear infinite}
.lt-label{position:absolute;inset:24%;border-radius:50%;overflow:hidden;box-shadow:inset 0 0 0 6px rgba(0,0,0,.35);background:#2a2530}
.lt-label img{width:100%;height:100%;object-fit:cover;transform:rotate(180deg)}
.lt-label-none{position:absolute;inset:24%;border-radius:50%;display:flex;align-items:center;justify-content:center;font-size:12px;letter-spacing:4px;color:rgba(255,255,255,.45);background:radial-gradient(circle at 50% 40%,#3a3342,#1a1720);text-align:center}
.lt-spindle{position:absolute;left:50%;top:50%;width:10px;height:10px;margin:-5px 0 0 -5px;border-radius:50%;background:#d9d7de;box-shadow:0 0 0 2px #0c0b10}
.lt-tonearm{position:absolute;right:-6%;top:-2%;width:34%;height:60%;transform-origin:80% 12%;transform:rotate(-18deg);transition:transform .6s ease;pointer-events:none}
.lt-tonearm.playing{transform:rotate(8deg)}
.lt-tonearm svg{width:100%;height:100%;filter:drop-shadow(0 8px 12px rgba(0,0,0,.5))}
.lt-info{position:relative;padding:0 24px;animation:lt-fadein .5s ease both}
.lt-title{font-size:22px;font-weight:700;line-height:1.3}
.lt-artist{font-size:13px;opacity:.65;margin-top:4px}
.lt-lyric{font-size:13px;opacity:.75;margin-top:10px;min-height:18px;font-style:italic}
.lt-progress{position:relative;padding:14px 24px 0}
.lt-bar{position:relative;height:4px;border-radius:2px;background:rgba(255,255,255,.14)}
.lt-bar-fill{position:absolute;left:0;top:0;bottom:0;border-radius:2px;background:var(--lt-ecg,#d8d8dc);width:0;transition:width .25s linear}
.lt-bar-knob{position:absolute;top:50%;width:12px;height:12px;margin:-6px 0 0 -6px;border-radius:50%;background:#fff;box-shadow:0 2px 6px rgba(0,0,0,.4);left:0;transition:left .25s linear}
.lt-times{display:flex;justify-content:space-between;font-size:11px;opacity:.55;margin-top:6px;font-variant-numeric:tabular-nums}
.lt-controls{position:relative;display:flex;align-items:center;justify-content:space-between;padding:10px 28px}
.lt-ctrl{border:none;background:none;color:#fff;width:48px;height:48px;border-radius:50%;display:flex;align-items:center;justify-content:center;cursor:pointer;opacity:.9}
.lt-ctrl:active{transform:scale(.92)}
.lt-ctrl.play{width:64px;height:64px;background:#f3f1f6;color:#141218;box-shadow:0 10px 30px rgba(0,0,0,.4)}
.lt-tabs{position:relative;display:flex;justify-content:center;padding:6px 0 calc(env(safe-area-inset-bottom,20px) + 12px)}
.lt-tab{border:1px solid rgba(255,255,255,.18);background:rgba(255,255,255,.04);color:#fff;font-size:13px;padding:8px 18px;display:flex;align-items:center;gap:6px;cursor:pointer}
.lt-tab:first-child{border-radius:999px 0 0 999px}
.lt-tab:last-child{border-radius:0 999px 999px 0}
.lt-tab.on{background:rgba(255,255,255,.16)}
.lt-chat{position:absolute;left:0;right:0;bottom:0;display:flex;flex-direction:column;gap:10px;padding:14px 16px calc(env(safe-area-inset-bottom,20px) + 14px);background:linear-gradient(to top,rgba(20,18,24,.98) 75%,rgba(20,18,24,0));animation:lt-fadein .35s ease both;z-index:2}
.lt-chat-bar{display:flex;justify-content:center}
.lt-chat-fold{border:none;background:rgba(255,255,255,.08);color:rgba(255,255,255,.7);font-size:12px;padding:5px 14px;border-radius:999px;cursor:pointer}
.lt-chat-empty{text-align:center;opacity:.8;padding:8px 0 2px}
.lt-chat-empty b{display:block;font-size:14px;margin-bottom:4px}
.lt-chat-empty span{font-size:12px;opacity:.75}
.lt-chat-log{max-height:34vh;overflow-y:auto;display:flex;flex-direction:column;gap:8px;padding:4px 2px}
.lt-msg{max-width:82%;padding:9px 12px;border-radius:14px;font-size:13px;line-height:1.5;word-break:break-word;white-space:pre-wrap}
.lt-msg.ta{align-self:flex-start;background:rgba(255,255,255,.1);border-bottom-left-radius:4px}
.lt-msg.me{align-self:flex-end;background:var(--lt-ecg,#d8d8dc);color:#141218;border-bottom-right-radius:4px}
.lt-input{display:flex;gap:8px;align-items:center}
.lt-input input{flex:1;min-width:0;height:42px;border-radius:21px;border:1px solid rgba(255,255,255,.15);background:rgba(255,255,255,.08);color:#fff;padding:0 16px;font-size:14px;outline:none}
.lt-input input::placeholder{color:rgba(255,255,255,.45)}
.lt-send{width:42px;height:42px;border-radius:50%;border:none;background:#f3f1f6;color:#141218;font-size:18px;cursor:pointer;display:flex;align-items:center;justify-content:center}
.lt-sheet{position:absolute;left:0;right:0;bottom:0;max-height:78vh;display:flex;flex-direction:column;background:rgba(28,26,33,.98);border-top-left-radius:22px;border-top-right-radius:22px;box-shadow:0 -20px 60px rgba(0,0,0,.5);animation:lt-fadein .3s ease both}
.lt-sheet-grab{width:40px;height:4px;border-radius:2px;background:rgba(255,255,255,.25);margin:10px auto 0}
.lt-sheet-head{display:flex;justify-content:space-between;align-items:flex-start;padding:12px 18px 6px}
.lt-sheet-head small{display:block;letter-spacing:3px;font-size:10px;opacity:.5;margin-bottom:4px}
.lt-sheet-head b{font-size:20px}
.lt-sheet-close{width:36px;height:36px;border-radius:50%;border:none;background:rgba(255,255,255,.1);color:#fff;cursor:pointer;font-size:18px}
.lt-seg{display:flex;margin:6px 18px 10px;border:1px solid rgba(255,255,255,.18);border-radius:14px;overflow:hidden}
.lt-seg button{flex:1;border:none;background:transparent;color:rgba(255,255,255,.7);padding:10px 0;font-size:13px;cursor:pointer}
.lt-seg button.on{background:rgba(255,255,255,.14);color:#fff}
.lt-search{padding:0 18px 10px;display:flex;gap:8px}
.lt-search input{flex:1;height:40px;border-radius:12px;border:1px solid rgba(255,255,255,.15);background:rgba(255,255,255,.07);color:#fff;padding:0 12px;font-size:14px;outline:none}
.lt-search button{border:none;border-radius:12px;background:rgba(255,255,255,.16);color:#fff;padding:0 14px;font-size:13px;cursor:pointer}
.lt-list{overflow-y:auto;padding:0 10px 24px}
.lt-row{display:flex;align-items:center;gap:12px;padding:9px 8px;border-radius:12px;cursor:pointer}
.lt-row:active,.lt-row.now{background:rgba(255,255,255,.08)}
.lt-row img,.lt-row .lt-cover-ph{width:46px;height:46px;border-radius:10px;object-fit:cover;background:#2a2530;flex:0 0 auto}
.lt-row .lt-cover-ph{display:flex;align-items:center;justify-content:center;font-size:10px;color:rgba(255,255,255,.4)}
.lt-row-info{flex:1;min-width:0}
.lt-row-title{font-size:14px;font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.lt-row-artist{font-size:12px;opacity:.6;margin-top:2px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.lt-row-act{border:none;background:rgba(255,255,255,.1);color:#fff;border-radius:999px;padding:6px 12px;font-size:12px;cursor:pointer;white-space:nowrap}
.lt-row-act.fav-on{background:var(--lt-ecg,#d8d8dc);color:#141218}
.lt-empty{text-align:center;opacity:.6;padding:30px 0;font-size:13px}
.lt-appearance{padding:0 18px 24px;overflow-y:auto}
.lt-sec{font-size:14px;font-weight:700;margin:16px 0 8px}
.lt-swatches{display:grid;grid-template-columns:repeat(6,1fr);gap:10px}
.lt-swatch{display:flex;flex-direction:column;align-items:center;gap:6px;border:none;background:none;color:#fff;font-size:11px;cursor:pointer;opacity:.85}
.lt-swatch i{width:36px;height:36px;border-radius:50%;border:2px solid transparent}
.lt-swatch.on i{border-color:#fff;box-shadow:0 0 0 2px rgba(255,255,255,.25)}
.lt-toggle-row{display:flex;justify-content:space-between;align-items:center;padding:10px 0;border-bottom:1px solid rgba(255,255,255,.08)}
.lt-toggle-row b{display:block;font-size:14px}
.lt-toggle-row small{font-size:12px;opacity:.55}
.lt-switch{width:46px;height:26px;border-radius:13px;background:rgba(255,255,255,.2);border:none;position:relative;cursor:pointer;transition:background .2s}
.lt-switch::after{content:"";position:absolute;top:3px;left:3px;width:20px;height:20px;border-radius:50%;background:#fff;transition:left .2s}
.lt-switch.on{background:var(--lt-ecg,#d8d8dc)}
.lt-switch.on::after{left:23px}
.lt-dist{display:flex;gap:10px;align-items:center;margin-top:8px}
.lt-dist input{flex:1;height:44px;border-radius:12px;border:1px solid rgba(255,255,255,.15);background:rgba(255,255,255,.07);color:#fff;padding:0 14px;font-size:20px;outline:none}
.lt-dist button{height:44px;padding:0 18px;border-radius:12px;border:none;background:#f3f1f6;color:#141218;font-size:14px;font-weight:600;cursor:pointer}
.lt-end{display:block;width:100%;text-align:center;padding:16px 0 8px;color:#f0a5b5;font-size:14px;border:none;background:none;cursor:pointer}
.lt-toolbar-btn{display:flex;flex-direction:column;align-items:center;gap:4px;padding:8px 6px;border:none;background:none;color:var(--c-icon,#888);font-size:11px;cursor:pointer}
.lt-toolbar-btn i{width:46px;height:46px;border-radius:14px;display:flex;align-items:center;justify-content:center;background:linear-gradient(145deg,#3b3445,#1f1b27);color:#f0c9d6;font-style:normal;font-size:22px}
`);

    // ───────────────────────── 主界面 ─────────────────────────
    let ui = null;
    let currentSessionId = null;

    function openListenTogether(sessionId) {
      if (ui) { try { ui.close(); } catch { /* ignore */ } ui = null; }
      currentSessionId = sessionId || currentSessionId;

      const character = currentCharacter(currentSessionId);
      const me = { name: "我" };
      try {
        const raw = localStorage.getItem("ai_phone_user_identity_v1") || localStorage.getItem("ai_phone_user_profile_v1");
        if (raw) { const p = JSON.parse(raw); const n = p?.name || p?.nickname; if (typeof n === "string" && n) me.name = n; }
      } catch { /* ignore */ }

      const st = loadState();
      const sessionStart = Date.now();
      let tab = "music", sheet = null, sheetTab = "queue";
      let queue = [], chatLog = [], lastTrackKey = "", lyricKey = "";
      let searchQuery = "", searchResults;
      let disposed = false;

      const root = document.createElement("div");
      root.className = "lt-root";
      root.innerHTML = `
<div class="lt-bg"></div><div class="lt-fx"></div>
<div class="lt-top"><button class="lt-iconbtn" data-act="close" aria-label="关闭">↓</button><button class="lt-iconbtn" data-act="more" aria-label="播放与选歌">⋯</button></div>
<div class="lt-pair"><div class="lt-avatars"><div class="lt-avatar ta"><img alt=""></div><div class="lt-avatar me"><img alt=""></div></div><div class="lt-pair-name"></div><div class="lt-pair-meta"></div>
<svg class="lt-ecg" viewBox="0 0 360 36" preserveAspectRatio="none"><path d="M0 18 L30 18 L38 18 L44 8 L50 28 L56 4 L62 30 L68 18 L110 18 L118 18 L124 10 L130 26 L136 6 L142 28 L148 18 L200 18 L208 18 L214 9 L220 27 L226 5 L232 29 L238 18 L290 18 L298 18 L304 11 L310 25 L316 7 L322 27 L328 18 L360 18"></path><circle cx="0" cy="18" r="2.5"></circle></svg></div>
<div class="lt-stage"><div class="lt-turntable"><div class="lt-disc"><div class="lt-disc-spin"></div><div class="lt-label"></div><div class="lt-spindle"></div></div>
<div class="lt-tonearm"><svg viewBox="0 0 100 160" fill="none"><circle cx="80" cy="20" r="12" fill="#c9c7d0"/><circle cx="80" cy="20" r="6" fill="#6d6a78"/><rect x="74" y="20" width="12" height="100" rx="6" fill="url(#ltg)"/><rect x="66" y="112" width="28" height="26" rx="8" fill="#e6e4ec"/><rect x="72" y="136" width="16" height="14" rx="4" fill="#bdbac8"/><defs><linearGradient id="ltg" x1="0" y1="0" x2="1" y2="0"><stop offset="0" stop-color="#f2f0f6"/><stop offset="1" stop-color="#9a97a6"/></linearGradient></defs></svg></div></div></div>
<div class="lt-info"><div class="lt-title">还没有在听</div><div class="lt-artist">选一首歌，或让 TA 帮你挑</div><div class="lt-lyric"></div></div>
<div class="lt-progress"><div class="lt-bar"><div class="lt-bar-fill"></div><div class="lt-bar-knob"></div></div><div class="lt-times"><span class="lt-cur">0:00</span><span class="lt-dur">0:00</span></div></div>
<div class="lt-controls"><button class="lt-ctrl" data-act="prev" aria-label="上一首">⏮</button><button class="lt-ctrl play" data-act="toggle" aria-label="播放/暂停">▶</button><button class="lt-ctrl" data-act="next" aria-label="下一首">⏭</button></div>
<div class="lt-tabs"><button class="lt-tab on" data-tab="music">♫ 音乐</button><button class="lt-tab" data-tab="chat">💬 对话</button></div>
<div class="lt-chat" hidden></div><div class="lt-sheet" hidden></div>`;
      root.style.setProperty("--lt-ecg", ecgColor());
      document.body.appendChild(root);

      const $ = (sel) => root.querySelector(sel);
      const $$ = (sel) => Array.from(root.querySelectorAll(sel));
      const taAv = $(".lt-avatar.ta img"); taAv.src = character?.avatar || FALLBACK_AVATAR;
      $(".lt-avatar.me img").src = FALLBACK_AVATAR;
      $(".lt-pair-name").textContent = character ? `${character.name} × ${me.name}` : `与 TA 一起听`;
      const distKm = Number(setting("distanceKm", 13.14)) || 13.14;
      function renderMeta() { const ms = st.totalListenMs + (Date.now() - sessionStart); $(".lt-pair-meta").textContent = `相距 ${distKm} km，一起听了 ${fmtMinutes(ms)}`; }
      renderMeta();

      function renderFx() {
        const fx = $(".lt-fx"); fx.innerHTML = ""; fx.className = "lt-fx";
        if (setting("saveMode", false) === true || setting("ambient", true) !== true) return;
        for (const k of ["snow", "stars", "dust"]) {
          const layer = document.createElement("div"); layer.className = `lt-fx ${k}`;
          if (k === "snow") {
            for (let i = 0; i < 26; i++) { const s = document.createElement("i"); s.style.left = `${Math.random() * 100}%`; s.style.top = `${-10 - Math.random() * 20}%`; s.style.animationDuration = `${8 + Math.random() * 10}s`; s.style.animationDelay = `${-Math.random() * 18}s`; s.style.width = s.style.height = `${2 + Math.random() * 2.5}px`; layer.appendChild(s); }
          } else {
            const n = k === "stars" ? 40 : 30;
            for (let i = 0; i < n; i++) { const s = document.createElement("i"); s.style.left = `${Math.random() * 100}%`; s.style.top = `${Math.random() * 100}%`; s.style.animationDuration = `${2 + Math.random() * 4}s`; s.style.animationDelay = `${-Math.random() * 6}s`; layer.appendChild(s); }
          }
          fx.appendChild(layer);
        }
      }
      renderFx();

      function toast(text) { ctx.ui.toast(String(text), { durationMs: 2200 }); }

      function renderPlayerState() {
        const b = ensureBridge();
        const disc = $(".lt-disc"), arm = $(".lt-tonearm"), btn = $(".lt-ctrl.play");
        const bar = $(".lt-bar-fill"), knob = $(".lt-bar-knob"), cur = $(".lt-cur"), dur = $(".lt-dur");
        if (!b) { $(".lt-title").textContent = "正在连接播放器…"; $(".lt-artist").textContent = "若一直停在这里：退出再进一次聊天，或刷新页面"; return; }
        // Context value 没有 getState：直接读属性
        const t = b.currentTrack; const playing = !!b.isPlaying;
        disc.classList.toggle("playing", playing); disc.classList.toggle("paused", !playing); arm.classList.toggle("playing", playing);
        btn.textContent = playing ? "❚❚" : "▶";
        if (t) {
          const key = `${t.id}|${t.title}`;
          if (key !== lastTrackKey) {
            lastTrackKey = key;
            $(".lt-title").textContent = t.title; $(".lt-artist").textContent = t.artist || "";
            const label = $(".lt-label");
            if (t.coverUrl) { label.innerHTML = `<img alt="">`; label.querySelector("img").src = t.coverUrl; }
            else label.innerHTML = `<div class="lt-label-none">NO COVER</div>`;
            if (!queue.some((q) => q.id === t.id)) queue.unshift({ id: t.id, name: t.title, artists: t.artist || "", coverUrl: t.coverUrl });
            const hist = loadState().history.filter((h) => h.id !== t.id);
            hist.unshift({ id: t.id, name: t.title, artists: t.artist || "", coverUrl: t.coverUrl, at: Date.now() });
            saveState({ history: hist.slice(0, 50) });
            if (sheet === "queue") renderSheet();
          }
          const d = b.duration || (t.duration || 0);
          const pct = d > 0 ? Math.min(100, (b.currentTime / d) * 100) : 0;
          bar.style.width = `${pct}%`; knob.style.left = `${pct}%`;
          cur.textContent = fmtTime(b.currentTime); dur.textContent = fmtTime(d);
        } else {
          $(".lt-title").textContent = "还没有在听"; $(".lt-artist").textContent = "选一首歌，或让 TA 帮你挑";
          bar.style.width = "0%"; knob.style.left = "0%"; cur.textContent = "0:00"; dur.textContent = "0:00";
          $(".lt-label").innerHTML = `<div class="lt-label-none">LISTEN<br>TOGETHER</div>`;
        }
      }
      const poll = ctx.system.timers.setInterval(() => { if (!disposed) try { renderPlayerState(); } catch { /* ignore */ } }, 500);
      const metaTimer = ctx.system.timers.setInterval(renderMeta, 30000);
      try { renderPlayerState(); } catch { /* ignore */ }

      async function loadLyric(track) {
        if (!track || !String(track.id).startsWith("netease_")) return;
        const base = await getNeteaseBase(); if (!base) return;
        const nid = String(track.id).replace("netease_", "");
        try {
          const r = await ctx.system.fetch(`${base}/lyric?id=${nid}`, { signal: AbortSignal.timeout(8000) });
          const d = await r.json(); const lrc = d?.lrc?.lyric || "";
          const lines = lrc.split("\n").map((l) => l.replace(/^\[\d{1,2}:\d{2}(\.\d+)?\]/, "").trim()).filter(Boolean);
          const pick = lines[Math.floor(Math.random() * lines.length)];
          if (pick && !disposed) $(".lt-lyric").textContent = pick;
        } catch { /* ignore */ }
      }
      const lyricTimer = ctx.system.timers.setInterval(() => {
        const b = ensureBridge(); if (!b) return; const t = b.currentTrack; if (!t) return;
        if (t.id !== lyricKey) { lyricKey = t.id; loadLyric(t); }
      }, 1200);

      function playSong(song) {
        const b = ensureBridge();
        if (!b) return toast("播放器还没准备好，先去音乐 APP 播放一首歌");
        const track = { id: String(song.id).startsWith("netease_") ? String(song.id) : `netease_${song.id}`, title: song.name || song.title, artist: song.artists || song.artist || "", duration: (song.duration || 0) / (song.duration > 10000 ? 1000 : 1), coverUrl: song.coverUrl || "", lyrics: "", liked: false, addedAt: new Date().toISOString() };
        if (!queue.some((q) => q.id === track.id)) queue.unshift({ id: track.id, name: track.title, artists: track.artist, coverUrl: track.coverUrl });
        toast(`正在播放「${track.title}」…`);
        try { b.playTrack(track); lastTrackKey = ""; ctx.system.timers.setTimeout(renderPlayerState, 800); }
        catch (e) { toast(e?.message || "播放失败"); }
      }
      async function playQuery(q) {
        const b = ensureBridge();
        if (!b) return toast("播放器还没准备好");
        toast(`正在找「${q}」…`);
        const r = await neteaseSearch(q, 5);
        if (disposed) return;
        if (!r.ok || !r.songs.length) return toast(r.error || `没找到「${q}」`);
        playSong(r.songs[0]);
      }

      function renderChat() {
        const box = $(".lt-chat");
        if (tab !== "chat") { box.hidden = true; return; }
        box.hidden = false;
        box.innerHTML = `<div class="lt-chat-bar"><button class="lt-chat-fold" data-act="chat-fold">▾ 收起对话</button></div>${chatLog.length === 0 ? `<div class="lt-chat-empty"><b>这一首歌还很安静</b><span>可以在此刻留下一张歌笺，或听听 TA 想说什么</span></div>` : `<div class="lt-chat-log">${chatLog.map((m) => `<div class="lt-msg ${m.role}">${esc(m.text)}</div>`).join("")}</div>`}<div class="lt-input"><input type="text" placeholder="说点什么，或让 TA 选歌…" maxlength="200"><button class="lt-send" aria-label="发送">➤</button></div>`;
        const log = $(".lt-chat-log"); if (log) log.scrollTop = log.scrollHeight;
        const input = $(".lt-input input");
        const send = () => { const text = input.value.trim(); if (!text) return; input.value = ""; handleUserSay(text); };
        $(".lt-send").addEventListener("click", send);
        input.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); send(); } });
      }

      async function handleUserSay(text) {
        chatLog.push({ role: "me", text }); renderChat();
        const now = ensureBridge()?.currentTrack;
        const songDesc = now ? `《${now.title}》-${now.artist || "未知歌手"}` : "（当前没有在播放的歌）";
        const taName = character?.name || "TA";
        const persona = (() => { try { return ctx.data.characters.get(character?.id)?.persona || ""; } catch { return ""; } })();
        const wantPick = /(选|挑|推荐|来一首|换一首|听什么|点什么歌)/.test(text);
        const system = [`你正在和用户「一起听歌」。你扮演 ${taName}。`, persona ? `人设：${persona.slice(0, 600)}` : "", `当前正在一起听：${songDesc}。`, wantPick ? `用户想让你选一首歌。请直接回复一行：歌名 - 歌手（不要任何多余文字、不要引号、不要书名号），然后换行用一句话（30字内）说说为什么选它。` : `请用符合人设的口吻、像发消息一样简短回复（60字内），自然地聊这首歌或回应用户。不要用括号动作描写，不要 markdown。`].filter(Boolean).join("\n");
        chatLog.push({ role: "ta", text: "…" }); renderChat();
        try {
          const reply = await ctx.ai.chat({ prompt: text, system, temperature: 0.9, maxTokens: 200 });
          if (disposed) return;
          chatLog.pop();
          const lines = String(reply || "").split("\n").map((s) => s.trim()).filter(Boolean);
          if (wantPick) {
            const m = (lines[0] || "").match(/^(.+?)\s*[-—–]\s*(.+)$/);
            if (m) {
              const title = m[1].replace(/^[《「]|[》」]$/g, "").trim();
              const artist = m[2].replace(/^[《「]|[》」]$/g, "").trim();
              chatLog.push({ role: "ta", text: `那我点一首《${title}》吧${lines[1] ? ` — ${lines[1]}` : ""}` });
              playQuery(`${title} ${artist}`);
            } else chatLog.push({ role: "ta", text: lines[0] || "嗯……你随意点吧" });
          } else chatLog.push({ role: "ta", text: lines.join("\n") });
        } catch (e) {
          if (disposed) return;
          chatLog.pop(); chatLog.push({ role: "ta", text: "（信号有点远，没听清……）" });
          ctx.system.log("ai.chat failed:", e?.message || e);
        }
        if (!disposed) renderChat();
      }

      function songRow(s, curId) {
        const favs = loadState().favorites;
        const nidForFav = String(s.id).startsWith("netease_") ? String(s.id) : `netease_${s.id}`;
        const on = favs.some((f) => String(f.id) === nidForFav);
        const nid = String(s.id).startsWith("netease_") ? String(s.id) : `netease_${s.id}`;
        const payload = encodeURIComponent(JSON.stringify({ id: nid, name: s.name || s.title, artists: s.artists || s.artist || "", coverUrl: s.coverUrl || "", duration: s.duration || 0 }));
        return `<div class="lt-row ${curId === nid ? "now" : ""}" data-play="${payload}">${s.coverUrl ? `<img src="${esc(s.coverUrl)}" alt="" loading="lazy">` : `<div class="lt-cover-ph">♫</div>`}<div class="lt-row-info"><div class="lt-row-title">${esc(s.name || s.title)}</div><div class="lt-row-artist">${esc(s.artists || s.artist || "")}</div></div><button class="lt-row-act ${on ? "fav-on" : ""}" data-fav="${payload}">${on ? "♥" : "♡"}</button></div>`;
      }

      async function doSearch(qs) {
        qs = (qs || "").trim(); if (!qs) return;
        searchQuery = qs; searchResults = { songs: [] };
        renderSheet();
        const r = await neteaseSearch(qs);
        if (disposed) return;
        searchResults = r.ok ? { songs: r.songs } : { error: r.error };
        if (sheet) renderSheet();
      }

      function toggleFav(s) {
        const st2 = loadState(); const key = String(s.id);
        const idx = st2.favorites.findIndex((f) => String(f.id) === key);
        if (idx >= 0) { st2.favorites.splice(idx, 1); toast("已取消收藏"); }
        else { st2.favorites.unshift({ id: key, name: s.name || s.title, artists: s.artists || s.artist || "", coverUrl: s.coverUrl || "" }); toast("已收藏"); }
        saveState({ favorites: st2.favorites });
        renderSheet();
      }

      function renderSheet() {
        const el = $(".lt-sheet");
        if (!sheet) { el.hidden = true; el.innerHTML = ""; return; }
        el.hidden = false;
        if (sheet === "appearance") { renderAppearance(el); return; }
        const isQueue = sheetTab === "queue", isSearch = sheetTab === "search", isFav = sheetTab === "fav";
        const favs = loadState().favorites;
        const rows = isQueue ? (queue.length ? queue : loadState().history.slice(0, 10)) : isFav ? favs : null;
        el.innerHTML = `<div class="lt-sheet-grab"></div><div class="lt-sheet-head"><div><small>LISTEN TOGETHER</small><b>播放与选歌</b></div><button class="lt-sheet-close" data-act="sheet-close" aria-label="关闭">✕</button></div><div class="lt-seg"><button data-seg="queue" class="${isQueue ? "on" : ""}">队列 ${queue.length || ""}</button><button data-seg="search" class="${isSearch ? "on" : ""}">搜索</button><button data-seg="fav" class="${isFav ? "on" : ""}">收藏</button></div>${isSearch ? `<div class="lt-search"><input type="text" placeholder="搜索歌曲 / 歌手" value="${esc(searchQuery)}"><button data-act="search">搜索</button></div>` : ""}<div class="lt-list"></div>`;
        const q = (sel) => el.querySelector(sel);
        const qa = (sel) => Array.from(el.querySelectorAll(sel));
        const list = q(".lt-list");
        if (isSearch) {
          if (searchResults === undefined || searchResults === null) list.innerHTML = `<div class="lt-empty">输入关键词搜网易云曲库</div>`;
          else if (searchResults.error) list.innerHTML = `<div class="lt-empty">${esc(searchResults.error)}</div>`;
          else if (!searchResults.songs.length) list.innerHTML = `<div class="lt-empty">搜索中…或没找到结果</div>`;
          else list.innerHTML = searchResults.songs.map((s) => songRow(s, "")).join("");
        } else if (rows && rows.length) {
          const curId = ensureBridge()?.currentTrack?.id;
          list.innerHTML = rows.map((s) => songRow(s, curId)).join("");
        } else list.innerHTML = `<div class="lt-empty">${isFav ? "还没有收藏" : "队列是空的，去搜索点一首吧"}</div>`;
        list.insertAdjacentHTML("beforeend", `<button class="lt-end" data-act="appearance" style="color:rgba(255,255,255,.75)">⚙ 一起听外观</button>`);
        qa("[data-seg]").forEach((btn) => btn.addEventListener("click", () => { sheetTab = btn.dataset.seg; renderSheet(); }));
        const inp = q(".lt-search input");
        if (inp) {
          inp.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); doSearch(inp.value); } });
          q(".lt-search button").addEventListener("click", () => doSearch(inp.value));
        }
        const decode = (v) => JSON.parse(decodeURIComponent(v));
        qa("[data-play]").forEach((r) => r.addEventListener("click", (e) => { if (e.target.closest("[data-fav]")) return; playSong(decode(r.dataset.play)); }));
        qa("[data-fav]").forEach((btn) => btn.addEventListener("click", (e) => { e.stopPropagation(); toggleFav(decode(btn.dataset.fav)); }));
      }

      function renderAppearance(el) {
        const s = ctx.system.settings.all();
        const colors = [{ v: "silver", l: "银白", c: "#d8d8dc" }, { v: "ice", l: "冰蓝", c: "#9ec5d8" }, { v: "violet", l: "雾紫", c: "#b3a6cf" }, { v: "sage", l: "灰绿", c: "#a9bda8" }, { v: "sand", l: "淡黄", c: "#d8c9a2" }, { v: "custom", l: "自定义", c: s.ecgCustom || "#e58aa6" }];
        const curColor = setting("ecgColor", "silver");
        el.innerHTML = `<div class="lt-sheet-grab"></div><div class="lt-sheet-head"><div><b>一起听外观</b><small style="letter-spacing:0;opacity:.55;font-size:12px;">只调整一起听的环境与心电</small></div><button class="lt-sheet-close" data-act="sheet-close">✕</button></div><div class="lt-appearance"><div class="lt-sec">心电颜色</div><div class="lt-swatches">${colors.map((c) => `<button class="lt-swatch ${curColor === c.v ? "on" : ""}" data-color="${c.v}"><i style="background:${c.c}"></i>${c.l}</button>`).join("")}</div>${curColor === "custom" ? `<input class="lt-dist" style="margin-top:10px" type="text" value="${esc(s.ecgCustom || "")}" placeholder="#e58aa6" data-custom-color>` : ""}<div class="lt-toggle-row"><div><b>环境动效</b><small>雪、冰晶、星点与微尘</small></div><button class="lt-switch ${setting("ambient", true) === true ? "on" : ""}" data-toggle="ambient"></button></div><div class="lt-toggle-row"><div><b>省电模式</b><small>停止高耗能装饰动效，保留心电和唱片</small></div><button class="lt-switch ${setting("saveMode", false) === true ? "on" : ""}" data-toggle="saveMode"></button></div><div class="lt-sec">与 ${esc(character?.name || "TA")} 的距离</div><div class="lt-dist"><input type="number" step="0.01" value="${esc(setting("distanceKm", 13.14))}" data-dist> <span style="opacity:.6">km</span><button data-act="save-dist">保存</button></div><button class="lt-end" data-act="end">结束本次一起听</button></div>`;
        el.querySelectorAll("[data-color]").forEach((b) => b.addEventListener("click", () => { ctx.system.settings.set("ecgColor", b.dataset.color); renderAppearance(el); applySettings(); }));
        const cc = el.querySelector("[data-custom-color]");
        if (cc) cc.addEventListener("change", () => { ctx.system.settings.set("ecgCustom", cc.value.trim()); applySettings(); });
        el.querySelectorAll("[data-toggle]").forEach((b) => b.addEventListener("click", () => { const k = b.dataset.toggle; ctx.system.settings.set(k, !(setting(k, k === "ambient") === true)); renderAppearance(el); applySettings(); }));
        el.querySelector("[data-act=save-dist]").addEventListener("click", () => { const v = Number(el.querySelector("[data-dist]").value); ctx.system.settings.set("distanceKm", Number.isFinite(v) ? v : 13.14); toast("已保存"); renderMeta(); });
        el.querySelector("[data-act=end]").addEventListener("click", () => { close(); toast("本次一起听已结束"); });
      }

      function applySettings() { root.style.setProperty("--lt-ecg", ecgColor()); renderFx(); }

      function close() {
        if (disposed) return;
        disposed = true;
        saveState({ totalListenMs: loadState().totalListenMs + (Date.now() - sessionStart) });
        try { poll(); } catch { /* ignore */ }
        try { metaTimer(); } catch { /* ignore */ }
        try { lyricTimer(); } catch { /* ignore */ }
        if (bridgeTimer) { try { bridgeTimer(); } catch { /* ignore */ } bridgeTimer = null; }
        root.remove();
        if (ui && ui._root === root) ui = null;
      }

      root.addEventListener("click", (e) => {
        const t = e.target.closest("[data-act],[data-tab]");
        if (t) {
          const act = t.dataset.act, tb = t.dataset.tab;
          if (tb) { tab = tb; $$(".lt-tab").forEach((x) => x.classList.toggle("on", x.dataset.tab === tab)); renderChat(); return; }
          if (act === "close") close();
          else if (act === "chat-fold") { tab = "music"; $(".lt-tab").forEach((x) => x.classList.toggle("on", x.dataset.tab === tab)); renderChat(); }
          else if (act === "more") { sheet = "queue"; sheetTab = "queue"; renderSheet(); }
          else if (act === "appearance") { sheet = "appearance"; renderSheet(); }
          else if (act === "sheet-close") { sheet = null; renderSheet(); }
          else if (act === "toggle") { const b = ensureBridge(); if (!b) return toast("播放器还没准备好"); if (b.isPlaying) b.pause(); else b.resume(); ctx.system.timers.setTimeout(renderPlayerState, 200); }
          else if (act === "next" || act === "prev") { const b = ensureBridge(); if (!b) return toast("播放器还没准备好"); if (act === "next") b.next(); else b.prev(); ctx.system.timers.setTimeout(renderPlayerState, 600); }
          return;
        }
        // 点空白处：收起底部面板 / 收起对话层
        if (sheet) { sheet = null; renderSheet(); return; }
        if (tab === "chat" && !e.target.closest(".lt-chat")) { tab = "music"; $(".lt-tab").forEach((x) => x.classList.toggle("on", x.dataset.tab === tab)); renderChat(); }
      });

      ui = { close, _root: root };
      ctx.system.log("[一起听] 已打开");
      return ui;
    }

    // ───────────────────────── 入口：聊天「+」面板 ─────────────────────────
    ctx.ui.slot("chat.inputToolbar", (el, props) => {
      el.style.display = "flex"; el.style.justifyContent = "center"; el.style.padding = "6px 0";
      const btn = document.createElement("button");
      btn.className = "lt-toolbar-btn";
      btn.innerHTML = `<i>♫</i>一起听`;
      btn.addEventListener("click", () => openListenTogether(props?.sessionId));
      el.appendChild(btn);
      return () => { btn.remove(); };
    });

    ctx.hooks.on("session.opened", (p) => { if (p?.sessionId) currentSessionId = p.sessionId; });

    ctx.system.log("[一起听] v1.1.0 已装载：聊天「+」面板 → 一起听");
    return () => { if (ui) { try { ui.close(); } catch { /* ignore */ } } };
  },
};
