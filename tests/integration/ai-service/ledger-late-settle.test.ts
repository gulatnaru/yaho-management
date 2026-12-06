import { randomUUID } from "node:crypto";
import { PrismaClient } from "@prisma/client";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { assertSafeE2eDatabaseUrls } from "../../e2e/support/db-safety";
import { ServiceDenied } from "@/server/ai-service/contracts";
import { monthKst } from "@/server/ai-service/cost";
import { hashes, hmacPins } from "@/server/ai-service/crypto";
import { claim, markDispatched, recoverInTransaction, settle } from "@/server/ai-service/ledger";
import { transaction } from "@/server/ai-service/repository";
import { authenticateSkillContext } from "@/server/ai-service/transport";

const urls = assertSafeE2eDatabaseUrls({ DATABASE_URL: process.env.DATABASE_URL, DIRECT_URL: process.env.DIRECT_URL }, { additionalPorts: ["55435"] });
if (Object.values(urls).some(url => url.port !== "55435")) throw new Error("LEDGER_LATE_SETTLE_REQUIRES_55435");
const db = new PrismaClient();
const now = new Date();
const month = monthKst(now);
const keys = { encryption: { v1: Buffer.alloc(32, 1) }, hmac: { v1: Buffer.alloc(32, 2) }, activeEncryption: "v1", activeHmac: "v1" };
const subjectHashes = hashes(keys, "subject", "PREVIEW", randomUUID());
const authContext = authenticateSkillContext(new Headers({ "x-yaho-skill-key": "synthetic-integration-test-secret-0123456789abcdef" }), { prod: "synthetic-integration-prod-secret-0123456789abcdef", test: "synthetic-integration-test-secret-0123456789abcdef" }, "PREVIEW");

const rows = () => db.aiServiceRequest.findMany({ where: { environment: "PREVIEW", subjectHashes: { hasSome: subjectHashes } } });
let priorConfig: Awaited<ReturnType<typeof db.aiServiceConfig.findUnique>>;
let priorBudget: Awaited<ReturnType<typeof db.aiServiceBudgetMonth.findUnique>>;
let priorQuota: Awaited<ReturnType<typeof db.aiServiceQuotaBucket.findMany>>;

function input(id: string) {
    return {
        environment: "PREVIEW" as const,
        now,
        authContext,
        hmacPins: hmacPins(keys, "PREVIEW"),
        requestHashes: hashes(keys, "request", "PREVIEW", id),
        payloadHashes: hashes(keys, "payload", "PREVIEW", "synthetic-payload"),
        subjectHashes,
    };
}

async function restoreBudget() {
    const current = await db.aiServiceBudgetMonth.findUnique({ where: { environment_month: { environment: "PREVIEW", month } } });
    if (!current) return;
    if (priorBudget) {
        await db.aiServiceBudgetMonth.update({
            where: { id: current.id },
            data: { reservedKrw: priorBudget.reservedKrw, unknownCount: priorBudget.unknownCount, version: priorBudget.version },
        });
    } else {
        await db.aiServiceBudgetMonth.delete({ where: { id: current.id } });
    }
}

describe("ledger late settlement on isolated PostgreSQL", () => {
    beforeAll(async () => {
        const stale = await db.aiServiceRequest.findMany({
            where: { environment: "PREVIEW", status: "PROCESSING", attemptDeadline: { lte: new Date(Date.now() + 120_000) } },
        });
        if (stale.length > 0) throw new Error("LEDGER_LATE_SETTLE_STALE_PROCESSING_ROWS");
        const blockingBudget = await db.aiServiceBudgetMonth.findFirst({
            where: { OR: [{ unknownCount: { gt: 0 } }, { month: { not: month }, reservedKrw: { gt: 0 } }] },
        });
        if (blockingBudget) throw new Error("LEDGER_LATE_SETTLE_BUDGET_NOT_CLEAN");
        priorConfig = await db.aiServiceConfig.findUnique({ where: { environment: "PREVIEW" } });
        priorBudget = await db.aiServiceBudgetMonth.findUnique({ where: { environment_month: { environment: "PREVIEW", month } } });
        priorQuota = await db.aiServiceQuotaBucket.findMany({ where: { environment: "PREVIEW" } });
        await db.aiServiceConfig.upsert({
            where: { environment: "PREVIEW" },
            create: { environment: "PREVIEW", paused: false, schedulerEnabled: false, provider: "TEST_DOUBLE", model: "gpt-6-luna", priceVersion: "price-v1", inputNanoUsdPerToken: 100, outputNanoUsdPerToken: 500, fxMilliKrwPerUsd: 1400000, fxCheckedAt: now, fxSource: "synthetic-bank", updatedById: "synthetic-integration-user" },
            update: { paused: false, schedulerEnabled: false, provider: "TEST_DOUBLE", model: "gpt-6-luna", priceVersion: "price-v1", inputNanoUsdPerToken: 100, outputNanoUsdPerToken: 500, fxMilliKrwPerUsd: 1400000, fxCheckedAt: now, fxSource: "synthetic-bank", updatedById: "synthetic-integration-user" },
        });
    });

    afterEach(async () => {
        for (const row of await rows()) {
            if (row.status === "PROCESSING" && !row.dispatched) await settle(db, "PREVIEW", row.id, row.attempt, { kind: "UNDISPATCHED" }, now);
        }
        await db.aiServiceRequest.deleteMany({ where: { environment: "PREVIEW", subjectHashes: { hasSome: subjectHashes } } });
        await restoreBudget();
        await db.aiServiceQuotaBucket.deleteMany({ where: { environment: "PREVIEW", kind: { not: "GLOBAL_MINUTE" }, aliases: { hasSome: subjectHashes }, id: { notIn: priorQuota.map(row => row.id) } } });
    });

    afterAll(async () => {
        if (priorConfig) {
            const current = await db.aiServiceConfig.findUniqueOrThrow({ where: { environment: "PREVIEW" } });
            await db.aiServiceConfig.update({
                where: { environment: "PREVIEW" },
                data: { paused: priorConfig.paused, schedulerEnabled: priorConfig.schedulerEnabled, provider: priorConfig.provider, model: priorConfig.model, priceVersion: priorConfig.priceVersion, inputNanoUsdPerToken: priorConfig.inputNanoUsdPerToken, outputNanoUsdPerToken: priorConfig.outputNanoUsdPerToken, fxMilliKrwPerUsd: priorConfig.fxMilliKrwPerUsd, fxCheckedAt: priorConfig.fxCheckedAt, fxSource: priorConfig.fxSource, updatedById: priorConfig.updatedById, hmacVersions: [...new Set([...priorConfig.hmacVersions, ...current.hmacVersions])] },
            });
        } else {
            await db.aiServiceConfig.delete({ where: { environment: "PREVIEW" } });
        }
        const budget = await db.aiServiceBudgetMonth.findUnique({ where: { environment_month: { environment: "PREVIEW", month } } });
        if (budget) await restoreBudget();
        const buckets = await db.aiServiceQuotaBucket.findMany({ where: { environment: "PREVIEW" } });
        for (const bucket of buckets) {
            const prior = priorQuota.find(row => row.id === bucket.id);
            if (prior) {
                await db.aiServiceQuotaBucket.update({ where: { id: bucket.id }, data: { window: prior.window, kind: prior.kind, aliases: prior.aliases, accepted: prior.accepted, expiresAt: prior.expiresAt } });
            } else {
                await db.aiServiceQuotaBucket.delete({ where: { id: bucket.id } });
            }
        }
        await db.$disconnect();
    });

    it("rejects late settlement without side effects after committed undispatched recovery", async () => {
        const claimed = await claim(db, input(randomUUID()));
        if (claimed.kind !== "CLAIMED") throw new Error("Expected a claimed request");
        await db.aiServiceRequest.update({ where: { id: claimed.row.id }, data: { attemptDeadline: claimed.row.createdAt } });
        await transaction(db, "PREVIEW", tx => recoverInTransaction(tx, "PREVIEW", new Date()));
        const recovered = await db.aiServiceRequest.findUniqueOrThrow({ where: { id: claimed.row.id } });
        expect(recovered.status).toBe("FAILED");
        const budgetAfterRecovery = await db.aiServiceBudgetMonth.findUnique({ where: { environment_month: { environment: "PREVIEW", month } } });
        expect(budgetAfterRecovery).toMatchObject({ reservedKrw: priorBudget?.reservedKrw ?? 0, unknownCount: priorBudget?.unknownCount ?? 0 });
        const day = new Date(`${claimed.row.createdAt.toISOString().slice(0, 10)}T00:00:00Z`);
        const before = {
            request: await db.aiServiceRequest.findUniqueOrThrow({ where: { id: claimed.row.id } }),
            budget: await db.aiServiceBudgetMonth.findUnique({ where: { environment_month: { environment: "PREVIEW", month } } }),
            metrics: await db.aiServiceDailyMetric.findMany({ where: { environment: "PREVIEW", day } }),
        };
        const result = await settle(db, "PREVIEW", claimed.row.id, claimed.row.attempt, {
            kind: "KNOWN", inputTokens: 100, outputTokens: 20, category: "GUIDANCE", modelCalled: true,
            rawCiphertext: "synthetic-ciphertext", encryptionVersion: "synthetic",
        }, new Date());
        expect({
            result,
            state: {
                request: await db.aiServiceRequest.findUniqueOrThrow({ where: { id: claimed.row.id } }),
                budget: await db.aiServiceBudgetMonth.findUnique({ where: { environment_month: { environment: "PREVIEW", month } } }),
                metrics: await db.aiServiceDailyMetric.findMany({ where: { environment: "PREVIEW", day } }),
            },
        }).toEqual({ result: false, state: before });
    });

    it("rejects late settlement without side effects after committed dispatched recovery", async () => {
        const claimed = await claim(db, input(randomUUID()));
        if (claimed.kind !== "CLAIMED") throw new Error("Expected a claimed request");
        await markDispatched(db, "PREVIEW", claimed.row.id, claimed.row.attempt, now);
        await db.aiServiceRequest.update({ where: { id: claimed.row.id }, data: { attemptDeadline: claimed.row.createdAt } });
        await transaction(db, "PREVIEW", tx => recoverInTransaction(tx, "PREVIEW", new Date()));
        const recovered = await db.aiServiceRequest.findUniqueOrThrow({ where: { id: claimed.row.id } });
        expect(recovered.status).toBe("UNKNOWN");
        const budgetAfterRecovery = await db.aiServiceBudgetMonth.findUnique({ where: { environment_month: { environment: "PREVIEW", month } } });
        expect(budgetAfterRecovery).toMatchObject({ reservedKrw: (priorBudget?.reservedKrw ?? 0) + 2, unknownCount: (priorBudget?.unknownCount ?? 0) + 1 });
        const day = new Date(`${claimed.row.createdAt.toISOString().slice(0, 10)}T00:00:00Z`);
        const before = {
            request: await db.aiServiceRequest.findUniqueOrThrow({ where: { id: claimed.row.id } }),
            budget: await db.aiServiceBudgetMonth.findUnique({ where: { environment_month: { environment: "PREVIEW", month } } }),
            metrics: await db.aiServiceDailyMetric.findMany({ where: { environment: "PREVIEW", day } }),
        };
        const result = await settle(db, "PREVIEW", claimed.row.id, claimed.row.attempt, {
            kind: "KNOWN", inputTokens: 100, outputTokens: 20, category: "GUIDANCE", modelCalled: true,
            rawCiphertext: "synthetic-ciphertext", encryptionVersion: "synthetic",
        }, new Date());
        expect({
            result,
            state: {
                request: await db.aiServiceRequest.findUniqueOrThrow({ where: { id: claimed.row.id } }),
                budget: await db.aiServiceBudgetMonth.findUnique({ where: { environment_month: { environment: "PREVIEW", month } } }),
                metrics: await db.aiServiceDailyMetric.findMany({ where: { environment: "PREVIEW", day } }),
            },
        }).toEqual({ result: false, state: before });
        await expect(claim(db, input(randomUUID()))).rejects.toThrow(ServiceDenied);
        expect((await db.aiServiceRequest.findUniqueOrThrow({ where: { id: claimed.row.id } })).status).toBe("UNKNOWN");
        expect(await db.aiServiceBudgetMonth.findUnique({ where: { environment_month: { environment: "PREVIEW", month } } })).toMatchObject({ reservedKrw: (priorBudget?.reservedKrw ?? 0) + 2, unknownCount: (priorBudget?.unknownCount ?? 0) + 1 });
    });
});
