import { randomUUID } from "node:crypto";
import { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { assertSafeE2eDatabaseUrls } from "../../e2e/support/db-safety";
import { restoreNonceConfig } from "./nonce-config-fixture";
import { consumeIssuedNonce, consumeRecoverableNonce, enterNonceRecovery, issueNonce, readNonce, verifyNonce } from "@/server/ai-service/nonce";
import { hashNonce, programListPayloadHash } from "@/server/ai-service/nonce-binding";
import * as nonceRegistry from "@/server/ai-service/nonce-registry";
import * as nonceClock from "@/server/ai-service/nonce-clock";
import { transaction } from "@/server/ai-service/repository";
import type { Database } from "@/server/ai-service/repository";
import { authenticateSkillContext } from "@/server/ai-service/transport";
import { hashes, hmacPins } from "@/server/ai-service/crypto";
import { monthKst } from "@/server/ai-service/cost";
import { claim, recoverNonceClaim, settle } from "@/server/ai-service/ledger";
import { purgeExpiredNonces } from "@/server/ai-service/retention";

// Requires migrated isolated PostgreSQL 55435/yaho_e2e; both URLs must name it.
const urls = assertSafeE2eDatabaseUrls({ DATABASE_URL: process.env.DATABASE_URL, DIRECT_URL: process.env.DIRECT_URL }, { additionalPorts: ["55435"] });
if (Object.values(urls).some(url => url.port !== "55435")) throw new Error("NONCE_TEST_REQUIRES_55435");
const db = new PrismaClient();
const ownedNonceHashes: string[] = [];
const now = new Date();
const block = `nonce-test-${randomUUID()}`;
const binding = { menuId: "PROGRAM_LIST", expectedBlock: block, expectedMessage: "프로그램 안내", payloadHash: programListPayloadHash(block) };
async function issue(issuedAt = now) {
    const registrySpy = vi.spyOn(nonceRegistry, "approvedProgramList").mockReturnValue({ expectedBlock: binding.expectedBlock, expectedMessage: binding.expectedMessage });
    const clockSpy = vi.spyOn(nonceClock, "issuanceClock").mockReturnValue(issuedAt);
    let nonce: string;
    try { nonce = await issueNonce(db, "PREVIEW", "PROGRAM_LIST"); ownedNonceHashes.push(hashNonce(nonce)); }
    finally { registrySpy.mockRestore(); clockSpy.mockRestore(); }
    const row = await readNonce(db, "PREVIEW", nonce);
    if (!row) throw new Error("missing fixture");
    return { nonce, binding };
}
const keys = { encryption: { v1: Buffer.alloc(32, 1) }, hmac: { v1: Buffer.alloc(32, 2) }, activeEncryption: "v1", activeHmac: "v1" };
const secrets = { prod: "synthetic-integration-prod-secret-0123456789abcdef", test: "synthetic-integration-test-secret-0123456789abcdef" };
const authContext = authenticateSkillContext(new Headers({ "x-yaho-skill-key": secrets.test }), secrets, "PREVIEW");
const input = (nonce: Awaited<ReturnType<typeof issue>>) => ({
    environment: "PREVIEW" as const, now, authContext, nonce, hmacPins: hmacPins(keys, "PREVIEW"),
    requestHashes: hashes(keys, "request", "PREVIEW", randomUUID()),
    payloadHashes: hashes(keys, "payload", "PREVIEW", "synthetic-nonce-payload"),
    subjectHashes: hashes(keys, "subject", "PREVIEW", randomUUID()),
});
const requestIds: string[] = [];
let priorConfig: Awaited<ReturnType<typeof db.aiServiceConfig.findUnique>>;
let priorBudget: Awaited<ReturnType<typeof db.aiServiceBudgetMonth.findUnique>>;
const month = monthKst(now);
beforeAll(async () => {
    priorConfig = await db.aiServiceConfig.findUnique({ where: { environment: "PREVIEW" } });
    priorBudget = await db.aiServiceBudgetMonth.findUnique({ where: { environment_month: { environment: "PREVIEW", month } } });
    const config = { paused: false, schedulerEnabled: false, provider: "TEST_DOUBLE", model: "gpt-6-luna", priceVersion: "price-v1", inputNanoUsdPerToken: 100, outputNanoUsdPerToken: 500, fxMilliKrwPerUsd: 1400000, fxCheckedAt: now, fxSource: "synthetic-bank", updatedById: "synthetic-nonce-test" };
    await db.aiServiceConfig.upsert({ where: { environment: "PREVIEW" }, update: config, create: { environment: "PREVIEW", ...config } });
});
afterAll(async () => {
    for (const id of requestIds) {
        const row = await db.aiServiceRequest.findUnique({ where: { id } });
        if (row?.status === "PROCESSING" && !row.dispatched) await settle(db, "PREVIEW", id, row.attempt, { kind: "UNDISPATCHED" }, now);
    }
    const held = await db.aiServiceRequest.findMany({ where: { id: { in: requestIds }, OR: [{ status: "PROCESSING", dispatched: true }, { status: "UNKNOWN" }] } });
    if (held.some(row => row.month !== month)) throw new Error("NONCE_HELD_WRONG_MONTH");
    const heldReservedKrw = held.reduce((sum, row) => sum + row.reservedKrw, 0);
    await db.aiServiceRequest.deleteMany({ where: { id: { in: requestIds } } });
    if (priorBudget === null && heldReservedKrw > 0) {
        const result = await db.aiServiceBudgetMonth.updateMany({ where: { environment: "PREVIEW", month, reservedKrw: { gte: heldReservedKrw } }, data: { reservedKrw: { decrement: heldReservedKrw } } });
        if (result.count !== 1) throw new Error("NONCE_BUDGET_RESERVATION_MISSING");
    }
    if (priorBudget) {
        const { id, usedKrw, correctionKrw, billedKrw, reservedKrw, version, unknownCount } = priorBudget;
        const result = await db.aiServiceBudgetMonth.updateMany({ where: { id, environment: "PREVIEW", usedKrw, correctionKrw, billedKrw }, data: { usedKrw, correctionKrw, billedKrw, reservedKrw, version, unknownCount } });
        if (result.count !== 1) throw new Error("NONCE_BUDGET_CHANGED");
    }
    await db.aiServiceNonce.deleteMany({ where: { environment: "PREVIEW", nonceHash: { in: ownedNonceHashes } } });
    if (priorConfig !== undefined) await restoreNonceConfig(db, priorConfig);
    await db.$disconnect();
});

describe("nonce storage on isolated PostgreSQL 55435", () => {
    it("consumes once and rejects replay", async () => {
        const submission = await issue();
        expect(await verifyNonce(db, "PREVIEW", submission, now)).toBe(true);
        await transaction(db, "PREVIEW", tx => consumeIssuedNonce(tx, "PREVIEW", submission, now));
        await expect(transaction(db, "PREVIEW", tx => consumeIssuedNonce(tx, "PREVIEW", submission, now))).rejects.toThrow();
    });
    it("rolls back consumption with the surrounding transaction", async () => {
        const submission = await issue();
        await expect(transaction(db, "PREVIEW", async tx => { await consumeIssuedNonce(tx, "PREVIEW", submission, now); throw new Error("rollback"); })).rejects.toThrow();
        expect((await readNonce(db, "PREVIEW", submission.nonce))?.state).toBe("ISSUED");
    });
    it("rejects expired consumption and recovery entry", async () => {
        const submission = await issue(new Date(now.getTime() - 31 * 60_000));
        expect(await verifyNonce(db, "PREVIEW", submission, now)).toBe(false);
        await expect(transaction(db, "PREVIEW", tx => consumeIssuedNonce(tx, "PREVIEW", submission, now))).rejects.toThrow();
        expect(await enterNonceRecovery(db, "PREVIEW", submission, now)).toBe(false);
    });
    it("allows only one concurrent initial consumption", async () => {
        const submission = await issue();
        const results = await Promise.allSettled(Array.from({ length: 2 }, () =>
            transaction(db, "PREVIEW", tx => consumeIssuedNonce(tx, "PREVIEW", submission, now))));
        expect(results.filter(result => result.status === "fulfilled")).toHaveLength(1);
    });
    it("denies recovery entry and recovery consumption after initial consumption", async () => {
        const submission = await issue();
        await transaction(db, "PREVIEW", tx => consumeIssuedNonce(tx, "PREVIEW", submission, now));
        expect(await enterNonceRecovery(db, "PREVIEW", submission, now)).toBe(false);
        await expect(transaction(db, "PREVIEW", tx => consumeRecoverableNonce(tx, "PREVIEW", submission, now))).rejects.toThrow();
        expect(await readNonce(db, "PREVIEW", submission.nonce)).toMatchObject({ state: "CONSUMED", version: 1 });
    });
    it("denies recovery for consumed nonces with no matching ledger for either request", async () => {
        const submission = await issue();
        await transaction(db, "PREVIEW", tx => consumeIssuedNonce(tx, "PREVIEW", submission, now));
        const first = input(submission);
        for (const attempt of [first, first, input(submission)])
            await expect(recoverNonceClaim(db, attempt)).rejects.toThrow();
        expect(await readNonce(db, "PREVIEW", submission.nonce)).toMatchObject({ state: "CONSUMED", version: 1 });
        expect(await db.aiServiceRequest.count({ where: { environment: "PREVIEW", requestHashes: { hasSome: first.requestHashes } } })).toBe(0);
    });
    it("rolls back initial consumption when claim insertion fails", async () => {
        const submission = await issue();
        const claimInput = input(submission);
        let insertionAttempted = false;
        const failingDb = db.$extends({ query: { aiServiceRequest: { async create() { insertionAttempted = true; throw new Error("synthetic claim insertion failure"); } } } });
        await expect(claim(failingDb as unknown as Database, claimInput)).rejects.toThrow();
        expect(insertionAttempted).toBe(true);
        expect(await readNonce(db, "PREVIEW", submission.nonce)).toMatchObject({ state: "ISSUED", version: 0 });
        expect(await db.aiServiceRequest.count({ where: { environment: "PREVIEW", requestHashes: { hasSome: claimInput.requestHashes } } })).toBe(0);
    });
    it("retains nonce before the retention boundary and writes one audit when deleting it", async () => {
        const issuedAt = new Date("1900-01-01T00:00:00.000Z");
        const retentionMs = 31 * 60_000;
        const cutoff = new Date(issuedAt.getTime());
        // Refuse to purge unrelated fixtures, even on the isolated test database.
        expect(await db.aiServiceNonce.count({ where: { environment: "PREVIEW", issuedAt: { lte: cutoff } } })).toBe(0);
        const submission = await issue(issuedAt);
        const auditWhere = { environment: "PREVIEW", kind: "NONCE_PURGE" };
        const before = await db.aiServiceDeletionAudit.count({ where: auditWhere });
        expect((await purgeExpiredNonces(db, "PREVIEW", new Date(issuedAt.getTime() + retentionMs - 1), retentionMs)).deleted).toBe(0);
        expect(await readNonce(db, "PREVIEW", submission.nonce)).not.toBeNull();
        expect(await db.aiServiceDeletionAudit.count({ where: auditWhere })).toBe(before);
        expect((await purgeExpiredNonces(db, "PREVIEW", new Date(issuedAt.getTime() + retentionMs), retentionMs)).deleted).toBe(1);
        expect(await readNonce(db, "PREVIEW", submission.nonce)).toBeNull();
        expect(await db.aiServiceDeletionAudit.count({ where: auditWhere })).toBe(before + 1);
    });
});
