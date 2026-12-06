import { randomUUID } from "node:crypto";
import { PrismaClient } from "@prisma/client";
import { afterAll, describe, expect, it } from "vitest";
import { assertSafeE2eDatabaseUrls } from "../../e2e/support/db-safety";
import { restoreNonceConfig } from "./nonce-config-fixture";

const urls = assertSafeE2eDatabaseUrls({ DATABASE_URL: process.env.DATABASE_URL, DIRECT_URL: process.env.DIRECT_URL }, { additionalPorts: ["55435"] });
if (Object.values(urls).some(url => url.port !== "55435")) throw new Error("NONCE_CONFIG_TEST_REQUIRES_55435");
const db = new PrismaClient();
afterAll(async () => { await db.$disconnect(); });

// Singleton writers and this suite must run serially; the union is not a lock.
describe.sequential("nonce config fixture restoration", () => {
    it("restores owned fields and keeps the union of baseline and current pins without restoring an unowned field", async () => {
        const marker = randomUUID();
        const baselinePin = `baseline-${marker}`;
        const currentPin = `current-${marker}`;
        const rollback = new Error("ROLLBACK_CONFIG_FIXTURE_TEST");
        await expect(db.$transaction(async tx => {
            await tx.aiServiceConfig.upsert({ where: { environment: "PREVIEW" },
                create: { environment: "PREVIEW", priceVersion: "price-v1", inputNanoUsdPerToken: 100, outputNanoUsdPerToken: 500, fxMilliKrwPerUsd: 1400000, fxCheckedAt: new Date(), fxSource: "synthetic", updatedById: "synthetic" },
                update: {},
            });
            const initial = await tx.aiServiceConfig.findUniqueOrThrow({ where: { environment: "PREVIEW" } });
            // Synthetic snapshot also exercises the union when a baseline pin
            // is absent from the current row, without violating the DB's
            // append-only hmacVersions trigger during fixture setup.
            const baseline = { ...initial, hmacVersions: [...initial.hmacVersions, baselinePin] };
            await tx.aiServiceConfig.update({ where: { environment: "PREVIEW" }, data: {
                paused: !baseline.paused, schedulerEnabled: !baseline.schedulerEnabled,
                provider: "TEST_DOUBLE", model: "synthetic-fixture", priceVersion: "synthetic-fixture",
                inputNanoUsdPerToken: 101, outputNanoUsdPerToken: 501, fxMilliKrwPerUsd: 1400001,
                fxCheckedAt: new Date("2020-01-01T00:00:00.000Z"), fxSource: "synthetic-fixture", updatedById: "synthetic-fixture",
                version: baseline.version + 1, hmacVersions: [...initial.hmacVersions, currentPin],
            } });
            await restoreNonceConfig(tx, baseline);
            const restored = await tx.aiServiceConfig.findUniqueOrThrow({ where: { environment: "PREVIEW" } });
            expect(restored).toMatchObject({ paused: baseline.paused, schedulerEnabled: baseline.schedulerEnabled,
                provider: baseline.provider, model: baseline.model, priceVersion: baseline.priceVersion,
                inputNanoUsdPerToken: baseline.inputNanoUsdPerToken, outputNanoUsdPerToken: baseline.outputNanoUsdPerToken,
                fxMilliKrwPerUsd: baseline.fxMilliKrwPerUsd, fxCheckedAt: baseline.fxCheckedAt,
                fxSource: baseline.fxSource, updatedById: baseline.updatedById, version: baseline.version + 1 });
            expect(new Set(restored.hmacVersions)).toEqual(new Set([...initial.hmacVersions, baselinePin, currentPin]));
            throw rollback; // Avoid persisting test pins or changes to a shared singleton.
        })).rejects.toBe(rollback);
    });
});
