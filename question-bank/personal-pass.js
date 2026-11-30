"use strict";
(() => {
    const $ = id => document.getElementById(id);
    const config = JSON.parse($("internal-config").textContent);
    const launch = new URLSearchParams(location.hash.slice(1));
    const search = new URLSearchParams(location.search);
    const pass = launch.get("pass");
    const status = $("internal-status");
    const form = $("personal-pass-form");
    const validCode = /^[A-Za-z0-9_-]{32}$/;
    const LAST_PASS_KEY = "qbank-last-personal-pass";
    const randomSecret = () => Array.from(crypto.getRandomValues(new Uint8Array(24)),
        byte => byte.toString(16).padStart(2, "0")).join("");

    function extractPassCode(raw) {
        const text = String(raw || "").trim();
        if (!text) return "";
        if (validCode.test(text)) return text;
        const paramMatch = text.match(/(?:^|[?#&])pass=([A-Za-z0-9_-]{32})(?=$|[&#\s])/);
        if (paramMatch) return paramMatch[1];
        const tokenMatch = text.match(/(?:^|[^A-Za-z0-9_-])([A-Za-z0-9_-]{32})(?=$|[^A-Za-z0-9_-])/);
        return tokenMatch ? tokenMatch[1] : "";
    }

    const passInput = $("personal-pass-input");
    const passToggle = $("personal-pass-toggle");
    passToggle?.addEventListener("click", () => {
        if (!passInput) return;
        const showPlain = passInput.type === "password";
        passInput.type = showPlain ? "text" : "password";
        passToggle.textContent = showPlain ? "隐藏" : "显示";
    });

    const savedLast = (() => {
        try { return localStorage.getItem(LAST_PASS_KEY) || ""; } catch { return ""; }
    })();
    if (!pass && !launch.has("key") && !search.has("loggedout") && !search.has("expired")
        && !status.textContent.includes("已退出登录") && validCode.test(savedLast)) {
        form.hidden = true;
        status.textContent = "正在自动恢复个人通行证…";
        location.hash = new URLSearchParams({pass: savedLast});
        return;
    }

    form.hidden = Boolean(pass) || launch.has("key");
    // A submit before the script loads must never put the pass into the query string.
    form.addEventListener("submit", event => {
        event.preventDefault();
        const extracted = extractPassCode(passInput.value);
        if (validCode.test(extracted)) location.hash = new URLSearchParams({pass: extracted});
        else status.textContent = "未能识别到有效的 32 位个人通行证，请检查后重试。";
    });
    if (!pass) return;
    if (!validCode.test(pass)) {
        status.textContent = "个人通行证格式不正确。";
        try { if (localStorage.getItem(LAST_PASS_KEY) === pass) localStorage.removeItem(LAST_PASS_KEY); } catch {}
        return;
    }

    // Bearer capabilities are kept only in this browser. Never log them.
    const stateKey = "qbank-device:" + pass;
    const dateFmt = new Intl.DateTimeFormat("zh-CN", {
        timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit"
    });
    let device;
    let session;
    let lastSeen = 0;
    let pending;
    let revoked = false;
    let tier = "paid";
    let validUntil = null;
    const takeover = $("personal-pass-takeover");
    const unlink = $("personal-pass-unlink");
    const exit = $("personal-pass-exit");

    async function request(path, {query, value, method} = {}) {
        const url = new URL(config.database + "/bankPersonalPasses/" + pass + "/" + path + ".json");
        if (query) url.search = new URLSearchParams(query);
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 10000);
        try {
            const reqMethod = method || (value !== undefined ? "PUT" : "GET");
            const response = await fetch(url, {
                method: reqMethod,
                headers: value !== undefined ? {"Content-Type": "application/json"} : undefined,
                body: value !== undefined ? JSON.stringify(value) : undefined,
                cache: "no-store", referrerPolicy: "no-referrer", signal: controller.signal
            });
            if (response.status === 401 || response.status === 403) return null;
            if (!response.ok) throw new Error("个人通行证服务暂时不可用。");
            return await response.json();
        } catch (error) {
            if (error.name === "AbortError" || error instanceof TypeError) {
                throw new Error("连接题库授权数据库超时，请检查网络后重试。");
            }
            throw error;
        } finally {
            clearTimeout(timer);
        }
    }

    function saveDevice(slot, proof) {
        localStorage.setItem(stateKey, JSON.stringify({slot, proof}));
    }

    async function enroll() {
        // Record the attempt before sending it so a lost response does not lose the device secret.
        const saved = JSON.parse(localStorage.getItem(stateKey) || "null");
        const proof = /^[a-f0-9]{48}$/.test(saved?.proof || "") ? saved.proof : randomSecret();
        for (const slot of new Set([saved?.slot, "1", "2"].filter(Boolean))) {
            saveDevice(slot, proof);
            const result = await request("devices/" + slot, {value: {proof, released: false}});
            if (result) {
                return {slot, proof};
            }
        }
        return null;
    }

    function lease(released = false, replace = false) {
        return request("lease", {value: {
            slot: device.slot, proof: device.proof, session,
            seenAt: {".sv": "timestamp"}, released, takeover: replace
        }});
    }

    async function authenticate(replace = false) {
        if (revoked) return null;
        if (pending) return pending;
        pending = (async () => {
            if (!device) device = await enroll();
            if (!device) {
                status.textContent = "无法绑定此浏览器：可能通行证已失效，或已满 2 台设备上限。请在旧浏览器「更多 → 设备管理」解绑后再试，或联系管理员。";
                return null;
            }
            unlink.hidden = false;
            if (!session) {
                session = sessionStorage.getItem(stateKey) || randomSecret();
                sessionStorage.setItem(stateKey, session);
            }
            if (!await lease(false, replace)) {
                takeover.hidden = false;
                status.textContent = "检测到通行证刚在微信或其他窗口打开过（或另一台设备在线）。若是本人切换，直接点击下方「切换到这台设备」即可立即继续。";
                return null;
            }
            const result = await request("delivery", {query: {
                orderBy: JSON.stringify("$key"), startAt: JSON.stringify(session)
            }});
            const grant = result?.["~"];
            if (!grant) {
                status.textContent = "题库权限已失效或版本已更新，请联系管理员。";
                return null;
            }
            tier = grant.tier === "free" ? "free" : "paid";
            lastSeen = Date.now();
            takeover.hidden = true;
            try { localStorage.setItem(LAST_PASS_KEY, pass); } catch {}
            if (validUntil === null) {
                request("validUntil").then(v => {
                    if (Number.isFinite(v)) validUntil = v;
                }).catch(() => {});
            }
            return {...grant, expiresAt: lastSeen + 90000};
        })().finally(() => { pending = null; });
        return pending;
    }

    function backToGate(loggedOut = false) {
        const url = new URL(location.href);
        url.hash = "";
        url.searchParams.delete("expired");
        if (loggedOut) url.searchParams.set("loggedout", "1");
        else url.searchParams.delete("loggedout");
        location.replace(url);
    }

    async function logout() {
        revoked = true;
        try {
            if (device && session) await lease(true);
        } catch {}
        try {
            sessionStorage.removeItem(stateKey);
            if (localStorage.getItem(LAST_PASS_KEY) === pass) localStorage.removeItem(LAST_PASS_KEY);
        } catch {}
        const qdata = document.getElementById("question-data");
        if (qdata) qdata.textContent = "";
        backToGate(true);
    }

    takeover.addEventListener("click", async () => {
        takeover.disabled = true;
        try {
            if (await authenticate(true)) location.reload();
        } catch (error) {
            status.textContent = error.message;
        } finally { takeover.disabled = false; }
    });
    unlink.addEventListener("click", async () => {
        if (!device || !confirm("确定解绑当前浏览器？解绑后可在另一台浏览器使用通行证。")) return;
        try {
            if (session) await lease(true);
            if (!await request("devices/" + device.slot, {value: {proof: device.proof, released: true}})) {
                throw new Error("无法解绑当前浏览器，请联系管理员。");
            }
            localStorage.removeItem(stateKey);
            sessionStorage.removeItem(stateKey);
            if (localStorage.getItem(LAST_PASS_KEY) === pass) localStorage.removeItem(LAST_PASS_KEY);
            backToGate();
        } catch (error) { status.textContent = error.message; }
    });
    exit.addEventListener("click", logout);

    async function copyMine(text, okMsg) {
        try {
            await navigator.clipboard.writeText(text);
            status.textContent = okMsg;
        } catch {
            status.textContent = "复制失败，请手动复制：" + text;
        }
    }

    function mountPassUtilButtons() {
        const tools = $("personal-pass-tools");
        if (!tools || $("personal-pass-copy-link")) return;
        const makeBtn = (id, text, handler) => {
            const btn = document.createElement("button");
            btn.type = "button";
            btn.id = id;
            btn.className = "pass-util-btn";
            btn.textContent = text;
            btn.addEventListener("click", handler);
            return btn;
        };
        const currentLink = () => {
            const u = new URL(location.href);
            u.search = "";
            u.hash = new URLSearchParams({pass}).toString();
            return u.href;
        };
        tools.append(
            makeBtn("personal-pass-copy-link", "复制我的链接", () => copyMine(currentLink(), "已复制专属题库链接，可发送到另一台设备打开。")),
            makeBtn("personal-pass-copy-code", "复制通行证口令", () => copyMine(pass, "已复制 32 位个人通行证口令。"))
        );
    }

    function showDeviceTools() {
        const menu = $("header-menu");
        if (menu) menu.open = false;
        document.documentElement.classList.add("bank-locked");
        $("internal-gate").hidden = false;
        mountPassUtilButtons();
        const tierLabel = tier === "free" ? "常规版（仅本地进度）" : "升级版（云端同步）";
        const validPart = Number.isFinite(validUntil) ? ` · 有效期至 ${dateFmt.format(validUntil)}` : "";
        status.textContent = `${tierLabel} · 水印 839-${pass.slice(-6)}${validPart}。可在此复制口令或解绑当前浏览器。`;
        $("personal-pass-resume").hidden = false;
    }
    $("personal-pass-menu")?.addEventListener("click", showDeviceTools);
    $("personal-pass-resume").addEventListener("click", () => {
        if (revoked) return location.reload();
        $("internal-gate").hidden = true;
        document.documentElement.classList.remove("bank-locked");
        $("personal-pass-resume").hidden = true;
    });
    $("personal-pass-tools").hidden = false;
    if ($("personal-pass-menu")) $("personal-pass-menu").hidden = false;
    window.qbankPersonalPass = {
        storageScope: pass,
        watermarkLabel: pass.slice(-6),
        get tier() { return tier; },
        getGrant: () => authenticate(),
        refresh: () => Date.now() - lastSeen >= 90000 ? Promise.resolve(null) : authenticate(),
        // Verify the lease before requesting new protected images.
        verify: async () => !revoked && Boolean(await authenticate()),
        readMemory: () => tier === "free" ? Promise.resolve(null) : request("bankMemory"),
        patchMemory: payload => tier === "free" ? Promise.resolve(false) : request("bankMemory", {method: "PATCH", value: payload}),
        logout,
        lock: () => { revoked = true; }
    };
})();
