import { describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { bindingsMatch, canonicalStringify, createNonce, hashNonce, programListPayloadHash } from "@/server/ai-service/nonce-binding";

describe("nonce binding", () => {
    it("generates a random token and stores only its SHA-256 digest", () => {
        const first = createNonce();
        const second = createNonce();
        expect(first).toMatch(/^[a-f0-9]{64}$/);
        expect(first).not.toBe(second);
        expect(hashNonce(first)).toBe(createHash("sha256").update(first, "utf8").digest("hex"));
        expect(() => hashNonce("invalid")).toThrow();
    });

    it("hashes the canonical program list payload and preserves case and whitespace", () => {
        const expected = createHash("sha256").update('{"block":"Block","menuId":"PROGRAM_LIST","params":{}}').digest("hex");
        expect(programListPayloadHash("Block")).toBe(expected);
        expect(programListPayloadHash("block")).not.toBe(expected);
        expect(programListPayloadHash("Block ")).not.toBe(expected);
    });

    it("matches fixed UTF-8 JSON vectors including escaping and Unicode", () => {
        const block = "한글\"\\\né";
        expect(JSON.stringify({ block, menuId: "PROGRAM_LIST", params: {} }))
            .toBe('{"block":"한글\\"\\\\\\né","menuId":"PROGRAM_LIST","params":{}}');
        expect(programListPayloadHash("Block")).toBe("633ae56fb4c9d123943a0c86210dc6251bf24ad14bfd1d243aadde763b3f4e8f");
        expect(programListPayloadHash(block)).toBe("d6af4f6c47c3580dd5d0617975ebf1291a09a00614af3a42bf0e9f46d99ff34c");
        expect(canonicalStringify({ block, menuId: "PROGRAM_LIST", params: {} })).toBe('{"block":"한글\\"\\\\\\né","menuId":"PROGRAM_LIST","params":{}}');
    });

    it("sorts object keys recursively without reordering arrays or normalizing strings", () => {
        expect(canonicalStringify({ z: [{ "한": "줄\n\"", a: { z: 1, b: "é" } }], a: true }))
            .toBe('{"a":true,"z":[{"a":{"b":"é","z":1},"한":"줄\\n\\\""}]}');
    });

    it("compares all binding fields exactly without Unicode normalization", () => {
        const binding = { menuId: "PROGRAM_LIST", expectedBlock: "Block", expectedMessage: "é", payloadHash: programListPayloadHash("Block") };
        expect(bindingsMatch(binding, { ...binding })).toBe(true);
        for (const field of ["menuId", "expectedBlock", "expectedMessage", "payloadHash"] as const)
            expect(bindingsMatch(binding, { ...binding, [field]: binding[field] + " " })).toBe(false);
        expect(bindingsMatch(binding, { ...binding, expectedMessage: "e\u0301" })).toBe(false);
    });
});
