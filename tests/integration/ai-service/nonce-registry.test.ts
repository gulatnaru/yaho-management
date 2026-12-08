import { randomUUID } from "node:crypto";
import { PrismaClient } from "@prisma/client";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { assertSafeE2eDatabaseUrls } from "../../e2e/support/db-safety";
import { ServiceDenied } from "@/server/ai-service/contracts";
import { hashes, hmacPins } from "@/server/ai-service/crypto";
import { claim } from "@/server/ai-service/ledger";
import { authenticateSkillContext } from "@/server/ai-service/transport";
import { consumeIssuedNonce, issueNonce, readNonce } from "@/server/ai-service/nonce";
import { canonicalStringify, hashNonce, programListPayloadHash } from "@/server/ai-service/nonce-binding";
import * as registry from "@/server/ai-service/nonce-registry";
import { transaction } from "@/server/ai-service/repository";
import type { Database, Tx } from "@/server/ai-service/repository";

// Serial execution against the isolated 55435 database only.
const urls = assertSafeE2eDatabaseUrls({ DATABASE_URL: process.env.DATABASE_URL, DIRECT_URL: process.env.DIRECT_URL }, { additionalPorts: ["55435"] });
if (Object.values(urls).some(url => url.port !== "55435")) throw new Error("NONCE_TEST_REQUIRES_55435");
const db = new PrismaClient();
const blocker = new PrismaClient();
const owned: string[] = [];
const pair = { expectedBlock: `synthetic-${randomUUID()}`, expectedMessage: "synthetic-message" };
const binding = { menuId: "PROGRAM_LIST", ...pair, payloadHash: programListPayloadHash(pair.expectedBlock) };
async function fixture() {
    const lookup = vi.spyOn(registry, "approvedProgramList").mockReturnValue(pair);
    try {
        const nonce = await issueNonce(db, "PREVIEW", "PROGRAM_LIST");
        const row = await readNonce(db, "PREVIEW", nonce);
        if (!row) throw new Error("missing nonce fixture");
        owned.push(row.id);
        return { nonce, binding, id: row.id };
    } finally { lookup.mockRestore(); }
}
afterEach(() => vi.restoreAllMocks());
afterAll(async () => {
    await db.aiServiceNonce.deleteMany({ where: { id: { in: owned } } });
    await Promise.all([db.$disconnect(), blocker.$disconnect()]);
});

describe("nonce registry and DB clock (isolated PostgreSQL)", () => {
    it("persists exactly one synthetic approved binding with the fixed PROGRAM_LIST vector", async () => {
        const fixedPair = { expectedBlock: "Block", expectedMessage: "synthetic-vector" };
        vi.spyOn(registry, "approvedProgramList").mockReturnValue(fixedPair);
        const before = await db.aiServiceNonce.count({ where: { environment: "PREVIEW" } });
        const nonce = await issueNonce(db, "PREVIEW", "PROGRAM_LIST");
        const row = await db.aiServiceNonce.findUniqueOrThrow({ where: { environment_nonceHash: { environment: "PREVIEW", nonceHash: hashNonce(nonce) } } });
        owned.push(row.id);
        expect(await db.aiServiceNonce.count({ where: { environment: "PREVIEW" } })).toBe(before + 1);
        expect(canonicalStringify({ block: "Block", menuId: "PROGRAM_LIST", params: {} })).toBe('{"block":"Block","menuId":"PROGRAM_LIST","params":{}}');
        expect(row).toMatchObject({ menuId: "PROGRAM_LIST", ...fixedPair, payloadHash: "633ae56fb4c9d123943a0c86210dc6251bf24ad14bfd1d243aadde763b3f4e8f" });
    });
    it.each([
        ["unapproved", undefined],
        ["changed block", { ...pair, expectedBlock: "changed-block" }],
        ["changed message", { ...pair, expectedMessage: "changed-message" }],
        ["extra params", { ...pair, params: {} }],
        ["personal sentinel", { ...pair, expectedMessage: "PRIVATE_SENTINEL" }],
        ["request-derived value", { ...pair, expectedBlock: "REQUEST_DERIVED_SENTINEL" }],
    ])("rejects %s without another insertion or console output", async (_name, changed) => {
        vi.spyOn(registry, "approvedProgramList").mockReturnValueOnce(pair).mockReturnValue(changed);
        const logs = [vi.spyOn(console, "log"), vi.spyOn(console, "warn"), vi.spyOn(console, "error")];
        const before = await db.aiServiceNonce.count({ where: { environment: "PREVIEW" } });
        await expect(issueNonce(db, "PREVIEW", "PROGRAM_LIST")).rejects.toBeInstanceOf(ServiceDenied);
        expect(await db.aiServiceNonce.count({ where: { environment: "PREVIEW" } })).toBe(before);
        for (const log of logs) expect(log).not.toHaveBeenCalled();
    });
    it("rejects an approval from a different environment without inserting or logging", async () => {
        vi.spyOn(registry, "approvedProgramList").mockImplementation(environment => environment === "PREVIEW" ? pair : undefined);
        const logs = [vi.spyOn(console, "log"), vi.spyOn(console, "warn"), vi.spyOn(console, "error")];
        const before = await db.aiServiceNonce.count({ where: { environment: "PRODUCTION" } });
        await expect(issueNonce(db, "PRODUCTION", "PROGRAM_LIST")).rejects.toBeInstanceOf(ServiceDenied);
        expect(await db.aiServiceNonce.count({ where: { environment: "PRODUCTION" } })).toBe(before);
        for (const log of logs) expect(log).not.toHaveBeenCalled();
    });
    it("rejects the empty production registry and runtime request-derived extra arguments", async () => {
        const logs = [vi.spyOn(console, "log"), vi.spyOn(console, "warn"), vi.spyOn(console, "error")];
        const before = await db.aiServiceNonce.count({ where: { environment: "PREVIEW" } });
        await expect(issueNonce(db, "PRODUCTION", "PROGRAM_LIST")).rejects.toBeInstanceOf(ServiceDenied);
        vi.spyOn(registry, "approvedProgramList").mockReturnValue(pair);
        const unsafeIssue = issueNonce as unknown as (...args: unknown[]) => Promise<string>;
        await expect(unsafeIssue(db, "PREVIEW", "PROGRAM_LIST", { ...pair, payloadHash: "REQUEST_SENTINEL" })).rejects.toBeInstanceOf(ServiceDenied);
        expect(await db.aiServiceNonce.count({ where: { environment: "PREVIEW" } })).toBe(before);
        for (const log of logs) expect(log).not.toHaveBeenCalled();
    });
    it.each(["PERIOD_SCHEDULE", "AVAILABILITY", "PRICE", "PAYMENT", "PREPARATION", "CANCELLATION_REFUND"])("denies issuance and consumption for %s", async menuId => {
        const submission = await fixture();
        const count = await db.aiServiceNonce.count({ where: { environment: "PREVIEW" } });
        await expect(issueNonce(db, "PREVIEW", menuId)).rejects.toBeInstanceOf(ServiceDenied);
        await expect(transaction(db, "PREVIEW", tx => consumeIssuedNonce(tx, "PREVIEW", { ...submission, binding: { ...binding, menuId } }, new Date()))).rejects.toBeInstanceOf(ServiceDenied);
        expect(await db.aiServiceNonce.count({ where: { environment: "PREVIEW" } })).toBe(count);
        expect((await db.aiServiceNonce.findUniqueOrThrow({ where: { id: submission.id } })).state).toBe("ISSUED");
    });
    it("reads a real PostgreSQL clock and uses it despite an old caller time", async () => {
        const [{ now }] = await db.$queryRaw<Array<{ now: Date }>>`SELECT clock_timestamp() AS now`;
        expect(now).toBeInstanceOf(Date);
        expect(Number.isFinite(now.getTime())).toBe(true);
        const submission = await fixture();
        await db.$executeRaw`UPDATE "AiServiceNonce" SET "expiresAt" = clock_timestamp() - interval '1 second' WHERE id = ${submission.id}`;
        await expect(transaction(db, "PREVIEW", tx => consumeIssuedNonce(tx, "PREVIEW", submission, new Date(0)))).rejects.toBeInstanceOf(ServiceDenied);
        expect((await db.aiServiceNonce.findUniqueOrThrow({ where: { id: submission.id } })).state).toBe("ISSUED");
    });
    it("rejects an expired nonce on the real initial claim path before configuration or ledger writes", async () => {
        const current = new Date();
        // Keep the isolated fixture free of other tests' stale requests.
        expect(await db.aiServiceRequest.count({ where: { environment: "PREVIEW", status: "PROCESSING", attemptDeadline: { lte: current } } })).toBe(0);
        const submission = await fixture();
        await db.$executeRaw`UPDATE "AiServiceNonce" SET "expiresAt" = clock_timestamp() - interval '1 second' WHERE id = ${submission.id}`;
        const keys = { encryption: { v1: Buffer.alloc(32, 1) }, hmac: { v1: Buffer.alloc(32, 2) }, activeEncryption: "v1", activeHmac: "v1" };
        const requestHashes = hashes(keys, "request", "PREVIEW", randomUUID());
        const authContext = authenticateSkillContext(new Headers({ "x-yaho-skill-key": "synthetic-integration-test-secret-0123456789abcdef" }), { prod: "synthetic-integration-prod-secret-0123456789abcdef", test: "synthetic-integration-test-secret-0123456789abcdef" }, "PREVIEW");
        let updateReached = false;
        let configReached = false;
        // A guard prevents an unexpected success from creating budget, quota or request fixtures.
        const trackedDb = db.$extends({ query: {
            aiServiceNonce: { async updateMany({ args, query }) { updateReached = true; return query(args); } },
            aiServiceConfig: { async findUnique() { configReached = true; throw new Error("unexpected config access"); } },
        } });
        await expect(claim(trackedDb as unknown as Database, {
            environment: "PREVIEW", now: current, authContext, nonce: submission,
            hmacPins: hmacPins(keys, "PREVIEW"), requestHashes,
            payloadHashes: hashes(keys, "payload", "PREVIEW", "synthetic-payload"),
            subjectHashes: hashes(keys, "subject", "PREVIEW", randomUUID()),
        })).rejects.toBeInstanceOf(ServiceDenied);
        expect(updateReached).toBe(true);
        expect(configReached).toBe(false);
        expect(await db.aiServiceRequest.count({ where: { environment: "PREVIEW", requestHashes: { hasSome: requestHashes } } })).toBe(0);
        expect((await db.aiServiceNonce.findUniqueOrThrow({ where: { id: submission.id } })).state).toBe("ISSUED");
    });
    it("rejects initial claim exactly at expiry before ledger and budget writes", async () => {
        const current = new Date();
        expect(await db.aiServiceRequest.count({ where: { environment: "PREVIEW", status: "PROCESSING", attemptDeadline: { lte: current } } })).toBe(0);
        const submission = await fixture();
        const expiresAt = (await db.aiServiceNonce.findUniqueOrThrow({ where: { id: submission.id } })).expiresAt;
        const keys = { encryption: { v1: Buffer.alloc(32, 1) }, hmac: { v1: Buffer.alloc(32, 2) }, activeEncryption: "v1", activeHmac: "v1" };
        const requestHashes = hashes(keys, "request", "PREVIEW", randomUUID());
        const authContext = authenticateSkillContext(new Headers({ "x-yaho-skill-key": "synthetic-integration-test-secret-0123456789abcdef" }), { prod: "synthetic-integration-prod-secret-0123456789abcdef", test: "synthetic-integration-test-secret-0123456789abcdef" }, "PREVIEW");
        let updateReached = false, clockReads = 0, downstreamReached = false;
        const tracked = db.$extends({ query: {
            aiServiceNonce: { async updateMany({ args, query }) { updateReached = true; return query(args); } },
            aiServiceConfig: { async findUnique() { downstreamReached = true; throw new Error("unexpected downstream access"); } },
        } });
        const clockDb = { $transaction: (fn: (tx: Tx) => Promise<unknown>, options: object) => tracked.$transaction(async tx => fn(new Proxy(tx, {
            get(target, key, receiver) {
                if (key !== "$queryRaw") return Reflect.get(target, key, receiver);
                return async (parts: TemplateStringsArray, ...values: unknown[]) => {
                    const actual = await target.$queryRaw(parts, ...values);
                    if (parts.join("").includes("clock_timestamp()") && ++clockReads === 1) return [{ now: expiresAt }];
                    return actual;
                };
            },
        }) as Tx), options) } as unknown as Database;
        const beforeBudget = await db.aiServiceBudgetMonth.findMany({ where: { environment: "PREVIEW" } });
        await expect(claim(clockDb, { environment: "PREVIEW", now: current, authContext, nonce: submission, hmacPins: hmacPins(keys, "PREVIEW"), requestHashes,
            payloadHashes: hashes(keys, "payload", "PREVIEW", "synthetic-payload"), subjectHashes: hashes(keys, "subject", "PREVIEW", randomUUID()) })).rejects.toBeInstanceOf(ServiceDenied);
        expect(clockReads).toBe(1);
        expect(updateReached).toBe(true);
        expect(downstreamReached).toBe(false);
        expect(await db.aiServiceRequest.count({ where: { environment: "PREVIEW", requestHashes: { hasSome: requestHashes } } })).toBe(0);
        expect(await db.aiServiceBudgetMonth.findMany({ where: { environment: "PREVIEW" } })).toEqual(beforeBudget);
        expect((await db.aiServiceNonce.findUniqueOrThrow({ where: { id: submission.id } })).state).toBe("ISSUED");
    });
    it("consumes a row whose DB-clock expiry is still ahead", async () => {
        const submission = await fixture();
        await db.$executeRaw`UPDATE "AiServiceNonce" SET "expiresAt" = clock_timestamp() + interval '5 seconds' WHERE id = ${submission.id}`;
        await transaction(db, "PREVIEW", tx => consumeIssuedNonce(tx, "PREVIEW", submission, new Date(0)));
        expect((await db.aiServiceNonce.findUniqueOrThrow({ where: { id: submission.id } })).state).toBe("CONSUMED");
    });
    it("waits for the environment lock and consumes after its release", async () => {
        const submission = await fixture();
        let ready!: () => void;
        const locked = new Promise<void>(resolve => { ready = resolve; });
        let release!: () => void;
        const released = new Promise<void>(resolve => { release = resolve; });
        const hold = blocker.$transaction(async tx => {
            await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended('ai-service:PREVIEW', 21062))`;
            ready();
            await released;
        }, { timeout: 5000 });
        await locked;
        let updateReached = false;
        const trackedDb = db.$extends({ query: { aiServiceNonce: { async updateMany({ args, query }) { updateReached = true; return query(args); } } } });
        const consume = trackedDb.$transaction(async tx => {
            await tx.$executeRaw`SET LOCAL lock_timeout = '500ms'`;
            await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended('ai-service:PREVIEW', 21062))`;
            return consumeIssuedNonce(tx as unknown as Tx, "PREVIEW", submission, new Date(0));
        }, { timeout: 5000, isolationLevel: "ReadCommitted" });
        // Attach a handler immediately: a timeout must fail this test, not become unhandled.
        const result = Promise.allSettled([consume]);
        let observedWait = false;
        try {
            for (let i = 0; i < 20 && !observedWait; i++) {
                const [{ waiting }] = await db.$queryRaw<Array<{ waiting: bigint }>>`SELECT count(*) AS waiting FROM pg_locks WHERE locktype = 'advisory' AND NOT granted AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`;
                observedWait = waiting > 0n;
                if (!observedWait) await new Promise(resolve => setTimeout(resolve, 1));
            }
        } finally { release(); await hold; }
        expect(observedWait).toBe(true);
        expect((await result)[0].status).toBe("fulfilled");
        expect(updateReached).toBe(true);
        expect((await db.aiServiceNonce.findUniqueOrThrow({ where: { id: submission.id } })).state).toBe("CONSUMED");
    });
    it("rejects a row crossing expiry while blocked on its row lock", async () => {
        const submission = await fixture();
        let ready!: () => void;
        const locked = new Promise<void>(resolve => { ready = resolve; });
        let release!: () => void;
        const released = new Promise<void>(resolve => { release = resolve; });
        const hold = blocker.$transaction(async tx => {
            await tx.$executeRaw`UPDATE "AiServiceNonce" SET "expiresAt" = clock_timestamp() + interval '10 milliseconds' WHERE id = ${submission.id}`;
            ready();
            await released;
        }, { timeout: 5000 });
        await locked;
        let updateReached = false;
        const trackedDb = db.$extends({ query: { aiServiceNonce: { async updateMany({ args, query }) { updateReached = true; return query(args); } } } });
        const consume = trackedDb.$transaction(async tx => {
            await tx.$executeRaw`SET LOCAL lock_timeout = '500ms'`;
            await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended('ai-service:PREVIEW', 21062))`;
            return consumeIssuedNonce(tx as unknown as Tx, "PREVIEW", submission, new Date(0));
        }, { timeout: 5000, isolationLevel: "ReadCommitted" });
        const result = Promise.allSettled([consume]);
        // Let the configured deadline pass, then confirm that the consumer is still waiting.
        await new Promise(resolve => setTimeout(resolve, 20));
        let observedWait = false;
        try {
            for (let i = 0; i < 100 && !observedWait; i++) {
                const [{ waiting }] = await db.$queryRaw<Array<{ waiting: bigint }>>`SELECT count(*) AS waiting FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE '%AiServiceNonce%FOR UPDATE%'`;
                observedWait = waiting > 0n;
                if (!observedWait) await new Promise(resolve => setTimeout(resolve, 1));
            }
        } finally { release(); await hold; }
        expect(observedWait).toBe(true);
        const settled = (await result)[0];
        expect(settled.status).toBe("rejected");
        if (settled.status === "rejected") expect(settled.reason).toBeInstanceOf(ServiceDenied);
        expect(updateReached).toBe(true);
        expect((await db.aiServiceNonce.findUniqueOrThrow({ where: { id: submission.id } })).state).toBe("ISSUED");
    });
    it("safely rejects when the environment lock exceeds the 50ms limit", async () => {
        const submission = await fixture();
        let ready!: () => void;
        const locked = new Promise<void>(resolve => { ready = resolve; });
        let release!: () => void;
        const released = new Promise<void>(resolve => { release = resolve; });
        const hold = blocker.$transaction(async tx => {
            await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended('ai-service:PREVIEW', 21062))`;
            ready();
            await released;
        }, { timeout: 5000 });
        await locked;
        try {
            await expect(transaction(db, "PREVIEW", tx => consumeIssuedNonce(tx, "PREVIEW", submission, new Date()))).rejects.toBeInstanceOf(ServiceDenied);
        } finally { release(); await hold; }
        expect((await db.aiServiceNonce.findUniqueOrThrow({ where: { id: submission.id } })).state).toBe("ISSUED");
    });
});
