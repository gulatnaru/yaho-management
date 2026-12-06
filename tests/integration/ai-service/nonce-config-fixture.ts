import type { AiServiceConfig, Prisma } from "@prisma/client";

// These are exactly the fields set by nonce.test.ts. File-level suites that
// mutate this singleton must run serially on an isolated database: this
// read/union/write is not synchronization against concurrent writers.
export async function restoreNonceConfig(db: Pick<Prisma.TransactionClient, "aiServiceConfig">, prior: AiServiceConfig | null) {
    if (!prior) {
        await db.aiServiceConfig.deleteMany({ where: { environment: "PREVIEW" } });
        return;
    }
    const { environment, paused, schedulerEnabled, provider, model, priceVersion, inputNanoUsdPerToken, outputNanoUsdPerToken, fxMilliKrwPerUsd, fxCheckedAt, fxSource, updatedById } = prior;
    const current = await db.aiServiceConfig.findUniqueOrThrow({ where: { environment } });
    const hmacVersions = [...new Set([...prior.hmacVersions, ...current.hmacVersions])];
    await db.aiServiceConfig.update({ where: { environment }, data: { paused, schedulerEnabled, provider, model, priceVersion, inputNanoUsdPerToken, outputNanoUsdPerToken, fxMilliKrwPerUsd, fxCheckedAt, fxSource, updatedById, hmacVersions } });
}
