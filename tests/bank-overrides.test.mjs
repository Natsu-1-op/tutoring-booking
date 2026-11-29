import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const overrides = require(path.join(root, "question-bank/override-crypto.js"));

const KEY_B64U = "MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY"; // 32 bytes base64url
const OTHER_KEY_B64U = "ZmVkY2JhOTg3NjU0MzIxMGZlZGNiYTk4NzY1NDMyMTA";

test("encodeOverrideKey produces Firebase-safe reversible keys for dots, CJK, and hyphens", () => {
    const ids = ["C-模拟一-2.17", "HECHT-10.4", "R-2021-填空1", "M-补-03"];
    for (const id of ids) {
        const encoded = overrides.encodeOverrideKey(id);
        assert.match(encoded, /^[A-Za-z0-9_-]{1,180}$/);
        assert.equal(overrides.decodeOverrideKey(encoded), id);
    }
});

test("AES-GCM encrypt/decrypt round-trip and tamper detection", async () => {
    const aesKey = await overrides.importOverrideKey(KEY_B64U, ["encrypt", "decrypt"]);
    const otherKey = await overrides.importOverrideKey(OTHER_KEY_B64U, ["encrypt", "decrypt"]);
    const qid = "C-模拟一-2.17";
    const patch = {
        "题干": "订正后的题干 $n = 1.5$",
        "年份": [2021, 2024],
        "同考点实考依据": { "2024": ["R-2024-简答2"] },
        "自定义属性": "重点",
        "备注": null,
    };

    const { patchKey, record } = await overrides.encryptOverridePayload(
        aesKey,
        "internal-v2",
        qid,
        patch,
        1700000000000,
        "1843499931@qq.com"
    );

    assert.equal(patchKey, overrides.encodeOverrideKey(qid));
    assert.ok(typeof record.cipher === "string" && record.cipher.length > 20);
    assert.equal(record.updatedAt, 1700000000000);

    const decoded = await overrides.decryptOverrideRecordStrict(aesKey, "internal-v2", patchKey, record);
    assert.equal(decoded.id, qid);
    assert.deepEqual(decoded.patch, patch);

    // Wrong key must reject
    await assert.rejects(
        () => overrides.decryptOverrideRecordStrict(otherKey, "internal-v2", patchKey, record)
    );
    assert.equal(await overrides.decryptOverrideRecord(otherKey, "internal-v2", patchKey, record), null);

    // Wrong AAD (different release or patchKey) must reject
    await assert.rejects(
        () => overrides.decryptOverrideRecordStrict(aesKey, "internal-v3", patchKey, record)
    );
    await assert.rejects(
        () => overrides.decryptOverrideRecordStrict(aesKey, "internal-v2", overrides.encodeOverrideKey("HECHT-10.4"), record)
    );
});

test("applyOverridesToBank updates, adds, and deletes fields without touching unedited questions", () => {
    const bank = {
        questions: [
            {
                "编号": "HECHT-10.4",
                "学科": "物理光学",
                "题型": "计算",
                "题干": "旧题干",
                "年份": [],
                "备注": "待删备注",
                "同考点实考依据": {},
            },
            {
                "编号": "R-2021-填空1",
                "学科": "物理光学",
                "题型": "填空",
                "题干": "保持不变",
            },
        ],
    };

    const applied = overrides.applyOverridesToBank(bank, [
        {
            id: "HECHT-10.4",
            patch: {
                "题干": "新题干",
                "年份": [2025],
                "同考点实考依据": { "2025": ["R-2025-计算1"] },
                "新属性": "已核",
                "备注": null,
            },
        },
        {
            id: "NOT-EXIST",
            patch: { "题干": "ignored" },
        },
    ]);

    assert.equal(applied, 1);
    assert.equal(bank.questions[0]["题干"], "新题干");
    assert.deepEqual(bank.questions[0]["年份"], [2025]);
    assert.deepEqual(bank.questions[0]["同考点实考依据"], { "2025": ["R-2025-计算1"] });
    assert.equal(bank.questions[0]["新属性"], "已核");
    assert.equal("备注" in bank.questions[0], false);
    assert.equal(bank.questions[1]["题干"], "保持不变");
});

test("applyOverridesToBank maintains bank.index shortcut sets when scope or tested status changes", () => {
    const bank = {
        questions: [
            {
                "编号": "S-018",
                "有没有可能考": "可能考",
                "是否考察过": "未见实考",
            },
            {
                "编号": "R-H142",
                "有没有可能考": "不可能考",
                "是否考察过": "本题实考",
            },
            {
                "编号": "C-1",
                "有没有可能考": "不可能考",
                "是否考察过": "未见实考",
            },
        ],
        index: {
            "备考范围内且未见同考点实考": ["S-018"],
            "实考过但排除出备考": ["R-H142"],
        },
    };

    overrides.applyOverridesToBank(bank, [
        { id: "S-018", patch: { "是否考察过": "本题实考" } },
        { id: "R-H142", patch: { "有没有可能考": "可能考" } },
        { id: "C-1", patch: { "有没有可能考": "可能考" } },
    ]);

    assert.deepEqual(bank.index["备考范围内且未见同考点实考"], ["C-1"]);
    assert.deepEqual(bank.index["实考过但排除出备考"], []);
});

test("optional empty fields missing from original question are omitted from diff patch", () => {
    const OPTIONAL_FIELDS = new Set([
        "等价题实考记录", "配图文件", "此前专项比对",
        "核对说明", "指定考点", "原PDF页码", "检索转录",
    ]);
    const isEmpty = v => v === "" || (Array.isArray(v) && v.length === 0) || (v && typeof v === "object" && !Array.isArray(v) && Object.keys(v).length === 0);
    const original = { "编号": "R-2021-填空1", "题干": "原题干", "备注": "" };
    const draft = { ...original };
    const formValues = {
        "题干": "新题干",
        "核对说明": "",
        "配图文件": [],
        "等价题实考记录": {},
        "指定考点": "",
    };
    for (const [k, v] of Object.entries(formValues)) {
        if (OPTIONAL_FIELDS.has(k) && !Object.prototype.hasOwnProperty.call(original, k) && isEmpty(v)) {
            delete draft[k];
        } else {
            draft[k] = v;
        }
    }
    const diffKeys = Object.keys(draft).filter(k => JSON.stringify(draft[k]) !== JSON.stringify(original[k]));
    assert.deepEqual(diffKeys, ["题干"]);
});

test("database.rules.json is valid JSON with hardened questionBankOverrides rules", () => {
    const raw = fs.readFileSync(path.join(root, "database.rules.json"), "utf8");
    const parsed = JSON.parse(raw);
    const node = parsed?.rules?.questionBankOverrides?.$release;
    assert.ok(node, "questionBankOverrides.$release must exist");
    assert.equal(node[".read"], true);
    assert.match(node[".write"], /1843499931@qq\.com/);
    assert.match(node[".validate"], /internal-v/);
    assert.equal(node.$patchKey?.$other?.[".validate"], false);
    assert.ok(node.$patchKey?.cipher?.[".validate"]?.includes("160000"));
});
