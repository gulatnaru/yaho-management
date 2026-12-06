import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { POST } from "@/app/api/ai-service/v1/skill/route";
import { hashes } from "@/server/ai-service/crypto";
import { skillHandoffCard, skillReply } from "@/server/ai-service/contracts";
import { GENERAL_HANDOFF } from "@/server/ai-service/guard-v2";
import { realRequestPayload } from "@/tests/unit/ai-service/real-request-fixture";
import { assertSafeE2eDatabaseUrls } from "../../e2e/support/db-safety";

if (process.env.VERCEL_ENV || process.env.PLAYWRIGHT_PREVIEW_E2E === "1") throw new Error("UX_INTEGRATION_LOCAL_ONLY");
assertSafeE2eDatabaseUrls({ DATABASE_URL: process.env.DATABASE_URL, DIRECT_URL: process.env.DIRECT_URL });
const preparationText = readFileSync(new URL("../../fixtures/approved-guidance-v1/preparation-v1.txt", import.meta.url), "utf8");
const db = new PrismaClient();
const run = `scope-${randomUUID()}`;
const prod = "synthetic-integration-prod-secret-0123456789abcdef";
const test = "synthetic-integration-test-secret-0123456789abcdef";
const keys = { encryption: { v1: Buffer.alloc(32, 1) }, hmac: { v1: Buffer.alloc(32, 2) }, activeEncryption: "v1", activeHmac: "v1" };
const subjectHashes = hashes(keys, "subject", "PREVIEW", `synthetic-${run}`);
const rows = () => db.aiServiceRequest.findMany({ where: { environment: "PREVIEW", subjectHashes: { hasSome: subjectHashes } } });
const payload = (utterance = "야호 준비물을 알려 주세요") => {
    const value = realRequestPayload();
    value.userRequest.user.id = `synthetic-${run}`;
    value.userRequest.utterance = utterance;
    return value;
};
const request = (body: unknown, secret = test) => new Request("https://localhost/api/ai-service/v1/skill", {
    method: "POST", headers: { "content-type": "application/json", "x-yaho-skill-key": secret }, body: JSON.stringify(body),
});
function enable() {
    vi.stubEnv("VERCEL_ENV", "preview");
    vi.stubEnv("AI_SERVICE_SYNTHETIC_ENABLED", "true");
    vi.stubEnv("AI_SERVICE_SYNTHETIC_RUN_ID", run);
    vi.stubEnv("AI_SERVICE_SYNTHETIC_EXPIRES_AT", new Date(Date.now() + 3600000).toISOString());
    vi.stubEnv("AI_SERVICE_SKILL_SECRET", prod);
    vi.stubEnv("AI_SERVICE_SKILL_TEST_SECRET", test);
    vi.stubEnv("AI_SERVICE_BOT_ID", "synthetic-bot");
    vi.stubEnv("AI_SERVICE_ENCRYPTION_KEYS", JSON.stringify({ v1: keys.encryption.v1.toString("base64") }));
    vi.stubEnv("AI_SERVICE_HMAC_KEYS", JSON.stringify({ v1: keys.hmac.v1.toString("base64") }));
    vi.stubEnv("AI_SERVICE_ENCRYPTION_ACTIVE", "v1");
    vi.stubEnv("AI_SERVICE_HMAC_ACTIVE", "v1");
}
const config = (paused: boolean) => ({ paused, schedulerEnabled: false, provider: "TEST_DOUBLE", model: "gpt-6-luna", priceVersion: "price-v1", inputNanoUsdPerToken: 100, outputNanoUsdPerToken: 500, fxMilliKrwPerUsd: 1400000, fxCheckedAt: new Date(), fxSource: "synthetic-bank", updatedById: "synthetic-scope-test" });
const saveConfig = async (paused: boolean) => db.aiServiceConfig.upsert({ where: { environment: "PREVIEW" }, update: config(paused), create: { environment: "PREVIEW", ...config(paused) } });
beforeAll(async () => { enable(); console.log(`[synthetic-run] file=synthetic-boundary-f32.test.ts run=${run} user=synthetic-${run}`); await db.aiServiceConfig.deleteMany({ where: { environment: "PREVIEW" } }); });
afterAll(async () => {
    await db.aiServiceRequest.deleteMany({ where: { environment: "PREVIEW", subjectHashes: { hasSome: subjectHashes } } });
    await db.aiServiceConfig.updateMany({ where: { environment: "PREVIEW" }, data: { paused: true, schedulerEnabled: false } });
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    await db.$disconnect();
});

describe.sequential("D scenarios: synthetic-only public skill boundary", () => {
    it("rejects a wrong user id for this file's run", async () => {
        const value = payload();
        value.userRequest.user.id = `synthetic-${run}-wrong`;
        const before = await rows();
        expect((await POST(request(value))).status).toBe(503);
        expect(await rows()).toHaveLength(before.length);
    });
    it("D5: an allowed fixture that hands off after the decision keeps the ledger and settlement contracts", async () => {
        const network = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("unexpected network"));
        await saveConfig(false);
        const rowsBeforeFirst = await rows();
        const allowed = await POST(request(payload()));
        expect(allowed.status).toBe(200);
        expect(await allowed.json()).toEqual(skillReply(preparationText));
        const rowsAfterFirst = await rows();
        const created = rowsAfterFirst.filter(row => !rowsBeforeFirst.some(old => old.id === row.id));
        expect(created).toHaveLength(1);
        expect(created[0].subjectHashes).toEqual(subjectHashes);
        const before = await rows();
        const budgetBefore = await db.aiServiceBudgetMonth.findMany();
        const auditsBefore = await db.aiServiceDeletionAudit.count({ where: { environment: "PREVIEW" } });
        await saveConfig(true);
        const response = await POST(request(payload()));
        expect(response.status).toBe(200);
        expect(await response.json()).toEqual(skillHandoffCard(GENERAL_HANDOFF));
        expect(await rows()).toHaveLength(before.length);
        expect(await db.aiServiceBudgetMonth.findMany()).toEqual(budgetBefore);
        expect(await db.aiServiceDeletionAudit.count({ where: { environment: "PREVIEW" } })).toBe(auditsBefore);
        expect(network).not.toHaveBeenCalled();
        network.mockRestore();
        await db.aiServiceRequest.delete({ where: { id: created[0].id } });
    });
});
