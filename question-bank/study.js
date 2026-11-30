"use strict";
/**
 * 839 题库 · 个人做题记忆
 * 本地优先：每次操作立刻写入 localStorage，保证零延迟；
 * 升级版通行证通过 RTDB REST 自动同步到 bankPersonalPasses/{pass}/bankMemory；
 * 常规版通行证与限时链接纯存本机浏览器，支持 JSON 导出/导入备份。
 */
(() => {
    const STORE = "hust839-bank-memory";
    const ADMIN_SESSION_STORE = "hust839-admin-session";
    const PUSH_DELAY = 1500;
    const FEEDBACK_CATEGORIES = [
        "题干错别字/漏字",
        "公式显示有误",
        "配图或原页有误",
        "学科/题型/考情有误",
        "其他修改意见",
    ];

    const memory = new Map();
    const pending = new Set();
    const listeners = new Set();
    let scope = "";
    let timer = 0;
    let syncing = false;
    let available = true;

    function selectScope() {
        const passScope = window.qbankPersonalPass?.storageScope;
        const next = passScope ? STORE + ":pass:" + passScope : STORE;
        if (next === scope) return;
        scope = next;
        clearTimeout(timer);
        memory.clear();
        pending.clear();
        try {
            const saved = JSON.parse(localStorage.getItem(scope) || "{}");
            for (const [id, item] of Object.entries(saved || {})) {
                if (item && typeof item === "object") memory.set(id, normalizeEntry(item));
            }
        } catch { /* 浏览器存储不可用时保留当前会话 */ }
    }

    function normalizeEntry(item) {
        const state = item.state === "mastered" || item.state === "wrong" ? item.state : "";
        return {
            state,
            star: item.star === true,
            note: typeof item.note === "string" ? item.note.slice(0, 4000) : "",
            updatedAt: Number(item.updatedAt) || 0,
        };
    }

    function blank() {
        return { state: "", star: false, note: "", updatedAt: 0 };
    }

    function entry(id) {
        selectScope();
        return memory.get(id) || blank();
    }

    function isEmpty(value) {
        return !value.state && !value.star && !value.note.trim();
    }

    function persist() {
        if (!available) return;
        try {
            const plain = Object.create(null);
            for (const [id, value] of memory) {
                plain[id] = value;
            }
            if (Object.keys(plain).length) localStorage.setItem(scope, JSON.stringify(plain));
            else localStorage.removeItem(scope);
        } catch {
            available = false;
        }
    }

    function emit() {
        for (const subscriber of [...listeners]) {
            if (!subscriber.panel.isConnected) {
                listeners.delete(subscriber);
                continue;
            }
            try { subscriber.paint(); } catch (error) { console.error(error); }
        }
    }

    function isPaidPass() {
        return Boolean(window.qbankPersonalPass && window.qbankPersonalPass.tier !== "free");
    }

    function isFreePass() {
        return Boolean(window.qbankPersonalPass && window.qbankPersonalPass.tier === "free");
    }

    function notifyChange(id) {
        try {
            window.dispatchEvent(new CustomEvent("qbank-study-change", { detail: { id: id || "" } }));
        } catch {}
    }

    function write(id, patch) {
        const next = { ...entry(id), ...patch, updatedAt: Math.max(Date.now(), entry(id).updatedAt + 1) };
        if (isEmpty(next)) memory.delete(id);
        else memory.set(id, next);
        persist();
        if (isPaidPass()) {
            pending.add(id);
            schedulePush();
        }
        notifyChange(id);
        return next;
    }

    function toggleState(id, key) {
        const next = entry(id).state === key ? "" : key;
        return write(id, { state: next });
    }

    function toggleStar(id) {
        return write(id, { star: !entry(id).star });
    }

    function schedulePush() {
        clearTimeout(timer);
        timer = setTimeout(push, PUSH_DELAY);
    }

    async function push() {
        selectScope();
        if (!pending.size || syncing || !isPaidPass()) return;
        syncing = true;
        const work = [...pending].map(id => [id, memory.get(id) || null]);
        pending.clear();
        try {
            const payload = {};
            for (const [id, value] of work) payload[id] = value ? value : null;
            const ok = await window.qbankPersonalPass.patchMemory(payload);
            if (ok === null || ok === false) throw new Error("通行证云端写入被拒绝");
            setStatus("");
        } catch (error) {
            if (isPaidPass()) {
                for (const [id] of work) pending.add(id);
                setStatus("云端同步失败：" + (error.message || "网络异常"), "warn");
            }
        } finally {
            syncing = false;
            if (pending.size) schedulePush();
        }
    }

    function flush() {
        clearTimeout(timer);
        if (!pending.size) return Promise.resolve();
        if (isPaidPass()) {
            return push();
        }
        pending.clear();
        return Promise.resolve();
    }

    async function pull() {
        selectScope();
        if (!isPaidPass()) {
            setStatus(isFreePass()
                ? "常规版 · 进度保存在本机浏览器，可在顶部“学习进度”导出备份。"
                : "记忆只保存在本机浏览器，可在顶部“学习进度”导出备份。", "warn");
            return;
        }
        let cloud;
        try {
            cloud = (await window.qbankPersonalPass.readMemory()) || {};
        } catch (error) {
            setStatus("云端记忆读取失败：" + (error.message || "网络异常"), "warn");
            return;
        }
        for (const id of new Set([...Object.keys(cloud), ...memory.keys()])) {
            const remote = cloud[id] ? normalizeEntry(cloud[id]) : null;
            const local = memory.get(id);
            if (remote && (!local || remote.updatedAt >= local.updatedAt)) {
                if (isEmpty(remote)) memory.delete(id);
                else memory.set(id, remote);
                pending.delete(id);
            } else if (local && !isEmpty(local)) {
                pending.add(id);
            }
        }
        persist();
        if (pending.size) schedulePush();
        setStatus("");
        emit();
        notifyChange("");
        if (typeof window.qbankRefresh === "function") window.qbankRefresh();
    }

    function setStatus(text, kind) {
        for (const node of document.querySelectorAll("[data-memory-status]")) {
            node.textContent = text;
            if (kind) node.dataset.kind = kind;
            else delete node.dataset.kind;
        }
    }

    function match(id, value) {
        const cur = entry(id);
        if (value === "mastered") return cur.state === "mastered";
        if (value === "wrong") return cur.state === "wrong";
        if (value === "star") return cur.star === true;
        if (value === "note") return Boolean(cur.note.trim());
        if (value === "unmarked") return isEmpty(cur);
        return true;
    }

    function decorate(button, id) {
        const cur = entry(id);
        if (cur.state === "wrong" || cur.star || cur.state === "mastered") {
            const dot = document.createElement("span");
            dot.className = "mem-dot" + (cur.state === "wrong" ? "" : cur.state === "mastered" ? " mastered" : " star");
            dot.title = cur.state === "wrong" ? "错题" : cur.state === "mastered" ? "已掌握" : "已收藏";
            button.append(dot);
        }
    }

    const LABELS = [
        { key: "mastered", text: "已掌握", title: "标记为已掌握" },
        { key: "wrong", text: "错题待重做", title: "标记为错题，加入待重做" },
    ];

    function hasActiveAdminSession() {
        try {
            const saved = JSON.parse(localStorage.getItem(ADMIN_SESSION_STORE) || "null");
            if (!saved || typeof saved !== "object") return false;
            return Boolean(saved.id && saved.refresh && Number.isFinite(saved.sessionExpiresAt) && saved.sessionExpiresAt > Date.now());
        } catch {
            return false;
        }
    }

    function getDatabaseUrl() {
        try {
            const raw = document.getElementById("internal-config")?.textContent;
            if (!raw) return "";
            const cfg = JSON.parse(raw);
            return typeof cfg.database === "string" ? cfg.database.replace(/\/+$/, "") : "";
        } catch {
            return "";
        }
    }

    function randomFeedbackId() {
        const bytes = crypto.getRandomValues(new Uint8Array(18));
        let bin = "";
        for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
        return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    }

    function ensureExtraStyles() {
        if (document.getElementById("qbank-study-extra-css")) return;
        const style = document.createElement("style");
        style.id = "qbank-study-extra-css";
        style.textContent =
            ".study-head-tools{display:inline-flex;align-items:center;gap:6px;flex-wrap:wrap}" +
            ".study-tool-btn,.study-admin-edit{border:1px solid var(--line,#cbd5e1);border-radius:6px;padding:2px 8px;background:#f8fafc;color:#334155;font-size:12px;font-weight:500;text-decoration:none;cursor:pointer;line-height:1.5}" +
            ".study-tool-btn:hover,.study-admin-edit:hover{background:#eff6ff;color:#1d4ed8;border-color:#93c5fd}" +
            ".study-admin-edit{background:#eff6ff;color:#1d4ed8;border-color:#bfdbfe}" +
            ":root[data-theme='dark'] .study-tool-btn,:root[data-theme='dark'] .study-admin-edit{background:#1e293b;border-color:#334155;color:#cbd5e1}" +
            "#qbank-feedback-dialog{border:1px solid #cbd5e1;border-radius:10px;padding:16px;width:min(460px,calc(100vw - 24px));max-width:100%;font:inherit;color:#17243a;background:#fff}" +
            "#qbank-feedback-dialog::backdrop{background:rgba(15,23,42,.52)}" +
            "#qbank-feedback-dialog form{display:grid;gap:10px}" +
            "#qbank-feedback-dialog label{display:grid;gap:4px;font-size:13px;color:#475569;font-weight:500}" +
            "#qbank-feedback-dialog select,#qbank-feedback-dialog textarea{font:inherit;padding:7px 9px;border:1px solid #cbd5e1;border-radius:6px;width:100%;box-sizing:border-box;background:#fff;color:inherit}" +
            "#qbank-feedback-dialog .fb-actions{display:flex;justify-content:flex-end;gap:8px;margin-top:2px}" +
            "#qbank-feedback-dialog button{font:inherit;padding:6px 12px;border-radius:6px;border:1px solid #cbd5e1;background:#fff;cursor:pointer}" +
            "#qbank-feedback-dialog button.primary{background:#2563eb;border-color:#2563eb;color:#fff}" +
            "#qbank-feedback-dialog button:disabled{opacity:.55;cursor:default}" +
            "#qbank-feedback-status{font-size:12.5px;min-height:18px;margin:0;color:#64748b}";
        document.head?.append(style);
    }

    function openFeedbackDialog(qid) {
        const dbUrl = getDatabaseUrl();
        if (!dbUrl) return;
        ensureExtraStyles();
        let dlg = document.getElementById("qbank-feedback-dialog");
        if (!dlg) {
            dlg = document.createElement("dialog");
            dlg.id = "qbank-feedback-dialog";
            const form = document.createElement("form");
            form.id = "qbank-feedback-form";
            form.noValidate = false;

            const titleRow = document.createElement("div");
            titleRow.style.cssText = "display:flex;justify-content:space-between;align-items:center;gap:8px";
            const strong = document.createElement("strong");
            strong.textContent = "题目纠错反馈";
            const qidTag = document.createElement("span");
            qidTag.id = "qbank-feedback-qid";
            qidTag.style.cssText = "font-size:12.5px;color:#475569;font-family:ui-monospace,Consolas,monospace";
            titleRow.append(strong, qidTag);

            const catLabel = document.createElement("label");
            catLabel.textContent = "问题类型";
            const catSel = document.createElement("select");
            catSel.id = "qbank-feedback-category";
            for (const item of FEEDBACK_CATEGORIES) {
                catSel.append(new Option(item, item));
            }
            catLabel.append(catSel);

            const detailLabel = document.createElement("label");
            detailLabel.textContent = "修改意见（仅管理员可见）";
            const detailBox = document.createElement("textarea");
            detailBox.id = "qbank-feedback-detail";
            detailBox.rows = 4;
            detailBox.maxLength = 1000;
            detailBox.required = true;
            detailBox.placeholder = "请描述哪里有误或建议如何修改…";
            detailLabel.append(detailBox);

            const statusEl = document.createElement("p");
            statusEl.id = "qbank-feedback-status";

            const actions = document.createElement("div");
            actions.className = "fb-actions";
            const cancelBtn = document.createElement("button");
            cancelBtn.type = "button";
            cancelBtn.id = "qbank-feedback-cancel";
            cancelBtn.textContent = "取消";
            cancelBtn.addEventListener("click", () => dlg.close?.());
            const submitBtn = document.createElement("button");
            submitBtn.type = "submit";
            submitBtn.id = "qbank-feedback-submit";
            submitBtn.className = "primary";
            submitBtn.textContent = "提交反馈";
            actions.append(cancelBtn, submitBtn);

            form.append(titleRow, catLabel, detailLabel, statusEl, actions);
            dlg.append(form);
            dlg.addEventListener("click", e => {
                if (e.target === dlg) dlg.close?.();
            });
            form.addEventListener("submit", async e => {
                e.preventDefault();
                const currentQid = dlg.dataset.qid || "";
                const category = catSel.value || FEEDBACK_CATEGORIES[0];
                const detail = detailBox.value.trim();
                if (!currentQid || !detail) {
                    statusEl.textContent = "请填写修改意见。";
                    statusEl.style.color = "#b42318";
                    return;
                }
                submitBtn.disabled = true;
                statusEl.textContent = "正在提交…";
                statusEl.style.color = "#64748b";
                try {
                    const targetDb = getDatabaseUrl();
                    const fbId = randomFeedbackId();
                    const resp = await fetch(`${targetDb}/bankQuestionFeedback/${fbId}.json`, {
                        method: "PUT",
                        headers: { "Content-Type": "application/json" },
                        body: JSON.stringify({
                            qid: currentQid.slice(0, 120),
                            category: category.slice(0, 30),
                            detail: detail.slice(0, 1000),
                            status: "open",
                            createdAt: Date.now(),
                        }),
                        cache: "no-store",
                        referrerPolicy: "no-referrer",
                    });
                    if (!resp.ok) {
                        throw new Error(resp.status === 401 || resp.status === 403
                            ? "反馈功能暂未开放（请确认已更新数据库规则）"
                            : "提交失败，请稍后重试");
                    }
                    statusEl.textContent = "已提交给管理员，感谢反馈。";
                    statusEl.style.color = "#166534";
                    detailBox.value = "";
                    setTimeout(() => { dlg.close?.(); }, 500);
                } catch (err) {
                    statusEl.textContent = err?.message || "提交失败，请检查网络。";
                    statusEl.style.color = "#b42318";
                } finally {
                    submitBtn.disabled = false;
                }
            });
            document.body.append(dlg);
        }
        dlg.dataset.qid = qid;
        document.getElementById("qbank-feedback-qid").textContent = qid;
        document.getElementById("qbank-feedback-detail").value = "";
        const st = document.getElementById("qbank-feedback-status");
        st.textContent = "";
        st.style.color = "#64748b";
        dlg.showModal?.();
    }

    function mount(marks, question) {
        const id = question["编号"];
        const panel = document.createElement("section");
        panel.className = "study-panel";
        const head = document.createElement("h3");
        head.append(document.createTextNode("做题笔记"));

        const tools = document.createElement("span");
        tools.className = "study-head-tools";
        let hasTools = false;
        if (getDatabaseUrl()) {
            ensureExtraStyles();
            const fbBtn = document.createElement("button");
            fbBtn.type = "button";
            fbBtn.className = "study-tool-btn";
            fbBtn.textContent = "纠错反馈";
            fbBtn.title = "仅管理员可见，不会公开显示";
            fbBtn.addEventListener("click", () => openFeedbackDialog(id));
            tools.append(fbBtn);
            hasTools = true;
        }
        if (hasActiveAdminSession()) {
            ensureExtraStyles();
            const editLink = document.createElement("a");
            editLink.className = "study-admin-edit";
            const target = new URL("manage/bank.html", location.href);
            target.hash = new URLSearchParams({ q: id }).toString();
            editLink.href = target.href;
            editLink.target = "_blank";
            editLink.rel = "noopener";
            editLink.textContent = "编辑这题";
            tools.append(editLink);
            hasTools = true;
        }
        if (hasTools) head.append(tools);

        panel.append(head);

        const area = document.createElement("textarea");
        area.placeholder = "写下思路、错因或要记住的结论（自动保存）";
        area.maxLength = 4000;
        area.value = entry(id).note;
        area.setAttribute("aria-label", "做题笔记");
        area.addEventListener("input", () => {
            write(id, { note: area.value });
            paint();
        });

        const hint = document.createElement("p");
        hint.className = "study-hint";
        hint.setAttribute("data-memory-status", "");

        panel.append(area, hint);

        function paint() {
            const cur = entry(id);
            if (area.value !== cur.note) area.value = cur.note;
            if (isPaidPass()) {
                hint.textContent = "已连接专属通行证，做题记忆会自动同步到云端。";
                delete hint.dataset.kind;
            } else if (isFreePass()) {
                hint.textContent = "常规版 · 进度保存在本机浏览器，可在「学习进度」导出备份。";
                hint.dataset.kind = "warn";
            } else {
                hint.textContent = "记忆保存在本机浏览器，可在「学习进度」导出备份。";
                hint.dataset.kind = "warn";
            }
        }

        paint();
        marks.append(panel);
        for (const subscriber of [...listeners]) {
            if (!subscriber.panel.isConnected) listeners.delete(subscriber);
        }
        listeners.add({ panel, paint });
    }

    function exportData() {
        selectScope();
        const plain = {};
        for (const [id, v] of memory) {
            if (!isEmpty(v)) plain[id] = v;
        }
        return plain;
    }

    function importData(rawRecords) {
        if (!rawRecords || typeof rawRecords !== "object" || Array.isArray(rawRecords)) {
            throw new Error("无效的进度 JSON 结构");
        }
        selectScope();
        let mergedCount = 0;
        for (const [id, val] of Object.entries(rawRecords)) {
            if (!val || typeof val !== "object") continue;
            const incoming = normalizeEntry(val);
            if (isEmpty(incoming)) continue;
            const existing = memory.get(id);
            if (!existing || incoming.updatedAt >= existing.updatedAt) {
                memory.set(id, incoming);
                if (isPaidPass()) pending.add(id);
                mergedCount++;
            }
        }
        persist();
        if (isPaidPass() && pending.size) schedulePush();
        emit();
        notifyChange("");
        return mergedCount;
    }

    function clearAll() {
        selectScope();
        if (isPaidPass()) {
            for (const id of memory.keys()) pending.add(id);
        }
        memory.clear();
        persist();
        if (isPaidPass() && pending.size) schedulePush();
        emit();
        notifyChange("");
    }

    function stats() {
        selectScope();
        let mastered = 0, wrong = 0, star = 0, note = 0;
        for (const v of memory.values()) {
            if (isEmpty(v)) continue;
            if (v.state === "mastered") mastered++;
            if (v.state === "wrong") wrong++;
            if (v.star) star++;
            if (v.note.trim()) note++;
        }
        return { total: memory.size, mastered, wrong, star, note };
    }

    function boot() {
        selectScope();
        if (isPaidPass()) {
            emit();
            pull();
        } else {
            emit();
            setStatus(isFreePass()
                ? "常规版 · 进度保存在本机浏览器，可在顶部“学习进度”导出备份。"
                : "记忆只保存在本机浏览器，可在顶部“学习进度”导出备份。", "warn");
        }
        for (const event of ["pagehide", "visibilitychange"]) {
            addEventListener(event, () => {
                if (event === "visibilitychange" && !document.hidden) return;
                flush();
            });
        }
    }

    window.qbankStudy = { match, decorate, mount, boot, flush, pull, entry, toggleState, toggleStar, exportData, importData, clearAll, stats };
})();
