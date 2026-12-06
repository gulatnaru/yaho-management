import { createHash, randomBytes } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as registry from "@/server/ai-service/nonce-registry";
import { createTestBotDependencies } from "@/server/ai-service/test-bot-factory";
import { createLiveDependencies } from "@/server/ai-service/factory";
import { validateTestBotScope } from "@/server/ai-service/test-bot-scope";
import { fakeDb } from "./fake-db";
import { authenticateSkillContext } from "@/server/ai-service/transport";
import { SkillDiagCode } from "@/server/ai-service/skill-diag";

afterEach(() => vi.restoreAllMocks());
describe("test bot dependencies", () => {
    it("assembles isolated scope and checks all secret equalities", async () => {
        const id = () => randomBytes(16).toString("hex").replace(/\d/g, "a");
        const bot = id(), account = id(), block = id(), message = id(), run = id();
        const key = () => randomBytes(32).toString("base64");
        const env = { VERCEL_ENV: "preview", AI_SERVICE_TEST_BOT_ENABLED: "true", AI_SERVICE_TEST_BOT_RUN_ID: run, AI_SERVICE_TEST_BOT_STARTS_AT: new Date(Date.now() - 60000).toISOString(), AI_SERVICE_TEST_BOT_EXPIRES_AT: new Date(Date.now() + 60000).toISOString(), AI_SERVICE_TEST_BOT_ID: bot, AI_SERVICE_TEST_BOT_BLOCK_ID: block, AI_SERVICE_TEST_BOT_ACCOUNT_HASHES: createHash("sha256").update(account).digest("hex"), AI_SERVICE_SKILL_SECRET: key(), AI_SERVICE_SKILL_TEST_BOT_SECRET: key(), AI_SERVICE_SKILL_TEST_SECRET: key(), AI_SERVICE_ENCRYPTION_KEYS: JSON.stringify({ v1: key() }), AI_SERVICE_HMAC_KEYS: JSON.stringify({ v1: key() }), AI_SERVICE_ENCRYPTION_ACTIVE: "v1", AI_SERVICE_HMAC_ACTIVE: "v1" };
        vi.spyOn(registry, "approvedProgramList").mockReturnValue({ expectedBlock: block, expectedMessage: message });
        const body = { bot: { id: bot }, userRequest: { user: { id: account }, block: { id: block }, utterance: message }, action: { id: id(), name: id(), clientExtra: { nonce: randomBytes(32).toString("hex") } } };
        const { scope, nonce } = validateTestBotScope(JSON.stringify(body), env);
        const auth = authenticateSkillContext(new Headers({ "x-yaho-skill-key": env.AI_SERVICE_SKILL_TEST_BOT_SECRET }), { prod: env.AI_SERVICE_SKILL_SECRET, test: env.AI_SERVICE_SKILL_TEST_BOT_SECRET }, "PREVIEW");
        const input = { env: { ...env, NODE_ENV: "test" as const }, db: Object.assign(fakeDb().db, { aiServiceSkillDiag: {} as never }), environment: "PREVIEW" as const, botId: bot, scope, nonce, auth };
        expect(() => createTestBotDependencies(input as typeof input & { correlationId: string })).toThrow("Missing correlation ID");
        const deps = createTestBotDependencies({ ...input, correlationId: "correlation-1" });
        expect(deps.testBotAuthorization).toBeDefined();
        expect(deps).toMatchObject({ db: input.db, environment: "PREVIEW", botId: bot, testBotScope: scope, verifiedNonce: nonce, testSecret: env.AI_SERVICE_SKILL_TEST_BOT_SECRET });
        expect(deps).not.toHaveProperty("syntheticScope");
        expect(deps.testBotAudit).toBeDefined();
        const updateMany = vi.fn().mockResolvedValue({ count: 1 });
        const withAudit = createTestBotDependencies({ ...input, db: { ...input.db, aiServiceSkillDiag: { updateMany }, $transaction: async (fn: (tx: unknown) => unknown) => fn({ $executeRaw: async () => 0, aiServiceSkillDiag: { updateMany } }) } as never, correlationId: "correlation-1" });
        expect(withAudit.testBotAudit).toBeDefined();
        expect(withAudit.testBotCorrelationId).toBe("correlation-1");
        await withAudit.testBotAudit!("ignored", SkillDiagCode.S9_CLAIM_SETTLED);
        expect(updateMany).toHaveBeenCalledWith({ where: { correlationId: "correlation-1", environment: "PREVIEW", stageCode: SkillDiagCode.S9_SCOPE_PASSED }, data: { stageCode: SkillDiagCode.S9_CLAIM_SETTLED } });
        expect(() => createLiveDependencies({ ...input, scope: scope as never })).toThrow();
        for (const next of [{ AI_SERVICE_SKILL_TEST_BOT_SECRET: "" }, { AI_SERVICE_SKILL_TEST_BOT_SECRET: randomBytes(8).toString("hex") }, { AI_SERVICE_SKILL_TEST_BOT_SECRET: env.AI_SERVICE_SKILL_SECRET }, { AI_SERVICE_SKILL_TEST_BOT_SECRET: env.AI_SERVICE_SKILL_TEST_SECRET }, { AI_SERVICE_SKILL_TEST_SECRET: env.AI_SERVICE_SKILL_SECRET }]) expect(() => createTestBotDependencies({ ...input, env: { ...input.env, ...next }, correlationId: "correlation-1" })).toThrow();
    });
});
