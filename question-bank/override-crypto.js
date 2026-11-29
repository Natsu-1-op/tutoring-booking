"use strict";
((root) => {
    const encoder = new TextEncoder();
    const decoder = new TextDecoder();

    function toBase64Url(bytes) {
        let binary = "";
        const chunk = 8192;
        for (let i = 0; i < bytes.length; i += chunk) {
            binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
        }
        return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    }

    function fromBase64Url(value) {
        const normalized = String(value || "").replace(/-/g, "+").replace(/_/g, "/");
        const padded = normalized + "=".repeat((4 - (normalized.length % 4)) % 4);
        const binary = atob(padded);
        const bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
        return bytes;
    }

    function encodeOverrideKey(qid) {
        return toBase64Url(encoder.encode(String(qid)));
    }

    function decodeOverrideKey(patchKey) {
        return decoder.decode(fromBase64Url(patchKey));
    }

    async function importOverrideKey(base64UrlKey, usages = ["encrypt", "decrypt"]) {
        return crypto.subtle.importKey(
            "raw",
            fromBase64Url(base64UrlKey),
            { name: "AES-GCM" },
            false,
            usages
        );
    }

    function buildAAD(release, patchKey) {
        return encoder.encode("hust839:" + release + ":override:" + patchKey);
    }

    async function encryptOverridePayload(aesKey, release, qid, patch, updatedAt = Date.now(), updatedBy = "") {
        if (!qid || typeof qid !== "string") throw new Error("无效的题目编号。");
        if (!patch || typeof patch !== "object" || Array.isArray(patch)) throw new Error("补丁内容必须是对象。");
        const patchKey = encodeOverrideKey(qid);
        const iv = crypto.getRandomValues(new Uint8Array(12));
        const plain = encoder.encode(JSON.stringify({ id: qid, patch, updatedAt }));
        const encrypted = new Uint8Array(
            await crypto.subtle.encrypt(
                { name: "AES-GCM", iv, additionalData: buildAAD(release, patchKey) },
                aesKey,
                plain
            )
        );
        const combined = new Uint8Array(iv.length + encrypted.length);
        combined.set(iv, 0);
        combined.set(encrypted, iv.length);
        const record = { cipher: toBase64Url(combined), updatedAt };
        if (updatedBy) record.updatedBy = String(updatedBy).slice(0, 120);
        return { patchKey, record };
    }

    async function decryptOverrideRecordStrict(aesKey, release, patchKey, record) {
        if (!record || typeof record.cipher !== "string") {
            throw new Error("补丁记录缺少密文。");
        }
        const bytes = fromBase64Url(record.cipher);
        if (bytes.length < 29) {
            throw new Error("补丁密文长度不完整。");
        }
        const plainBuf = await crypto.subtle.decrypt(
            {
                name: "AES-GCM",
                iv: bytes.subarray(0, 12),
                additionalData: buildAAD(release, patchKey),
            },
            aesKey,
            bytes.subarray(12)
        );
        const payload = JSON.parse(decoder.decode(plainBuf));
        if (
            !payload ||
            typeof payload.id !== "string" ||
            encodeOverrideKey(payload.id) !== patchKey ||
            !payload.patch ||
            typeof payload.patch !== "object" ||
            Array.isArray(payload.patch)
        ) {
            throw new Error("补丁载荷校验失败。");
        }
        return {
            id: payload.id,
            patch: payload.patch,
            updatedAt: Number(payload.updatedAt) || Number(record.updatedAt) || 0,
        };
    }

    async function decryptOverrideRecord(aesKey, release, patchKey, record) {
        try {
            return await decryptOverrideRecordStrict(aesKey, release, patchKey, record);
        } catch {
            return null;
        }
    }

    function syncShortcutIndex(bank, q) {
        if (!bank || !bank.index || typeof bank.index !== "object") return;
        const qid = q["编号"];
        if (!qid) return;
        const syncList = (key, match) => {
            const arr = bank.index[key];
            if (!Array.isArray(arr)) return;
            const pos = arr.indexOf(qid);
            if (match && pos === -1) arr.push(qid);
            else if (!match && pos !== -1) arr.splice(pos, 1);
        };
        syncList("备考范围内且未见同考点实考", q["有没有可能考"] === "可能考" && q["是否考察过"] === "未见实考");
        syncList("实考过但排除出备考", q["有没有可能考"] === "不可能考" && q["是否考察过"] === "本题实考");
    }

    function applyOverridesToBank(bank, decryptedList) {
        if (!bank || !Array.isArray(bank.questions) || !Array.isArray(decryptedList) || !decryptedList.length) {
            return 0;
        }
        const lookup = new Map(bank.questions.map(q => [q["编号"], q]));
        let count = 0;
        for (const item of decryptedList) {
            if (!item || typeof item.id !== "string" || !item.patch || typeof item.patch !== "object") continue;
            const target = lookup.get(item.id);
            if (!target) continue;
            let scopeTouched = false;
            for (const [k, v] of Object.entries(item.patch)) {
                if (v === null) delete target[k];
                else target[k] = v;
                if (k === "有没有可能考" || k === "是否考察过") scopeTouched = true;
            }
            if (scopeTouched) syncShortcutIndex(bank, target);
            count++;
        }
        return count;
    }

    const api = {
        toBase64Url,
        fromBase64Url,
        encodeOverrideKey,
        decodeOverrideKey,
        importOverrideKey,
        encryptOverridePayload,
        decryptOverrideRecord,
        decryptOverrideRecordStrict,
        syncShortcutIndex,
        applyOverridesToBank,
    };

    root.qbankOverrides = api;
    if (typeof module === "object" && module.exports) {
        module.exports = api;
    }
})(typeof globalThis !== "undefined" ? globalThis : window);
