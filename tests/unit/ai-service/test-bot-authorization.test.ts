import { createHash, randomBytes } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as registry from "@/server/ai-service/nonce-registry";
import { createTestBotDependencies } from "@/server/ai-service/test-bot-factory";
import { verifyTestBotAuthorization } from "@/server/ai-service/test-bot-authorization";
import { validateTestBotScope } from "@/server/ai-service/test-bot-scope";
import { authenticateSkillContext } from "@/server/ai-service/transport";
import { fakeDb } from "./fake-db";

function fixture() {
    const key = () => randomBytes(32).toString("base64");
    const env = { VERCEL_ENV: "preview", AI_SERVICE_TEST_BOT_ENABLED: "true", AI_SERVICE_TEST_BOT_RUN_ID: "test-run-001", AI_SERVICE_TEST_BOT_STARTS_AT: new Date(Date.now() - 60000).toISOString(), AI_SERVICE_TEST_BOT_EXPIRES_AT: new Date(Date.now() + 60000).toISOString(), AI_SERVICE_TEST_BOT_ID: "bot", AI_SERVICE_TEST_BOT_BLOCK_ID: "block", AI_SERVICE_TEST_BOT_ACCOUNT_HASHES: createHash("sha256").update("account").digest("hex"), AI_SERVICE_SKILL_SECRET: key(), AI_SERVICE_SKILL_TEST_BOT_SECRET: key(), AI_SERVICE_SKILL_TEST_SECRET: key(), AI_SERVICE_ENCRYPTION_KEYS: JSON.stringify({ v1: key() }), AI_SERVICE_HMAC_KEYS: JSON.stringify({ v1: key() }), AI_SERVICE_ENCRYPTION_ACTIVE: "v1", AI_SERVICE_HMAC_ACTIVE: "v1" };
    vi.spyOn(registry, "approvedProgramList").mockReturnValue({ expectedBlock: "block", expectedMessage: "message" });
    const body = { bot: { id: "bot" }, userRequest: { user: { id: "account" }, block: { id: "block" }, utterance: "message" }, action: { id: "action", name: "action", clientExtra: { nonce: "a".repeat(64) } } };
    const pair = validateTestBotScope(JSON.stringify(body), env);
    const auth = authenticateSkillContext(new Headers({ "x-yaho-skill-key": env.AI_SERVICE_SKILL_TEST_BOT_SECRET }), { prod: env.AI_SERVICE_SKILL_SECRET, test: env.AI_SERVICE_SKILL_TEST_BOT_SECRET }, "PREVIEW");
    const input = { env: { ...env, NODE_ENV: "test" as const }, environment: "PREVIEW" as const, auth, ...pair, db: Object.assign(fakeDb().db, { aiServiceSkillDiag: {} as never }), botId: "bot", correlationId: "correlation-1" };
    return { input, authorization: createTestBotDependencies(input).testBotAuthorization };
}

afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });
describe("test bot authorization", () => {
    it("accepts the factory issued identity and rejects copied or synthetic identities", () => {
        const { input, authorization } = fixture();
        expect(verifyTestBotAuthorization(authorization, input)).toBe(true);
        expect(verifyTestBotAuthorization({ ...authorization }, input)).toBe(false);
        expect(verifyTestBotAuthorization({}, input)).toBe(false);
        expect(verifyTestBotAuthorization(undefined, input)).toBe(false);
    });
    it("rejects missing and forged auth and scope at issuance", () => {
        const { input } = fixture();
        for (const value of [undefined, {}]) {
            expect(() => createTestBotDependencies({ ...input, auth: value as typeof input.auth })).toThrow();
            expect(() => createTestBotDependencies({ ...input, scope: value as typeof input.scope })).toThrow();
        }
    });
    it("rejects changed authentication, scope, run, nonce, binding and window", () => {
        const { input, authorization } = fixture();
        const otherAuth = authenticateSkillContext(new Headers({ "x-yaho-skill-key": input.env.AI_SERVICE_SKILL_TEST_BOT_SECRET }), { prod: input.env.AI_SERVICE_SKILL_SECRET, test: input.env.AI_SERVICE_SKILL_TEST_BOT_SECRET }, "PREVIEW");
        const variants = [
            { ...input, auth: otherAuth },
            { ...input, auth: undefined as unknown as typeof input.auth },
            { ...input, scope: {} as typeof input.scope },
            { ...input, env: { ...input.env, AI_SERVICE_TEST_BOT_RUN_ID: "test-run-002" } },
            { ...input, env: { ...input.env, AI_SERVICE_TEST_BOT_ENABLED: "false" } },
            { ...input, env: { ...input.env, AI_SERVICE_TEST_BOT_STARTS_AT: new Date(Date.now() - 30000).toISOString() } },
            { ...input, nonce: { ...input.nonce, nonce: "b".repeat(64) } },
            { ...input, nonce: { ...input.nonce, binding: { ...input.nonce.binding, expectedBlock: "other" } } },
            { ...input, nonce: undefined as unknown as typeof input.nonce },
        ];
        for (const variant of variants) expect(verifyTestBotAuthorization(authorization, variant)).toBe(false);
    });
    it("rejects expired authorization and invalid binding at issuance", () => {
        const { input, authorization } = fixture();
        expect(() => createTestBotDependencies({ ...input, nonce: { ...input.nonce, binding: { ...input.nonce.binding, payloadHash: "invalid" } } })).toThrow();
        vi.useFakeTimers(); vi.setSystemTime(new Date(Date.parse(input.env.AI_SERVICE_TEST_BOT_EXPIRES_AT) + 1));
        expect(verifyTestBotAuthorization(authorization, input)).toBe(false);
        expect(() => createTestBotDependencies(input)).toThrow();
    });
});
