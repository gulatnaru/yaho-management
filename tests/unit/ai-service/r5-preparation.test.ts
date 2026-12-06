import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { GENERAL_HANDOFF } from "@/server/ai-service/guard-v2";
import { executeDecision } from "@/server/ai-service/decision-executor";
import { APPROVED_GUIDANCE_TOPICS, saveApprovedGuidance } from "@/server/ai-service/guidance-admin";
import { createTools, isApprovedGuidance, verifyApprovedGuidanceRaw, type ToolResult, type Tools } from "@/server/ai-service/tools";
import approvedRegistry from "@/server/ai-service/approved-guidance-v1.json";
import { fakeDb } from "./fake-db";

const admin = { userId: "synthetic-admin", role: "ADMIN", active: true };
const signal = () => new AbortController().signal;
const sha256Hex = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");

/** 승인 원문은 런타임에 파일을 바이트로 읽는다. 제품 코드에 원문을 복제하지
 *  않으며, 원본에 접근할 수 없으면 테스트를 PASS가 아닌 BLOCKED로 기록한다. */
function readApprovedOriginal(filename: string): Buffer {
    try {
        return readFileSync(new URL(`../../../../yaho-oq16-approved-v1/${filename}`, import.meta.url));
    } catch {
        throw new Error(`BLOCKED: approved original ${filename} is unreadable; raw-byte comparison is impossible`);
    }
}
function readFixture(filename: string): Buffer {
    return readFileSync(new URL(`../../fixtures/approved-guidance-v1/${filename}`, import.meta.url));
}
const prepBytes = readApprovedOriginal("yaho_oq16_preparation_v1.txt");
const prep = prepBytes.toString("utf8");

function stubTools(result: ToolResult): Tools {
    return { execute: async () => result };
}

describe("R-5 PREPARATION v1 raw bytes (continue-8 stage 2)", () => {
    it("matches the original raw SHA-256, registry v1, and entry version 1", () => {
        expect(approvedRegistry.registryVersion).toBe("v1");
        expect(approvedRegistry.entries.PREPARATION.version).toBe(1);
        expect(approvedRegistry.entries.PREPARATION.bytes).toBe(prepBytes.byteLength);
        expect(sha256Hex(prepBytes)).toBe(approvedRegistry.entries.PREPARATION.sha256);
        expect(verifyApprovedGuidanceRaw("PREPARATION", prepBytes)).toBe(true);
        // 레포 fixture는 승인 원문과 바이트 동일하다.
        expect(readFixture("preparation-v1.txt")).toEqual(prepBytes);
        // 다른 두 원문의 해시 회귀.
        expect(verifyApprovedGuidanceRaw("RAIN", readApprovedOriginal("yaho_oq16_rain_v1.txt"))).toBe(true);
        expect(verifyApprovedGuidanceRaw("POLICY", readApprovedOriginal("yaho_oq16_policy_v2.txt"))).toBe(true);
        expect(APPROVED_GUIDANCE_TOPICS).toContain("PREPARATION");
    });

    it("preserves title, lists, Markdown, and the missing trailing newline byte-for-byte", async () => {
        expect(prep.startsWith("**야호 숲체험 준비물 안내**")).toBe(true);
        for (const item of ["**기본 복장:**", "**기본 준비물:**", "**여름철:**", "**겨울철:**", "**우천 시:**"]) {
            expect(prep).toContain(item);
        }
        expect(prepBytes[prepBytes.length - 1]).not.toBe(0x0a);
        expect(Buffer.from(prep, "utf8")).toEqual(prepBytes);
        const f = fakeDb();
        const saved = await saveApprovedGuidance(f.db, "PREVIEW", admin, { topic: "PREPARATION", content: prep, expectedVersion: 0 }, approvedRegistry);
        expect(Buffer.from(saved.content, "utf8")).toEqual(prepBytes);
        expect(saved.approved).toBe(true);
        expect(f.state.aiServiceKnowledgeEntry).toHaveLength(1);
    });

    it("hands off an unapproved entry instead of returning its text", async () => {
        const f = fakeDb();
        f.seed("aiServiceKnowledgeEntry", { environment: "PREVIEW", topic: "PREPARATION", content: prep, approved: false });
        const tools = createTools(f.db, "PREVIEW");
        expect(await tools.execute({ name: "get_approved_guidance", args: { topic: "PREPARATION" } }, signal()))
            .toEqual({ kind: "GUIDANCE", content: null });
        const result = await executeDecision(
            { verdict: "ALLOW", type: "PREPARATION", params: {} }, null, stubTools({ kind: "GUIDANCE", content: null }), signal());
        expect(result).toEqual({ text: GENERAL_HANDOFF, category: "HUMAN_HANDOFF" });
    });

    it("hands off after withdrawal instead of returning the stored text", async () => {
        const f = fakeDb();
        await saveApprovedGuidance(f.db, "PREVIEW", admin, { topic: "PREPARATION", content: prep, expectedVersion: 0 }, approvedRegistry);
        f.state.aiServiceKnowledgeEntry[0].approved = false;
        const tools = createTools(f.db, "PREVIEW");
        expect(await tools.execute({ name: "get_approved_guidance", args: { topic: "PREPARATION" } }, signal()))
            .toEqual({ kind: "GUIDANCE", content: null });
        const result = await executeDecision(
            { verdict: "ALLOW", type: "PREPARATION", params: {} }, null, stubTools({ kind: "GUIDANCE", content: null }), signal());
        expect(result).toEqual({ text: GENERAL_HANDOFF, category: "HUMAN_HANDOFF" });
    });

    it("rejects a one-byte hash error at registration and at read-back", async () => {
        const tampered = prep.replace("운동화", "슬리퍼");
        expect(tampered).not.toBe(prep);
        expect(verifyApprovedGuidanceRaw("PREPARATION", Buffer.from(tampered, "utf8"))).toBe(false);
        expect(isApprovedGuidance(tampered, "PREPARATION")).toBe(false);
        const f = fakeDb();
        await expect(saveApprovedGuidance(f.db, "PREVIEW", admin, { topic: "PREPARATION", content: tampered, expectedVersion: 0 }, approvedRegistry))
            .rejects.toThrow("AI_SERVICE_DENIED");
        expect(f.state.aiServiceKnowledgeEntry).toHaveLength(0);
        expect(f.state.aiServiceGuidanceAudit).toHaveLength(0);
    });

    it("rejects registry entry-version and registry-version errors", async () => {
        const wrongEntryVersion = structuredClone(approvedRegistry);
        wrongEntryVersion.entries.PREPARATION.version = 2;
        expect(verifyApprovedGuidanceRaw("PREPARATION", prepBytes, wrongEntryVersion)).toBe(false);
        const wrongRegistryVersion = structuredClone(approvedRegistry);
        (wrongRegistryVersion as { registryVersion: string }).registryVersion = "v2";
        expect(verifyApprovedGuidanceRaw("PREPARATION", prepBytes, wrongRegistryVersion)).toBe(false);
        const missingEntry = structuredClone(approvedRegistry);
        delete (missingEntry.entries as Record<string, unknown>).PREPARATION;
        expect(verifyApprovedGuidanceRaw("PREPARATION", prepBytes, missingEntry)).toBe(false);
        const f = fakeDb();
        for (const registry of [wrongEntryVersion, wrongRegistryVersion, missingEntry]) {
            await expect(saveApprovedGuidance(f.db, "PREVIEW", admin, { topic: "PREPARATION", content: prep, expectedVersion: 0 }, registry))
                .rejects.toThrow("AI_SERVICE_DENIED");
        }
        expect(f.state.aiServiceKnowledgeEntry).toHaveLength(0);
    });
});
