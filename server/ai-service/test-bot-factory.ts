import type { PrismaClient } from "@prisma/client";
import { createTestBotDependencies as createAuthorizedDependencies } from "./test-bot-authorization";
import { transitionSkillDiagStrict } from "./skill-diag";

export function createTestBotDependencies(input: Parameters<typeof createAuthorizedDependencies>[0] & {
    correlationId: string;
    db: Parameters<typeof createAuthorizedDependencies>[0]["db"] & Partial<Pick<PrismaClient, "aiServiceSkillDiag">>;
}) {
    if (!input.correlationId) throw new Error("Missing correlation ID");
    const deps = createAuthorizedDependencies(input);
    const db = input.db.aiServiceSkillDiag;
    if (!db) throw new Error("Missing diagnostic database");
    const correlationId = input.correlationId;
    return { ...deps, testBotCorrelationId: correlationId,
        testBotAudit: (_correlationId: string, code: Parameters<typeof transitionSkillDiagStrict>[1]) =>
            transitionSkillDiagStrict(correlationId, code, { db: { aiServiceSkillDiag: db, $transaction: input.db.$transaction.bind(input.db) } }) };
}
