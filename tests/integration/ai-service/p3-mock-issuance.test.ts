import { randomBytes, randomUUID } from "node:crypto";
import { PrismaClient } from "@prisma/client";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { assertSafeE2eDatabaseUrls } from "../../e2e/support/db-safety";
import { ServiceDenied, type Environment } from "@/server/ai-service/contracts";
import { monthKst } from "@/server/ai-service/cost";
import { hashes, hmacPins } from "@/server/ai-service/crypto";
import { claim, settle } from "@/server/ai-service/ledger";
import { issueNonce, NONCE_TTL_MS, readNonce, verifyNonce, type NonceSubmission } from "@/server/ai-service/nonce";
import { programListPayloadHash } from "@/server/ai-service/nonce-binding";
import * as nonceRegistry from "@/server/ai-service/nonce-registry";
import { authenticateSkillContext } from "@/server/ai-service/transport";

// Serial execution against the isolated 55435 database only.
if (process.env.VERCEL_ENV || process.env.PLAYWRIGHT_PREVIEW_E2E === "1") throw new Error("P3MOCK_LOCAL_ONLY");
const urls = assertSafeE2eDatabaseUrls({ DATABASE_URL: process.env.DATABASE_URL, DIRECT_URL: process.env.DIRECT_URL }, { additionalPorts: ["55435"] });
if (Object.values(urls).some(url => url.port !== "55435")) throw new Error("P3MOCK_REQUIRES_55435");
const db = new PrismaClient();
const now = new Date();
const month = monthKst(now);
const keys = { encryption: { v1: Buffer.alloc(32, 1) }, hmac: { v1: Buffer.alloc(32, 2) }, activeEncryption: "v1", activeHmac: "v1" };
const subjectHashes = hashes(keys, "subject", "PREVIEW", `p3-mock-subject-${randomUUID()}`);
const secrets = { prod: "synthetic-integration-prod-secret-0123456789abcdef", test: "synthetic-integration-test-secret-0123456789abcdef" };
const authContext = authenticateSkillContext(new Headers({ "x-yaho-skill-key": secrets.test }), secrets, "PREVIEW");
const productionAuthContext = authenticateSkillContext(new Headers({ "x-yaho-skill-key": secrets.prod }), secrets, "PRODUCTION");
const nonceIds: string[] = [];
const rows = () => db.aiServiceRequest.findMany({ where: { environment: "PREVIEW", subjectHashes: { hasSome: subjectHashes } } });
const nonceCount = (environment: Environment = "PREVIEW") => db.aiServiceNonce.count({ where: { environment } });
const budget = (environment: Environment = "PREVIEW") => db.aiServiceBudgetMonth.findMany({ where: { environment }, orderBy: { id: "asc" } });
const quota = (environment: Environment = "PREVIEW") => db.aiServiceQuotaBucket.findMany({ where: { environment }, orderBy: { id: "asc" } });
let priorConfig: Awaited<ReturnType<typeof db.aiServiceConfig.findUnique>>;
let priorBudget: Awaited<ReturnType<typeof db.aiServiceBudgetMonth.findUnique>>;
let priorQuota: Awaited<ReturnType<typeof db.aiServiceQuotaBucket.findMany>>;
let priorDailyMetricCount = 0;
let started = false;
let cleanedHeldReservedKrw = 0;

async function issueSynthetic() {
    const expectedBlock = `p3-mock-${randomUUID()}`;
    const expectedMessage = "합성 프로그램 안내";
    const binding = { menuId: "PROGRAM_LIST", expectedBlock, expectedMessage, payloadHash: programListPayloadHash(expectedBlock) };
    const spy = vi.spyOn(nonceRegistry, "approvedProgramList").mockReturnValue({ expectedBlock, expectedMessage });
    let nonce: string;
    try { nonce = await issueNonce(db, "PREVIEW", "PROGRAM_LIST"); } finally { spy.mockRestore(); }
    const row = await readNonce(db, "PREVIEW", nonce);
    if (!row) throw new Error("P3MOCK_MISSING_NONCE");
    nonceIds.push(row.id);
    return { nonce, binding };
}
function claimInput(nonce: NonceSubmission, environment: Environment = "PREVIEW") {
    return { environment, now, authContext: environment === "PREVIEW" ? authContext : productionAuthContext, nonce, hmacPins: hmacPins(keys, environment), requestHashes: hashes(keys, "request", environment, randomUUID()), payloadHashes: hashes(keys, "payload", environment, "synthetic-payload"), subjectHashes: environment === "PREVIEW" ? subjectHashes : hashes(keys, "subject", environment, "p3-mock-production-subject") };
}
async function sweep() {
    for (const row of await rows()) if (row.status === "PROCESSING" && !row.dispatched) await settle(db, "PREVIEW", row.id, row.attempt, { kind: "UNDISPATCHED" }, now);
    const held = (await rows()).filter(row => (row.status === "PROCESSING" && row.dispatched) || row.status === "UNKNOWN");
    if (held.some(row => row.month !== month)) throw new Error("P3MOCK_HELD_WRONG_MONTH");
    cleanedHeldReservedKrw += held.reduce((sum, row) => sum + row.reservedKrw, 0);
    await db.aiServiceRequest.deleteMany({ where: { environment: "PREVIEW", subjectHashes: { hasSome: subjectHashes } } });
    const ids = [...nonceIds];
    await db.aiServiceNonce.deleteMany({ where: { id: { in: ids } } });
    expect(await rows()).toHaveLength(0);
    expect(await db.aiServiceNonce.count({ where: { id: { in: ids } } })).toBe(0);
    nonceIds.length = 0;
}
beforeAll(async () => {
    const stale = await db.aiServiceRequest.count({ where: { environment: "PREVIEW", status: "PROCESSING", attemptDeadline: { lte: new Date(Date.now() + 120_000) } } });
    if (stale) throw new Error("P3MOCK_STALE_PROCESSING");
    priorConfig = await db.aiServiceConfig.findUnique({ where: { environment: "PREVIEW" } });
    priorBudget = await db.aiServiceBudgetMonth.findUnique({ where: { environment_month: { environment: "PREVIEW", month } } });
    priorQuota = await db.aiServiceQuotaBucket.findMany({ where: { environment: "PREVIEW" } });
    priorDailyMetricCount = await db.aiServiceDailyMetric.count({ where: { environment: "PREVIEW" } });
    started = true;
    const config = { paused: false, schedulerEnabled: false, provider: "TEST_DOUBLE", model: "gpt-6-luna", priceVersion: "price-v1", inputNanoUsdPerToken: 100, outputNanoUsdPerToken: 500, fxMilliKrwPerUsd: 1400000, fxCheckedAt: now, fxSource: "synthetic-bank", updatedById: "synthetic-p3-mock" };
    await db.aiServiceConfig.upsert({ where: { environment: "PREVIEW" }, create: { environment: "PREVIEW", ...config }, update: config });
});
afterEach(async () => {
    vi.restoreAllMocks();
    if (!started) return;
    await sweep();
    const current = await db.aiServiceBudgetMonth.findUnique({ where: { environment_month: { environment: "PREVIEW", month } } });
    if (current) expect([current.reservedKrw, current.usedKrw, current.unknownCount]).toEqual([0, 0, 0]);
});
afterAll(async () => {
    if (!started) { await db.$disconnect(); return; }
    await sweep();
    if (priorBudget === null && cleanedHeldReservedKrw > 0) {
        const result = await db.aiServiceBudgetMonth.updateMany({ where: { environment: "PREVIEW", month, reservedKrw: { gte: cleanedHeldReservedKrw } }, data: { reservedKrw: { decrement: cleanedHeldReservedKrw } } });
        if (result.count !== 1) throw new Error("P3MOCK_BUDGET_RESERVATION_MISSING");
    }
    if (priorBudget) {
        const { id, usedKrw, correctionKrw, billedKrw, reservedKrw, version, unknownCount } = priorBudget;
        const result = await db.aiServiceBudgetMonth.updateMany({ where: { id, environment: "PREVIEW", usedKrw, correctionKrw, billedKrw }, data: { usedKrw, correctionKrw, billedKrw, reservedKrw, version, unknownCount } });
        if (result.count !== 1) throw new Error("P3MOCK_BUDGET_CHANGED");
    }
    if (priorConfig) {
        const { environment, paused, schedulerEnabled, provider, model, priceVersion, inputNanoUsdPerToken, outputNanoUsdPerToken, fxMilliKrwPerUsd, fxCheckedAt, fxSource, updatedById } = priorConfig;
        const current = await db.aiServiceConfig.findUniqueOrThrow({ where: { environment } });
        await db.aiServiceConfig.update({ where: { environment }, data: { paused, schedulerEnabled, provider, model, priceVersion, inputNanoUsdPerToken, outputNanoUsdPerToken, fxMilliKrwPerUsd, fxCheckedAt, fxSource, updatedById, hmacVersions: [...new Set([...priorConfig.hmacVersions, ...current.hmacVersions])] } });
    } else await db.aiServiceConfig.deleteMany({ where: { environment: "PREVIEW" } });
    await db.$transaction(async tx => {
        await tx.aiServiceQuotaBucket.deleteMany({ where: { environment: "PREVIEW", id: { notIn: priorQuota.map(row => row.id) } } });
        for (const row of priorQuota) {
            const { id, window, kind, aliases, accepted, expiresAt } = row;
            const result = await tx.aiServiceQuotaBucket.updateMany({ where: { id, environment: "PREVIEW" }, data: { window, kind, aliases, accepted, expiresAt } });
            if (!result.count) await tx.aiServiceQuotaBucket.create({ data: row });
        }
    });
    expect(await db.aiServiceDailyMetric.count({ where: { environment: "PREVIEW" } })).toBe(priorDailyMetricCount);
    const finalBudget = await db.aiServiceBudgetMonth.findUnique({ where: { environment_month: { environment: "PREVIEW", month } } });
    if (finalBudget) expect([finalBudget.reservedKrw, finalBudget.usedKrw, finalBudget.unknownCount]).toEqual([0, 0, 0]);
    await db.$disconnect();
});

describe.sequential("P-3 mock issuance", () => {
    it("P-chain: 하나의 nonce로 발급→검증→claim→재검증→재제출 거부", async () => {
        const count = await nonceCount();
        const submission = await issueSynthetic();
        const issued = await readNonce(db, "PREVIEW", submission.nonce);
        expect(issued).toMatchObject({ environment: "PREVIEW", ...submission.binding, state: "ISSUED", version: 0 });
        if (!issued) throw new Error("P3MOCK_MISSING_NONCE");
        expect(issued.expiresAt.getTime() - issued.issuedAt.getTime()).toBe(NONCE_TTL_MS);
        expect(await nonceCount()).toBe(count + 1);
        expect(await verifyNonce(db, "PREVIEW", submission, now)).toBe(true);
        expect(await readNonce(db, "PREVIEW", submission.nonce)).toMatchObject({ state: "ISSUED", version: 0 });
        const result = await claim(db, claimInput(submission));
        expect(result.kind).toBe("CLAIMED");
        if (result.kind !== "CLAIMED") throw new Error("P3MOCK_EXPECTED_CLAIM");
        expect(await rows()).toHaveLength(1);
        expect(result.row.reservedKrw).toBeGreaterThan(0);
        const consumed = await readNonce(db, "PREVIEW", submission.nonce);
        expect(consumed).toMatchObject({ state: "CONSUMED", version: 1 });
        expect(consumed?.consumedAt).not.toBeNull();
        expect(await verifyNonce(db, "PREVIEW", submission, now)).toBe(false);
        await expect(claim(db, claimInput(submission))).rejects.toBeInstanceOf(ServiceDenied);
        expect(await rows()).toHaveLength(1);
        expect(await readNonce(db, "PREVIEW", submission.nonce)).toMatchObject({ state: "CONSUMED", version: 1 });
        expect(await settle(db, "PREVIEW", result.row.id, result.row.attempt, { kind: "UNDISPATCHED" }, now)).toBe(true);
    });
    it("P-seam: 빈 레지스트리 거부 → spy 주입 발급 성공 → 복원 후 거부", async () => {
        const log = vi.spyOn(console, "log"); const warn = vi.spyOn(console, "warn"); const error = vi.spyOn(console, "error");
        const before = await nonceCount();
        await expect(issueNonce(db, "PRODUCTION", "PROGRAM_LIST")).rejects.toBeInstanceOf(ServiceDenied);
        expect(await nonceCount()).toBe(before);
        const submission = await issueSynthetic();
        expect(await nonceCount()).toBe(before + 1);
        expect(await readNonce(db, "PREVIEW", submission.nonce)).toMatchObject({ environment: "PREVIEW", ...submission.binding, state: "ISSUED", version: 0 });
        await expect(issueNonce(db, "PRODUCTION", "PROGRAM_LIST")).rejects.toBeInstanceOf(ServiceDenied);
        expect(await nonceCount()).toBe(before + 1);
        expect(log).not.toHaveBeenCalled(); expect(warn).not.toHaveBeenCalled(); expect(error).not.toHaveBeenCalled();
    });
    it.each(["N4", "N5", "N6", "N7", "N8", "N9", "N11", "N12", "N17", "N20"] as const)("P-verify-negatives: %s", async name => {
        const log = vi.spyOn(console, "log"); const warn = vi.spyOn(console, "warn"); const error = vi.spyOn(console, "error");
        const original = await issueSynthetic();
        const second = name === "N9" ? await issueSynthetic() : null;
        if (name === "N17") await db.$executeRaw`UPDATE "AiServiceNonce" SET "expiresAt" = clock_timestamp() - interval '1 second' WHERE id = ${nonceIds[0]}`;
        let submission: NonceSubmission = original;
        if (name === "N4") submission = { ...original, binding: { ...original.binding, expectedBlock: "altered" } };
        if (name === "N5") submission = { ...original, binding: { ...original.binding, expectedMessage: "altered" } };
        if (name === "N6") submission = { ...original, binding: { ...original.binding, payloadHash: "0".repeat(64) } };
        if (name === "N7") submission = { ...original, binding: { ...original.binding, menuId: "PRICE" } };
        if (name === "N8") submission = { ...original, binding: { ...original.binding, params: {} } as NonceSubmission["binding"] };
        if (name === "N9" && second) submission = { nonce: original.nonce, binding: second.binding };
        if (name === "N12") submission = { ...original, binding: { ...original.binding, expectedMessage: "010-0000-0000" } };
        if (name === "N20") {
            submission = { ...original, nonce: randomBytes(32).toString("hex") };
            expect(await readNonce(db, "PREVIEW", submission.nonce)).toBeNull();
        }
        const environment: Environment = name === "N11" ? "PRODUCTION" : "PREVIEW";
        const beforeRows = await rows(); const beforeBudget = await budget(); const beforeQuota = await quota();
        const beforeCount = await nonceCount(); const productionCount = await nonceCount("PRODUCTION");
        const productionRows = await db.aiServiceRequest.count({ where: { environment: "PRODUCTION" } });
        const productionBudget = await budget("PRODUCTION"); const productionQuota = await quota("PRODUCTION");
        const nonceBefore = await db.aiServiceNonce.findMany({ where: { id: { in: nonceIds } }, orderBy: { id: "asc" } });
        const attempts = second ? [submission, { nonce: second.nonce, binding: original.binding }] : [submission];
        if (second) expect(second.binding.expectedBlock).not.toBe(original.binding.expectedBlock);
        for (const attempt of attempts) {
            if (["N4", "N6", "N7", "N8"].includes(name)) await expect(verifyNonce(db, environment, attempt, now)).rejects.toBeInstanceOf(ServiceDenied);
            else expect(await verifyNonce(db, environment, attempt, now)).toBe(false);
            await expect(claim(db, claimInput(attempt, environment))).rejects.toBeInstanceOf(ServiceDenied);
        }
        expect(await rows()).toEqual(beforeRows); expect(await budget()).toEqual(beforeBudget); expect(await quota()).toEqual(beforeQuota);
        expect(await nonceCount()).toBe(beforeCount); expect(await nonceCount("PRODUCTION")).toBe(productionCount);
        expect(await db.aiServiceRequest.count({ where: { environment: "PRODUCTION" } })).toBe(productionRows);
        expect(await budget("PRODUCTION")).toEqual(productionBudget); expect(await quota("PRODUCTION")).toEqual(productionQuota);
        expect(await db.aiServiceNonce.findMany({ where: { id: { in: nonceIds } }, orderBy: { id: "asc" } })).toEqual(nonceBefore);
        for (const row of nonceBefore) expect(row).toMatchObject({ state: "ISSUED", version: 0 });
        if (name === "N12") {
            const sentinel = "010-0000-0000";
            expect(await db.aiServiceNonce.count({ where: { OR: [{ expectedMessage: { contains: sentinel } }, { expectedBlock: { contains: sentinel } }, { payloadHash: { contains: sentinel } }, { nonceHash: { contains: sentinel } }] } })).toBe(0);
            expect(await db.aiServiceRequest.count({ where: { OR: [{ id: { contains: sentinel } }, { requestKey: { contains: sentinel } }, { payloadHash: { contains: sentinel } }, { rawCiphertext: { contains: sentinel } }] } })).toBe(0);
        }
        expect(log).not.toHaveBeenCalled(); expect(warn).not.toHaveBeenCalled(); expect(error).not.toHaveBeenCalled();
    });
});
