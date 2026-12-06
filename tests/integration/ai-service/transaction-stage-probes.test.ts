import { randomUUID } from "node:crypto";
import { Prisma, PrismaClient } from "@prisma/client";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { assertSafeE2eDatabaseUrls } from "../../e2e/support/db-safety";
import { ServiceDenied } from "@/server/ai-service/contracts";
import { resetTransactionFailureCountsForTests, transactionFailureCounts, type TransactionFailureStage } from "@/server/ai-service/failure-observer";
import * as clock from "@/server/ai-service/judgment-clock";
import { expireNonces } from "@/server/ai-service/nonce";
import { transaction, type Database, type Tx } from "@/server/ai-service/repository";

// Serial execution on the isolated migrated database, as in claim-correction.test.ts.
const urls = assertSafeE2eDatabaseUrls({ DATABASE_URL: process.env.DATABASE_URL, DIRECT_URL: process.env.DIRECT_URL }, { additionalPorts: ["55435"] });
if (Object.values(urls).some(url => url.port !== "55435")) throw new Error("TRANSACTION_PROBES_REQUIRE_55435");
const db = new PrismaClient();
const blocker = new PrismaClient();
const fixtureIds: string[] = [];
const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

beforeAll(async () => { await Promise.all([db.$connect(), blocker.$connect()]); });
beforeEach(() => { resetTransactionFailureCountsForTests(); });
afterEach(async () => {
    vi.restoreAllMocks();
    if (fixtureIds.length) await db.aiServiceNonce.deleteMany({ where: { id: { in: fixtureIds.splice(0) } } });
});
afterAll(async () => { await Promise.all([db.$disconnect(), blocker.$disconnect()]); });

// Captures the original only within the probe; product code retains no error.
function observe(client: Pick<PrismaClient, "$transaction">) {
    let error: unknown;
    let callbackEntered = false;
    const wrapped = { $transaction: (callback: (tx: Tx) => Promise<unknown>, options: object) =>
        (client.$transaction as (fn: (tx: Tx) => Promise<unknown>, options: object) => Promise<unknown>)
            .call(client, async tx => { callbackEntered = true; return callback(tx); }, options)
            .catch((caught: unknown) => { error = caught; throw caught; }),
    } as unknown as Database;
    return { db: wrapped, get error() { return error; }, get callbackEntered() { return callbackEntered; } };
}
const KNOWN_PRISMA_CODES = ["P2028", "P2010", "P2024"];
const KNOWN_META_CODES = ["55P03", "57014"];
function codeClass(code: unknown, listed: readonly string[]): "listed" | "unlisted" | "absent" {
    return typeof code !== "string" ? "absent" : listed.includes(code) ? "listed" : "unlisted";
}
function nonceStateClass(state: string): "ISSUED" | "RECOVERABLE" | "EXPIRED" | "CONSUMED" | "unlisted" {
    return state === "ISSUED" || state === "RECOVERABLE" || state === "EXPIRED" || state === "CONSUMED" ? state : "unlisted";
}
function diagnostics(label: string, observation: ReturnType<typeof observe>, elapsedMs: number) {
    const error = observation.error;
    const known = error instanceof Prisma.PrismaClientKnownRequestError;
    const details = error && typeof error === "object" ? error as { code?: unknown; meta?: unknown } : undefined;
    const meta = details?.meta;
    const metaCode = meta && typeof meta === "object" ? (meta as { code?: unknown }).code : undefined;
    const metaClass = meta == null ? "absent" : typeof metaCode === "string" && KNOWN_META_CODES.includes(metaCode) ? "listed" : "unlisted";
    console.info(label, { known, codeClass: codeClass(details?.code, KNOWN_PRISMA_CODES), metaClass,
        callbackEntered: observation.callbackEntered, elapsedMs, counts: transactionFailureCounts() });
}
function expectOnly(stage: TransactionFailureStage) {
    const counts = transactionFailureCounts();
    for (const key of Object.keys(counts) as TransactionFailureStage[]) expect(counts[key]).toBe(key === stage ? 1 : 0);
}

// Probe observations recorded below; coordinator reruns the assertions on the isolated database.
describe("transaction stage probes on isolated PostgreSQL", () => {
    it("N5 excludes unlisted error and meta content from probe diagnostics", () => {
        const code = "P2002";
        const connection = "postgresql://synthetic-host/private";
        const personal = "synthetic-person@example.invalid";
        const error = { code, meta: { code: connection, detail: personal } };
        const observation = { db: db as unknown as Database, error, callbackEntered: true };
        const info = vi.spyOn(console, "info").mockImplementation(() => {});
        try {
            diagnostics("synthetic probe", observation, 1);
            expect(info).toHaveBeenCalledWith("synthetic probe", expect.objectContaining({ codeClass: "unlisted", metaClass: "unlisted" }));
            for (const value of [code, connection, personal, "detail"]) expect(JSON.stringify(info.mock.calls)).not.toContain(value);
            diagnostics("synthetic listed", { ...observation, error: { code: "P2010", meta: { code: "55P03" } } }, 1);
            expect(info).toHaveBeenCalledWith("synthetic listed", expect.objectContaining({ codeClass: "listed", metaClass: "listed" }));
            diagnostics("synthetic absent", { ...observation, error: new Error("synthetic") }, 1);
            expect(info).toHaveBeenCalledWith("synthetic absent", expect.objectContaining({ codeClass: "absent", metaClass: "absent" }));
        } finally { info.mockRestore(); }
    });
    it("N6 emits only listed nonce states", () => {
        expect(nonceStateClass("synthetic-unlisted-state")).toBe("unlisted");
        for (const state of ["ISSUED", "RECOVERABLE", "EXPIRED", "CONSUMED"] as const) expect(nonceStateClass(state)).toBe(state);
    });
    // P-1 expected P2024, but observed P2028 with meta.error "Unable to start a transaction in the given time.", ~52ms, pool size 9.
    it("P-1/P-6 measures and exhausts the same client pool", async () => {
        const holders: Promise<unknown>[] = [];
        let poolSize = 0;
        try {
            for (let i = 0; i < 64; i++) {
                let entered!: () => void;
                const ready = new Promise<"entered">(resolve => { entered = () => resolve("entered"); });
                const hold = db.$transaction(async () => { entered(); await sleep(2000); }, { maxWait: 100, timeout: 5000 });
                holders.push(hold);
                const result = await Promise.race([ready, hold.then(() => "ended" as const, () => "rejected" as const)]);
                if (result !== "entered") break;
                poolSize++;
            }
            expect(poolSize).toBeGreaterThan(0);
            expect(poolSize).toBeLessThan(64);
            console.info("P-6 measured pool size", poolSize);
        } finally { await Promise.allSettled(holders); }
        const active: Promise<unknown>[] = [];
        try {
            for (let i = 0; i < poolSize; i++) {
                let entered!: () => void;
                const ready = new Promise<void>(resolve => { entered = resolve; });
                const hold = db.$transaction(async () => { entered(); await sleep(2000); }, { maxWait: 1000, timeout: 5000 });
                active.push(hold);
                await Promise.race([ready, hold.then(() => { throw new Error("holder ended before entry"); })]);
            }
            const observed = observe(db);
            const started = performance.now();
            const result = await Promise.allSettled([transaction(observed.db, "PREVIEW", async () => undefined)]);
            diagnostics("P-1 pool", observed, performance.now() - started);
            expect(result[0]).toMatchObject({ status: "rejected", reason: expect.any(ServiceDenied) });
            expect(observed.callbackEntered).toBe(false);
            expectOnly("pool");
        } finally { await Promise.allSettled(active); }
    }, 15000);

    // P-2 observed P2010 / 55P03.
    it("P-2 observes an advisory lock timeout", async () => {
        let ready!: () => void, release!: () => void;
        const locked = new Promise<void>(resolve => { ready = resolve; });
        const released = new Promise<void>(resolve => { release = resolve; });
        const hold = blocker.$transaction(async tx => {
            await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended('ai-service:PREVIEW', 21062))`;
            ready(); await released;
        }, { timeout: 5000 });
        try {
            await Promise.race([locked, hold.then(() => { throw new Error("lock holder ended early"); })]);
            const observed = observe(db);
            const started = performance.now();
            const result = await Promise.allSettled([transaction(observed.db, "PREVIEW", async () => undefined)]);
            diagnostics("P-2 lock", observed, performance.now() - started);
            expect(result[0]).toMatchObject({ status: "rejected", reason: expect.any(ServiceDenied) });
            expect(observed.callbackEntered).toBe(true);
            expect(observed.error).toBeInstanceOf(Prisma.PrismaClientKnownRequestError);
            expect(observed.error).toMatchObject({ code: "P2010", meta: { code: "55P03" } });
            expectOnly("lock");
        } finally { release(); await hold; }
    });

    it("P-3 classifies the statement or transaction timeout observed", async () => {
        const observed = observe(db);
        const started = performance.now();
        const result = await Promise.allSettled([transaction(observed.db, "PREVIEW", tx => tx.$queryRaw`SELECT pg_sleep(0.3)`)]);
        diagnostics("P-3 timeout", observed, performance.now() - started);
        expect(result[0]).toMatchObject({ status: "rejected", reason: expect.any(ServiceDenied) });
        expect(observed.callbackEntered).toBe(true);
        expect(observed.error).toBeInstanceOf(Prisma.PrismaClientKnownRequestError);
        if (observed.error instanceof Prisma.PrismaClientKnownRequestError && observed.error.code === "P2010") {
            expect(observed.error).toMatchObject({ code: "P2010", meta: { code: "57014" } });
            expectOnly("statement");
        } else {
            expect(observed.error).toMatchObject({ code: "P2028" });
            expectOnly("transaction");
        }
    });

    // P-4 and P-4b both observed P2028.
    it.each([false, true])("P-4 commit or query timeout (query after sleep: %s)", async queryAfterSleep => {
        const observed = observe(db);
        const started = performance.now();
        const result = await Promise.allSettled([transaction(observed.db, "PREVIEW", async tx => {
            await sleep(300);
            if (queryAfterSleep) await tx.$queryRaw`SELECT 1`;
        })]);
        diagnostics(queryAfterSleep ? "P-4b query" : "P-4 commit", observed, performance.now() - started);
        expect(result[0]).toMatchObject({ status: "rejected", reason: expect.any(ServiceDenied) });
        expect(observed.callbackEntered).toBe(true);
        expect(observed.error).toBeInstanceOf(Prisma.PrismaClientKnownRequestError);
        expect(observed.error).toMatchObject({ code: "P2028" });
        expectOnly("transaction");
    });

    // P-4c observed P2028 after both updates returned, followed by rollback.
    it("P-4c observes rollback after both expiration updates return", async () => {
        const judgment = new Date();
        const otherEligible = await db.aiServiceNonce.count({ where: { environment: "PREVIEW", OR: [
            { state: "ISSUED", expiresAt: { lte: judgment } }, { state: "RECOVERABLE", recoverExpiresAt: { lte: judgment } },
        ] } });
        expect(otherEligible).toBe(0);
        const row = await db.aiServiceNonce.create({ data: { environment: "PREVIEW", nonceHash: randomUUID(), state: "RECOVERABLE", menuId: "PROGRAM_LIST", expectedBlock: "synthetic", expectedMessage: "synthetic", payloadHash: "synthetic", issuedAt: new Date(judgment.getTime() - 10000), expiresAt: judgment, recoverExpiresAt: judgment, consumedAt: new Date(judgment.getTime() - 1000), version: 1 } });
        fixtureIds.push(row.id);
        const events: Array<{ state: string; count: number }> = [];
        const expirationDb = db.$extends({ query: { aiServiceNonce: { async updateMany({ args, query }) {
            const result = await query(args);
            events.push({ state: String(args.where?.state), count: result.count });
            if (args.where?.state === "RECOVERABLE") await sleep(300);
            return result;
        } } } });
        const observed = observe(expirationDb as unknown as PrismaClient);
        vi.spyOn(clock, "judgmentClock").mockResolvedValue(judgment);
        const started = performance.now();
        const result = await Promise.allSettled([expireNonces(observed.db, "PREVIEW", new Date(0))]);
        diagnostics("P-4c expiration", observed, performance.now() - started);
        console.info("P-4c updates", events.map(event => ({ ...event, state: nonceStateClass(event.state) })));
        const current = await db.aiServiceNonce.findUniqueOrThrow({ where: { id: row.id } });
        console.info("P-4c final row", { state: nonceStateClass(current.state), version: current.version });
        expect(result[0]).toMatchObject({ status: "rejected", reason: expect.any(ServiceDenied) });
        expect(observed.callbackEntered).toBe(true);
        expect(observed.error).toBeInstanceOf(Prisma.PrismaClientKnownRequestError);
        expect(observed.error).toMatchObject({ code: "P2028" });
        expect(events).toEqual([{ state: "ISSUED", count: 0 }, { state: "RECOVERABLE", count: 1 }]);
        expect(current).toMatchObject({ state: "RECOVERABLE", version: 1 });
        expectOnly("transaction");
    });
});
