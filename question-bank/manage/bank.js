"use strict";
(() => {
    const $ = id => document.getElementById(id);
    const config = JSON.parse($("admin-config").textContent);
    const alias = config.ownerEmail;
    const SESSION_STORE = "hust839-admin-session";
    const SESSION_TTL_MS = 30 * 60 * 1000;
    const PAGE_SIZE = 80;

    const STR_FIELDS = [
        "题干", "检索转录", "核对说明", "备注", "题干状态",
        "学科", "题型", "来源类型", "来源", "原题号", "章节或原标签",
        "来源范围标记", "有没有可能考", "是否考察过", "指定考点", "备考判断依据", "核心专题",
    ];
    const ARR_FIELDS = ["模块", "考点标签", "年份", "原PDF页码", "配图文件"];
    const NUM_ARR_FIELDS = new Set(["年份"]);
    const MIXED_NUM_ARR_FIELDS = new Set(["原PDF页码"]);
    const JSON_FIELDS = [
        { key: "图文附件", fallback: [] },
        { key: "原题实考记录", fallback: [] },
        { key: "同考点实考依据", fallback: {} },
        { key: "等价题实考记录", fallback: {} },
        { key: "此前专项比对", fallback: {} },
    ];
    const OPTIONAL_FIELDS = new Set([
        "等价题实考记录", "配图文件", "此前专项比对",
        "核对说明", "指定考点", "原PDF页码", "检索转录", "核心专题",
    ]);
    const MORE_FILTER_IDS = ["f-topic", "f-origin", "f-scope", "f-tested", "f-modified"];
    const FILTER_IDS = ["q-search", "f-subject", "f-qtype", ...MORE_FILTER_IDS];

    const LOGIN_ERRORS = {
        INVALID_LOGIN_CREDENTIALS: "邮箱或口令不正确。这里的口令是 Firebase 账号的密码，不是 QQ / 邮箱本身的登录密码。",
        INVALID_PASSWORD: "口令不正确。",
        EMAIL_NOT_FOUND: "Firebase Authentication 里没有这个邮箱账号。",
        USER_DISABLED: "该账号已被停用。",
        OPERATION_NOT_ALLOWED: "项目未启用「电子邮件/密码」登录方式。",
        PASSWORD_LOGIN_DISABLED: "项目已关闭邮箱密码登录方式。",
        TOO_MANY_ATTEMPTS_TRY_LATER: "尝试过于频繁，请稍后再试。",
        API_KEY_INVALID: "admin-config 里的 API Key 无效。",
        INVALID_EMAIL: "邮箱格式不正确。",
    };

    const dateFmt = new Intl.DateTimeFormat("zh-CN", {
        timeZone: "Asia/Shanghai",
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
    });

    const encoder = new TextEncoder();
    const overridesApi = window.qbankOverrides;
    const signURL = "https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=" + encodeURIComponent(config.apiKey);

    let session = null;
    let refreshTask = null;
    let expiryTimer = null;
    let release = config.release || "";
    let indexPath = config.indexPath || "";
    let rawKey = "";
    let aesKey = null;
    let bank = null;
    let filtered = [];
    let visibleCount = PAGE_SIZE;
    let currentId = "";
    let draftQuestion = null;
    let rawJsonDirty = false;
    const dirtyJsonFields = new Set();
    let katexLoader = null;
    let searchTimer = null;
    let mathTimer = null;
    let assetLoadSeq = 0;
    const activeAssetUrls = [];

    const originalMap = new Map();
    const workingMap = new Map();
    const remoteOverrides = new Map();

    function setStatus(text, kind = "") {
        const el = $("status");
        el.textContent = text;
        el.className = kind ? kind : "muted";
    }

    function deepClone(value) {
        return JSON.parse(JSON.stringify(value));
    }

    function deepEqual(a, b) {
        if (a === b) return true;
        if (a === null || b === null || typeof a !== typeof b) return false;
        if (Array.isArray(a)) {
            if (!Array.isArray(b) || a.length !== b.length) return false;
            for (let i = 0; i < a.length; i++) {
                if (!deepEqual(a[i], b[i])) return false;
            }
            return true;
        }
        if (typeof a === "object") {
            const ka = Object.keys(a);
            const kb = Object.keys(b);
            if (ka.length !== kb.length) return false;
            for (const k of ka) {
                if (!Object.prototype.hasOwnProperty.call(b, k) || !deepEqual(a[k], b[k])) return false;
            }
            return true;
        }
        return false;
    }

    function computePatch(baseObj, nextObj) {
        const patch = {};
        const keys = new Set([...Object.keys(baseObj), ...Object.keys(nextObj)]);
        for (const key of keys) {
            if (!Object.prototype.hasOwnProperty.call(nextObj, key)) {
                patch[key] = null;
            } else if (!Object.prototype.hasOwnProperty.call(baseObj, key) || !deepEqual(baseObj[key], nextObj[key])) {
                patch[key] = deepClone(nextObj[key]);
            }
        }
        return patch;
    }

    function saveSession(s) {
        try { localStorage.setItem(SESSION_STORE, JSON.stringify(s)); } catch {}
    }

    function clearSession() {
        try { localStorage.removeItem(SESSION_STORE); } catch {}
    }

    function readSavedSession() {
        try {
            const saved = JSON.parse(localStorage.getItem(SESSION_STORE) || "null");
            if (!saved || typeof saved !== "object") return null;
            if (saved.email !== alias || !saved.id || !saved.refresh) return null;
            if (!Number.isFinite(saved.sessionExpiresAt) || saved.sessionExpiresAt <= Date.now()) {
                clearSession();
                return null;
            }
            return saved;
        } catch {
            clearSession();
            return null;
        }
    }

    function expireSession(message) {
        clearSession();
        if (expiryTimer) { clearTimeout(expiryTimer); expiryTimer = null; }
        session = null;
        $("workspace").hidden = true;
        $("exit").hidden = true;
        if ($("export-menu")) {
            $("export-menu").hidden = true;
            $("export-menu").open = false;
        }
        $("btn-export-patches").hidden = true;
        $("btn-export-bank").hidden = true;
        $("stats-badge").hidden = true;
        $("override-badge").hidden = true;
        $("login").hidden = false;
        setStatus(message || "登录会话已满 30 分钟，请重新登录。", "err");
    }

    async function token() {
        if (!session || Date.now() >= session.sessionExpiresAt) {
            expireSession();
            throw new Error("登录会话已满 30 分钟，请重新登录。");
        }
        if (session.until - Date.now() > 60000) return session.id;
        if (!refreshTask) {
            refreshTask = (async () => {
                const reply = await fetch("https://securetoken.googleapis.com/v1/token?key=" + encodeURIComponent(config.apiKey), {
                    method: "POST",
                    body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: session.refresh }),
                    cache: "no-store",
                    referrerPolicy: "no-referrer",
                });
                if (!reply.ok) {
                    expireSession("登录已失效，请重新登录。");
                    throw new Error("登录已失效，请重新登录。");
                }
                const d = await reply.json();
                session = {
                    id: d.id_token,
                    refresh: d.refresh_token,
                    until: Date.now() + 1000 * Number(d.expires_in),
                    sessionExpiresAt: session.sessionExpiresAt,
                    email: alias,
                };
                saveSession(session);
                return session.id;
            })().finally(() => { refreshTask = null; });
        }
        return refreshTask;
    }

    async function requestDB(path, method = "GET", value) {
        const clean = String(path || "").replace(/^\/+/, "");
        const url = new URL(config.database.replace(/\/+$/, "") + "/" + clean + ".json");
        url.searchParams.set("auth", await token());
        const reply = await fetch(url, {
            method,
            body: value === undefined ? undefined : JSON.stringify(value),
            headers: value === undefined ? undefined : { "Content-Type": "application/json" },
            cache: "no-store",
            referrerPolicy: "no-referrer",
        });
        if (reply.status === 401 || reply.status === 403) {
            throw new Error("权限验证失败（请确认已将最新的 database.rules.json 部署到 Firebase）。");
        }
        if (!reply.ok) throw new Error("数据库请求失败（HTTP " + reply.status + "）。");
        return reply.json();
    }

    async function resolveIndexPathFromStudentPage() {
        const resp = await fetch("../index.html", { cache: "no-store" });
        if (!resp.ok) throw new Error("无法从 ../index.html 解析 indexPath。");
        const html = await resp.text();
        const m = html.match(/id="internal-config">([^<]+)<\/script>/);
        if (!m) throw new Error("未在 ../index.html 中找到 internal-config。");
        const ic = JSON.parse(m[1]);
        if (!ic.indexPath) throw new Error("internal-config 缺少 indexPath。");
        return ic.indexPath;
    }

    async function resolveReleaseConfig() {
        const settings = await requestDB("questionBankAccess/settings");
        if (!settings?.key || !settings?.release) {
            throw new Error("未读取到 questionBankAccess/settings 中的密钥或版本号。");
        }
        release = settings.release;
        rawKey = settings.key;
        if (!indexPath) {
            indexPath = await resolveIndexPathFromStudentPage();
        }
    }

    async function decryptAssetBytes(path) {
        const url = new URL("../content/" + release + "/" + path + ".bin", location.href);
        const resp = await fetch(url, { cache: "no-store" });
        if (!resp.ok) throw new Error("读取加密文件失败：" + path);
        const sealed = new Uint8Array(await resp.arrayBuffer());
        if (sealed.length < 29) throw new Error("加密文件不完整：" + path);
        return crypto.subtle.decrypt(
            {
                name: "AES-GCM",
                iv: sealed.subarray(0, 12),
                additionalData: encoder.encode("hust839:" + release + ":" + path),
            },
            aesKey,
            sealed.subarray(12)
        );
    }

    function getHashQuestionId() {
        try {
            return new URLSearchParams(String(location.hash || "").replace(/^#/, "")).get("q") || "";
        } catch {
            return "";
        }
    }

    async function loadQuestionBank() {
        setStatus("正在拉取配置并解密题库…");
        await resolveReleaseConfig();
        aesKey = await overridesApi.importOverrideKey(rawKey, ["encrypt", "decrypt"]);

        let rawBuf;
        try {
            rawBuf = await decryptAssetBytes(indexPath);
        } catch (firstErr) {
            const latestPath = await resolveIndexPathFromStudentPage().catch(() => "");
            if (!latestPath || latestPath === indexPath) throw firstErr;
            indexPath = latestPath;
            rawBuf = await decryptAssetBytes(indexPath);
        }
        const stream = new Blob([rawBuf]).stream().pipeThrough(new DecompressionStream("gzip"));
        const text = await new Response(stream).text();
        bank = JSON.parse(text);

        originalMap.clear();
        workingMap.clear();
        remoteOverrides.clear();

        for (const q of bank.questions) {
            originalMap.set(q["编号"], deepClone(q));
            workingMap.set(q["编号"], q);
        }

        let rawOverrides = null;
        let overrideLoadErr = null;
        try {
            rawOverrides = await requestDB("questionBankOverrides/" + encodeURIComponent(release));
        } catch (err) {
            overrideLoadErr = err;
        }
        if (rawOverrides && typeof rawOverrides === "object") {
            const decryptedList = [];
            for (const [patchKey, rec] of Object.entries(rawOverrides)) {
                const decoded = await overridesApi.decryptOverrideRecord(aesKey, release, patchKey, rec);
                if (!decoded) continue;
                decryptedList.push(decoded);
                remoteOverrides.set(decoded.id, {
                    patchKey,
                    updatedAt: decoded.updatedAt,
                    updatedBy: rec.updatedBy || "",
                    patch: decoded.patch,
                });
            }
            overridesApi.applyOverridesToBank(bank, decryptedList);
        }

        populateFilterOptions();
        updateHeaderStats();
        applyFilters();

        if (bank.questions.length) {
            const hashQid = getHashQuestionId();
            const initialId = hashQid && workingMap.has(hashQid)
                ? hashQid
                : (filtered[0]?.["编号"] || bank.questions[0]["编号"]);
            selectQuestion(initialId, true);
        }
        if (overrideLoadErr) {
            setStatus(`题库已加载（共 ${bank.questions.length} 题），但拉取在线补丁失败：${overrideLoadErr.message}`, "err");
        } else {
            setStatus(`题库加载完成，共 ${bank.questions.length} 题（在线修改 ${remoteOverrides.size} 题）。`, "ok");
        }
    }

    function updateHeaderStats() {
        $("stats-badge").textContent = `${bank.questions.length} 题`;
        $("stats-badge").hidden = false;
        $("override-badge").textContent = `${remoteOverrides.size} 题已在线修改`;
        $("override-badge").hidden = false;
    }

    function fillSelect(id, label, values) {
        const sel = $(id);
        const prev = sel.value;
        sel.replaceChildren(new Option(label, ""));
        for (const v of values) sel.append(new Option(v, v));
        if (values.includes(prev)) sel.value = prev;
    }

    function topicsOf(q) {
        const value = q["核心专题"];
        return Array.isArray(value) ? value.filter(v => typeof v === "string" && v.trim()).map(v => v.trim())
            : typeof value === "string" ? value.split(/[\n,，]+/).map(v => v.trim()).filter(Boolean) : [];
    }

    function populateFilterOptions() {
        const collect = field => [...new Set(bank.questions.map(q => q[field]).filter(Boolean))].sort((a, b) => a.localeCompare(b, "zh-CN"));
        fillSelect("f-subject", "全部学科", collect("学科"));
        fillSelect("f-qtype", "全部题型", collect("题型"));
        populateTopicOptions();
        fillSelect("f-origin", "全部来源类型", collect("来源类型"));
        fillSelect("f-scope", "全部考情", collect("有没有可能考"));
        fillSelect("f-tested", "全部实考状态", collect("是否考察过"));
    }

    function populateTopicOptions() {
        const subject = $("f-subject").value;
        const items = bank.questions.filter(q => !subject || q["学科"] === subject);
        fillSelect("f-topic", "全部核心专题", [...new Set(items.flatMap(topicsOf))].sort((a, b) => a.localeCompare(b, "zh-CN")));
    }

    function isDraftDirty() {
        if (!currentId || !draftQuestion) return false;
        if (rawJsonDirty || dirtyJsonFields.size > 0) return true;
        const saved = workingMap.get(currentId);
        return !deepEqual(draftQuestion, saved);
    }

    function updateMoreFiltersBadge() {
        const active = MORE_FILTER_IDS.filter(id => Boolean($(id)?.value)).length;
        const badge = $("more-filters-count");
        if (badge) {
            badge.textContent = String(active);
            badge.hidden = active === 0;
        }
        const anyFilter = FILTER_IDS.some(id => Boolean($(id)?.value?.trim()));
        if ($("btn-reset-filters")) $("btn-reset-filters").hidden = !anyFilter;
    }

    function updateNavButtons() {
        const idx = filtered.findIndex(q => q["编号"] === currentId);
        if ($("btn-prev")) $("btn-prev").disabled = idx <= 0;
        if ($("btn-next")) $("btn-next").disabled = idx === -1 || idx >= filtered.length - 1;
    }

    function stepQuestion(delta) {
        if (!filtered.length) return;
        const idx = filtered.findIndex(q => q["编号"] === currentId);
        const targetIdx = idx === -1 ? 0 : idx + delta;
        if (targetIdx < 0 || targetIdx >= filtered.length) return;
        selectQuestion(filtered[targetIdx]["编号"]);
    }

    function applyFilters(keepVisible = false) {
        const kw = $("q-search").value.trim().toLowerCase();
        const fSubj = $("f-subject").value;
        const fType = $("f-qtype").value;
        const fTopic = $("f-topic").value;
        const fOrigin = $("f-origin").value;
        const fScope = $("f-scope").value;
        const fTested = $("f-tested").value;
        const fMod = $("f-modified").value;

        filtered = bank.questions.filter(q => {
            if (fSubj && q["学科"] !== fSubj) return false;
            if (fType && q["题型"] !== fType) return false;
            if (fTopic && !topicsOf(q).includes(fTopic)) return false;
            if (fOrigin && q["来源类型"] !== fOrigin) return false;
            if (fScope && q["有没有可能考"] !== fScope) return false;
            if (fTested && q["是否考察过"] !== fTested) return false;
            const hasRemote = remoteOverrides.has(q["编号"]);
            if (fMod === "edited" && !hasRemote) return false;
            if (fMod === "unedited" && hasRemote) return false;
            if (kw) {
                const hay = [
                    q["编号"], q["题干"], q["来源"], q["指定考点"],
                    q["备注"], q["核对说明"], q["检索转录"],
                    ...topicsOf(q),
                    ...(Array.isArray(q["考点标签"]) ? q["考点标签"] : []),
                    ...(Array.isArray(q["模块"]) ? q["模块"] : []),
                ].join("\n").toLowerCase();
                if (!hay.includes(kw)) return false;
            }
            return true;
        });

        visibleCount = keepVisible ? Math.max(PAGE_SIZE, visibleCount) : PAGE_SIZE;
        updateMoreFiltersBadge();
        renderList();
        updateNavButtons();
    }

    function updateActiveListItem() {
        for (const btn of $("q-list").querySelectorAll(".q-item")) {
            btn.classList.toggle("active", btn.dataset.qid === currentId);
        }
    }

    function renderList() {
        const host = $("q-list");
        host.replaceChildren();
        const slice = filtered.slice(0, visibleCount);
        $("list-count").textContent = `匹配 ${filtered.length} / ${bank.questions.length} 题`;
        for (const q of slice) {
            const qid = q["编号"];
            const btn = document.createElement("button");
            btn.type = "button";
            btn.className = "q-item" + (qid === currentId ? " active" : "");
            btn.dataset.qid = qid;

            const head = document.createElement("div");
            head.className = "q-item-head";
            const idEl = document.createElement("span");
            idEl.className = "q-id";
            idEl.textContent = qid;
            const tags = document.createElement("span");
            tags.className = "q-tags";
            if (remoteOverrides.has(qid)) {
                const eb = document.createElement("span");
                eb.className = "badge edited";
                eb.textContent = "已改";
                tags.append(eb);
            }
            const tb = document.createElement("span");
            tb.className = "badge accent";
            tb.textContent = `${q["学科"] || ""}·${q["题型"] || ""}`;
            tags.append(tb);
            head.append(idEl, tags);

            const snip = document.createElement("div");
            snip.className = "q-snippet";
            snip.textContent = String(q["题干"] || q["检索转录"] || "（无文本题干）").replace(/\s+/g, " ");

            btn.append(head, snip);
            btn.addEventListener("click", () => selectQuestion(qid));
            host.append(btn);
        }
        const more = $("btn-load-more");
        more.hidden = visibleCount >= filtered.length;
        if (!more.hidden) {
            more.textContent = `加载更多（剩余 ${filtered.length - visibleCount} 题）`;
        }
    }

    function ensureSelectValue(sel, value) {
        const str = value == null ? "" : String(value);
        for (const o of Array.from(sel.options || [])) {
            if (o.dataset?.dynamic === "1") o.remove?.();
        }
        if (str && !Array.from(sel.options || []).some(o => o.value === str)) {
            const opt = new Option(str + "（现有值）", str);
            if (opt.dataset) opt.dataset.dynamic = "1";
            else opt.dataset = { dynamic: "1" };
            sel.append(opt);
        }
        sel.value = str;
    }

    function revokeAssetUrls() {
        assetLoadSeq++;
        while (activeAssetUrls.length) {
            URL.revokeObjectURL(activeAssetUrls.pop());
        }
        $("asset-gallery").replaceChildren();
        $("asset-gallery").hidden = true;
        if ($("asset-dialog")?.open) $("asset-dialog").close?.();
    }

    function updateAssetButtonLabel() {
        const btn = $("btn-load-assets");
        if (!btn || !draftQuestion) return;
        const count = collectAssetKeysForQuestion(draftQuestion).length;
        btn.hidden = count === 0;
        btn.disabled = count === 0;
        if (count > 0) btn.textContent = `预览配图/原页 (${count})`;
    }

    function selectQuestion(qid, skipGuard = false) {
        if (!skipGuard && qid !== currentId && isDraftDirty()) {
            if (!confirm(`题目 ${currentId} 有未保存修改，确定放弃改动并切换吗？`)) return;
        }
        const target = workingMap.get(qid);
        if (!target) return;
        currentId = qid;
        draftQuestion = deepClone(target);
        revokeAssetUrls();
        $("editor-empty").hidden = true;
        $("editor-body").hidden = false;
        fillFormFromDraft();
        updateActiveListItem();
        updateNavButtons();
    }

    function fillFormFromDraft() {
        const q = draftQuestion;
        $("ed-title").textContent = q["编号"];
        const meta = remoteOverrides.get(q["编号"]);
        $("ed-patch-badge").hidden = !meta;
        $("btn-revert-remote").hidden = !meta;
        $("ed-meta").textContent = meta
            ? `在线补丁最后更新：${dateFmt.format(meta.updatedAt)}${meta.updatedBy ? " · " + meta.updatedBy : ""}（修改字段：${Object.keys(meta.patch).join("、")}）`
            : "当前显示为打包原版内容";

        for (const key of STR_FIELDS) {
            const el = $("field-" + key);
            if (!el) continue;
            if (el.tagName === "SELECT") ensureSelectValue(el, q[key]);
            else el.value = q[key] == null ? "" : String(q[key]);
        }

        for (const key of ARR_FIELDS) {
            const el = $("arr-" + key);
            if (!el) continue;
            const val = Array.isArray(q[key]) ? q[key] : [];
            el.value = val.join(", ");
        }

        for (const item of JSON_FIELDS) {
            const el = $("json-" + item.key);
            if (!el) continue;
            const val = q[item.key] !== undefined ? q[item.key] : item.fallback;
            el.value = JSON.stringify(val, null, 2);
        }

        dirtyJsonFields.clear();
        syncRawJsonView();
        updateAssetButtonLabel();
        updateStemPreview(false);
        scheduleMathPreview(30);
        updateDirtyIndicator();
    }

    function syncRawJsonView() {
        $("raw-json").value = JSON.stringify(draftQuestion, null, 2);
        rawJsonDirty = false;
    }

    function updateDirtyIndicator() {
        const dirty = isDraftDirty();
        $("ed-dirty-badge").hidden = !dirty;
        $("btn-discard").disabled = !dirty;
    }

    function parseArrayText(raw, key) {
        const parts = String(raw || "")
            .split(/[\n,，]+/)
            .map(s => s.trim())
            .filter(Boolean);
        if (NUM_ARR_FIELDS.has(key)) {
            return parts.map(s => {
                const n = Number(s);
                if (!Number.isFinite(n)) throw new Error(`「${key}」必须为数字，发现无效值：${s}`);
                return Math.trunc(n);
            });
        }
        if (MIXED_NUM_ARR_FIELDS.has(key)) {
            return parts.map(s => (/^-?\d+$/.test(s) ? Number(s) : s));
        }
        return parts;
    }

    function isEmptyValue(val) {
        if (val === "" || val === null || val === undefined) return true;
        if (Array.isArray(val)) return val.length === 0;
        if (typeof val === "object") return Object.keys(val).length === 0;
        return false;
    }

    function assignOptionalAware(key, val) {
        const baseObj = originalMap.get(currentId);
        if (
            OPTIONAL_FIELDS.has(key) &&
            baseObj &&
            !Object.prototype.hasOwnProperty.call(baseObj, key) &&
            isEmptyValue(val)
        ) {
            delete draftQuestion[key];
        } else {
            draftQuestion[key] = val;
        }
    }

    function mergeRawJsonIfDirty() {
        if (!rawJsonDirty) return true;
        try {
            const parsed = JSON.parse($("raw-json").value);
            if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
                throw new Error("完整 JSON 必须是对象。");
            }
            if (parsed["编号"] !== currentId) {
                throw new Error(`不允许通过修改「编号」改变主键（必须保持为 ${currentId}）。`);
            }
            draftQuestion = parsed;
            rawJsonDirty = false;
            return true;
        } catch (err) {
            setStatus("完整 JSON 有未修正错误，请先修正或点击「应用 JSON 到表单」：" + err.message, "err");
            return false;
        }
    }

    function updateStrField(key) {
        if (!draftQuestion) return;
        const el = $("field-" + key);
        if (!el || !mergeRawJsonIfDirty()) return;
        assignOptionalAware(key, el.value);
        syncRawJsonView();
        updateDirtyIndicator();
    }

    function updateArrField(key, throwOnError = false, silent = false) {
        if (!draftQuestion) return false;
        const el = $("arr-" + key);
        if (!el || !mergeRawJsonIfDirty()) return false;
        try {
            assignOptionalAware(key, parseArrayText(el.value, key));
            syncRawJsonView();
            updateDirtyIndicator();
            return true;
        } catch (err) {
            if (throwOnError) throw err;
            if (!silent) setStatus(err.message, "err");
            return false;
        }
    }

    function updateJsonField(item, throwOnError = false) {
        if (!draftQuestion) return false;
        const el = $("json-" + item.key);
        if (!el || !mergeRawJsonIfDirty()) return false;
        const raw = el.value.trim();
        try {
            const parsed = raw ? JSON.parse(raw) : deepClone(item.fallback);
            assignOptionalAware(item.key, parsed);
            dirtyJsonFields.delete(item.key);
            syncRawJsonView();
            updateDirtyIndicator();
            return true;
        } catch (err) {
            const wrapped = new Error(`「${item.key}」不是合法的 JSON：${err.message}`);
            if (throwOnError) throw wrapped;
            setStatus(wrapped.message, "err");
            return false;
        }
    }

    function readFormIntoDraft() {
        if (!draftQuestion) return;
        for (const key of STR_FIELDS) {
            const el = $("field-" + key);
            if (el) assignOptionalAware(key, el.value);
        }
        for (const key of ARR_FIELDS) {
            const el = $("arr-" + key);
            if (el) assignOptionalAware(key, parseArrayText(el.value, key));
        }
        for (const item of JSON_FIELDS) {
            const el = $("json-" + item.key);
            if (!el) continue;
            const raw = el.value.trim();
            try {
                assignOptionalAware(item.key, raw ? JSON.parse(raw) : deepClone(item.fallback));
                dirtyJsonFields.delete(item.key);
            } catch (err) {
                throw new Error(`「${item.key}」不是合法的 JSON：${err.message}`);
            }
        }
        syncRawJsonView();
        updateDirtyIndicator();
    }

    function loadExternalScript(src) {
        return new Promise((resolve, reject) => {
            const s = document.createElement("script");
            s.src = src;
            s.onload = () => resolve();
            s.onerror = () => reject(new Error("script load failed: " + src));
            document.head.append(s);
        });
    }

    function loadKatex() {
        if (window.renderMathInElement) return Promise.resolve(true);
        if (katexLoader) return katexLoader;
        const bases = [
            "https://cdn.jsdelivr.net/npm/katex@0.16.11/dist",
            "https://unpkg.com/katex@0.16.11/dist",
        ];
        katexLoader = (async () => {
            for (const base of bases) {
                try {
                    const css = document.createElement("link");
                    css.rel = "stylesheet";
                    css.href = `${base}/katex.min.css`;
                    document.head.append(css);
                    await loadExternalScript(`${base}/katex.min.js`);
                    await loadExternalScript(`${base}/contrib/auto-render.min.js`);
                    if (window.renderMathInElement) return true;
                } catch {}
            }
            katexLoader = null;
            return false;
        })();
        return katexLoader;
    }

    function scheduleMathPreview(delay = 200) {
        if (mathTimer) clearTimeout(mathTimer);
        mathTimer = setTimeout(() => {
            mathTimer = null;
            const text = $("field-题干")?.value || "";
            const hasMath = /(\$|\\\(|\\\[)/.test(text);
            updateStemPreview(hasMath || Boolean(window.renderMathInElement));
        }, delay);
    }

    async function updateStemPreview(loadMath = true) {
        const box = $("stem-preview");
        const text = $("field-题干").value || "（题干为空）";
        box.textContent = text;
        if (!loadMath && !window.renderMathInElement) return;
        const ok = await loadKatex();
        if (!ok || !window.renderMathInElement) return;
        try {
            window.renderMathInElement(box, {
                delimiters: [
                    { left: "$$", right: "$$", display: true },
                    { left: "\\[", right: "\\]", display: true },
                    { left: "$", right: "$", display: false },
                    { left: "\\(", right: "\\)", display: false },
                ],
                throwOnError: false,
                strict: "ignore",
            });
        } catch {}
    }

    function collectAssetKeysForQuestion(q) {
        const keys = [];
        const seenKeys = new Set();
        const seenPaths = new Set();
        const addKey = k => {
            if (!k || seenKeys.has(k)) return;
            const rel = bank.assetPaths?.[k];
            if (!rel || seenPaths.has(rel)) return;
            seenKeys.add(k);
            seenPaths.add(rel);
            keys.push(k);
        };
        const qid = q["编号"];
        if (Array.isArray(bank.scans?.[qid])) {
            for (const k of bank.scans[qid]) addKey(k);
        }
        if (Array.isArray(bank.figures?.[qid])) {
            for (const k of bank.figures[qid]) addKey(k);
        }
        if (Array.isArray(q["配图文件"])) {
            for (const f of q["配图文件"]) {
                const name = String(f).replace(/^assets\//, "");
                for (const [k, path] of Object.entries(bank.assetPaths || {})) {
                    if (path === f || path.endsWith("/" + name)) addKey(k);
                }
            }
        }
        if (Array.isArray(q["图文附件"])) {
            for (const link of q["图文附件"]) {
                const attKey = link?.["附件"];
                if (!attKey) continue;
                const pages = bank.previews?.[attKey];
                if (pages && typeof pages === "object") {
                    const wanted = Array.isArray(link["页码或位置"]) ? link["页码或位置"] : [];
                    for (const p of wanted) {
                        if (pages[p]) addKey(pages[p]);
                    }
                    if (!wanted.length) {
                        const first = Object.values(pages)[0];
                        if (first) addKey(first);
                    }
                } else if (bank.assetPaths?.[attKey] && /\.(webp|png|jpe?g)$/i.test(bank.assetPaths[attKey])) {
                    addKey(attKey);
                }
            }
        }
        return keys;
    }

    async function loadQuestionAssets() {
        if (!draftQuestion) return;
        revokeAssetUrls();
        const seq = assetLoadSeq;
        const keys = collectAssetKeysForQuestion(draftQuestion);
        const gallery = $("asset-gallery");
        const btn = $("btn-load-assets");
        if (!keys.length) {
            setStatus("这道题没有可解密预览的图片/原页附件。", "");
            return;
        }
        if (btn) {
            btn.disabled = true;
            btn.textContent = "加载中…";
        }
        gallery.hidden = false;
        setStatus(`正在解密 ${keys.length} 个图片资源…`);
        let loaded = 0;
        try {
            for (const k of keys.slice(0, 8)) {
                if (seq !== assetLoadSeq) return;
                const rel = bank.assetPaths?.[k];
                if (!rel) continue;
                try {
                    const buf = await decryptAssetBytes(rel);
                    if (seq !== assetLoadSeq) return;
                    const ext = rel.split(".").pop().toLowerCase();
                    const mime = { webp: "image/webp", png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg" }[ext] || "image/png";
                    const url = URL.createObjectURL(new Blob([buf], { type: mime }));
                    if (seq !== assetLoadSeq) {
                        URL.revokeObjectURL(url);
                        return;
                    }
                    activeAssetUrls.push(url);

                    const card = document.createElement("div");
                    card.className = "asset-card";
                    const img = document.createElement("img");
                    img.src = url;
                    img.alt = rel;
                    img.title = "点击查看大图";
                    img.addEventListener("click", () => {
                        if (!$("asset-dialog")) return;
                        $("asset-dialog-title").textContent = rel;
                        $("asset-dialog-img").src = url;
                        $("asset-dialog").showModal?.();
                    });
                    const cap = document.createElement("div");
                    cap.className = "caption";
                    cap.textContent = rel;
                    card.append(img, cap);
                    gallery.append(card);
                    loaded++;
                } catch (err) {
                    console.error(err);
                }
            }
            if (seq === assetLoadSeq) {
                setStatus(`已解密并显示 ${loaded} 张关联图片。`, "ok");
            }
        } finally {
            if (seq === assetLoadSeq) updateAssetButtonLabel();
        }
    }

    async function saveCurrentQuestion() {
        if (!draftQuestion || !currentId) return;
        try {
            if (rawJsonDirty) {
                const parsed = JSON.parse($("raw-json").value);
                if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
                    throw new Error("完整 JSON 必须是对象。");
                }
                if (parsed["编号"] !== currentId) {
                    throw new Error(`不允许通过修改「编号」改变主键（必须保持为 ${currentId}）。`);
                }
                draftQuestion = parsed;
                fillFormFromDraft();
            } else {
                readFormIntoDraft();
            }
        } catch (err) {
            setStatus(err.message, "err");
            return;
        }
        if (draftQuestion["编号"] !== currentId) {
            setStatus("不允许通过修改「编号」改变主键，如需改号请在源文件处理。", "err");
            draftQuestion["编号"] = currentId;
            syncRawJsonView();
            return;
        }
        if (typeof draftQuestion["核心专题"] !== "string" || !draftQuestion["核心专题"].trim() || /[\n,，]/.test(draftQuestion["核心专题"])) {
            setStatus("请填写一个非空的核心专题。", "err");
            return;
        }
        draftQuestion["核心专题"] = draftQuestion["核心专题"].trim();

        const baseObj = originalMap.get(currentId);
        const patch = computePatch(baseObj, draftQuestion);
        const patchKey = overridesApi.encodeOverrideKey(currentId);
        const btn = $("btn-save");
        btn.disabled = true;

        try {
            if (!Object.keys(patch).length) {
                if (remoteOverrides.has(currentId)) {
                    await requestDB("questionBankOverrides/" + encodeURIComponent(release) + "/" + patchKey, "DELETE");
                    remoteOverrides.delete(currentId);
                    const working = workingMap.get(currentId);
                    Object.keys(working).forEach(k => delete working[k]);
                    Object.assign(working, deepClone(baseObj));
                    overridesApi.syncShortcutIndex?.(bank, working);
                    updateHeaderStats();
                    populateFilterOptions();
                    fillFormFromDraft();
                    applyFilters(true);
                    setStatus(`题目 ${currentId} 与打包原版一致，已清除线上补丁。`, "ok");
                } else {
                    setStatus("当前题目与打包原版一致，无需保存。", "");
                }
                return;
            }

            const now = Date.now();
            const { record } = await overridesApi.encryptOverridePayload(aesKey, release, currentId, patch, now, alias);
            if (record.cipher.length > 160000) {
                throw new Error("单题在线补丁密文超过 160KB 上限，请精简修改内容或回私有仓打包更新。");
            }
            await requestDB("questionBankOverrides/" + encodeURIComponent(release) + "/" + patchKey, "PUT", record);

            const working = workingMap.get(currentId);
            for (const k of Object.keys(working)) {
                if (!Object.prototype.hasOwnProperty.call(draftQuestion, k)) delete working[k];
            }
            Object.assign(working, deepClone(draftQuestion));
            overridesApi.syncShortcutIndex?.(bank, working);

            remoteOverrides.set(currentId, { patchKey, updatedAt: now, updatedBy: alias, patch });
            updateHeaderStats();
            populateFilterOptions();
            fillFormFromDraft();
            applyFilters(true);
            setStatus(`已加密保存 ${currentId} 的 ${Object.keys(patch).length} 处属性修改，学生端刷新即生效。`, "ok");
        } catch (err) {
            setStatus("保存失败：" + err.message, "err");
        } finally {
            btn.disabled = false;
        }
    }

    async function revertRemoteOverride() {
        if (!currentId || !remoteOverrides.has(currentId)) return;
        if (!confirm(`确定删除 ${currentId} 的线上修改补丁，将其还原为打包原版吗？`)) return;
        const patchKey = overridesApi.encodeOverrideKey(currentId);
        const btn = $("btn-revert-remote");
        btn.disabled = true;
        try {
            await requestDB("questionBankOverrides/" + encodeURIComponent(release) + "/" + patchKey, "DELETE");
            remoteOverrides.delete(currentId);
            const baseObj = deepClone(originalMap.get(currentId));
            const working = workingMap.get(currentId);
            for (const k of Object.keys(working)) delete working[k];
            Object.assign(working, baseObj);
            overridesApi.syncShortcutIndex?.(bank, working);
            draftQuestion = deepClone(baseObj);
            updateHeaderStats();
            populateFilterOptions();
            fillFormFromDraft();
            applyFilters(true);
            setStatus(`已删除 ${currentId} 的线上补丁并还原为原版。`, "ok");
        } catch (err) {
            setStatus("还原失败：" + err.message, "err");
        } finally {
            btn.disabled = false;
        }
    }

    function downloadJson(filename, data) {
        const blob = new Blob([JSON.stringify(data, null, 2) + "\n"], { type: "application/json;charset=utf-8" });
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url;
        a.download = filename;
        a.click();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
    }

    function enterWorkspaceMode() {
        $("login").hidden = true;
        $("workspace").hidden = false;
        $("exit").hidden = false;
        if ($("export-menu")) {
            $("export-menu").hidden = false;
            $("export-menu").open = false;
        }
        $("btn-export-patches").hidden = false;
        $("btn-export-bank").hidden = false;
        if (expiryTimer) clearTimeout(expiryTimer);
        const remaining = Math.max(0, (session?.sessionExpiresAt || 0) - Date.now());
        expiryTimer = setTimeout(() => expireSession(), remaining);
    }

    $("sign-in-as").textContent = "管理员账号：" + alias;

    $("sign-in").addEventListener("submit", async event => {
        event.preventDefault();
        const go = event.submitter;
        go.disabled = true;
        setStatus("正在登录验证…");
        try {
            const password = $("password").value.trim();
            $("password").value = "";
            let r;
            try {
                r = await fetch(signURL, {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({ email: alias, password, returnSecureToken: true }),
                    cache: "no-store",
                    referrerPolicy: "no-referrer",
                });
            } catch {
                throw new Error("无法连接 Firebase 验证服务（identitytoolkit.googleapis.com），请检查网络环境。");
            }
            if (!r.ok) {
                const detail = await r.json().catch(() => ({}));
                const code = String(detail?.error?.message || "").split(" ")[0];
                throw new Error((LOGIN_ERRORS[code] || ("登录失败（" + (code || "响应异常") + "）")) + "（账号：" + alias + "）");
            }
            const d = await r.json();
            const now = Date.now();
            session = {
                id: d.idToken,
                refresh: d.refreshToken,
                until: now + 1000 * Number(d.expiresIn),
                sessionExpiresAt: now + SESSION_TTL_MS,
                email: alias,
            };
            saveSession(session);
            await loadQuestionBank();
            enterWorkspaceMode();
        } catch (err) {
            clearSession();
            session = null;
            setStatus(err.message, "err");
        } finally {
            go.disabled = false;
        }
    });

    for (const id of FILTER_IDS) {
        if (id === "q-search") {
            $(id).addEventListener("input", () => {
                if (searchTimer) clearTimeout(searchTimer);
                searchTimer = setTimeout(() => applyFilters(false), 150);
            });
        } else {
            $(id).addEventListener("change", () => {
                if (id === "f-subject") populateTopicOptions();
                applyFilters(false);
            });
        }
    }

    $("btn-reset-filters").addEventListener("click", () => {
        if (searchTimer) { clearTimeout(searchTimer); searchTimer = null; }
        for (const id of FILTER_IDS) {
            $(id).value = "";
        }
        applyFilters(false);
    });

    $("btn-load-more").addEventListener("click", () => {
        visibleCount += PAGE_SIZE;
        renderList();
    });

    for (const key of STR_FIELDS) {
        const el = $("field-" + key);
        if (!el) continue;
        el.addEventListener("input", () => {
            updateStrField(key);
            if (key === "题干") {
                updateStemPreview(false);
                scheduleMathPreview(200);
            }
        });
        el.addEventListener("change", () => updateStrField(key));
    }

    for (const key of ARR_FIELDS) {
        const el = $("arr-" + key);
        if (!el) continue;
        el.addEventListener("input", () => updateArrField(key, false, true));
        el.addEventListener("change", () => {
            if (updateArrField(key)) setStatus("", "");
        });
    }

    for (const item of JSON_FIELDS) {
        const el = $("json-" + item.key);
        if (!el) continue;
        el.addEventListener("input", () => {
            dirtyJsonFields.add(item.key);
            updateDirtyIndicator();
        });
        el.addEventListener("change", () => {
            if (updateJsonField(item)) setStatus("", "");
        });
    }

    $("raw-json").addEventListener("input", () => {
        rawJsonDirty = true;
        updateDirtyIndicator();
    });

    $("btn-apply-raw-json").addEventListener("click", () => {
        if (!draftQuestion) return;
        try {
            const parsed = JSON.parse($("raw-json").value);
            if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
                throw new Error("题目 JSON 必须是对象。");
            }
            if (parsed["编号"] !== currentId) {
                throw new Error(`不允许修改「编号」（必须保持为 ${currentId}）。`);
            }
            draftQuestion = parsed;
            fillFormFromDraft();
            setStatus("已将完整 JSON 同步到表单，请点击「保存并生效」写入云端。", "ok");
        } catch (err) {
            setStatus("JSON 解析失败：" + err.message, "err");
        }
    });

    $("btn-prev")?.addEventListener("click", () => stepQuestion(-1));
    $("btn-next")?.addEventListener("click", () => stepQuestion(1));
    $("btn-render-math")?.addEventListener("click", () => updateStemPreview(true));
    $("btn-load-assets").addEventListener("click", loadQuestionAssets);
    $("btn-save").addEventListener("click", saveCurrentQuestion);
    $("btn-discard").addEventListener("click", () => {
        if (!currentId) return;
        draftQuestion = deepClone(workingMap.get(currentId));
        fillFormFromDraft();
        setStatus("已撤销未保存修改。", "");
    });
    $("btn-revert-remote").addEventListener("click", revertRemoteOverride);

    $("asset-dialog-close")?.addEventListener("click", () => $("asset-dialog")?.close?.());
    $("asset-dialog")?.addEventListener("click", e => {
        if (e.target === $("asset-dialog")) $("asset-dialog").close?.();
    });

    document.addEventListener?.("click", e => {
        const menu = $("export-menu");
        if (menu?.open && !menu.contains(e.target)) menu.open = false;
    });

    window.addEventListener?.("keydown", e => {
        if ((e.ctrlKey || e.metaKey) && String(e.key || "").toLowerCase() === "s" && !$("workspace").hidden && currentId) {
            e.preventDefault();
            saveCurrentQuestion();
        }
    });

    window.addEventListener?.("hashchange", () => {
        const nextQid = getHashQuestionId();
        if (nextQid && nextQid !== currentId && workingMap.has(nextQid)) {
            selectQuestion(nextQid);
        }
    });

    $("btn-export-patches").addEventListener("click", () => {
        if ($("export-menu")) $("export-menu").open = false;
        const overrides = {};
        for (const [qid, meta] of remoteOverrides.entries()) {
            overrides[qid] = {
                updatedAt: meta.updatedAt,
                updatedBy: meta.updatedBy,
                patch: meta.patch,
            };
        }
        downloadJson(`hust839-overrides-${new Date().toISOString().slice(0, 10)}.json`, {
            format: "hust839-overrides-v1",
            exportedAt: new Date().toISOString(),
            release,
            count: remoteOverrides.size,
            overrides,
        });
    });

    $("btn-export-bank").addEventListener("click", () => {
        if ($("export-menu")) $("export-menu").open = false;
        downloadJson(`hust839-question-bank-merged-${new Date().toISOString().slice(0, 10)}.json`, bank);
    });

    $("exit").addEventListener("click", () => {
        clearSession();
        if (expiryTimer) { clearTimeout(expiryTimer); expiryTimer = null; }
        session = null;
        location.reload();
    });

    window.addEventListener("beforeunload", event => {
        if (isDraftDirty()) {
            event.preventDefault();
            event.returnValue = "";
        }
    });

    (async function restoreSession() {
        const saved = readSavedSession();
        if (!saved) return;
        session = saved;
        $("login").hidden = true;
        setStatus("正在恢复登录会话并加载题库…");
        try {
            await loadQuestionBank();
            enterWorkspaceMode();
        } catch (err) {
            expireSession("上次登录已失效或加载失败：" + err.message);
        }
    })();
})();
