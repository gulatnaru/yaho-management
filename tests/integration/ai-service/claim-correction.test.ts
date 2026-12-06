import { randomUUID } from "node:crypto";
import { Prisma, PrismaClient } from "@prisma/client";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { assertSafeE2eDatabaseUrls } from "../../e2e/support/db-safety";
import { ServiceDenied } from "@/server/ai-service/contracts";
import { monthKst } from "@/server/ai-service/cost";
import { hashes, hmacPins } from "@/server/ai-service/crypto";
import { claim, recoverNonceClaim, settle } from "@/server/ai-service/ledger";
import { consumeIssuedNonce, consumeRecoverableNonce, enterNonceRecovery, expireNonces, issueNonce, readNonce, terminalNonceRecovery } from "@/server/ai-service/nonce";
import { hashNonce, programListPayloadHash } from "@/server/ai-service/nonce-binding";
import * as registry from "@/server/ai-service/nonce-registry";
import * as clock from "@/server/ai-service/judgment-clock";
import * as serviceTools from "@/server/ai-service/tools";
import { transaction, transactionFailureCounts, type Database, type Tx } from "@/server/ai-service/repository";
import { authenticateSkillContext } from "@/server/ai-service/transport";

// All files using this environment run serially on the isolated migrated database.
const urls = assertSafeE2eDatabaseUrls({ DATABASE_URL: process.env.DATABASE_URL, DIRECT_URL: process.env.DIRECT_URL }, { additionalPorts: ["55435"] });
if (Object.values(urls).some(url => url.port !== "55435")) throw new Error("CLAIM_CORRECTION_REQUIRES_55435");
const db = new PrismaClient();
const blocker = new PrismaClient();
const now = new Date();
const month = monthKst(now);
const subjectHashes = hashes({ encryption: { v1: Buffer.alloc(32, 1) }, hmac: { v1: Buffer.alloc(32, 2) }, activeEncryption: "v1", activeHmac: "v1" }, "subject", "PREVIEW", randomUUID());
const keys = { encryption: { v1: Buffer.alloc(32, 1) }, hmac: { v1: Buffer.alloc(32, 2) }, activeEncryption: "v1", activeHmac: "v1" };
const authContext = authenticateSkillContext(new Headers({ "x-yaho-skill-key": "synthetic-integration-test-secret-0123456789abcdef" }), { prod: "synthetic-integration-prod-secret-0123456789abcdef", test: "synthetic-integration-test-secret-0123456789abcdef" }, "PREVIEW");
const block = `claim-correction-${randomUUID()}`;
const binding = { menuId: "PROGRAM_LIST", expectedBlock: block, expectedMessage: "합성 안내", payloadHash: programListPayloadHash(block) };
const nonceHashes: string[] = [];
const rows = () => db.aiServiceRequest.findMany({ where: { environment: "PREVIEW", subjectHashes: { hasSome: subjectHashes } } });
let priorConfig: Awaited<ReturnType<typeof db.aiServiceConfig.findUnique>>;
let priorBudget: Awaited<ReturnType<typeof db.aiServiceBudgetMonth.findUnique>>;
let priorQuota: Awaited<ReturnType<typeof db.aiServiceQuotaBucket.findMany>>;
let started = false;
let cleanedHeldReservedKrw = 0;
async function issue(issueDb: Database = db) {
    const spy = vi.spyOn(registry, "approvedProgramList").mockReturnValue({ expectedBlock: binding.expectedBlock, expectedMessage: binding.expectedMessage });
    try {
        const nonce = await issueNonce(issueDb, "PREVIEW", "PROGRAM_LIST");
        nonceHashes.push(hashNonce(nonce));
        const row = await readNonce(issueDb, "PREVIEW", nonce);
        if (!row) throw new Error("MISSING_NONCE_FIXTURE");
        return { nonce, binding };
    } finally { spy.mockRestore(); }
}
function input(nonce: Awaited<ReturnType<typeof issue>>) {
    return { environment: "PREVIEW" as const, now, authContext, nonce, hmacPins: hmacPins(keys, "PREVIEW"), requestHashes: hashes(keys, "request", "PREVIEW", randomUUID()), payloadHashes: hashes(keys, "payload", "PREVIEW", "synthetic-payload"), subjectHashes };
}
type ClaimSetupStep = "issue" | "claim";
const KNOWN_PRISMA_CODES = ["P2028", "P2010", "P2024"];
const KNOWN_META_CODES = ["55P03", "57014"];
type CodeClass = "listed" | "unlisted" | "absent";
function listedCodeStatus(code: unknown, listed: readonly string[]): CodeClass {
    return typeof code !== "string" ? "absent" : listed.includes(code) ? "listed" : "unlisted";
}
function buildDiagShape(error: unknown, callbackEntered: boolean) {
    let known = false;
    let codeClass: CodeClass = "absent";
    let metaCodeClass: CodeClass = "absent";
    try {
        known = error instanceof Prisma.PrismaClientKnownRequestError;
        if (error && typeof error === "object") {
            const details = error as { code?: unknown; meta?: unknown };
            codeClass = listedCodeStatus(details.code, KNOWN_PRISMA_CODES);
            if (details.meta && typeof details.meta === "object") {
                metaCodeClass = listedCodeStatus((details.meta as { code?: unknown }).code, KNOWN_META_CODES);
            }
        }
    } catch { known = false; }
    return { known, codeClass, metaCodeClass, callbackEntered };
}
type ClaimSetupDiagnosis = {
    step: ClaimSetupStep;
    increased: Array<keyof ReturnType<typeof transactionFailureCounts>>;
} & ReturnType<typeof buildDiagShape>;
function diagnoseClaimSetupFailure(
    step: ClaimSetupStep,
    before: ReturnType<typeof transactionFailureCounts>,
    after: ReturnType<typeof transactionFailureCounts>,
    error: unknown,
    callbackEntered: boolean,
): ClaimSetupDiagnosis {
    const increased = (Object.keys(before) as Array<keyof typeof before>).filter(stage => after[stage] > before[stage]);
    const diagnosis = { step, increased, ...buildDiagShape(error, callbackEntered) };
    console.info("claim setup failure", diagnosis);
    return diagnosis;
}
function expirationRejectionCategory(error: unknown): "lock_timeout" | "policy" | "other_internal" {
    const details = error as { meta?: { code?: unknown } } | null | undefined;
    if (details?.meta?.code === "55P03") return "lock_timeout";
    return error instanceof ServiceDenied ? "policy" : "other_internal";
}
function observeClaimSetupDb(source: Database) {
    const calls: Array<{ callbackEntered: boolean; error?: unknown }> = [];
    const wrapped = { $transaction: (callback: (tx: Tx) => Promise<unknown>, options: object) => {
        const entry: { callbackEntered: boolean; error?: unknown } = { callbackEntered: false };
        calls.push(entry);
        return (source.$transaction as (fn: (tx: Tx) => Promise<unknown>, options: object) => Promise<unknown>)
            .call(source, async tx => { entry.callbackEntered = true; return callback(tx); }, options)
            .catch((caught: unknown) => { entry.error = caught; throw caught; });
    } } as unknown as Database;
    const last = () => calls[calls.length - 1];
    return { db: wrapped, get transactionCalls() { return calls.length; }, get error() { return last()?.error; }, get callbackEntered() { return last()?.callbackEntered ?? false; } };
}
async function runClaimSetupStep<T>(step: ClaimSetupStep, run: (observed: Database) => Promise<T>, source: Database = db): Promise<T> {
    const before = transactionFailureCounts();
    const beforeBudget = await db.aiServiceBudgetMonth.findUnique({ where: { environment_month: { environment: "PREVIEW", month } } });
    const beforeNonceCount = nonceHashes.length;
    const beforeRequestCount = (await rows()).length;
    const observed = observeClaimSetupDb(source);
    try { return await run(observed.db); } catch (caught) {
        diagnoseClaimSetupFailure(step, before, transactionFailureCounts(), observed.error ?? caught, observed.callbackEntered);
        try {
            const issued = await db.aiServiceNonce.findMany({ where: { environment: "PREVIEW", nonceHash: { in: nonceHashes.slice(beforeNonceCount) } }, select: { state: true, version: true } });
            const afterBudget = await db.aiServiceBudgetMonth.findUnique({ where: { environment_month: { environment: "PREVIEW", month } } });
            const afterRequests = await rows();
            console.info("claim setup failure audit", { step, nonce: issued.map(row => ({ state: row.state, version: row.version })), budgetReservedKrwBefore: beforeBudget?.reservedKrw ?? null, budgetReservedKrwAfter: afterBudget?.reservedKrw ?? null, requestCountBefore: beforeRequestCount, requestsAfter: afterRequests.map(row => ({ status: row.status, reservedKrw: row.reservedKrw })) });
        } catch { console.info("claim setup failure audit unavailable", { step }); }
        throw caught;
    }
}
beforeAll(async () => {
    const stale = await db.aiServiceRequest.count({ where: { environment: "PREVIEW", status: "PROCESSING", attemptDeadline: { lte: new Date(Date.now() + 120_000) } } });
    if (stale) throw new Error("CLAIM_CORRECTION_STALE_PROCESSING");
    priorConfig = await db.aiServiceConfig.findUnique({ where: { environment: "PREVIEW" } });
    priorBudget = await db.aiServiceBudgetMonth.findUnique({ where: { environment_month: { environment: "PREVIEW", month } } });
    priorQuota = await db.aiServiceQuotaBucket.findMany({ where: { environment: "PREVIEW" } });
    started = true;
    const config = { paused: false, schedulerEnabled: false, provider: "TEST_DOUBLE", model: "gpt-6-luna", priceVersion: "price-v1", inputNanoUsdPerToken: 100, outputNanoUsdPerToken: 500, fxMilliKrwPerUsd: 1400000, fxCheckedAt: now, fxSource: "synthetic-bank", updatedById: "synthetic-claim-correction" };
    await db.aiServiceConfig.upsert({ where: { environment: "PREVIEW" }, create: { environment: "PREVIEW", ...config }, update: config });
});
afterEach(async () => {
    vi.restoreAllMocks();
    if (!started) return;
    for (const row of await rows()) {
        if (row.status === "PROCESSING" && !row.dispatched) await settle(db, "PREVIEW", row.id, row.attempt, { kind: "UNDISPATCHED" }, now);
    }
    const held = (await rows()).filter(row => (row.status === "PROCESSING" && row.dispatched) || row.status === "UNKNOWN");
    if (held.some(row => row.month !== month)) throw new Error("CLAIM_CORRECTION_HELD_WRONG_MONTH");
    cleanedHeldReservedKrw += held.reduce((sum, row) => sum + row.reservedKrw, 0);
    await db.aiServiceRequest.deleteMany({ where: { environment: "PREVIEW", subjectHashes: { hasSome: subjectHashes } } });
    await db.aiServiceNonce.deleteMany({ where: { environment: "PREVIEW", nonceHash: { in: nonceHashes } } });
    await db.aiServiceQuotaBucket.deleteMany({ where: { environment: "PREVIEW", kind: { not: "GLOBAL_MINUTE" }, aliases: { hasSome: subjectHashes }, id: { notIn: priorQuota.map(row => row.id) } } });
    nonceHashes.length = 0;
});
afterAll(async () => {
    if (!started) { await Promise.all([db.$disconnect(), blocker.$disconnect()]); return; }
    for (const row of await rows()) if (row.status === "PROCESSING" && !row.dispatched) await settle(db, "PREVIEW", row.id, row.attempt, { kind: "UNDISPATCHED" }, now);
    const held = (await rows()).filter(row => (row.status === "PROCESSING" && row.dispatched) || row.status === "UNKNOWN");
    if (held.some(row => row.month !== month)) throw new Error("CLAIM_CORRECTION_HELD_WRONG_MONTH");
    const heldReservedKrw = cleanedHeldReservedKrw + held.reduce((sum, row) => sum + row.reservedKrw, 0);
    await db.aiServiceRequest.deleteMany({ where: { environment: "PREVIEW", subjectHashes: { hasSome: subjectHashes } } });
    if (priorBudget === null && heldReservedKrw > 0) {
        const result = await db.aiServiceBudgetMonth.updateMany({ where: { environment: "PREVIEW", month, reservedKrw: { gte: heldReservedKrw } }, data: { reservedKrw: { decrement: heldReservedKrw } } });
        if (result.count !== 1) throw new Error("CLAIM_CORRECTION_BUDGET_RESERVATION_MISSING");
    }
    await db.aiServiceNonce.deleteMany({ where: { environment: "PREVIEW", nonceHash: { in: nonceHashes } } });
    if (priorConfig) {
        const { environment, paused, schedulerEnabled, provider, model, priceVersion, inputNanoUsdPerToken, outputNanoUsdPerToken, fxMilliKrwPerUsd, fxCheckedAt, fxSource, updatedById } = priorConfig;
        const current = await db.aiServiceConfig.findUniqueOrThrow({ where: { environment } });
        await db.aiServiceConfig.update({ where: { environment }, data: { paused, schedulerEnabled, provider, model, priceVersion, inputNanoUsdPerToken, outputNanoUsdPerToken, fxMilliKrwPerUsd, fxCheckedAt, fxSource, updatedById, hmacVersions: [...new Set([...priorConfig.hmacVersions, ...current.hmacVersions])] } });
    } else await db.aiServiceConfig.deleteMany({ where: { environment: "PREVIEW" } });
    await db.$transaction(async tx => {
        await tx.aiServiceQuotaBucket.deleteMany({ where: { environment: "PREVIEW", id: { notIn: priorQuota.map(row => row.id) } } });
        for (const row of priorQuota) {
            const { id, window, kind, aliases, accepted, expiresAt } = row;
            const updated = await tx.aiServiceQuotaBucket.updateMany({ where: { id, environment: "PREVIEW" }, data: { window, kind, aliases, accepted, expiresAt } });
            if (!updated.count) await tx.aiServiceQuotaBucket.create({ data: row });
        }
    });
    if (priorBudget) {
        const { id, usedKrw, correctionKrw, billedKrw, reservedKrw, version, unknownCount } = priorBudget;
        const updated = await db.aiServiceBudgetMonth.updateMany({ where: { id, environment: "PREVIEW", usedKrw, correctionKrw, billedKrw }, data: { usedKrw, correctionKrw, billedKrw, reservedKrw, version, unknownCount } });
        if (updated.count !== 1) throw new Error("CLAIM_CORRECTION_BUDGET_CHANGED");
    }
    await db.$disconnect();
    await blocker.$disconnect();
});

describe("C1/C2 claim paths on isolated PostgreSQL", () => {
    it("attributes any intermittent issue() failure to exactly one stage bucket", async () => {
        function observe() {
            let error: unknown;
            let callbackEntered = false;
            const wrapped = { $transaction: (callback: (tx: Tx) => Promise<unknown>, options: object) =>
                (db.$transaction as (fn: (tx: Tx) => Promise<unknown>, options: object) => Promise<unknown>)
                    .call(db, async tx => { callbackEntered = true; return callback(tx); }, options)
                    .catch((caught: unknown) => { error = caught; throw caught; }),
            } as unknown as Database;
            return { db: wrapped, get error() { return error; }, get callbackEntered() { return callbackEntered; } };
        }
        const before = transactionFailureCounts();
        let failures = 0;
        for (let i = 0; i < 49; i++) {
            const callBefore = transactionFailureCounts();
            const observed = observe();
            try { await issue(observed.db); } catch {
                failures++;
                const callAfter = transactionFailureCounts();
                const increased = (Object.keys(callBefore) as Array<keyof typeof callBefore>)
                    .filter(stage => callAfter[stage] > callBefore[stage]);
                const shape = buildDiagShape(observed.error, observed.callbackEntered);
                console.info("issue attribution: failure captured", { increased, ...shape });
                if (callAfter.unknown > callBefore.unknown) console.info("issue attribution: unknown failure captured", shape);
            }
        }
        const after = transactionFailureCounts();
        const deltas = (Object.keys(before) as Array<keyof typeof before>).map(stage => ({ stage, count: after[stage] - before[stage] }));
        if (failures === 0) {
            console.info("issue attribution: no failures; attribution not performed");
            expect(deltas.every(delta => delta.count === 0)).toBe(true);
            return;
        }
        if (after.unknown - before.unknown > 0) console.info("issue attribution: unknown; cause undetermined");
        expect(after.unknown - before.unknown).toBe(0);
        expect(deltas.filter(delta => delta.count !== 0)).toHaveLength(1);
        const attributed = deltas.find(delta => delta.count !== 0);
        expect(attributed?.count).toBe(failures);
        console.info("issue attribution:", attributed?.stage, "failures:", failures);
    });

    it.each([
        ["denies RECOVERABLE expiration deterministically when the ISSUED update fails", "issued"],
        ["denies RECOVERABLE expiration deterministically when the second judgment clock fails", "clock"],
        ["denies RECOVERABLE expiration deterministically when the RECOVERABLE update fails", "recoverable"],
        ["denies RECOVERABLE expiration deterministically when the transaction fails after both updates", "commit"],
    ] as const)("%s", async (_name, mode) => {
        const submission = await issue();
        const row = await readNonce(db, "PREVIEW", submission.nonce);
        if (!row) throw new Error("MISSING_NONCE_FIXTURE");
        const judgment = new Date(row.issuedAt.getTime() + 10_000);
        const otherEligible = await db.aiServiceNonce.count({ where: { environment: "PREVIEW", id: { not: row.id }, OR: [
            { state: "ISSUED", expiresAt: { lte: judgment } },
            { state: "RECOVERABLE", recoverExpiresAt: { lte: judgment } },
        ] } });
        expect(otherEligible).toBe(0);
        const deadline = new Date(judgment.getTime() - 1);
        await db.aiServiceNonce.update({ where: { id: row.id }, data: {
            state: "RECOVERABLE", consumedAt: row.issuedAt, expiresAt: deadline, recoverExpiresAt: deadline, version: 1,
        } });
        const beforeRows = await rows();
        const beforeBudget = await db.aiServiceBudgetMonth.findUnique({ where: { environment_month: { environment: "PREVIEW", month } } });
        const injectedError = new Error(`injected ${mode} failure`);
        let calls = 0;
        const clockSpy = vi.spyOn(clock, "judgmentClock").mockImplementation(async () => {
            calls++;
            if (mode === "clock" && calls === 2) throw injectedError;
            return judgment;
        });
        const expirationUpdates: Array<{ state: string; count: number | null }> = [];
        const expirationDb = db.$extends({ query: { aiServiceNonce: { async updateMany({ args, query }) {
            const event = { state: String(args.where?.state), count: null as number | null };
            try {
                if ((mode === "issued" && event.state === "ISSUED") || (mode === "recoverable" && event.state === "RECOVERABLE")) throw injectedError;
                const result = await query(args);
                event.count = result.count;
                if (mode === "commit" && event.state === "RECOVERABLE") await new Promise<void>(resolve => setTimeout(resolve, 300));
                return result;
            } finally { expirationUpdates.push(event); }
        } } } });
        let expirationError: unknown;
        const observedExpirationDb = { $transaction: (...args: Parameters<Database["$transaction"]>) =>
            (expirationDb.$transaction as unknown as (...parameters: typeof args) => Promise<unknown>)(...args).catch(error => { expirationError = error; throw error; }),
        } as unknown as Database;
        try {
            await expect(expireNonces(observedExpirationDb, "PREVIEW", new Date(0))).rejects.toBeInstanceOf(ServiceDenied);
            const issued = { state: "ISSUED", count: 0 };
            const expected = mode === "issued" ? [{ state: "ISSUED", count: null }] : mode === "clock" ? [issued] :
                [issued, { state: "RECOVERABLE", count: mode === "recoverable" ? null : 1 }];
            expect(expirationUpdates).toEqual(expected);
            if (mode === "clock") expect(calls).toBe(2);
            if (mode === "commit") {
                expect(expirationError).toBeInstanceOf(Prisma.PrismaClientKnownRequestError);
                expect(expirationError).toMatchObject({ code: "P2028" });
            } else expect(expirationError).toBe(injectedError);
            expect(await readNonce(db, "PREVIEW", submission.nonce)).toMatchObject({ state: "RECOVERABLE", version: 1 });
            expect(await rows()).toEqual(beforeRows);
            expect(await db.aiServiceBudgetMonth.findUnique({ where: { environment_month: { environment: "PREVIEW", month } } })).toEqual(beforeBudget);
            clockSpy.mockResolvedValue(judgment);
            expect(await expireNonces(db, "PREVIEW", new Date(0))).toBe(1);
            expect(await readNonce(db, "PREVIEW", submission.nonce)).toMatchObject({ state: "EXPIRED", version: 2 });
        } finally { clockSpy.mockRestore(); }
    });
    it("N3 classifies expiration failures without reading messages", () => {
        expect(expirationRejectionCategory(new Error("lock timeout 55P03"))).toBe("other_internal");
        expect(expirationRejectionCategory({ code: "55P03" })).toBe("other_internal");
        const lockError = new Prisma.PrismaClientKnownRequestError("synthetic", { code: "P2010", clientVersion: "synthetic", meta: { code: "55P03" } });
        expect(expirationRejectionCategory(lockError)).toBe("lock_timeout");
        expect(expirationRejectionCategory(new ServiceDenied())).toBe("policy");
    });
    it("N1 excludes unlisted synthetic error details from both diagnostic outputs", () => {
        const secretCode = "P2002";
        const secretMeta = "postgresql://synthetic-host/private";
        const secretPersonal = "synthetic-person@example.invalid";
        const synthetic = { code: secretCode, meta: { code: secretMeta, detail: secretPersonal } };
        const info = vi.spyOn(console, "info").mockImplementation(() => {});
        try {
            const shape = buildDiagShape(synthetic, true);
            expect(shape.codeClass).toBe("unlisted");
            expect(shape.metaCodeClass).toBe("unlisted");
            const counts = transactionFailureCounts();
            diagnoseClaimSetupFailure("claim", counts, counts, synthetic, true);
            console.info("issue attribution: failure captured", shape);
            for (const value of [secretCode, secretMeta, secretPersonal]) {
                expect(JSON.stringify(shape)).not.toContain(value);
                expect(JSON.stringify(info.mock.calls)).not.toContain(value);
            }
        } finally { info.mockRestore(); }
    });
    it("N2 classifies absent error codes without emitting arbitrary strings", () => {
        const sentinel = "synthetic-absent-error-detail";
        const info = vi.spyOn(console, "info").mockImplementation(() => {});
        try {
            for (const error of [new Error(sentinel), { code: undefined, meta: undefined }]) {
                const shape = buildDiagShape(error, false);
                expect(shape.codeClass).toBe("absent");
                expect(shape.metaCodeClass).toBe("absent");
                const counts = transactionFailureCounts();
                diagnoseClaimSetupFailure("claim", counts, counts, error, false);
                console.info("issue attribution: failure captured", shape);
                expect(JSON.stringify(shape)).not.toContain(sentinel);
            }
            expect(JSON.stringify(info.mock.calls)).not.toContain(sentinel);
        } finally { info.mockRestore(); }
    });
    it("diagnoses a synthetic P2028 claim failure with step, bucket, and code", async () => {
        const before = transactionFailureCounts();
        const after = { ...before, transaction: before.transaction + 1 };
        const synthetic = new Prisma.PrismaClientKnownRequestError("synthetic transaction timeout", { code: "P2028", clientVersion: "synthetic" });
        const info = vi.spyOn(console, "info").mockImplementation(() => {});
        try {
            const diagnosis = diagnoseClaimSetupFailure("claim", before, after, synthetic, true);
            expect(diagnosis.step).toBe("claim");
            expect(diagnosis.increased).toEqual(["transaction"]);
            expect(diagnosis.known).toBe(true);
            expect(diagnosis.codeClass).toBe("listed");
            expect(diagnosis.callbackEntered).toBe(true);
            expect(info).toHaveBeenCalledWith("claim setup failure", diagnosis);
        } finally { info.mockRestore(); }
    });
    it("diagnoses an unlisted code as unlisted instead of a verified fixed code", async () => {
        const before = transactionFailureCounts();
        const after = { ...before, other: before.other + 1 };
        const unlisted = new Prisma.PrismaClientKnownRequestError("synthetic unlisted code", { code: "P2002", clientVersion: "synthetic", meta: { code: "23505" } });
        const info = vi.spyOn(console, "info").mockImplementation(() => {});
        try {
            const diagnosis = diagnoseClaimSetupFailure("claim", before, after, unlisted, true);
            expect(diagnosis.known).toBe(true);
            expect(diagnosis.codeClass).toBe("unlisted");
            expect(diagnosis.metaCodeClass).toBe("unlisted");
            expect(diagnosis.increased).toEqual(["other"]);
            expect(info).toHaveBeenCalledWith("claim setup failure", diagnosis);
            const listed = new Prisma.PrismaClientKnownRequestError("synthetic listed meta code", { code: "P2010", clientVersion: "synthetic", meta: { code: "57014" } });
            const listedDiagnosis = diagnoseClaimSetupFailure("issue", before, { ...before, statement: before.statement + 1 }, listed, true);
            expect(listedDiagnosis.codeClass).toBe("listed");
            expect(listedDiagnosis.metaCodeClass).toBe("listed");
        } finally { info.mockRestore(); }
    });
    it("observes the readNonce transaction inside issue()", async () => {
        const observed = observeClaimSetupDb(db);
        const issued = await issue(observed.db);
        expect(observed.transactionCalls).toBe(2);
        expect(issued.nonce).toBeTruthy();
        const synthetic = new Prisma.PrismaClientKnownRequestError("synthetic readNonce transaction timeout", { code: "P2028", clientVersion: "synthetic" });
        let calls = 0;
        const failingSource = { $transaction: (fn: (tx: Tx) => Promise<unknown>, options: object) => {
            calls++;
            if (calls === 2) return Promise.reject(synthetic);
            return (db.$transaction as (fn: (tx: Tx) => Promise<unknown>, options: object) => Promise<unknown>).call(db, fn, options);
        } } as unknown as Database;
        const info = vi.spyOn(console, "info").mockImplementation(() => {});
        try {
            const before = transactionFailureCounts();
            await expect(runClaimSetupStep("issue", failingDb => issue(failingDb), failingSource)).rejects.toBeInstanceOf(ServiceDenied);
            const failureCall = info.mock.calls.find(call => call[0] === "claim setup failure");
            expect(failureCall).toBeDefined();
            const diagnosis = failureCall?.[1] as ClaimSetupDiagnosis;
            expect(diagnosis.step).toBe("issue");
            expect(diagnosis.codeClass).toBe("listed");
            expect(diagnosis.callbackEntered).toBe(false);
            expect(diagnosis.increased).toEqual(["pool"]);
            expect(transactionFailureCounts().pool).toBe(before.pool + 1);
            const auditCall = info.mock.calls.find(call => call[0] === "claim setup failure audit");
            expect(auditCall).toBeDefined();
            expect(auditCall?.[1]).toMatchObject({ step: "issue", nonce: [{ state: "ISSUED", version: 0 }] });
        } finally { info.mockRestore(); }
    });
    it("rolls back stale recovery and nonce consumption when later paused admission rejects", async () => {
        const issued = await runClaimSetupStep("issue", observedIssueDb => issue(observedIssueDb));
        const stale = await runClaimSetupStep("claim", observedClaimDb => claim(observedClaimDb, input(issued)));
        if (stale.kind !== "CLAIMED") throw new Error("EXPECTED_CLAIM");
        expect(stale.row.reservedKrw).toBeGreaterThan(0);
        await db.$executeRaw`UPDATE "AiServiceRequest" SET "attemptDeadline" = "createdAt" WHERE id = ${stale.row.id}`;
        const submission = await issue();
        const before = await db.aiServiceBudgetMonth.findUniqueOrThrow({ where: { environment_month: { environment: "PREVIEW", month } } });
        let recovered = false, configReached = false;
        const tracked = db.$extends({ query: {
            aiServiceRequest: { async updateMany({ args, query }) { const result = await query(args); if (args.data.status === "FAILED" && result.count) recovered = true; return result; } },
            aiServiceConfig: { async findUnique({ args, query }) { configReached = true; return query(args); } },
        } });
        await db.aiServiceConfig.update({ where: { environment: "PREVIEW" }, data: { paused: true } });
        try {
            await expect(claim(tracked as unknown as Database, input(submission))).rejects.toBeInstanceOf(ServiceDenied);
            expect(recovered).toBe(true);
            expect(configReached).toBe(true);
            expect(await db.aiServiceRequest.findUniqueOrThrow({ where: { id: stale.row.id } })).toMatchObject({ status: "PROCESSING" });
            expect(await db.aiServiceBudgetMonth.findUniqueOrThrow({ where: { environment_month: { environment: "PREVIEW", month } } })).toEqual(before);
            expect(await readNonce(db, "PREVIEW", submission.nonce)).toMatchObject({ state: "ISSUED", version: 0 });
        } finally {
            await db.aiServiceConfig.update({ where: { environment: "PREVIEW" }, data: { paused: false } });
        }
        const next = await claim(db, input(submission));
        expect(next.kind).toBe("CLAIMED");
        expect(await db.aiServiceRequest.findUniqueOrThrow({ where: { id: stale.row.id } })).toMatchObject({ status: "FAILED", usedKrw: 0 });
        const after = await db.aiServiceBudgetMonth.findUniqueOrThrow({ where: { environment_month: { environment: "PREVIEW", month } } });
        if (next.kind !== "CLAIMED") throw new Error("EXPECTED_CLAIM");
        expect(after.reservedKrw).toBe(before.reservedKrw - stale.row.reservedKrw + next.row.reservedKrw);
    });
    it.each([
        ["before", -1, false], ["at", 0, false], ["after", 1, false],
        ["stale control at", 0, true], ["stale control after", 1, true],
    ] as const)("initial claim after actual environment lock wait: %s", async (_label, delta, staleControl) => {
        const submission = await issue();
        const nonceRow = await readNonce(db, "PREVIEW", submission.nonce);
        if (!nonceRow) throw new Error("MISSING_NONCE_FIXTURE");
        const deadline = new Date(nonceRow.issuedAt.getTime() + 5000);
        await db.aiServiceNonce.update({ where: { id: nonceRow.id }, data: { expiresAt: deadline } });
        const beforeRows = await rows();
        const beforeBudget = await db.aiServiceBudgetMonth.findUnique({ where: { environment_month: { environment: "PREVIEW", month } } });
        const tools = vi.spyOn(serviceTools, "createTools");
        let restoreClock = () => {};
        try {
            let injected = new Date(deadline.getTime() - 1);
            const preLock = injected;
            const clockSpy = vi.spyOn(clock, "judgmentClock").mockImplementation(async () => staleControl ? preLock : injected);
            restoreClock = () => clockSpy.mockRestore();
            let ready!: () => void, rejectReady!: (error: unknown) => void, release!: () => void;
            const locked = new Promise<void>((resolve, reject) => { ready = resolve; rejectReady = reject; });
            const released = new Promise<void>(resolve => { release = resolve; });
            const hold = blocker.$transaction(async tx => {
                await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended('ai-service:PREVIEW', 21062))`;
                ready(); await released;
            }, { timeout: 5000 });
            void hold.catch(rejectReady);
            try {
            await locked;
            let updateReached = false, pid = 0;
            const tracked = db.$extends({ query: { aiServiceNonce: { async updateMany({ args, query }) { updateReached = true; return query(args); } } } });
            // Only this test adapter lengthens the lock wait. Product transaction settings remain intact.
            const clockDb = { $transaction: (fn: (tx: Tx) => Promise<unknown>, options: { maxWait: number; timeout: number; isolationLevel: "ReadCommitted" }) =>
                tracked.$transaction(async raw => {
                    const result = await raw.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`;
                    pid = result[0].pid;
                    const tx = new Proxy(raw, { get(target, key, receiver) {
                        if (key === "$executeRaw") return (...args: unknown[]) => {
                            const sql = Array.isArray(args[0]) ? args[0].join("") : "";
                            if (sql.includes("lock_timeout")) return target.$executeRaw`SET LOCAL lock_timeout = '150ms'`;
                            return Reflect.apply(target.$executeRaw, target, args);
                        };
                        return Reflect.get(target, key, receiver);
                    } });
                    return fn(tx as Tx);
                }, options),
            } as unknown as Database;
            const result = Promise.allSettled([claim(clockDb, input(submission))]);
            let observedWait = false;
            try {
                for (let i = 0; i < 100 && !observedWait; i++) {
                    if (pid) {
                        const [{ waiting }] = await db.$queryRaw<Array<{ waiting: boolean }>>`SELECT EXISTS (SELECT 1 FROM pg_locks WHERE pid = ${pid} AND locktype = 'advisory' AND NOT granted) AS waiting`;
                        observedWait = waiting;
                    }
                    if (!observedWait) await new Promise(resolve => setTimeout(resolve, 1));
                }
                injected = new Date(deadline.getTime() + delta);
            } finally { release(); await hold; }
            const settled = (await result)[0];
            expect(observedWait).toBe(true);
            expect(updateReached).toBe(true);
            expect(clockSpy).toHaveBeenCalled();
            const accepted = delta < 0 || staleControl;
            if (accepted) {
                expect(settled.status).toBe("fulfilled");
                if (settled.status === "fulfilled") expect(settled.value.kind).toBe("CLAIMED");
                expect(await rows()).toHaveLength(beforeRows.length + 1);
                expect((await readNonce(db, "PREVIEW", submission.nonce))?.state).toBe("CONSUMED");
                // The intentionally stale clock contradicts the required at/after denial.
                if (staleControl) expect(settled.status).not.toBe("rejected");
            } else {
                expect(settled.status).toBe("rejected");
                if (settled.status === "rejected") expect(settled.reason).toBeInstanceOf(ServiceDenied);
                expect(await rows()).toEqual(beforeRows);
                expect(await db.aiServiceBudgetMonth.findUnique({ where: { environment_month: { environment: "PREVIEW", month } } })).toEqual(beforeBudget);
                expect((await readNonce(db, "PREVIEW", submission.nonce))?.state).toBe("ISSUED");
            }
            expect(tools).not.toHaveBeenCalled();
            } finally { release(); await hold.catch(() => {}); }
        } finally { restoreClock(); tools.mockRestore(); }
    });
    it("safely denies an initial claim when the product lock timeout is exceeded", async () => {
        const submission = await issue();
        const beforeRows = await rows();
        const beforeBudget = await db.aiServiceBudgetMonth.findUnique({ where: { environment_month: { environment: "PREVIEW", month } } });
        let ready!: () => void, release!: () => void;
        const locked = new Promise<void>(resolve => { ready = resolve; });
        const released = new Promise<void>(resolve => { release = resolve; });
        const hold = blocker.$transaction(async tx => {
            await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended('ai-service:PREVIEW', 21062))`;
            ready(); await released;
        }, { timeout: 5000 });
        await locked;
        try { await expect(claim(db, input(submission))).rejects.toBeInstanceOf(ServiceDenied); }
        finally { release(); await hold; }
        expect(await rows()).toEqual(beforeRows);
        expect(await db.aiServiceBudgetMonth.findUnique({ where: { environment_month: { environment: "PREVIEW", month } } })).toEqual(beforeBudget);
        expect((await readNonce(db, "PREVIEW", submission.nonce))?.state).toBe("ISSUED");
    });
    it("recovers an overdue request using the database clock despite an old caller clock", async () => {
        const submission = await issue();
        const a = input(submission);
        const created = await claim(db, a);
        if (created.kind !== "CLAIMED") throw new Error("EXPECTED_CLAIM");
        await db.$executeRaw`UPDATE "AiServiceRequest" SET "attemptDeadline" = "createdAt" WHERE id = ${created.row.id}`;
        const before = await db.aiServiceBudgetMonth.findUniqueOrThrow({ where: { environment_month: { environment: "PREVIEW", month } } });
        await expect(claim(db, { ...a, now: new Date(now.getTime() - 60_000) })).rejects.toBeInstanceOf(ServiceDenied);
        expect(await db.aiServiceRequest.findUniqueOrThrow({ where: { id: created.row.id } })).toMatchObject({ status: "PROCESSING" });
        const after = await db.aiServiceBudgetMonth.findUniqueOrThrow({ where: { environment_month: { environment: "PREVIEW", month } } });
        expect(after).toEqual(before);
        const valid = await claim(db, input(await issue()));
        expect(valid.kind).toBe("CLAIMED");
        expect(await db.aiServiceRequest.findUniqueOrThrow({ where: { id: created.row.id } })).toMatchObject({ status: "FAILED", usedKrw: 0 });
        if (valid.kind !== "CLAIMED") throw new Error("EXPECTED_CLAIM");
        await settle(db, "PREVIEW", valid.row.id, valid.row.attempt, { kind: "UNDISPATCHED" }, now);
        await db.aiServiceRequest.delete({ where: { id: valid.row.id } });
        await db.aiServiceRequest.delete({ where: { id: created.row.id } });
    });
    it.each([false, true])("denies repeated and concurrent A/B claims with ledger=%s", async hasLedger => {
        const submission = await issue();
        const a = input(submission), b = input(submission);
        let created: Awaited<ReturnType<typeof claim>> | undefined;
        if (hasLedger) created = await claim(db, a);
        else await transaction(db, "PREVIEW", tx => consumeIssuedNonce(tx, "PREVIEW", submission, now));
        const old = await readNonce(db, "PREVIEW", submission.nonce);
        if (!old) throw new Error("MISSING_CONSUMED_FIXTURE");
        // Explicit historical CONSUMED row, separate from the initial claim's timestamp.
        await db.aiServiceNonce.update({ where: { id: old.id }, data: { consumedAt: new Date(Date.now() - 60_000) } });
        const beforeRows = await rows();
        const beforeBudget = await db.aiServiceBudgetMonth.findUnique({ where: { environment_month: { environment: "PREVIEW", month } } });
        for (const attempt of [a, a, b, b]) {
            await expect(claim(db, attempt)).rejects.toBeInstanceOf(ServiceDenied);
            await expect(recoverNonceClaim(db, attempt)).rejects.toBeInstanceOf(ServiceDenied);
        }
        const concurrent = await Promise.allSettled([claim(db, a), claim(db, a), claim(db, b), claim(db, b), recoverNonceClaim(db, a), recoverNonceClaim(db, b)]);
        expect(concurrent.every(result => result.status === "rejected" && result.reason instanceof ServiceDenied)).toBe(true);
        expect(await rows()).toEqual(beforeRows);
        const afterBudget = await db.aiServiceBudgetMonth.findUnique({ where: { environment_month: { environment: "PREVIEW", month } } });
        expect(afterBudget).toEqual(beforeBudget);
        expect(await readNonce(db, "PREVIEW", submission.nonce)).toMatchObject({ state: "CONSUMED", version: 1 });
        if (created?.kind === "CLAIMED") {
            await settle(db, "PREVIEW", created.row.id, created.row.attempt, { kind: "UNDISPATCHED" }, now);
            await db.aiServiceRequest.delete({ where: { id: created.row.id } });
        }
    });
    it("denies same and different IDs for a consumed nonce without ledger and disables direct and concurrent recovery", async () => {
        const submission = await issue();
        await transaction(db, "PREVIEW", tx => consumeIssuedNonce(tx, "PREVIEW", submission, now));
        const a = input(submission), b = input(submission);
        expect(await enterNonceRecovery(db, "PREVIEW", submission, now)).toBe(false);
        await expect(transaction(db, "PREVIEW", tx => consumeRecoverableNonce(tx, "PREVIEW", submission, now))).rejects.toBeInstanceOf(ServiceDenied);
        const results = await Promise.allSettled([claim(db, a), claim(db, b), recoverNonceClaim(db, a), recoverNonceClaim(db, b), recoverNonceClaim(db, a)]);
        expect(results.every(result => result.status === "rejected" && result.reason instanceof ServiceDenied)).toBe(true);
        expect(await readNonce(db, "PREVIEW", submission.nonce)).toMatchObject({ state: "CONSUMED", version: 1 });
        expect(await rows()).toHaveLength(0);
    });
    it("rolls back a failed insertion and permits one ordinary retry", async () => {
        const submission = await issue(), a = input(submission);
        let reached = false;
        const failingDb = db.$extends({ query: { aiServiceRequest: { async create() { reached = true; throw new Error("injected insertion failure"); } } } });
        await expect(claim(failingDb as unknown as Database, a)).rejects.toBeInstanceOf(ServiceDenied);
        expect(reached).toBe(true);
        expect(await readNonce(db, "PREVIEW", submission.nonce)).toMatchObject({ state: "ISSUED", version: 0 });
        expect(await rows()).toHaveLength(0);
        const success = await claim(db, a);
        expect(success.kind).toBe("CLAIMED");
        if (success.kind !== "CLAIMED") throw new Error("EXPECTED_CLAIM");
        expect(await settle(db, "PREVIEW", success.row.id, success.row.attempt, { kind: "UNDISPATCHED" }, now)).toBe(true);
        await db.aiServiceRequest.delete({ where: { id: success.row.id } });
    });
    it.each([["before", true], ["after", false]] as const)("uses the real DB clock for initial claim %s expiry", async (_label, accepted) => {
        const submission = await issue();
        const nonceRow = await readNonce(db, "PREVIEW", submission.nonce);
        if (!nonceRow) throw new Error("MISSING_NONCE_FIXTURE");
        if (accepted) await db.$executeRaw`UPDATE "AiServiceNonce" SET "expiresAt" = clock_timestamp() + interval '5 seconds' WHERE id = ${nonceRow.id}`;
        else await db.$executeRaw`UPDATE "AiServiceNonce" SET "expiresAt" = clock_timestamp() - interval '1 second' WHERE id = ${nonceRow.id}`;
        const beforeRows = await rows();
        const beforeBudget = await db.aiServiceBudgetMonth.findUnique({ where: { environment_month: { environment: "PREVIEW", month } } });
        let updates = 0;
        const tracked = db.$extends({ query: { aiServiceNonce: { async updateMany({ args, query }) { updates++; return query(args); } } } });
        const result = claim(tracked as unknown as Database, input(submission));
        if (accepted) expect((await result).kind).toBe("CLAIMED");
        else {
            await expect(result).rejects.toBeInstanceOf(ServiceDenied);
            expect(await rows()).toEqual(beforeRows);
            expect(await db.aiServiceBudgetMonth.findUnique({ where: { environment_month: { environment: "PREVIEW", month } } })).toEqual(beforeBudget);
        }
        expect(updates).toBe(1);
        expect((await readNonce(db, "PREVIEW", submission.nonce))?.state).toBe(accepted ? "CONSUMED" : "ISSUED");
    });
    it("preserves the nonce-free duplicate contract", async () => {
        const submission = await issue(), a = input(submission);
        await claim(db, a);
        const beforeRows = await rows();
        const beforeBudget = await db.aiServiceBudgetMonth.findUnique({ where: { environment_month: { environment: "PREVIEW", month } } });
        const { nonce: _nonce, ...withoutNonce } = a;
        void _nonce;
        expect(await claim(db, withoutNonce)).toMatchObject({ kind: "DUPLICATE", status: "PROCESSING" });
        expect(await rows()).toEqual(beforeRows);
        expect(await db.aiServiceBudgetMonth.findUnique({ where: { environment_month: { environment: "PREVIEW", month } } })).toEqual(beforeBudget);
    });
    it("denies an expired consumed nonce replay without changing ledger or budget", async () => {
        const submission = await issue(), a = input(submission);
        await claim(db, a);
        const nonceRow = await readNonce(db, "PREVIEW", submission.nonce);
        if (!nonceRow) throw new Error("MISSING_NONCE_FIXTURE");
        await db.$executeRaw`UPDATE "AiServiceNonce" SET "expiresAt" = clock_timestamp() - interval '1 second' WHERE id = ${nonceRow.id}`;
        const beforeRows = await rows();
        const beforeBudget = await db.aiServiceBudgetMonth.findUnique({ where: { environment_month: { environment: "PREVIEW", month } } });
        const beforeNonce = await readNonce(db, "PREVIEW", submission.nonce);
        await expect(claim(db, a)).rejects.toBeInstanceOf(ServiceDenied);
        expect(await rows()).toEqual(beforeRows);
        expect(await db.aiServiceBudgetMonth.findUnique({ where: { environment_month: { environment: "PREVIEW", month } } })).toEqual(beforeBudget);
        expect(await readNonce(db, "PREVIEW", submission.nonce)).toEqual(beforeNonce);
    });
    it("denies a duplicate when its nonce changes during ledger lookup", async () => {
        const submission = await issue(), a = input(submission);
        await claim(db, a);
        const nonceRow = await readNonce(db, "PREVIEW", submission.nonce);
        if (!nonceRow) throw new Error("MISSING_NONCE_FIXTURE");
        const beforeRows = await rows();
        const beforeBudget = await db.aiServiceBudgetMonth.findUnique({ where: { environment_month: { environment: "PREVIEW", month } } });
        let changed = false;
        const tracked = db.$extends({ query: { aiServiceRequest: { async findFirst({ args, query }) {
            const result = await query(args);
            if (result) {
                await db.aiServiceNonce.update({ where: { id: nonceRow.id }, data: { expectedMessage: "synthetic-race-change" } });
                changed = true;
            }
            return result;
        } } } });
        await expect(claim(tracked as unknown as Database, a)).rejects.toBeInstanceOf(ServiceDenied);
        expect(changed).toBe(true);
        expect(await rows()).toEqual(beforeRows);
        expect(await db.aiServiceBudgetMonth.findUnique({ where: { environment_month: { environment: "PREVIEW", month } } })).toEqual(beforeBudget);
        expect(await readNonce(db, "PREVIEW", submission.nonce)).toMatchObject({ state: "CONSUMED", expectedMessage: "synthetic-race-change", version: nonceRow.version });
    });
    it("denies a copied authentication context presented as trusted source", async () => {
        const submission = await issue(), a = input(submission);
        await claim(db, a);
        const beforeRows = await rows();
        const beforeBudget = await db.aiServiceBudgetMonth.findUnique({ where: { environment_month: { environment: "PREVIEW", month } } });
        await expect(claim(db, { ...a, authContext: { ...authContext } as typeof authContext })).rejects.toBeInstanceOf(ServiceDenied);
        expect(await rows()).toEqual(beforeRows);
        expect(await db.aiServiceBudgetMonth.findUnique({ where: { environment_month: { environment: "PREVIEW", month } } })).toEqual(beforeBudget);
    });
    it.each([
        ["before", -1, true], ["at", 0, false], ["after", 1, false],
    ] as const)("uses the post-lock server clock on initial claim %s the deadline", async (_label, delta, accepted) => {
        const submission = await issue();
        const nonceRow = await readNonce(db, "PREVIEW", submission.nonce);
        if (!nonceRow) throw new Error("MISSING_NONCE_FIXTURE");
        const deadline = new Date(nonceRow.issuedAt.getTime() + 5000);
        await db.aiServiceNonce.update({ where: { id: nonceRow.id }, data: { expiresAt: deadline } });
        let clockReads = 0, updates = 0;
        const tracked = db.$extends({ query: { aiServiceNonce: { async updateMany({ args, query }) { updates++; return query(args); } } } });
        // The database still obtains both locks; only its returned clock is controlled.
        const clockDb = { $transaction: (fn: (tx: Tx) => Promise<unknown>, options: { maxWait: number; timeout: number; isolationLevel: "ReadCommitted" }) =>
            tracked.$transaction(async raw => {
                const tx = new Proxy(raw, { get(target, key, receiver) {
                    if (key === "$queryRaw") return (...args: unknown[]) => {
                        const text = Array.isArray(args[0]) ? args[0].join("") : "";
                        if (text.includes("clock_timestamp() AS now")) { clockReads++; return Promise.resolve([{ now: new Date(deadline.getTime() + delta) }]); }
                        return Reflect.apply(target.$queryRaw, target, args);
                    };
                    return Reflect.get(target, key, receiver);
                } });
                return fn(tx as Tx);
            }, options),
        } as unknown as Database;
        const beforeRows = await rows();
        const beforeBudget = await db.aiServiceBudgetMonth.findUnique({ where: { environment_month: { environment: "PREVIEW", month } } });
        const operation = claim(clockDb, input(submission));
        if (accepted) expect((await operation).kind).toBe("CLAIMED");
        else {
            await expect(operation).rejects.toBeInstanceOf(ServiceDenied);
            expect(await rows()).toEqual(beforeRows);
            expect(await db.aiServiceBudgetMonth.findUnique({ where: { environment_month: { environment: "PREVIEW", month } } })).toEqual(beforeBudget);
        }
        expect(clockReads).toBeGreaterThan(0);
        expect(updates).toBe(1);
        expect((await readNonce(db, "PREVIEW", submission.nonce))?.state).toBe(accepted ? "CONSUMED" : "ISSUED");
    });
    it.each([-60_000, 60_000])("admits an unexpired initial nonce despite caller time offset %s", async offset => {
        const config = await db.aiServiceConfig.findUniqueOrThrow({ where: { environment: "PREVIEW" } });
        try {
            if (offset < 0) await db.aiServiceConfig.update({ where: { environment: "PREVIEW" }, data: { fxCheckedAt: new Date(now.getTime() - 120_000) } });
            const submission = await issue();
            const result = await claim(db, { ...input(submission), now: new Date(now.getTime() + offset) });
            expect(result.kind).toBe("CLAIMED");
            expect(await readNonce(db, "PREVIEW", submission.nonce)).toMatchObject({ state: "CONSUMED" });
            expect(await rows()).toHaveLength(1);
        } finally {
            if (offset < 0) await db.aiServiceConfig.update({ where: { environment: "PREVIEW" }, data: { fxCheckedAt: config.fxCheckedAt } });
        }
    });
    it.each([
        ["menu", (s: Awaited<ReturnType<typeof issue>>) => ({ ...s, binding: { ...s.binding, menuId: "PRICE" } })],
        ["block", (s: Awaited<ReturnType<typeof issue>>) => ({ ...s, binding: { ...s.binding, expectedBlock: "altered" } })],
        ["message", (s: Awaited<ReturnType<typeof issue>>) => ({ ...s, binding: { ...s.binding, expectedMessage: "altered" } })],
        ["hash", (s: Awaited<ReturnType<typeof issue>>) => ({ ...s, binding: { ...s.binding, payloadHash: "0".repeat(64) } })],
        ["other nonce", (s: Awaited<ReturnType<typeof issue>>) => ({ ...s, nonce: "0".repeat(64) })],
    ])("independently denies duplicate with altered %s and no side effects", async (_name, alter) => {
        const submission = await issue(), a = input(submission);
        await claim(db, a);
        const beforeRows = await rows();
        const beforeBudget = await db.aiServiceBudgetMonth.findUnique({ where: { environment_month: { environment: "PREVIEW", month } } });
        const beforeNonce = await readNonce(db, "PREVIEW", submission.nonce);
        const toolSpy = vi.spyOn(serviceTools, "createTools");
        const logs = [vi.spyOn(console, "log"), vi.spyOn(console, "warn"), vi.spyOn(console, "error")];
        try {
            await expect(claim(db, { ...a, nonce: alter(submission) })).rejects.toBeInstanceOf(ServiceDenied);
            expect(await rows()).toEqual(beforeRows);
            expect(await db.aiServiceBudgetMonth.findUnique({ where: { environment_month: { environment: "PREVIEW", month } } })).toEqual(beforeBudget);
            expect(await readNonce(db, "PREVIEW", submission.nonce)).toEqual(beforeNonce);
            expect(toolSpy).not.toHaveBeenCalled();
            for (const log of logs) expect(log).not.toHaveBeenCalled();
        } finally { vi.restoreAllMocks(); }
    });
    it("denies binding and authentication mutations on a consumed original claim", async () => {
        const submission = await issue(), a = input(submission);
        const created = await claim(db, a);
        if (created.kind !== "CLAIMED") throw new Error("EXPECTED_CLAIM");
        const changed = [
            { ...submission, binding: { ...binding, menuId: "PRICE" } },
            { ...submission, binding: { ...binding, expectedBlock: "other" } },
            { ...submission, binding: { ...binding, expectedMessage: "other" } },
            { ...submission, binding: { ...binding, payloadHash: "0".repeat(64) } },
        ];
        const before = await rows();
        const budget = await db.aiServiceBudgetMonth.findUniqueOrThrow({ where: { environment_month: { environment: "PREVIEW", month } } });
        for (const nonce of changed) await expect(claim(db, { ...a, nonce })).rejects.toBeInstanceOf(ServiceDenied);
        await expect(claim(db, { ...a, payloadHashes: hashes(keys, "payload", "PREVIEW", "different") })).rejects.toBeInstanceOf(ServiceDenied);
        await expect(claim(db, { ...a, authContext: {} as typeof authContext })).rejects.toBeInstanceOf(ServiceDenied);
        await expect(claim(db, { ...a, environment: "PRODUCTION" })).rejects.toBeInstanceOf(ServiceDenied);
        expect(await rows()).toEqual(before);
        expect(await db.aiServiceBudgetMonth.findUniqueOrThrow({ where: { environment_month: { environment: "PREVIEW", month } } })).toEqual(budget);
        expect(await readNonce(db, "PREVIEW", submission.nonce)).toMatchObject({ state: "CONSUMED", version: 1 });
        await settle(db, "PREVIEW", created.row.id, created.row.attempt, { kind: "UNDISPATCHED" }, now);
        await db.aiServiceRequest.delete({ where: { id: created.row.id } });
    });
    it("denies a duplicate with a separately issued nonce before nonce consumption", async () => {
        const a = input(await issue());
        const created = await claim(db, a);
        expect(created.kind).toBe("CLAIMED");
        const bSubmission = await issue();
        const beforeRows = await rows();
        expect(beforeRows).toHaveLength(1);
        expect(beforeRows[0]).toMatchObject({ status: "PROCESSING", settledAt: null });
        const beforeBudget = await db.aiServiceBudgetMonth.findUnique({ where: { environment_month: { environment: "PREVIEW", month } } });
        let updates = 0;
        const tracked = db.$extends({ query: { aiServiceNonce: { async updateMany({ args, query }) { updates++; return query(args); } } } });
        await expect(claim(tracked as unknown as Database, { ...a, nonce: bSubmission })).rejects.toBeInstanceOf(ServiceDenied);
        expect(updates).toBe(0);
        expect(await readNonce(db, "PREVIEW", bSubmission.nonce)).toMatchObject({ state: "ISSUED", version: 0 });
        expect(await readNonce(db, "PREVIEW", a.nonce.nonce)).toMatchObject({ state: "CONSUMED", version: 1 });
        expect(await rows()).toEqual(beforeRows);
        expect(await db.aiServiceBudgetMonth.findUnique({ where: { environment_month: { environment: "PREVIEW", month } } })).toEqual(beforeBudget);
    });
    it("admits one initial claim and denies original and cross-submitted nonce replays", async () => {
        const one = await issue(), two = await issue();
        const a = input(one), b = input(two);
        const results = await Promise.allSettled([claim(db, a), claim(db, a)]);
        expect(results.filter(result => result.status === "fulfilled")).toHaveLength(1);
        expect(results.filter(result => result.status === "rejected" && result.reason instanceof ServiceDenied)).toHaveLength(1);
        const second = await claim(db, b);
        expect(second.kind).toBe("CLAIMED");
        const beforeRows = await rows();
        const beforeBudget = await db.aiServiceBudgetMonth.findUniqueOrThrow({ where: { environment_month: { environment: "PREVIEW", month } } });
        for (const attempt of [a, b, { ...a, nonce: two }, { ...b, nonce: one }]) {
            await expect(claim(db, attempt)).rejects.toBeInstanceOf(ServiceDenied);
            await expect(recoverNonceClaim(db, attempt)).rejects.toBeInstanceOf(ServiceDenied);
        }
        const afterRows = await rows();
        const afterBudget = await db.aiServiceBudgetMonth.findUniqueOrThrow({ where: { environment_month: { environment: "PREVIEW", month } } });
        expect(afterRows).toHaveLength(2);
        expect(afterRows.map(row => [row.id, row.status, row.dispatched, row.usedKrw]).sort()).toEqual(beforeRows.map(row => [row.id, row.status, row.dispatched, row.usedKrw]).sort());
        expect([afterBudget.reservedKrw, afterBudget.usedKrw]).toEqual([beforeBudget.reservedKrw, beforeBudget.usedKrw]);
        expect(await readNonce(db, "PREVIEW", one.nonce)).toMatchObject({ state: "CONSUMED", version: 1 });
        expect(await readNonce(db, "PREVIEW", two.nonce)).toMatchObject({ state: "CONSUMED", version: 1 });
        const legacy = await readNonce(db, "PREVIEW", two.nonce);
        if (!legacy) throw new Error("EXPECTED_LEGACY_NONCE");
        await db.aiServiceNonce.update({ where: { id: legacy.id }, data: { state: "RECOVERABLE", recoverExpiresAt: new Date(Date.now() + 30_000) } });
        await expect(claim(db, b)).rejects.toBeInstanceOf(ServiceDenied);
        await expect(recoverNonceClaim(db, b)).rejects.toBeInstanceOf(ServiceDenied);
        expect(await readNonce(db, "PREVIEW", two.nonce)).toMatchObject({ state: "RECOVERABLE", version: 1 });
        for (const row of afterRows) {
            const current = await db.aiServiceRequest.findUniqueOrThrow({ where: { id: row.id } });
            if (current.status === "PROCESSING") {
                expect(await settle(db, "PREVIEW", current.id, current.attempt, { kind: "UNDISPATCHED" }, now)).toBe(true);
            }
            await db.aiServiceRequest.delete({ where: { id: row.id } });
        }
    });
    it("classifies an actual PostgreSQL statement timeout internally while returning safe denial", async () => {
        const before = transactionFailureCounts();
        let reached = false;
        let originalError: unknown;
        const observedDb = { $transaction: (...args: Parameters<Database["$transaction"]>) =>
            (db.$transaction as unknown as (...parameters: typeof args) => Promise<unknown>)(...args).catch(error => { originalError = error; throw error; }),
        } as unknown as Database;
        await expect(transaction(observedDb, "PREVIEW", async tx => { reached = true; await tx.$queryRaw`SELECT pg_sleep(0.3)`; })).rejects.toBeInstanceOf(ServiceDenied);
        expect(reached).toBe(true);
        expect(originalError).toBeInstanceOf(Prisma.PrismaClientKnownRequestError);
        expect(originalError).toMatchObject({ code: "P2010", meta: { code: "57014" } });
        const after = transactionFailureCounts();
        expect(after.statement).toBe(before.statement + 1);
        expect(after.policy).toBe(before.policy);
    });
    it.each(["ISSUED", "RECOVERABLE"] as const)("expires %s across the real DB deadline under competing calls", async state => {
        const otherEligible = await db.aiServiceNonce.count({ where: { environment: "PREVIEW", OR: [
            { state: "ISSUED", expiresAt: { lte: new Date(Date.now() + 5000) } },
            { state: "RECOVERABLE", recoverExpiresAt: { lte: new Date(Date.now() + 5000) } },
        ] } });
        expect(otherEligible).toBe(0);
        const submission = await issue();
        const row = await readNonce(db, "PREVIEW", submission.nonce);
        if (!row) throw new Error("MISSING_NONCE_FIXTURE");
        if (state === "RECOVERABLE") await db.aiServiceNonce.update({ where: { id: row.id }, data: { state, consumedAt: new Date(), recoverExpiresAt: new Date(Date.now() + 60_000), version: 1 } });
        else await db.$executeRaw`UPDATE "AiServiceNonce" SET "expiresAt" = clock_timestamp() + interval '5 seconds' WHERE id = ${row.id}`;
        expect(await expireNonces(db, "PREVIEW", new Date(0))).toBe(0);
        expect((await db.aiServiceNonce.findUniqueOrThrow({ where: { id: row.id } })).state).toBe(state);
        if (state === "RECOVERABLE") await db.$executeRaw`UPDATE "AiServiceNonce" SET "recoverExpiresAt" = clock_timestamp() - interval '1 second' WHERE id = ${row.id}`;
        else await db.$executeRaw`UPDATE "AiServiceNonce" SET "expiresAt" = clock_timestamp() - interval '1 second' WHERE id = ${row.id}`;
        const outcomes = await Promise.allSettled(Array.from({ length: 3 }, () => expireNonces(db, "PREVIEW", new Date(0))));
        const successes = outcomes.filter((value): value is PromiseFulfilledResult<number> => value.status === "fulfilled");
        expect(successes.length).toBeGreaterThan(0);
        expect(successes.reduce((sum, value) => sum + value.value, 0)).toBe(1);
        expect(outcomes.filter(value => value.status === "rejected").every(value => value.status === "rejected" && value.reason instanceof ServiceDenied)).toBe(true);
        expect(await db.aiServiceNonce.findUniqueOrThrow({ where: { id: row.id } })).toMatchObject({ state: "EXPIRED", version: state === "ISSUED" ? 1 : 2 });
    });
    it.each([-1, 0, 1].flatMap(ttl => [-1, 0, 1].map(recovery => [ttl, recovery] as const)))("denies RECOVERABLE claim with TTL delta %i ms and recovery delta %i ms", async (ttlDelta, recoveryDelta) => {
        const submission = await issue();
        const row = await readNonce(db, "PREVIEW", submission.nonce);
        if (!row) throw new Error("MISSING_NONCE_FIXTURE");
        const judgment = new Date(row.issuedAt.getTime() + 10_000);
        const beforeRows = await rows();
        const beforeBudget = await db.aiServiceBudgetMonth.findUnique({ where: { environment_month: { environment: "PREVIEW", month } } });
        let calls = 0, affected = 0;
        const tracked = db.$extends({ query: { aiServiceNonce: { async updateMany({ args, query }) {
            calls++; const result = await query(args); affected += result.count; return result;
        } } } });
        const clockSpy = vi.spyOn(clock, "judgmentClock").mockResolvedValue(judgment);
        try {
                await db.aiServiceNonce.update({ where: { id: row.id }, data: {
                    state: "RECOVERABLE", consumedAt: row.issuedAt, expiresAt: new Date(judgment.getTime() + ttlDelta),
                    recoverExpiresAt: new Date(judgment.getTime() + recoveryDelta), version: 1,
                } });
                await expect(claim(tracked as unknown as Database, input(submission))).rejects.toBeInstanceOf(ServiceDenied);
                expect(calls).toBeGreaterThanOrEqual(1);
                expect(affected).toBe(0);
                expect(await readNonce(db, "PREVIEW", submission.nonce)).toMatchObject({ state: "RECOVERABLE", version: 1 });
                expect(await rows()).toEqual(beforeRows);
                expect(await db.aiServiceBudgetMonth.findUnique({ where: { environment_month: { environment: "PREVIEW", month } } })).toEqual(beforeBudget);
        } finally { clockSpy.mockRestore(); }
    });
    it.each([false, true])("denies competing RECOVERABLE claims with expiration=%s", async expired => {
        const submission = await issue();
        const row = await readNonce(db, "PREVIEW", submission.nonce);
        if (!row) throw new Error("MISSING_NONCE_FIXTURE");
        const judgment = new Date(row.issuedAt.getTime() + 10_000);
        const deadline = new Date(judgment.getTime() + (expired ? -1 : 60_000));
        if (expired) {
            const otherEligible = await db.aiServiceNonce.count({ where: { environment: "PREVIEW", id: { not: row.id }, OR: [
                { state: "ISSUED", expiresAt: { lte: judgment } },
                { state: "RECOVERABLE", recoverExpiresAt: { lte: judgment } },
            ] } });
            expect(otherEligible).toBe(0);
        }
        await db.aiServiceNonce.update({ where: { id: row.id }, data: {
            state: "RECOVERABLE", consumedAt: row.issuedAt, expiresAt: deadline, recoverExpiresAt: deadline, version: 1,
        } });
        const beforeRows = await rows();
        const beforeBudget = await db.aiServiceBudgetMonth.findUnique({ where: { environment_month: { environment: "PREVIEW", month } } });
        const clockSpy = vi.spyOn(clock, "judgmentClock").mockResolvedValue(judgment);
        try {
            const events: Array<{ operation: "claim" | "expiration"; state: string; count: number | null }> = [];
            const claimDb = db.$extends({ query: { aiServiceNonce: { async updateMany({ args, query }) {
                const result = await query(args);
                events.push({ operation: "claim", state: String(args.where?.state), count: result.count });
                return result;
            } } } });
            const expirationDb = db.$extends({ query: { aiServiceNonce: { async updateMany({ args, query }) {
                const event = { operation: "expiration" as const, state: String(args.where?.state), count: null as number | null };
                try {
                    const result = await query(args);
                    event.count = result.count;
                    return result;
                } finally { events.push(event); }
            } } } });
            let expirationError: unknown;
            const observedExpirationDb = { $transaction: (...args: Parameters<Database["$transaction"]>) =>
                (expirationDb.$transaction as unknown as (...parameters: typeof args) => Promise<unknown>)(...args).catch(error => { expirationError = error; throw error; }),
            } as unknown as Database;
            const claims = Array.from({ length: expired ? 2 : 3 }, () => claim(claimDb as unknown as Database, input(submission)));
            const results = await Promise.allSettled(expired ? [...claims, expireNonces(observedExpirationDb, "PREVIEW", new Date(0))] : claims);
            for (const result of results.slice(0, claims.length)) {
                expect(result.status).toBe("rejected");
                if (result.status === "rejected") expect(result.reason).toBeInstanceOf(ServiceDenied);
            }
            const claimEvents = events.filter(event => event.operation === "claim");
            expect(claimEvents.length).toBeGreaterThanOrEqual(1);
            expect(claimEvents.every(event => event.state === "ISSUED" && event.count === 0)).toBe(true);
            expect(claimEvents.filter(event => event.state === "RECOVERABLE")).toHaveLength(0);
            if (expired) {
                const expiration = results[claims.length];
                const expirationUpdates = events.filter(event => event.operation === "expiration");
                const recoveryUpdate = expirationUpdates.find(event => event.state === "RECOVERABLE");
                if (expiration.status === "fulfilled") {
                    expect(expiration.value).toBe(1);
                    expect(recoveryUpdate?.count).toBe(1);
                } else {
                    expect(expiration.reason).toBeInstanceOf(ServiceDenied);
                    expect(expirationError).toBeDefined();
                    const issued = { operation: "expiration", state: "ISSUED", count: 0 };
                    if (expirationUpdates.length === 0) {
                        expect(expirationUpdates).toEqual([]);
                        console.info("expiration rejection path: lock_or_pool_acquisition_failed");
                    } else if (!recoveryUpdate) {
                        if (expirationUpdates[0]?.count === null) {
                            expect(expirationUpdates).toEqual([{ ...issued, count: null }]);
                            console.info("expiration rejection path: issued_update_failed");
                        } else {
                            expect(expirationUpdates).toEqual([issued]);
                            console.info("expiration rejection path: before_recoverable_update");
                        }
                    } else if (recoveryUpdate.count === null) {
                        expect(expirationUpdates).toEqual([issued, { operation: "expiration", state: "RECOVERABLE", count: null }]);
                        console.info("expiration rejection path: recoverable_update_failed");
                    } else {
                        expect(expirationUpdates).toEqual([issued, { operation: "expiration", state: "RECOVERABLE", count: 1 }]);
                        console.info("expiration rejection path: recoverable_update_completed_transaction_failed");
                    }
                    console.info(`expiration rejection category: ${expirationRejectionCategory(expirationError)}`);
                }
                if (expirationUpdates.length > 0) expect(expirationUpdates.length).toBeGreaterThanOrEqual(1);
            }
            const current = await readNonce(db, "PREVIEW", submission.nonce);
            if (expired) {
                const expiration = results[claims.length];
                if (expiration.status === "fulfilled") expect(current).toMatchObject({ state: "EXPIRED", version: 2 });
                else expect(current).toMatchObject({ state: "RECOVERABLE", version: 1 });
                const t5 = events.findIndex(event => event.operation === "expiration" && event.state === "RECOVERABLE" && event.count === 1);
                const beforeT5 = claimEvents.filter(event => t5 < 0 || events.indexOf(event) < t5);
                const afterT5 = claimEvents.filter(event => t5 >= 0 && events.indexOf(event) > t5);
                expect(beforeT5.length + afterT5.length).toBe(claimEvents.length);
            }
            else expect(current).toMatchObject({ state: "RECOVERABLE", version: 1 });
            expect(current?.state).not.toBe("CONSUMED");
            expect(await rows()).toEqual(beforeRows);
            expect(await db.aiServiceBudgetMonth.findUnique({ where: { environment_month: { environment: "PREVIEW", month } } })).toEqual(beforeBudget);
        } finally { clockSpy.mockRestore(); }
    });
    it("denies RECOVERABLE expiration before updates when the environment lock is held", async () => {
        const submission = await issue();
        const row = await readNonce(db, "PREVIEW", submission.nonce);
        if (!row) throw new Error("MISSING_NONCE_FIXTURE");
        const judgment = new Date(row.issuedAt.getTime() + 10_000);
        const otherEligible = await db.aiServiceNonce.count({ where: { environment: "PREVIEW", id: { not: row.id }, OR: [
            { state: "ISSUED", expiresAt: { lte: judgment } },
            { state: "RECOVERABLE", recoverExpiresAt: { lte: judgment } },
        ] } });
        expect(otherEligible).toBe(0);
        await db.aiServiceNonce.update({ where: { id: row.id }, data: {
            state: "RECOVERABLE", consumedAt: row.issuedAt, expiresAt: judgment, recoverExpiresAt: judgment, version: 1,
        } });
        const beforeRows = await rows();
        const beforeBudget = await db.aiServiceBudgetMonth.findUnique({ where: { environment_month: { environment: "PREVIEW", month } } });
        const events: Array<{ state: string; count: number | null }> = [];
        const expirationDb = db.$extends({ query: { aiServiceNonce: { async updateMany({ args, query }) {
            const event = { state: String(args.where?.state), count: null as number | null };
            try {
                const result = await query(args);
                event.count = result.count;
                return result;
            } finally { events.push(event); }
        } } } });
        let expirationError: unknown;
        const observedExpirationDb = { $transaction: (...args: Parameters<Database["$transaction"]>) =>
            (expirationDb.$transaction as unknown as (...parameters: typeof args) => Promise<unknown>)(...args).catch(error => { expirationError = error; throw error; }),
        } as unknown as Database;
        vi.spyOn(clock, "judgmentClock").mockResolvedValue(judgment);
        let ready!: () => void, rejectReady!: (error: unknown) => void, release!: () => void;
        const locked = new Promise<void>((resolve, reject) => { ready = resolve; rejectReady = reject; });
        const released = new Promise<void>(resolve => { release = resolve; });
        const hold = blocker.$transaction(async tx => {
            await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended('ai-service:PREVIEW', 21062))`;
            ready(); await released;
        }, { timeout: 5000 });
        void hold.catch(rejectReady);
        try {
            await locked;
            await expect(expireNonces(observedExpirationDb, "PREVIEW", new Date(0))).rejects.toBeInstanceOf(ServiceDenied);
        } finally { release(); await hold; }
        expect(expirationRejectionCategory(expirationError)).toBe("lock_timeout");
        expect(events).toEqual([]);
        const current = await readNonce(db, "PREVIEW", submission.nonce);
        expect(current).toMatchObject({ state: "RECOVERABLE", version: 1 });
        expect(current?.state).not.toBe("CONSUMED");
        expect(await rows()).toEqual(beforeRows);
        expect(await db.aiServiceBudgetMonth.findUnique({ where: { environment_month: { environment: "PREVIEW", month } } })).toEqual(beforeBudget);
    });
    it.each(["expiration first", "claims first"] as const)("orders RECOVERABLE claims with %s", async order => {
        const submission = await issue();
        const row = await readNonce(db, "PREVIEW", submission.nonce);
        if (!row) throw new Error("MISSING_NONCE_FIXTURE");
        const judgment = new Date(row.issuedAt.getTime() + 10_000);
        const otherEligible = await db.aiServiceNonce.count({ where: { environment: "PREVIEW", id: { not: row.id }, OR: [
            { state: "ISSUED", expiresAt: { lte: judgment } },
            { state: "RECOVERABLE", recoverExpiresAt: { lte: judgment } },
        ] } });
        expect(otherEligible).toBe(0);
        await db.aiServiceNonce.update({ where: { id: row.id }, data: {
            state: "RECOVERABLE", consumedAt: row.issuedAt, expiresAt: judgment, recoverExpiresAt: judgment, version: 1,
        } });
        const beforeRows = await rows();
        const beforeBudget = await db.aiServiceBudgetMonth.findUnique({ where: { environment_month: { environment: "PREVIEW", month } } });
        const events: Array<{ operation: "claim" | "expiration"; state: string; count: number }> = [];
        const claimDb = db.$extends({ query: { aiServiceNonce: { async updateMany({ args, query }) {
            const result = await query(args);
            events.push({ operation: "claim", state: String(args.where?.state), count: result.count });
            return result;
        } } } });
        const expirationDb = db.$extends({ query: { aiServiceNonce: { async updateMany({ args, query }) {
            const result = await query(args);
            events.push({ operation: "expiration", state: String(args.where?.state), count: result.count });
            return result;
        } } } });
        const clockSpy = vi.spyOn(clock, "judgmentClock").mockResolvedValue(judgment);
        try {
            const expire = async () => {
                expect(await expireNonces(expirationDb as unknown as Database, "PREVIEW", new Date(0))).toBe(1);
                expect(await readNonce(db, "PREVIEW", submission.nonce)).toMatchObject({ state: "EXPIRED", version: 2 });
            };
            const denyClaims = async () => {
                for (let i = 0; i < 3; i++) {
                    await expect(claim(claimDb as unknown as Database, input(submission))).rejects.toBeInstanceOf(ServiceDenied);
                    expect(await readNonce(db, "PREVIEW", submission.nonce)).toMatchObject({ state: order === "claims first" ? "RECOVERABLE" : "EXPIRED", version: order === "claims first" ? 1 : 2 });
                }
            };
            if (order === "expiration first") { await expire(); await denyClaims(); }
            else { await denyClaims(); await expire(); }
            const t5 = events.findIndex(event => event.operation === "expiration" && event.state === "RECOVERABLE" && event.count === 1);
            expect(t5).toBeGreaterThanOrEqual(0);
            const claimEvents = events.filter(event => event.operation === "claim");
            expect(claimEvents).toHaveLength(3);
            expect(claimEvents.every(event => event.state === "ISSUED" && event.count === 0)).toBe(true);
            expect(claimEvents.filter(event => event.state === "RECOVERABLE")).toHaveLength(0);
            const beforeT5 = claimEvents.filter(event => events.indexOf(event) < t5);
            const afterT5 = claimEvents.filter(event => events.indexOf(event) > t5);
            expect(beforeT5).toHaveLength(order === "claims first" ? 3 : 0);
            expect(afterT5).toHaveLength(order === "expiration first" ? 3 : 0);
            expect(await rows()).toEqual(beforeRows);
            expect(await db.aiServiceBudgetMonth.findUnique({ where: { environment_month: { environment: "PREVIEW", month } } })).toEqual(beforeBudget);
        } finally { clockSpy.mockRestore(); }
    });
    it.each(["ISSUED", "RECOVERABLE"] as const)("transitions %s at the exact injected deadline, but not before", async state => {
        const submission = await issue();
        const row = await readNonce(db, "PREVIEW", submission.nonce);
        if (!row) throw new Error("MISSING_NONCE_FIXTURE");
        const deadline = new Date(row.issuedAt.getTime() + 10_000);
        const otherEligible = await db.aiServiceNonce.count({ where: { environment: "PREVIEW", id: { not: row.id }, OR: [
            { state: "ISSUED", expiresAt: { lte: new Date(deadline.getTime() + 1) } },
            { state: "RECOVERABLE", recoverExpiresAt: { lte: new Date(deadline.getTime() + 1) } },
        ] } });
        expect(otherEligible).toBe(0);
        if (state === "ISSUED") await db.aiServiceNonce.update({ where: { id: row.id }, data: { expiresAt: deadline } });
        else await db.aiServiceNonce.update({ where: { id: row.id }, data: { state, consumedAt: row.issuedAt, recoverExpiresAt: deadline, version: 1 } });
        const beforeRows = await rows();
        const beforeBudget = await db.aiServiceBudgetMonth.findUnique({ where: { environment_month: { environment: "PREVIEW", month } } });
        const clockSpy = vi.spyOn(clock, "judgmentClock");
        try {
            for (const delta of [-1, 0, 1]) {
                // Reset fixture to prove each boundary independently against the actual UPDATE.
                await db.aiServiceNonce.update({ where: { id: row.id }, data: { state, version: state === "ISSUED" ? 0 : 1 } });
                clockSpy.mockResolvedValue(new Date(deadline.getTime() + delta));
                expect(await expireNonces(db, "PREVIEW", new Date(0))).toBe(delta < 0 ? 0 : 1);
                expect(await db.aiServiceNonce.findUniqueOrThrow({ where: { id: row.id } })).toMatchObject({
                    state: delta < 0 ? state : "EXPIRED", version: (state === "ISSUED" ? 0 : 1) + (delta < 0 ? 0 : 1),
                });
                expect(await rows()).toEqual(beforeRows);
                expect(await db.aiServiceBudgetMonth.findUnique({ where: { environment_month: { environment: "PREVIEW", month } } })).toEqual(beforeBudget);
            }
        } finally { clockSpy.mockRestore(); }
    });
    it("expires a legacy recovery at its deadline under competing T5 calls without opening recovery", async () => {
        const deadline = new Date();
        // expireNonces is environment-wide; never expire fixtures owned by another suite.
        const otherEligible = await db.aiServiceNonce.count({ where: { environment: "PREVIEW", OR: [
            { state: "ISSUED", expiresAt: { lte: deadline } },
            { state: "RECOVERABLE", recoverExpiresAt: { lte: deadline } },
        ] } });
        expect(otherEligible).toBe(0);
        const submission = await issue();
        const row = await readNonce(db, "PREVIEW", submission.nonce);
        if (!row) throw new Error("EXPECTED_RECOVERY_FIXTURE");
        await db.aiServiceNonce.update({ where: { id: row.id }, data: { state: "RECOVERABLE", consumedAt: new Date(deadline.getTime() - 1), recoverExpiresAt: deadline, version: 1 } });
        const a = input(submission);
        expect(await terminalNonceRecovery(db, "PREVIEW", submission)).toBe(false);
        const results = await Promise.allSettled([expireNonces(db, "PREVIEW", deadline), expireNonces(db, "PREVIEW", deadline)]);
        const completed = results.filter((result): result is PromiseFulfilledResult<number> => result.status === "fulfilled");
        expect(completed.length).toBeGreaterThanOrEqual(1);
        expect(completed.reduce((sum, result) => sum + result.value, 0)).toBe(1);
        expect(results.filter(result => result.status === "rejected").every(result => result.status === "rejected" && result.reason instanceof ServiceDenied)).toBe(true);
        expect(await readNonce(db, "PREVIEW", submission.nonce)).toMatchObject({ state: "EXPIRED", version: 2 });
        await expect(recoverNonceClaim(db, a)).rejects.toBeInstanceOf(ServiceDenied);
        expect(await rows()).toHaveLength(0);
    });
    it("classifies an explicit policy denial separately while exposing the same denial", async () => {
        const before = transactionFailureCounts();
        let reached = false;
        await expect(transaction(db, "PREVIEW", async () => { reached = true; throw new ServiceDenied(); })).rejects.toBeInstanceOf(ServiceDenied);
        expect(reached).toBe(true);
        const after = transactionFailureCounts();
        expect(after.policy).toBe(before.policy + 1);
        expect(after.other).toBe(before.other);
    });
});
