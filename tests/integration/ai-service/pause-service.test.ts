import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Prisma, PrismaClient } from "@prisma/client";
import { pauseService, readState, saveConfig } from "@/server/ai-service/admin";
import { ServiceDenied } from "@/server/ai-service/contracts";
import { classifyTransactionFailure } from "@/server/ai-service/failure-observer";
import { transactionFailureCounts, type Database, type Tx } from "@/server/ai-service/repository";
import { assertSafeE2eDatabaseUrls } from "../../e2e/support/db-safety";

if (process.env.VERCEL_ENV || process.env.PLAYWRIGHT_PREVIEW_E2E === "1") throw new Error("UX_INTEGRATION_LOCAL_ONLY");
assertSafeE2eDatabaseUrls({ DATABASE_URL: process.env.DATABASE_URL, DIRECT_URL: process.env.DIRECT_URL });
const db = new PrismaClient();
const actor = { userId: "p1-integration-admin", role: "ADMIN", active: true };
const now = new Date();
const data = { paused: false, provider: "OPENAI", model: "gpt-6-luna", priceVersion: "price-v1", inputNanoUsdPerToken: 100, outputNanoUsdPerToken: 500, fxMilliKrwPerUsd: 1400000, fxCheckedAt: now, fxSource: "synthetic-bank", schedulerEnabled: false };
const config = () => db.aiServiceConfig.findUniqueOrThrow({ where: { environment: "PREVIEW" } });
const audits = () => db.aiServiceDeletionAudit.findMany({ where: { environment: "PREVIEW", actorId: actor.userId } });
async function pauseWithRetry(...args: Parameters<typeof pauseService>) {
    for (let attempt = 1; ; attempt++) {
        try {
            return await pauseService(...args);
        } catch (error) {
            if (!(error instanceof ServiceDenied) || attempt === 3) throw error;
            await new Promise(resolve => setTimeout(resolve, 20));
        }
    }
}
let baselineAudits: Awaited<ReturnType<typeof audits>>;
let baselineEmergency: { createdAt: Date }[];
const KNOWN_PAUSE_CODES = ["P2028", "P2010", "P2024"];
const KNOWN_PAUSE_META_CODES = ["55P03", "57014"];
type PauseCodeClass = "listed" | "unlisted" | "absent";
function pauseCodeClass(code: unknown, listed: readonly string[]): PauseCodeClass {
    return typeof code !== "string" ? "absent" : listed.includes(code) ? "listed" : "unlisted";
}
function pauseActorClass(actorId: unknown): "listed" | "unlisted" {
    return actorId === "p1-integration-admin" || actorId === "p1-concurrent-second-admin" ? "listed" : "unlisted";
}
type PauseFailureDiagnosis = {
    actorClass: "listed" | "unlisted";
    step: "pause";
    increased: Array<keyof ReturnType<typeof transactionFailureCounts>>;
    known: boolean;
    codeClass: PauseCodeClass;
    metaCodeClass: PauseCodeClass;
    callbackEntered: boolean;
};
function diagnosePauseFailure(actorId: string, ...args: [before: ReturnType<typeof transactionFailureCounts>, after: ReturnType<typeof transactionFailureCounts>, error: unknown, callbackEntered: boolean] | [before: undefined, after: undefined, error: unknown, callbackEntered: boolean, increased: PauseFailureDiagnosis["increased"]]): PauseFailureDiagnosis {
    const [before, after, error, callbackEntered, increasedOverride] = args;
    const increased = before && after ? (Object.keys(before) as Array<keyof typeof before>).filter(stage => after[stage] > before[stage]) : increasedOverride;
    let known = false;
    let codeClass: PauseCodeClass = "absent";
    let metaCodeClass: PauseCodeClass = "absent";
    try {
        known = error instanceof Prisma.PrismaClientKnownRequestError;
        if (error && typeof error === "object") {
            const details = error as { code?: unknown; meta?: unknown };
            codeClass = pauseCodeClass(details.code, KNOWN_PAUSE_CODES);
            if (details.meta && typeof details.meta === "object") {
                metaCodeClass = pauseCodeClass((details.meta as { code?: unknown }).code, KNOWN_PAUSE_META_CODES);
            }
        }
    } catch { known = false; }
    const diagnosis: PauseFailureDiagnosis = { actorClass: pauseActorClass(actorId), step: "pause", increased, known, codeClass, metaCodeClass, callbackEntered };
    console.info("pause failure", diagnosis);
    return diagnosis;
}
function observePauseDb(source: Database) {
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
beforeEach(async () => {
    baselineAudits = await audits();
    baselineEmergency = await db.aiServiceDeletionAudit.findMany({ where: { environment: "PREVIEW", kind: "EMERGENCY_PAUSE" }, select: { createdAt: true } });
    await db.aiServiceConfig.deleteMany({ where: { environment: "PREVIEW" } });
    await db.aiServiceConfig.create({ data: { environment: "PREVIEW", ...data, updatedById: actor.userId, updatedAt: new Date(+now - 10000) } });
});
afterEach(async () => {
    await db.aiServiceConfig.deleteMany({ where: { environment: "PREVIEW", updatedById: { in: [actor.userId, "p1-concurrent-second-admin"] } } });
});
afterAll(async () => { await db.$disconnect(); });
describe.sequential("emergency pause on isolated PostgreSQL", () => {
    it("I1 updates only pause metadata and writes the audit", async () => {
        const before = await config();
        const result = await pauseService(db, "PREVIEW", actor, { expectedVersion: 1 });
        const after = await config();
        expect(after).toEqual({ ...before, paused: true, version: 2, updatedById: actor.userId, updatedAt: after.updatedAt });
        expect(after.updatedAt.getTime()).toBeGreaterThan(before.updatedAt.getTime());
        expect(result).toEqual({ paused: true, version: 2, alreadyPaused: false, pausedAt: after.updatedAt });
        expect(await audits()).toHaveLength(baselineAudits.length + 1);
        expect((await audits()).find(row => !baselineAudits.some(old => old.id === row.id))).toMatchObject({ environment: "PREVIEW", kind: "EMERGENCY_PAUSE", requestId: "config:PREVIEW", actorId: actor.userId, reasonCode: "EMERGENCY_PAUSE", scope: "CONFIG" });
    });
    it("I2 pauses with stale FX while saveConfig rejects it", async () => {
        const stale = new Date(+now - 73 * 3600000);
        await db.aiServiceConfig.update({ where: { environment: "PREVIEW" }, data: { fxCheckedAt: stale } });
        await expect(saveConfig(db, "PREVIEW", actor, { ...data, fxCheckedAt: stale, expectedVersion: 1 }, now)).rejects.toThrow("AI_SERVICE_DENIED");
        await pauseService(db, "PREVIEW", actor, { expectedVersion: 1 });
        expect(await config()).toMatchObject({ paused: true, fxCheckedAt: stale, version: 2 });
    });
    it("I3 admits exactly one of saveConfig and pause", async () => {
        const before = await config();
        const results = await Promise.allSettled([saveConfig(db, "PREVIEW", actor, { ...data, model: "other-model", expectedVersion: 1 }, now), pauseService(db, "PREVIEW", actor, { expectedVersion: 1 })]);
        expect(results.filter(r => r.status === "fulfilled")).toHaveLength(1);
        const rejected = results.find(r => r.status === "rejected") as PromiseRejectedResult;
        expect(rejected.reason.message).toBe("AI_SERVICE_DENIED");
        const after = await config();
        const pauseWon = results[1].status === "fulfilled";
        expect(after).toEqual({ ...before, paused: pauseWon, model: pauseWon ? before.model : "other-model", version: 2, updatedById: actor.userId, updatedAt: after.updatedAt });
        expect(await audits()).toHaveLength(baselineAudits.length + (pauseWon ? 1 : 0));
    });
    it("I4 accepts both concurrent pauses with one version increment", async () => {
        const results = await Promise.all([pauseWithRetry(db, "PREVIEW", actor, { expectedVersion: 1 }), pauseWithRetry(db, "PREVIEW", actor, { expectedVersion: 1 })]);
        expect(results.map(r => r.alreadyPaused).sort()).toEqual([false, true]);
        expect(await config()).toMatchObject({ paused: true, version: 2 });
        expect(await audits()).toHaveLength(baselineAudits.length + 2);
    });
    it("reports the latest actor after a different ADMIN confirms the pause", async () => {
        const secondActor = { ...actor, userId: "p1-integration-second-admin" };
        const secondBaseline = await db.aiServiceDeletionAudit.count({ where: { environment: "PREVIEW", kind: "EMERGENCY_PAUSE", actorId: secondActor.userId } });
        const first = await pauseService(db, "PREVIEW", actor, { expectedVersion: 1 });
        expect(first.alreadyPaused).toBe(false);
        expect((await readState(db, "PREVIEW", actor, now)).monitoring).toMatchObject({ emergencyPauseCount: baselineEmergency.length + 1, lastEmergencyPauseById: actor.userId });
        const second = await pauseService(db, "PREVIEW", secondActor, { expectedVersion: 1 });
        expect(second.alreadyPaused).toBe(true);
        expect((await readState(db, "PREVIEW", actor, now)).monitoring).toMatchObject({ emergencyPauseCount: baselineEmergency.length + 2, lastEmergencyPauseById: secondActor.userId });
        expect(await config()).toMatchObject({ updatedById: actor.userId, version: first.version });
        const rows = await db.aiServiceDeletionAudit.findMany({ where: { environment: "PREVIEW", kind: "EMERGENCY_PAUSE" } });
        expect(rows).toHaveLength(baselineEmergency.length + 2);
        expect(await audits()).toHaveLength(baselineAudits.length + 1);
        expect(rows.filter(row => row.actorId === secondActor.userId)).toHaveLength(secondBaseline + 1);
    });
    it("N4 excludes unlisted actor and error details from pause diagnostics", () => {
        const actorId = "synthetic-unlisted-actor";
        const code = "P2002";
        const metaCode = "postgresql://synthetic-host/private";
        const personal = "synthetic-person@example.invalid";
        const error = { code, meta: { code: metaCode, detail: personal } };
        const counts = transactionFailureCounts();
        const info = vi.spyOn(console, "info").mockImplementation(() => {});
        try {
            const diagnosis = diagnosePauseFailure(actorId, counts, counts, error, true);
            expect(diagnosis.actorClass).toBe("unlisted");
            expect(diagnosis.codeClass).toBe("unlisted");
            expect(diagnosis.metaCodeClass).toBe("unlisted");
            expect(info).toHaveBeenCalledWith("pause failure", diagnosis);
            for (const value of [actorId, code, metaCode, personal]) expect(JSON.stringify(info.mock.calls)).not.toContain(value);
            const absent = diagnosePauseFailure(actorId, counts, counts, new Error("synthetic"), false);
            expect(absent.codeClass).toBe("absent");
            expect(absent.metaCodeClass).toBe("absent");
        } finally { info.mockRestore(); }
    });
    it("N7 classifies audit actors using the fixed synthetic labels", () => {
        expect(pauseActorClass("synthetic-unlisted-actor")).toBe("unlisted");
        expect(pauseActorClass("p1-integration-admin")).toBe("listed");
        expect(pauseActorClass("p1-concurrent-second-admin")).toBe("listed");
    });
    it("diagnoses a synthetic P2010 pause failure with step, bucket, and listed code", async () => {
        const before = transactionFailureCounts();
        const after = { ...before, lock: before.lock + 1 };
        const synthetic = new Prisma.PrismaClientKnownRequestError("synthetic lock timeout", { code: "P2010", clientVersion: "synthetic", meta: { code: "55P03" } });
        const info = vi.spyOn(console, "info").mockImplementation(() => {});
        try {
            const diagnosis = diagnosePauseFailure(actor.userId, before, after, synthetic, true);
            expect(diagnosis.actorClass).toBe("listed");
            expect(diagnosis.step).toBe("pause");
            expect(diagnosis.increased).toEqual(["lock"]);
            expect(diagnosis.known).toBe(true);
            expect(diagnosis.codeClass).toBe("listed");
            expect(diagnosis.metaCodeClass).toBe("listed");
            expect(diagnosis.callbackEntered).toBe(true);
            expect(info).toHaveBeenCalledWith("pause failure", diagnosis);
        } finally { info.mockRestore(); }
    });
    it("reports the max-seq audit after concurrent pauses by different ADMINs", async () => {
        const secondActor = { ...actor, userId: "p1-concurrent-second-admin" };
        const before = await db.aiServiceDeletionAudit.findMany({ where: { environment: "PREVIEW", kind: "EMERGENCY_PAUSE" }, select: { id: true } });
        const firstObserved = observePauseDb(db);
        const secondObserved = observePauseDb(db);
        const results = await Promise.allSettled([
            pauseWithRetry(firstObserved.db, "PREVIEW", actor, { expectedVersion: 1 }),
            pauseWithRetry(secondObserved.db, "PREVIEW", secondActor, { expectedVersion: 1 }),
        ]);
        const observed = [
            { actorId: actor.userId, observed: firstObserved, result: results[0] },
            { actorId: secondActor.userId, observed: secondObserved, result: results[1] },
        ];
        if (results.some(result => result.status === "rejected")) {
            for (const entry of observed) {
                if (entry.result.status === "rejected") {
                    const error = entry.observed.error ?? entry.result.reason;
                    const callbackEntered = entry.observed.callbackEntered;
                    diagnosePauseFailure(entry.actorId, undefined, undefined, error, callbackEntered, [classifyTransactionFailure(error, callbackEntered)]);
                }
            }
            try {
                const finalConfig = await db.aiServiceConfig.findUniqueOrThrow({ where: { environment: "PREVIEW" } });
                const emergencyRows = await db.aiServiceDeletionAudit.findMany({ where: { environment: "PREVIEW", kind: "EMERGENCY_PAUSE" }, orderBy: { seq: "asc" } });
                const newRows = emergencyRows.filter(row => !before.some(old => old.id === row.id));
                console.info("concurrent pause failure audit", { paused: finalConfig.paused, version: finalConfig.version, updatedByClass: pauseActorClass(finalConfig.updatedById), emergencyPauseCount: emergencyRows.length, maxSeq: emergencyRows.length ? emergencyRows[emergencyRows.length - 1].seq : null, newRowActorClasses: newRows.map(row => pauseActorClass(row.actorId)) });
            } catch { console.info("concurrent pause failure audit unavailable"); }
        }
        expect(results.map(result => result.status)).toEqual(["fulfilled", "fulfilled"]);
        const fulfilled = results.map(result => {
            if (result.status !== "fulfilled") throw result.reason;
            return result.value;
        });
        expect(fulfilled.map(result => result.alreadyPaused).sort()).toEqual([false, true]);
        const rows = await db.aiServiceDeletionAudit.findMany({ where: { environment: "PREVIEW", kind: "EMERGENCY_PAUSE" }, orderBy: { seq: "asc" } });
        expect(rows).toHaveLength(baselineEmergency.length + 2);
        const newRows = rows.filter(row => !before.some(old => old.id === row.id));
        expect(newRows).toHaveLength(2);
        expect(newRows[0].seq < newRows[1].seq).toBe(true);
        expect(newRows.map(row => row.actorId).sort()).toEqual([actor.userId, secondActor.userId].sort());
        expect((await readState(db, "PREVIEW", actor, now)).monitoring).toMatchObject({
            emergencyPauseCount: baselineEmergency.length + 2,
            lastEmergencyPauseById: newRows[1].actorId,
            lastEmergencyPauseAt: newRows[1].createdAt,
        });
    });
    it("denies pauseService deterministically while another connection holds the environment lock (lock-contention mechanism demonstration, not the integ2 cause)", async () => {
        const lockHolder = new PrismaClient();
        try {
            let ready!: () => void, release!: () => void;
            const locked = new Promise<void>(resolve => { ready = resolve; });
            const released = new Promise<void>(resolve => { release = resolve; });
            const hold = lockHolder.$transaction(async tx => {
                await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended('ai-service:PREVIEW', 21062))`;
                ready(); await released;
            }, { timeout: 5000 });
            await locked;
            const observed = observePauseDb(db);
            const beforeCounts = transactionFailureCounts();
            try {
                await expect(pauseService(observed.db, "PREVIEW", actor, { expectedVersion: 1 })).rejects.toThrow("AI_SERVICE_DENIED");
            } finally { release(); await hold; }
            const afterCounts = transactionFailureCounts();
            const diagnosis = diagnosePauseFailure(actor.userId, beforeCounts, afterCounts, observed.error, observed.callbackEntered);
            expect(diagnosis.codeClass).toBe("listed");
            expect(diagnosis.metaCodeClass).toBe("listed");
            expect(diagnosis.increased).toEqual(["lock"]);
            expect(diagnosis.callbackEntered).toBe(true);
            expect(afterCounts.lock - beforeCounts.lock).toBe(1);
            expect(await config()).toMatchObject({ paused: false, version: 1 });
            expect(await db.aiServiceDeletionAudit.findMany({ where: { environment: "PREVIEW", kind: "EMERGENCY_PAUSE" } })).toHaveLength(baselineEmergency.length);
        } finally { await lockHolder.$disconnect(); }
    });
    it("I5 reports the latest emergency audit", async () => {
        const latest = Math.max(+now, ...baselineEmergency.map(row => +row.createdAt));
        const timestamps = [new Date(latest + 1), new Date(latest + 2)];
        for (const createdAt of timestamps) await db.aiServiceDeletionAudit.create({ data: { environment: "PREVIEW", kind: "EMERGENCY_PAUSE", requestId: "config:PREVIEW", actorId: actor.userId, reasonCode: "EMERGENCY_PAUSE", scope: "CONFIG", createdAt } });
        expect((await readState(db, "PREVIEW", actor, now)).monitoring).toMatchObject({ emergencyPauseCount: baselineEmergency.length + 2, lastEmergencyPauseAt: timestamps[1] });
    });
});
