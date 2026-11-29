import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import zlib from "node:zlib";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const overridesCrypto = require(path.join(root, "question-bank/override-crypto.js"));

async function sealBinary(aesKey, release, name, rawBytes) {
    const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
    const aad = new TextEncoder().encode(`hust839:${release}:${name}`);
    const encrypted = new Uint8Array(
        await globalThis.crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: aad }, aesKey, rawBytes)
    );
    const out = new Uint8Array(iv.length + encrypted.length);
    out.set(iv, 0);
    out.set(encrypted, iv.length);
    return out;
}

function makeEl(id, initial = {}) {
    const listeners = {};
    const children = [];
    const el = {
        id,
        value: "",
        textContent: "",
        hidden: false,
        disabled: false,
        dataset: {},
        options: [],
        children,
        classList: {
            set: new Set(),
            toggle(name, force) {
                if (force === undefined) {
                    if (this.set.has(name)) this.set.delete(name);
                    else this.set.add(name);
                } else if (force) this.set.add(name);
                else this.set.delete(name);
            },
            contains(name) { return this.set.has(name); },
        },
        style: {},
        tagName: initial.tagName || "DIV",
        append(...nodes) { children.push(...nodes); },
        replaceChildren(...nodes) { children.length = 0; children.push(...nodes); },
        querySelectorAll(sel) {
            if (sel === ".q-item") return children.filter(c => String(c.className || "").includes("q-item"));
            return [];
        },
        addEventListener(name, fn) {
            (listeners[name] ||= []).push(fn);
        },
        async dispatch(name, event = {}) {
            for (const fn of listeners[name] || []) {
                await fn({ preventDefault() {}, target: el, ...event });
            }
        },
        click() { return this.dispatch("click"); },
        ...initial,
    };
    return el;
}

test("full E2E flow: admin login -> decrypt -> figures -> edit -> RTDB override -> student access.js -> apply-overrides.py -> revert", async () => {
    const release = "internal-v2";
    const indexPath = "index-e2e1234567890abc";
    const rawKeyBytes = globalThis.crypto.getRandomValues(new Uint8Array(32));
    const rawKeyB64u = overridesCrypto.toBase64Url(rawKeyBytes);
    const aesKey = await overridesCrypto.importOverrideKey(rawKeyB64u, ["encrypt", "decrypt"]);

    const baseBank = {
        questions: [
            {
                "编号": "C-模拟一-2.17",
                "学科": "物理光学",
                "题型": "计算",
                "来源类型": "模拟题",
                "来源": "模拟一",
                "原题号": "2.17",
                "年份": [2024],
                "章节或原标签": "",
                "题干": "原始题干 $n=1.5$",
                "题干状态": "已核",
                "来源范围标记": "",
                "图文附件": [],
                "备注": "",
                "考点标签": ["布儒斯特角"],
                "模块": ["偏振"],
                "是否考察过": "未见实考",
                "原题实考记录": [],
                "同考点实考依据": {},
                "有没有可能考": "可能考",
                "备考判断依据": "重点",
            },
            {
                "编号": "M-A-16",
                "学科": "激光原理",
                "题型": "简答",
                "来源类型": "专项题",
                "来源": "专项题",
                "原题号": "16",
                "年份": [],
                "章节或原标签": "",
                "题干": "激光器阈值条件",
                "题干状态": "已核",
                "来源范围标记": "",
                "图文附件": [],
                "备注": "",
                "考点标签": ["阈值条件"],
                "模块": ["激光原理"],
                "是否考察过": "本题实考",
                "原题实考记录": [],
                "同考点实考依据": {},
                "有没有可能考": "不可能考",
                "备考判断依据": "已考排除",
            },
        ],
        index: {
            "备考范围内且未见同考点实考": ["C-模拟一-2.17"],
            "实考过但排除出备考": ["M-A-16"],
        },
        figures: {
            "M-A-16": ["figure-01-1"],
        },
        scans: {},
        previews: {},
        assets: {},
        assetPaths: {
            "figure-01-1": "assets/fig-M-A-16.webp",
        },
        rules: {},
    };

    const sealedIndex = await sealBinary(
        aesKey,
        release,
        indexPath,
        zlib.gzipSync(Buffer.from(JSON.stringify(baseBank), "utf8"))
    );
    const dummyImageBytes = Buffer.from("RIFFxxxxWEBPVP8 ", "utf8");
    const sealedFigure = await sealBinary(aesKey, release, "assets/fig-M-A-16.webp", dummyImageBytes);

    const linkToken = "StudentLinkToken1234567890123456";
    const rtdbOverrides = {};

    const sharedFetch = async (url, options = {}) => {
        const u = String(url);
        const method = (options.method || "GET").toUpperCase();
        if (u.includes("identitytoolkit")) {
            return { ok: true, status: 200, json: async () => ({ idToken: "adm-tok", refreshToken: "adm-ref", expiresIn: "3600" }) };
        }
        if (u.includes("/questionBankAccess/settings.json")) {
            assert.match(u, /auth=adm-tok/);
            return { ok: true, status: 200, json: async () => ({ release, key: rawKeyB64u }) };
        }
        if (u.includes(`/questionBankAccess/links/${linkToken}/delivery.json`)) {
            return {
                ok: true,
                status: 200,
                json: async () => ({ release, key: rawKeyB64u, revoked: false, expiresAt: Date.now() + 3600000 }),
            };
        }
        if (u.includes(`/questionBankOverrides/${release}.json`)) {
            return { ok: true, status: 200, json: async () => ({ ...rtdbOverrides }) };
        }
        const overrideWriteMatch = u.match(new RegExp(`/questionBankOverrides/${release}/([A-Za-z0-9_-]+)\\.json`));
        if (overrideWriteMatch) {
            assert.match(u, /auth=adm-tok/);
            const patchKey = overrideWriteMatch[1];
            assert.match(patchKey, /^[A-Za-z0-9_-]{1,180}$/);
            if (method === "PUT") {
                const body = JSON.parse(options.body);
                assert.equal(typeof body.cipher, "string");
                assert.ok(body.cipher.length > 20 && body.cipher.length <= 160000);
                assert.equal(typeof body.updatedAt, "number");
                rtdbOverrides[patchKey] = body;
                return { ok: true, status: 200, json: async () => body };
            }
            if (method === "DELETE") {
                delete rtdbOverrides[patchKey];
                return { ok: true, status: 200, json: async () => null };
            }
        }
        if (u.endsWith("/question-bank/index.html") || u.includes("../index.html")) {
            return {
                ok: true,
                status: 200,
                text: async () => `<script type="application/json" id="internal-config">{"release":"${release}","indexPath":"${indexPath}"}</script>`,
            };
        }
        if (u.includes(`/content/${release}/${indexPath}.bin`)) {
            return { ok: true, status: 200, arrayBuffer: async () => sealedIndex.buffer.slice(sealedIndex.byteOffset, sealedIndex.byteOffset + sealedIndex.byteLength) };
        }
        if (u.includes(`/content/${release}/assets/fig-M-A-16.webp.bin`)) {
            return { ok: true, status: 200, arrayBuffer: async () => sealedFigure.buffer.slice(sealedFigure.byteOffset, sealedFigure.byteOffset + sealedFigure.byteLength) };
        }
        if (u.includes("index-stale-old.bin")) {
            return { ok: false, status: 404, arrayBuffer: async () => new ArrayBuffer(0) };
        }
        return { ok: false, status: 404, json: async () => null };
    };

    // 1. Boot admin editor (bank.js) with stale indexPath to verify fallback to ../index.html
    const els = new Map();
    const getEl = id => {
        if (!els.has(id)) {
            const tag = id.startsWith("f-") || ["field-学科", "field-题型", "field-来源类型", "field-有没有可能考", "field-是否考察过"].includes(id)
                ? "SELECT"
                : "DIV";
            els.set(id, makeEl(id, { tagName: tag }));
        }
        return els.get(id);
    };
    getEl("admin-config").textContent = JSON.stringify({
        apiKey: "fake-key",
        database: "https://db.test",
        ownerEmail: "1843499931@qq.com",
        release,
        indexPath: "index-stale-old",
    });

    const exportedBlobs = [];
    const createdUrls = [];
    const unrefTimeout = (fn, ms) => { const t = setTimeout(fn, ms); t.unref?.(); return t; };
    const unrefInterval = (fn, ms) => { const t = setInterval(fn, ms); t.unref?.(); return t; };

    const adminSandbox = {
        console, JSON, Date, Number, String, Math, Object, Array, Promise, Set, Map, RegExp, Error,
        Uint8Array, URL, URLSearchParams, Intl, Blob, Response, DecompressionStream, AbortController,
        TextEncoder, TextDecoder, btoa, atob,
        crypto: globalThis.crypto,
        qbankOverrides: overridesCrypto,
        fetch: sharedFetch,
        confirm: () => true,
        setTimeout: unrefTimeout, clearTimeout, setInterval: unrefInterval, clearInterval,
        location: { href: "https://site.test/question-bank/manage/bank.html", reload() {} },
        localStorage: { map: new Map(), getItem(k) { return this.map.get(k) ?? null; }, setItem(k, v) { this.map.set(k, v); }, removeItem(k) { this.map.delete(k); } },
        document: {
            getElementById: getEl,
            createElement: tag => {
                const node = makeEl("", { tagName: tag.toUpperCase() });
                if (tag === "option") return { value: "", textContent: "" };
                return node;
            },
            head: { append() {} },
            querySelectorAll: () => [],
        },
        Option: function Option(text, value) { this.text = text; this.value = value; },
        addEventListener() {},
        URL: class extends URL {},
    };
    adminSandbox.URL.createObjectURL = blob => {
        exportedBlobs.push(blob);
        const u = "blob:test-" + exportedBlobs.length;
        createdUrls.push(u);
        return u;
    };
    adminSandbox.URL.revokeObjectURL = () => {};
    adminSandbox.window = adminSandbox;

    const bankJsCode = fs.readFileSync(path.join(root, "question-bank/manage/bank.js"), "utf8");
    vm.runInNewContext(bankJsCode, adminSandbox, { filename: "bank.js" });

    // Login
    getEl("password").value = "secret-pass";
    await getEl("sign-in").dispatch("submit", { submitter: makeEl("btn") });
    assert.equal(getEl("workspace").hidden, false);
    assert.equal(getEl("ed-title").textContent, "C-模拟一-2.17");

    // Verify bank.figures asset preview on M-A-16
    const mBtn = getEl("q-list").children.find(b => b.dataset.qid === "M-A-16");
    assert.ok(mBtn, "M-A-16 should appear in list");
    await mBtn.click();
    assert.equal(getEl("ed-title").textContent, "M-A-16");
    await getEl("btn-load-assets").click();
    assert.equal(getEl("asset-gallery").children.length, 1);

    // Switch back to C-模拟一-2.17 and edit multiple attribute types
    const cBtn = getEl("q-list").children.find(b => b.dataset.qid === "C-模拟一-2.17");
    await cBtn.click();
    assert.equal(getEl("ed-title").textContent, "C-模拟一-2.17");

    // Check JSON_FIELDS live dirty tracking on input before blur/change
    getEl("json-同考点实考依据").value = '{"2025":["R-2025-1"]}';
    await getEl("json-同考点实考依据").dispatch("input");
    assert.equal(getEl("ed-dirty-badge").hidden, false);
    await getEl("json-同考点实考依据").dispatch("change");

    getEl("field-题干").value = "订正题干 $n=1.6$";
    await getEl("field-题干").dispatch("input");
    getEl("arr-年份").value = "2024, 2025";
    await getEl("arr-年份").dispatch("input");
    getEl("field-是否考察过").value = "本题实考";
    await getEl("field-是否考察过").dispatch("change");

    // Also add custom property via raw-json directly without clicking apply button
    const rawObj = JSON.parse(getEl("raw-json").value);
    rawObj["复习优先级"] = "P0";
    getEl("raw-json").value = JSON.stringify(rawObj, null, 2);
    await getEl("raw-json").dispatch("input");

    await getEl("btn-save").click();

    const expectedKey = overridesCrypto.encodeOverrideKey("C-模拟一-2.17");
    assert.ok(rtdbOverrides[expectedKey], "Encrypted override should be saved to RTDB");
    assert.equal(rtdbOverrides[expectedKey].cipher.includes("订正题干"), false, "Cipher must not leak plaintext");
    assert.equal(rtdbOverrides[expectedKey].cipher.includes("P0"), false, "Cipher must not leak custom field");

    // Export patches and verify no empty optional fields leaked into patch
    await getEl("btn-export-patches").click();
    const exportedText = await exportedBlobs.at(-1).text();
    const exportedJson = JSON.parse(exportedText);
    const patch = exportedJson.overrides["C-模拟一-2.17"].patch;
    assert.equal(patch["题干"], "订正题干 $n=1.6$");
    assert.deepEqual(patch["年份"], [2024, 2025]);
    assert.deepEqual(patch["同考点实考依据"], { "2025": ["R-2025-1"] });
    assert.equal(patch["是否考察过"], "本题实考");
    assert.equal(patch["复习优先级"], "P0");
    assert.equal("核对说明" in patch, false, "Untouched optional field must not pollute patch");
    assert.equal("指定考点" in patch, false, "Untouched optional field must not pollute patch");

    // 2. Student client access.js loads sealed index + decrypts RTDB override
    const stuEls = new Map();
    const getStuEl = id => {
        if (!stuEls.has(id)) stuEls.set(id, makeEl(id));
        return stuEls.get(id);
    };
    getStuEl("internal-config").textContent = JSON.stringify({
        release,
        database: "https://db.test",
        indexPath,
    });
    let studentBooted = false;
    const stuSandbox = {
        console, JSON, Date, Number, String, Math, Object, Array, Promise, Set, Map, RegExp, Error,
        Uint8Array, URL, URLSearchParams, Blob, Response, DecompressionStream, DOMException, AbortController,
        TextEncoder, TextDecoder, btoa, atob,
        crypto: globalThis.crypto,
        fetch: sharedFetch,
        setTimeout: unrefTimeout, clearTimeout, setInterval: unrefInterval, clearInterval,
        location: { href: `https://site.test/question-bank/#key=${linkToken}`, hash: `#key=${linkToken}`, search: "", replace() {}, reload() {} },
        document: {
            getElementById: getStuEl,
            documentElement: { classList: { add() {}, remove() {} } },
            hidden: false,
            addEventListener() {},
        },
        startQuestionBank() { studentBooted = true; },
    };
    stuSandbox.window = stuSandbox;

    const accessJsCode = fs.readFileSync(path.join(root, "question-bank/access.js"), "utf8");
    await vm.runInNewContext(accessJsCode, stuSandbox, { filename: "access.js" });
    // Wait a tick for async IIFE inside access.js to settle
    for (let i = 0; i < 20 && !studentBooted; i++) {
        await new Promise(r => setTimeout(r, 15));
    }
    assert.equal(studentBooted, true, "Student bank should decrypt and boot: " + getStuEl("internal-status").textContent);
    const studentBank = JSON.parse(getStuEl("question-data").textContent);
    const updatedQ = studentBank.questions.find(q => q["编号"] === "C-模拟一-2.17");
    assert.equal(updatedQ["题干"], "订正题干 $n=1.6$");
    assert.deepEqual(updatedQ["年份"], [2024, 2025]);
    assert.deepEqual(updatedQ["同考点实考依据"], { "2025": ["R-2025-1"] });
    assert.equal(updatedQ["是否考察过"], "本题实考");
    assert.equal(updatedQ["复习优先级"], "P0");
    assert.equal(studentBank.index["备考范围内且未见同考点实考"].includes("C-模拟一-2.17"), false, "Shortcut index should sync after override");

    // 3. Test apply-overrides.py on an isolated temporary private-repo copy (if script exists in sibling repo)
    const privateScript = path.resolve(root, "../hust839-question-bank/scripts/apply-overrides.py");
    if (fs.existsSync(privateScript)) {
        const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), "hust839-e2e-"));
        try {
            fs.mkdirSync(path.join(tmpRepo, "scripts"), { recursive: true });
            fs.mkdirSync(path.join(tmpRepo, "bank"), { recursive: true });
            fs.mkdirSync(path.join(tmpRepo, "docs"), { recursive: true });
            fs.copyFileSync(privateScript, path.join(tmpRepo, "scripts/apply-overrides.py"));
            fs.writeFileSync(
                path.join(tmpRepo, "bank/question-bank.json"),
                JSON.stringify({ 更新日期: "2026-11-28", 题目: [baseBank.questions[0]] }, null, 2),
                "utf8"
            );
            fs.writeFileSync(
                path.join(tmpRepo, "docs/index.html"),
                `<!doctype html><html><body><script type="application/json" id="question-data">${JSON.stringify(baseBank)}</script><p>keep</p></body></html>`,
                "utf8"
            );
            const patchFile = path.join(tmpRepo, "patch.json");
            fs.writeFileSync(patchFile, exportedText, "utf8");

            execFileSync("python", [path.join(tmpRepo, "scripts/apply-overrides.py"), patchFile], { stdio: "pipe" });

            const writtenBank = JSON.parse(fs.readFileSync(path.join(tmpRepo, "bank/question-bank.json"), "utf8"));
            assert.equal(writtenBank["题目"][0]["题干"], "订正题干 $n=1.6$");
            assert.equal(writtenBank["题目"][0]["复习优先级"], "P0");

            const writtenHtml = fs.readFileSync(path.join(tmpRepo, "docs/index.html"), "utf8");
            assert.ok(writtenHtml.includes("<p>keep</p>"), "HTML shell must stay intact");
            const m = writtenHtml.match(/<script type="application\/json" id="question-data">([^<]+)<\/script>/);
            const writtenDocBank = JSON.parse(m[1]);
            assert.equal(writtenDocBank.questions[0]["题干"], "订正题干 $n=1.6$");
        } finally {
            fs.rmSync(tmpRepo, { recursive: true, force: true });
        }
    }

    // 4. Revert remote override in admin editor
    await getEl("btn-revert-remote").click();
    assert.equal(rtdbOverrides[expectedKey], undefined, "Revert should delete RTDB override");
    assert.equal(getEl("field-题干").value, "原始题干 $n=1.5$");
});
