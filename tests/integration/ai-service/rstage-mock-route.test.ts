import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { POST } from "@/app/api/ai-service/v1/skill/route";
import { ServiceDenied, skillHandoffCard, skillReply } from "@/server/ai-service/contracts";
import { monthKst } from "@/server/ai-service/cost";
import { hashes, hmacPins } from "@/server/ai-service/crypto";
import { decide, GENERAL_HANDOFF } from "@/server/ai-service/guard-v2";
import { handleSkillOutcome, type Dependencies } from "@/server/ai-service/handler";
import { claim, settle } from "@/server/ai-service/ledger";
import * as nonceModule from "@/server/ai-service/nonce";
import { issueNonce, readNonce } from "@/server/ai-service/nonce";
import { programListPayloadHash } from "@/server/ai-service/nonce-binding";
import * as nonceRegistry from "@/server/ai-service/nonce-registry";
import { handleKakaoSkill } from "@/server/ai-service/skill";
import { createTools } from "@/server/ai-service/tools";
import { authenticateSkillContext } from "@/server/ai-service/transport";
import { realRequestPayload } from "@/tests/unit/ai-service/real-request-fixture";
import { assertSafeE2eDatabaseUrls } from "../../e2e/support/db-safety";

if (process.env.VERCEL_ENV || process.env.PLAYWRIGHT_PREVIEW_E2E === "1") throw new Error("R_STAGE_LOCAL_ONLY");
const urls = assertSafeE2eDatabaseUrls({ DATABASE_URL: process.env.DATABASE_URL, DIRECT_URL: process.env.DIRECT_URL }, { additionalPorts: ["55435"] });
if (Object.values(urls).some(url => url.port !== "55435")) throw new Error("R_STAGE_REQUIRES_55435");
const db = new PrismaClient();
const run = `rstage-${randomUUID()}`;
const subject = `synthetic-${run}`;
const prod = "synthetic-integration-prod-secret-0123456789abcdef";
const test = "synthetic-integration-test-secret-0123456789abcdef";
const keys = { encryption: { v1: Buffer.alloc(32, 1) }, hmac: { v1: Buffer.alloc(32, 2) }, activeEncryption: "v1", activeHmac: "v1" };
const guidance = readFileSync(new URL("../../fixtures/approved-guidance-v1/preparation-v1.txt", import.meta.url), "utf8");
const subjectHashes = hashes(keys, "subject", "PREVIEW", subject);
const rows = () => db.aiServiceRequest.findMany({ where: { environment: "PREVIEW", subjectHashes: { hasSome: subjectHashes } } });
const headers = (secret = test) => new Headers({ "content-type": "application/json", "x-yaho-skill-key": secret });
const auth = authenticateSkillContext(headers(), { prod, test }, "PREVIEW");
function payload(utterance: string) {
    const body = realRequestPayload();
    body.userRequest.user.id = subject;
    body.userRequest.utterance = utterance;
    return body;
}
function request(body: unknown, secret = test) {
    return new Request("https://localhost/api/ai-service/v1/skill", { method: "POST", headers: headers(secret), body: JSON.stringify(body) });
}
const now = new Date();
const deps: Dependencies = { db, environment: "PREVIEW", secret: prod, testSecret: test, botId: "synthetic-bot", keys, tools: createTools(db, "PREVIEW", () => now), clock: () => now };
let priorConfig: Awaited<ReturnType<typeof db.aiServiceConfig.findUnique>>;
let priorGuidance: Awaited<ReturnType<typeof db.aiServiceKnowledgeEntry.findUnique>>;
let priorRain: Awaited<ReturnType<typeof db.aiServiceKnowledgeEntry.findUnique>>;
let priorQuota: Awaited<ReturnType<typeof db.aiServiceQuotaBucket.findMany>> | undefined;
let priorMetrics: Awaited<ReturnType<typeof db.aiServiceDailyMetric.findMany>> | undefined;
let priorBudget: Awaited<ReturnType<typeof db.aiServiceBudgetMonth.findUnique>> | undefined;
const nonceIds: string[] = [];
let fixturesStarted = false;
let rainRemoved = false;
beforeAll(async () => {
    // Injected dependencies use module-fixed now, but the route uses the wall clock. Execution
    // takes seconds to tens of seconds; 120 seconds gives a 10x+ margin. External rows in this
    // window signal an earlier cleanup omission and must not be recovered by this file's claim.
    const staleProcessing = await db.aiServiceRequest.findMany({
        where: { environment: "PREVIEW", status: "PROCESSING", attemptDeadline: { lte: new Date(Date.now() + 120_000) } },
        select: { id: true, month: true },
    });
    if (staleProcessing.length) throw new Error(`R_STAGE_STALE_PROCESSING_ROWS:${staleProcessing.length} — wall clock +120 seconds 이내 이전 파일의 정리 누락: 이 파일의 claim이 타 요청을 복구로 바꾸지 않도록 시작 전에 중단한다`);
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
    priorConfig = await db.aiServiceConfig.findUnique({ where: { environment: "PREVIEW" } });
    priorGuidance = await db.aiServiceKnowledgeEntry.findUnique({ where: { environment_topic: { environment: "PREVIEW", topic: "PREPARATION" } } });
    priorRain = await db.aiServiceKnowledgeEntry.findUnique({ where: { environment_topic: { environment: "PREVIEW", topic: "RAIN" } } });
    priorQuota = await db.aiServiceQuotaBucket.findMany({ where: { environment: "PREVIEW" } });
    priorMetrics = await db.aiServiceDailyMetric.findMany({ where: { environment: "PREVIEW" } });
    priorBudget = await db.aiServiceBudgetMonth.findUnique({ where: { environment_month: { environment: "PREVIEW", month: monthKst(now) } } });
    fixturesStarted = true;
    await db.aiServiceKnowledgeEntry.deleteMany({ where: { environment: "PREVIEW", topic: "RAIN" } });
    rainRemoved = true;
    const config = { paused: false, schedulerEnabled: false, provider: "TEST_DOUBLE", model: "gpt-6-luna", priceVersion: "price-v1", inputNanoUsdPerToken: 100, outputNanoUsdPerToken: 500, fxMilliKrwPerUsd: 1400000, fxCheckedAt: now, fxSource: "synthetic-bank", updatedById: "synthetic-rstage" };
    await db.aiServiceConfig.upsert({ where: { environment: "PREVIEW" }, create: { environment: "PREVIEW", ...config }, update: config });
    await db.aiServiceKnowledgeEntry.upsert({ where: { environment_topic: { environment: "PREVIEW", topic: "PREPARATION" } }, create: { environment: "PREVIEW", topic: "PREPARATION", content: guidance, approved: true, updatedById: "synthetic-rstage" }, update: { content: guidance, approved: true } });
});
afterAll(async () => {
    if (!fixturesStarted) {
        vi.unstubAllEnvs();
        await db.$disconnect();
        return;
    }
    // Dispatched rows cannot be settled as UNDISPATCHED; account for their held reservations below.
    for (const row of await rows()) if (row.status === "PROCESSING" && !row.dispatched) await settle(db, "PREVIEW", row.id, row.attempt, { kind: "UNDISPATCHED" }, now);
    const heldRows = (await rows()).filter(row => (row.status === "PROCESSING" && row.dispatched) || row.status === "UNKNOWN");
    if (heldRows.some(row => row.month !== monthKst(now))) throw new Error("R_STAGE_HELD_RESERVATION_WRONG_MONTH");
    const heldReservedKrw = heldRows.reduce((sum, row) => sum + row.reservedKrw, 0);
    await db.aiServiceRequest.deleteMany({ where: { environment: "PREVIEW", subjectHashes: { hasSome: subjectHashes } } });
    if (priorBudget === null && heldReservedKrw > 0) {
        const result = await db.aiServiceBudgetMonth.updateMany({
            where: { environment: "PREVIEW", month: monthKst(now), reservedKrw: { gte: heldReservedKrw } },
            data: { reservedKrw: { decrement: heldReservedKrw } },
        });
        if (result.count !== 1) throw new Error("R_STAGE_BUDGET_RESERVATION_MISSING_OR_INSUFFICIENT");
    }
    await db.aiServiceNonce.deleteMany({ where: { id: { in: nonceIds } } });
    // AiServiceDeletionAudit is append-only and remains as documented test residue.
    if (rainRemoved) {
        if (priorRain) await db.aiServiceKnowledgeEntry.create({ data: priorRain });
        else await db.aiServiceKnowledgeEntry.deleteMany({ where: { environment: "PREVIEW", topic: "RAIN" } });
    }
    if (priorGuidance) {
        const { id, ...data } = priorGuidance;
        await db.aiServiceKnowledgeEntry.update({ where: { id }, data });
    } else await db.aiServiceKnowledgeEntry.deleteMany({ where: { environment: "PREVIEW", topic: "PREPARATION" } });
    if (priorConfig) {
        const { environment, ...data } = priorConfig;
        const current = await db.aiServiceConfig.findUniqueOrThrow({ where: { environment } });
        await db.aiServiceConfig.update({ where: { environment }, data: { ...data, hmacVersions: [...new Set([...data.hmacVersions, ...current.hmacVersions])] } });
    } else await db.aiServiceConfig.deleteMany({ where: { environment: "PREVIEW" } });
    try {
        const quotaSnapshot = priorQuota;
        const metricSnapshot = priorMetrics;
        if (quotaSnapshot) await db.$transaction(async tx => {
            await tx.aiServiceQuotaBucket.deleteMany({ where: { environment: "PREVIEW", id: { notIn: quotaSnapshot.map(row => row.id) } } });
            for (const row of quotaSnapshot) {
                const { id, window, kind, aliases, accepted, expiresAt } = row;
                const result = await tx.aiServiceQuotaBucket.updateMany({ where: { id, environment: "PREVIEW" }, data: { window, kind, aliases, accepted, expiresAt } });
                if (!result.count) await tx.aiServiceQuotaBucket.create({ data: row });
            }
        });
        if (metricSnapshot) await db.$transaction(async tx => {
            await tx.aiServiceDailyMetric.deleteMany({ where: { environment: "PREVIEW", id: { notIn: metricSnapshot.map(row => row.id) } } });
            for (const row of metricSnapshot) {
                const { id, day, category, count, modelCalls, usedKrw } = row;
                const result = await tx.aiServiceDailyMetric.updateMany({ where: { id, environment: "PREVIEW" }, data: { day, category, count, modelCalls, usedKrw } });
                if (!result.count) await tx.aiServiceDailyMetric.create({ data: row });
            }
        });
        if (priorBudget) {
            // Zero-cost settle and no corrections or billing leave these amounts unchanged.
            // A changed amount must be reported rather than reduced against the immutable trigger.
            // Each successful path calls markDispatched, incrementing the existing month's
            // dispatchGeneration. The trigger forbids decreases, and reconcileMonth uses it for
            // coveredThroughGeneration, so it is not restored. This monotonic dispatch counter is
            // documented residue in the shared isolated DB; version, reservedKrw and unknownCount are restored.
            const { id, usedKrw, correctionKrw, billedKrw, reservedKrw, version, unknownCount } = priorBudget;
            const result = await db.aiServiceBudgetMonth.updateMany({
                where: { id, environment: "PREVIEW", usedKrw, correctionKrw, billedKrw },
                data: { usedKrw, correctionKrw, billedKrw, reservedKrw, version, unknownCount },
            });
            if (result.count !== 1) throw new Error("R_STAGE_BUDGET_AMOUNTS_CHANGED_OR_ROW_MISSING");
        }
        // A newly created BudgetMonth cannot be deleted (no-delete trigger) and remains as residue.
        // PREVIEW v1 KeyPin is append-only and cannot be deleted. Every suite file uses the same
        // v1 encryption Buffer.alloc(32, 1) and HMAC Buffer.alloc(32, 2), so fingerprints match
        // and cross-rejection does not occur. It remains shared residue in the isolated DB.
    } finally {
        vi.unstubAllEnvs();
        await db.$disconnect();
    }
});

describe.sequential("R-stage synthetic route and direct adapter", () => {
    it("S1: route returns approved preparation TEXT and records one request", async () => {
        const text = "야호 준비물을 알려 주세요";
        expect(decide(text)).toMatchObject({ verdict: "ALLOW", type: "PREPARATION" });
        const before = await rows();
        const response = await POST(request(payload(text)));
        expect(response.status).toBe(200);
        expect(await response.json()).toEqual(skillReply(guidance));
        expect(await rows()).toHaveLength(before.length + 1);
    });
    // UNKNOWN is mapped to GENERAL before claim, so the route records no request (D5).
    it("S2: route returns the general handoff card without recording", async () => {
        expect(decide("야호 예약을 도와 주세요")).toMatchObject({ verdict: "UNKNOWN" });
        const before = await rows();
        const response = await POST(request(payload("야호 예약을 도와 주세요")));
        expect(response.status).toBe(200);
        expect(await response.json()).toEqual(skillHandoffCard(GENERAL_HANDOFF));
        expect(await rows()).toHaveLength(before.length);
    });
    // PREPARATION_RAIN is allowed and claimed; absent RAIN guidance leads to GENERAL after one ledger row.
    it("S1 and S2: direct adapter exposes the underlying outcome kinds", async () => {
        expect(decide("야호 준비물과 우천 안내")).toMatchObject({ verdict: "ALLOW", type: "PREPARATION_RAIN" });
        expect(await db.aiServiceKnowledgeEntry.findUnique({ where: { environment_topic: { environment: "PREVIEW", topic: "RAIN" } } })).toBeNull();
        expect(await deps.tools.execute({ name: "get_approved_guidance", args: { topic: "RAIN" } }, new AbortController().signal)).toEqual({ kind: "GUIDANCE", content: null });
        for (const [text, kind, reply] of [["야호 준비물 알려 주세요", "TEXT", skillReply(guidance)], ["야호 준비물과 우천 안내", "GENERAL_HANDOFF", skillHandoffCard(GENERAL_HANDOFF)]] as const) {
            const delegate = vi.fn(handleSkillOutcome);
            const before = await rows();
            const actual = await handleKakaoSkill(headers(), JSON.stringify(payload(text)), `rstage-direct-${randomUUID()}`, deps, delegate, auth);
            expect(actual).toEqual(reply);
            expect(delegate).toHaveBeenCalledOnce();
            expect((await delegate.mock.results[0].value).kind).toBe(kind);
            expect(await rows()).toHaveLength(before.length + 1);
        }
    });
    it("S3: rejects version 1.0 before recording", async () => {
        const before = await rows();
        const response = await POST(request({ ...payload("야호 준비물을 알려 주세요"), version: "1.0" }));
        expect(response.status).toBe(200);
        expect(await response.json()).toEqual(skillHandoffCard());
        expect(await rows()).toHaveLength(before.length);
    });
    it("S4: rejects prod kind", async () => {
        const before = await rows();
        const response = await POST(request(payload("야호 준비물을 알려 주세요"), prod));
        expect(response.status).toBe(503);
        expect(await rows()).toHaveLength(before.length);
    });
    it("S5: rejects callbackUrl before delegation", async () => {
        const delegate = vi.fn(handleSkillOutcome);
        const body = payload("야호 준비물을 알려 주세요");
        const before = await rows();
        const reply = await handleKakaoSkill(headers(), JSON.stringify({ ...body, userRequest: { ...body.userRequest, callbackUrl: "https://example.invalid/callback" } }), `rstage-callback-${randomUUID()}`, deps, delegate, auth);
        expect(reply).toEqual(skillHandoffCard());
        expect(delegate).not.toHaveBeenCalled();
        expect(await rows()).toHaveLength(before.length);
    });
    it("S6: rejects phone PII before delegate and DB access", async () => {
        const delegate = vi.fn(handleSkillOutcome);
        const blockedDb = new Proxy(db, { get() { throw new Error("unexpected DB access"); } });
        const reply = await handleKakaoSkill(headers(), JSON.stringify(payload("야호 준비물 010-1234-5678")), `rstage-pii-${randomUUID()}`, { ...deps, db: blockedDb }, delegate, auth);
        expect(reply).toEqual(skillHandoffCard(GENERAL_HANDOFF));
        expect(delegate).not.toHaveBeenCalled();
    });
    it("S7: PROGRAM_LIST nonce permits one initial claim and rejects replay", async () => {
        const block = `rstage-${randomUUID()}`;
        const binding = { menuId: "PROGRAM_LIST", expectedBlock: block, expectedMessage: "프로그램 안내", payloadHash: programListPayloadHash(block) };
        const registrySpy = vi.spyOn(nonceRegistry, "approvedProgramList").mockReturnValue({ expectedBlock: binding.expectedBlock, expectedMessage: binding.expectedMessage });
        let nonce: string;
        try { nonce = await issueNonce(db, "PREVIEW", "PROGRAM_LIST"); }
        finally { registrySpy.mockRestore(); }
        const saved = await readNonce(db, "PREVIEW", nonce);
        if (!saved) throw new Error("missing nonce fixture");
        nonceIds.push(saved.id);
        const input = { environment: "PREVIEW" as const, now, authContext: auth, nonce: { nonce, binding }, hmacPins: hmacPins(keys, "PREVIEW"), requestHashes: hashes(keys, "request", "PREVIEW", randomUUID()), payloadHashes: hashes(keys, "payload", "PREVIEW", "rstage-program-list"), subjectHashes };
        const before = await rows();
        const result = await claim(db, input);
        expect(result.kind).toBe("CLAIMED");
        if (result.kind !== "CLAIMED") throw new Error("missing initial claim");
        expect((await readNonce(db, "PREVIEW", nonce))?.state).toBe("CONSUMED");
        const consume = vi.spyOn(nonceModule, "consumeIssuedNonce");
        try {
            await expect(claim(db, { ...input, requestHashes: hashes(keys, "request", "PREVIEW", randomUUID()) })).rejects.toThrow(ServiceDenied);
            expect(consume).toHaveBeenCalledOnce();
            await expect(consume.mock.results[0].value).rejects.toThrow(ServiceDenied);
        } finally {
            consume.mockRestore();
        }
        expect(await rows()).toHaveLength(before.length + 1);
        await settle(db, "PREVIEW", result.row.id, result.row.attempt, { kind: "UNDISPATCHED" }, now);
    });
});
