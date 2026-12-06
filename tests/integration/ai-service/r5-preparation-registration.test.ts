import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PrismaClient } from "@prisma/client";
import { saveApprovedGuidance, readApprovedGuidanceState } from "@/server/ai-service/guidance-admin";
import approvedRegistry from "@/server/ai-service/approved-guidance-v1.json";
import { GENERAL_HANDOFF } from "@/server/ai-service/guard-v2";
import { executeDecision } from "@/server/ai-service/decision-executor";
import { createTools, verifyApprovedGuidanceRaw } from "@/server/ai-service/tools";
import { skillReply } from "@/server/ai-service/contracts";
import { assertSafeE2eDatabaseUrls } from "../../e2e/support/db-safety";

if (process.env.VERCEL_ENV || process.env.PLAYWRIGHT_PREVIEW_E2E === "1") throw new Error("UX_INTEGRATION_LOCAL_ONLY");
assertSafeE2eDatabaseUrls({ DATABASE_URL: process.env.DATABASE_URL, DIRECT_URL: process.env.DIRECT_URL }, { additionalPorts: ["55435"] });

const db = new PrismaClient();
const admin = { userId: "synthetic-admin", role: "ADMIN", active: true };
const signal = () => new AbortController().signal;
const sha256 = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");

/** 승인 원문은 런타임에 파일을 바이트로 읽는다. 제품 코드에 원문을 복제하지
 *  않으며, 원본에 접근할 수 없으면 테스트를 PASS가 아닌 BLOCKED로 기록한다. */
function readApprovedOriginal(filename: string): Buffer {
    try {
        return readFileSync(new URL(`../../../../yaho-oq16-approved-v1/${filename}`, import.meta.url));
    } catch {
        throw new Error(`BLOCKED: approved original ${filename} is unreadable; raw-byte comparison is impossible`);
    }
}
const prepBytes = readApprovedOriginal("yaho_oq16_preparation_v1.txt");
const prep = prepBytes.toString("utf8");

async function guidanceAuditCount() {
    return db.aiServiceGuidanceAudit.count({ where: { environment: "PREVIEW" } });
}
async function currentVersion() {
    const row = await db.aiServiceKnowledgeEntry.findUnique({ where: { environment_topic: { environment: "PREVIEW", topic: "PREPARATION" } } });
    return row?.version ?? 0;
}

let prior: { content: string; approved: boolean; version: number } | null = null;

beforeAll(async () => {
    const row = await db.aiServiceKnowledgeEntry.findUnique({ where: { environment_topic: { environment: "PREVIEW", topic: "PREPARATION" } } });
    prior = row ? { content: row.content, approved: row.approved, version: row.version } : null;
    await db.aiServiceKnowledgeEntry.deleteMany({ where: { environment: "PREVIEW", topic: "PREPARATION" } });
});

afterAll(async () => {
    if (prior) {
        await db.aiServiceKnowledgeEntry.upsert({
            where: { environment_topic: { environment: "PREVIEW", topic: "PREPARATION" } },
            update: { content: prior.content, approved: prior.approved },
            create: { environment: "PREVIEW", topic: "PREPARATION", content: prior.content, approved: prior.approved, updatedById: "synthetic-admin" },
        });
    } else {
        await db.aiServiceKnowledgeEntry.deleteMany({ where: { environment: "PREVIEW", topic: "PREPARATION" } });
    }
    await db.$disconnect();
});

describe.sequential("R-5 PREPARATION v1 registration on real PostgreSQL (isolated DB 55435)", () => {
    it("registers the original bytes and stores them byte-identical", async () => {
        const before = await guidanceAuditCount();
        expect(verifyApprovedGuidanceRaw("PREPARATION", prepBytes)).toBe(true);
        const saved = await saveApprovedGuidance(db, "PREVIEW", admin, { topic: "PREPARATION", content: prep, expectedVersion: 0 }, approvedRegistry);
        expect(Buffer.from(saved.content, "utf8")).toEqual(prepBytes);
        expect(saved.approved).toBe(true);
        expect(saved.version).toBe(1);
        expect(await guidanceAuditCount()).toBe(before + 1);
        const row = await db.aiServiceKnowledgeEntry.findUnique({ where: { environment_topic: { environment: "PREVIEW", topic: "PREPARATION" } } });
        expect(row).not.toBeNull();
        expect(Buffer.from(row!.content, "utf8")).toEqual(prepBytes);
        expect(sha256(row!.content)).toBe(approvedRegistry.entries.PREPARATION.sha256);
        const state = await readApprovedGuidanceState(db, "PREVIEW", admin);
        expect(state.find(entry => entry.topic === "PREPARATION")).toMatchObject({ version: 1, approved: true, contentSha256: approvedRegistry.entries.PREPARATION.sha256 });
    });

    it("returns the original bytes through the executor and the skill serialization boundary", async () => {
        const tools = createTools(db, "PREVIEW");
        const result = await tools.execute({ name: "get_approved_guidance", args: { topic: "PREPARATION" } }, signal());
        expect(result).toEqual({ kind: "GUIDANCE", content: prep });
        if (result.kind === "GUIDANCE") expect(Buffer.from(result.content ?? "", "utf8")).toEqual(prepBytes);
        const decided = await executeDecision({ verdict: "ALLOW", type: "PREPARATION", params: {} }, null, tools, signal());
        expect(decided.category).toBe("GUIDANCE");
        expect(Buffer.from(decided.text, "utf8")).toEqual(prepBytes);
        // skill 직렬화 경계: skillReply JSON 왕복 후에도 바이트가 같다.
        // replySchema의 trim은 이 원문에 앞뒤 공백이 없어 no-op이다.
        expect(prep).toBe(prep.trim());
        const serialized = JSON.parse(JSON.stringify(skillReply(decided.text))) as { template: { outputs: [{ simpleText: { text: string } }] } };
        expect(Buffer.from(serialized.template.outputs[0].simpleText.text, "utf8")).toEqual(prepBytes);
    });

    it("rejects registry mismatch and registry absence without changing the row", async () => {
        const before = await guidanceAuditCount();
        const version = await currentVersion();
        const rowBefore = await db.aiServiceKnowledgeEntry.findUnique({ where: { environment_topic: { environment: "PREVIEW", topic: "PREPARATION" } } });
        const wrongHash = structuredClone(approvedRegistry);
        (wrongHash.entries.PREPARATION as { sha256: string }).sha256 = "0".repeat(64);
        const wrongVersion = structuredClone(approvedRegistry);
        wrongVersion.entries.PREPARATION.version = 2;
        const missingEntry = structuredClone(approvedRegistry);
        delete (missingEntry.entries as Record<string, unknown>).PREPARATION;
        for (const registry of [wrongHash, wrongVersion, missingEntry]) {
            await expect(saveApprovedGuidance(db, "PREVIEW", admin, { topic: "PREPARATION", content: prep, expectedVersion: version }, registry))
                .rejects.toThrow("AI_SERVICE_DENIED");
        }
        expect(await guidanceAuditCount()).toBe(before);
        const rowAfter = await db.aiServiceKnowledgeEntry.findUnique({ where: { environment_topic: { environment: "PREVIEW", topic: "PREPARATION" } } });
        expect(rowAfter).toMatchObject({ version: rowBefore!.version, content: rowBefore!.content, approved: rowBefore!.approved });
    });

    it("hands off after withdrawal and restores the registration afterwards", async () => {
        const tools = createTools(db, "PREVIEW");
        await db.aiServiceKnowledgeEntry.update({
            where: { environment_topic: { environment: "PREVIEW", topic: "PREPARATION" } },
            data: { approved: false },
        });
        expect(await tools.execute({ name: "get_approved_guidance", args: { topic: "PREPARATION" } }, signal()))
            .toEqual({ kind: "GUIDANCE", content: null });
        expect(await executeDecision({ verdict: "ALLOW", type: "PREPARATION", params: {} }, null, tools, signal()))
            .toEqual({ text: GENERAL_HANDOFF, category: "HUMAN_HANDOFF" });
        const version = await currentVersion();
        const restored = await saveApprovedGuidance(db, "PREVIEW", admin, { topic: "PREPARATION", content: prep, expectedVersion: version }, approvedRegistry);
        expect(restored.approved).toBe(true);
        expect(Buffer.from(restored.content, "utf8")).toEqual(prepBytes);
    });
});
