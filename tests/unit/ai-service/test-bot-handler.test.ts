import { createHash, randomBytes } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { handleSkillOutcome, type Dependencies } from "@/server/ai-service/handler";
import * as ledger from "@/server/ai-service/ledger";
import * as nonceRegistry from "@/server/ai-service/nonce-registry";
import { programListPayloadHash } from "@/server/ai-service/nonce-binding";
import { validateTestBotScope } from "@/server/ai-service/test-bot-scope";
import { validateSyntheticScope } from "@/server/ai-service/synthetic-scope";
import { fakeDb, seedConfig, now } from "./fake-db";
import { realRequestPayload } from "./real-request-fixture";
import { readFileSync } from "node:fs";
import { SkillDiagCode, transitionSkillDiagStrict } from "@/server/ai-service/skill-diag";
import { createTestBotDependencies } from "@/server/ai-service/test-bot-factory";
import { authenticateSkillContext } from "@/server/ai-service/transport";

const secret = "synthetic-unit-secret-0123456789abcdef";
const approved = { expectedBlock: "synthetic-block", expectedMessage: "야호 준비물을 알려 주세요" };
const binding = { menuId: "PROGRAM_LIST", ...approved, payloadHash: programListPayloadHash(approved.expectedBlock) };
const nonce = { nonce: "a".repeat(64), binding };
const headers = new Headers({ "x-yaho-skill-key": secret });
const raw = JSON.stringify({ bot: { id: "synthetic-bot" }, userRequest: { utterance: approved.expectedMessage, user: { id: "synthetic-guardian" } }, action: { id: "synthetic-action", name: "synthetic" } });
function setup() {
    const f = fakeDb(); seedConfig(f);
    const deps: Dependencies = { db: f.db, environment: "PREVIEW", keys: { encryption: { v1: randomBytes(32) }, hmac: { v1: randomBytes(32) }, activeEncryption: "v1", activeHmac: "v1" }, secret, botId: "synthetic-bot", tools: { execute: vi.fn() }, clock: () => now };
    const claim = vi.spyOn(ledger, "claim").mockRejectedValue(new Error("stop after claim"));
    vi.spyOn(nonceRegistry, "approvedProgramList").mockReturnValue(approved);
    return { deps, claim, f };
}
const invoke = (deps: Dependencies) => handleSkillOutcome(headers, raw, "synthetic-request-0001", deps);
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); vi.unstubAllEnvs(); });
describe("handler nonce boundary", () => {
    it("rechecks the issued authorization against the current window immediately before claim", async () => {
        const { claim } = setup();
        const account = "synthetic-guardian", testSecret = "test-bot-unit-secret-0123456789abcdef";
        const env = { VERCEL_ENV: "preview", AI_SERVICE_TEST_BOT_ENABLED: "true", AI_SERVICE_TEST_BOT_RUN_ID: "test-run-001", AI_SERVICE_TEST_BOT_STARTS_AT: new Date(Date.now() - 60000).toISOString(), AI_SERVICE_TEST_BOT_EXPIRES_AT: new Date(Date.now() + 60000).toISOString(), AI_SERVICE_TEST_BOT_ID: "synthetic-bot", AI_SERVICE_TEST_BOT_BLOCK_ID: approved.expectedBlock, AI_SERVICE_TEST_BOT_ACCOUNT_HASHES: createHash("sha256").update(account).digest("hex"), AI_SERVICE_SKILL_SECRET: secret, AI_SERVICE_SKILL_TEST_BOT_SECRET: testSecret, AI_SERVICE_ENCRYPTION_KEYS: JSON.stringify({ v1: randomBytes(32).toString("base64") }), AI_SERVICE_HMAC_KEYS: JSON.stringify({ v1: randomBytes(32).toString("base64") }), AI_SERVICE_ENCRYPTION_ACTIVE: "v1", AI_SERVICE_HMAC_ACTIVE: "v1" };
        for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
        const body = { bot: { id: "synthetic-bot" }, userRequest: { user: { id: account }, block: { id: approved.expectedBlock }, utterance: approved.expectedMessage }, action: { id: "action", name: "action", clientExtra: { nonce: nonce.nonce } } };
        const { scope } = validateTestBotScope(JSON.stringify(body), process.env);
        const auth = authenticateSkillContext(new Headers({ "x-yaho-skill-key": testSecret }), { prod: secret, test: testSecret }, "PREVIEW");
        const f = fakeDb(); seedConfig(f);
        const deps = createTestBotDependencies({ env: process.env, db: Object.assign(f.db, { aiServiceSkillDiag: {} as never }), environment: "PREVIEW", botId: "synthetic-bot", scope, nonce, auth, correlationId: "correlation-1" });
        deps.clock = () => now;
        await handleSkillOutcome(headers, raw, "synthetic-request-0001", deps, auth);
        expect(claim).toHaveBeenCalledOnce();
        claim.mockClear();
        vi.stubEnv("AI_SERVICE_TEST_BOT_ENABLED", "false");
        expect((await handleSkillOutcome(headers, raw, "synthetic-request-0001", deps, auth)).kind).toBe("GENERAL_HANDOFF");
        expect(claim).not.toHaveBeenCalled();
    });
    it("rejects an issued scope without its authorization before claim", async () => {
        const { deps, claim } = setup();
        const account = "synthetic-guardian";
        const body = { bot: { id: "synthetic-bot" }, userRequest: { user: { id: account }, block: { id: approved.expectedBlock }, utterance: approved.expectedMessage }, action: { id: "action", name: "action", clientExtra: { nonce: nonce.nonce } } };
        const env = { VERCEL_ENV: "preview", AI_SERVICE_TEST_BOT_ENABLED: "true", AI_SERVICE_TEST_BOT_RUN_ID: "test-run-001", AI_SERVICE_TEST_BOT_STARTS_AT: new Date(Date.now() - 60000).toISOString(), AI_SERVICE_TEST_BOT_EXPIRES_AT: new Date(Date.now() + 60000).toISOString(), AI_SERVICE_TEST_BOT_ID: "synthetic-bot", AI_SERVICE_TEST_BOT_BLOCK_ID: approved.expectedBlock, AI_SERVICE_TEST_BOT_ACCOUNT_HASHES: createHash("sha256").update(account).digest("hex") };
        deps.testBotScope = validateTestBotScope(JSON.stringify(body), env).scope;
        deps.verifiedNonce = nonce;
        expect((await invoke(deps)).kind).toBe("GENERAL_HANDOFF");
        expect(claim).not.toHaveBeenCalled();
    });
    it("keeps additive test bot metadata optional for existing callers", async () => {
        const { deps, claim } = setup();
        deps.testBotCorrelationId = "test-correlation";
        deps.testBotAudit = vi.fn();
        await invoke(deps);
        expect(claim).toHaveBeenCalledOnce();
        expect(deps.testBotAudit).not.toHaveBeenCalled();
    });
    it("passes a verified submission unchanged to claim", async () => {
        const { deps, claim } = setup(); deps.verifiedNonce = nonce;
        await invoke(deps);
        expect(claim).toHaveBeenCalledOnce(); expect(claim.mock.calls[0][1].nonce).toBe(nonce);
    });
    it("preserves the absent nonce property for existing callers", async () => {
        const { deps, claim } = setup(); await invoke(deps);
        expect(claim).toHaveBeenCalledOnce(); expect(claim.mock.calls[0][1]).not.toHaveProperty("nonce");
    });
    it.each([
        { ...nonce, nonce: "A".repeat(64) },
        { ...nonce, nonce: "a".repeat(63) },
        { ...nonce, binding: { ...binding, extra: true } },
        { ...nonce, binding: { ...binding, expectedBlock: "other" } },
        { ...nonce, binding: { ...binding, expectedMessage: "other" } },
        { ...nonce, binding: { ...binding, menuId: "OTHER" } },
        { ...nonce, binding: { ...binding, payloadHash: "wrong" } },
        { ...nonce, binding: { ...binding, expectedBlock: "", payloadHash: programListPayloadHash("") } },
    ])("rejects invalid nonce or binding before claim", async value => {
        const { deps, claim } = setup(); deps.verifiedNonce = value;
        expect((await invoke(deps)).kind).toBe("GENERAL_HANDOFF"); expect(claim).not.toHaveBeenCalled();
    });
    it("hands off and rolls back when the stored nonce binding differs", async () => {
        const { deps, claim, f } = setup();
        claim.mockRestore();
        deps.verifiedNonce = nonce;
        const stored = { ...binding, expectedBlock: "other-block", state: "ISSUED" };
        const updateMany = vi.fn(async ({ where }: { where: { expectedBlock: string } }) => ({ count: where.expectedBlock === stored.expectedBlock ? 1 : 0 }));
        const transaction = f.db.$transaction.bind(f.db);
        deps.db = { $transaction: (fn: (tx: unknown) => Promise<unknown>) => transaction(async tx => {
            const adapted = { ...tx, aiServiceNonce: { updateMany }, $queryRaw: async (sql: TemplateStringsArray) => sql.join("").includes("AiServiceNonce") ? [{ id: "nonce-row" }] : [{ now }] };
            return fn(adapted);
        }) } as typeof deps.db;
        expect((await invoke(deps)).kind).toBe("GENERAL_HANDOFF");
        expect(updateMany).toHaveBeenCalledOnce();
        expect(updateMany.mock.calls[0][0].where.expectedBlock).toBe(binding.expectedBlock);
        expect(stored.state).toBe("ISSUED");
        expect(f.state.aiServiceRequest).toHaveLength(0);
        expect(f.state.aiServiceKeyPin).toHaveLength(0);
        expect(f.state.aiServiceBudgetMonth).toHaveLength(0);
        expect(f.state.aiServiceQuotaBucket).toHaveLength(0);
    });
    it("rejects a missing registry binding before claim", async () => {
        const { deps, claim } = setup(); vi.mocked(nonceRegistry.approvedProgramList).mockReturnValue(undefined); deps.verifiedNonce = nonce;
        await invoke(deps); expect(claim).not.toHaveBeenCalled();
    });
    it("rejects an expired issued test-bot scope before claim", async () => {
        const { deps, claim } = setup();
        const account = "synthetic-guardian";
        const body = { bot: { id: "synthetic-bot" }, userRequest: { user: { id: account }, block: { id: approved.expectedBlock }, utterance: approved.expectedMessage }, action: { id: "action", name: "action", clientExtra: { nonce: nonce.nonce } } };
        const expiry = Date.now() + 1000;
        const env = { VERCEL_ENV: "preview", AI_SERVICE_TEST_BOT_ENABLED: "true", AI_SERVICE_TEST_BOT_RUN_ID: "test-run-001", AI_SERVICE_TEST_BOT_STARTS_AT: new Date(Date.now() - 60000).toISOString(), AI_SERVICE_TEST_BOT_EXPIRES_AT: new Date(expiry).toISOString(), AI_SERVICE_TEST_BOT_ID: "synthetic-bot", AI_SERVICE_TEST_BOT_BLOCK_ID: approved.expectedBlock, AI_SERVICE_TEST_BOT_ACCOUNT_HASHES: createHash("sha256").update(account).digest("hex") };
        deps.testBotScope = validateTestBotScope(JSON.stringify(body), env).scope;
        vi.spyOn(Date, "now").mockReturnValue(expiry + 1);
        expect((await invoke(deps)).kind).toBe("GENERAL_HANDOFF"); expect(claim).not.toHaveBeenCalled();
    });
    it("still rejects an expired synthetic scope", async () => {
        const { deps, claim } = setup(); const body = realRequestPayload();
        body.userRequest.user.id = "synthetic-test-run-001"; body.userRequest.utterance = approved.expectedMessage;
        const expiry = Date.now() + 1000;
        deps.syntheticScope = validateSyntheticScope(JSON.stringify(body), { AI_SERVICE_SYNTHETIC_RUN_ID: "test-run-001", AI_SERVICE_SYNTHETIC_EXPIRES_AT: new Date(expiry).toISOString() });
        vi.spyOn(Date, "now").mockReturnValue(expiry + 1);
        expect((await invoke(deps)).kind).toBe("GENERAL_HANDOFF"); expect(claim).not.toHaveBeenCalled();
    });
});

describe("post-claim audit", () => {
    function activeFlow() {
        const { deps, claim } = setup();
        claim.mockRestore();
        const preparation = readFileSync(new URL("../../fixtures/approved-guidance-v1/preparation-v1.txt", import.meta.url), "utf8");
        deps.tools.execute = vi.fn(async () => ({ kind: "GUIDANCE" as const, content: preparation }));
        deps.testBotCorrelationId = "correlation-1";
        deps.testBotAudit = vi.fn().mockResolvedValue(undefined);
        return deps;
    }
    it("records successful settlement before returning guidance", async () => {
        const deps = activeFlow();
        expect((await invoke(deps)).kind).toBe("TEXT");
        expect(deps.testBotAudit).toHaveBeenCalledOnce();
        expect(deps.testBotAudit).toHaveBeenCalledWith("correlation-1", SkillDiagCode.S9_CLAIM_SETTLED);
    });
    it.each([false, "throw"] as const)("records unresolved settlement on %s", async result => {
        const deps = activeFlow();
        const settle = vi.spyOn(ledger, "settle");
        if (result === false) settle.mockResolvedValue(false);
        else settle.mockRejectedValue(new Error("settlement failure"));
        expect((await invoke(deps)).kind).toBe("GENERAL_HANDOFF");
        expect(deps.testBotAudit).toHaveBeenCalledWith("correlation-1", SkillDiagCode.S9_CLAIM_UNRESOLVED);
    });
    it("records unresolved when a claimed request fails before settlement", async () => {
        const deps = activeFlow();
        vi.spyOn(ledger, "markDispatched").mockRejectedValue(new Error("dispatch failure"));
        expect((await invoke(deps)).kind).toBe("GENERAL_HANDOFF");
        expect(deps.testBotAudit).toHaveBeenCalledWith("correlation-1", SkillDiagCode.S9_CLAIM_UNRESOLVED);
    });
    it("returns handoff when the prior audit row is absent", async () => {
        const deps = activeFlow();
        const updateMany = vi.fn().mockResolvedValue({ count: 0 });
        deps.testBotAudit = vi.fn((correlationId, code) => transitionSkillDiagStrict(correlationId, code, { db: { $transaction: async (fn: (tx: unknown) => unknown) => fn({ $executeRaw: async () => 0, aiServiceSkillDiag: { updateMany } }) } as never }));
        expect((await invoke(deps)).kind).toBe("GENERAL_HANDOFF");
        expect(deps.testBotAudit).toHaveBeenCalledWith("correlation-1", SkillDiagCode.S9_CLAIM_SETTLED);
        expect(updateMany).toHaveBeenCalledOnce();
    });
    it("keeps handoff after a timed out audit resolves late", async () => {
        vi.useFakeTimers();
        const deps = activeFlow();
        let resolveUpdate!: (value: { count: number }) => void;
        const updateMany = vi.fn(() => new Promise<{ count: number }>(resolve => { resolveUpdate = resolve; }));
        const transaction = vi.fn(async (fn: (tx: unknown) => unknown) => fn({ $executeRaw: async () => 0, aiServiceSkillDiag: { updateMany } }));
        deps.testBotAudit = (id, code) => transitionSkillDiagStrict(id, code, { db: { $transaction: transaction } as never });
        const outcome = invoke(deps);
        await vi.advanceTimersByTimeAsync(3000);
        expect((await outcome).kind).toBe("GENERAL_HANDOFF");
        const late = expect(transaction.mock.results[0].value).rejects.toThrow();
        resolveUpdate({ count: 1 });
        await late;
        expect((await outcome).kind).toBe("GENERAL_HANDOFF");
    });
    it.each(["testBotAudit", "testBotCorrelationId"] as const)("rejects authorized test bot dependencies missing %s before claim", async missing => {
        const { claim } = setup();
        const account = "synthetic-guardian", testSecret = "test-bot-unit-secret-0123456789abcdef";
        const env = { VERCEL_ENV: "preview", AI_SERVICE_TEST_BOT_ENABLED: "true", AI_SERVICE_TEST_BOT_RUN_ID: "test-run-001", AI_SERVICE_TEST_BOT_STARTS_AT: new Date(Date.now() - 60000).toISOString(), AI_SERVICE_TEST_BOT_EXPIRES_AT: new Date(Date.now() + 60000).toISOString(), AI_SERVICE_TEST_BOT_ID: "synthetic-bot", AI_SERVICE_TEST_BOT_BLOCK_ID: approved.expectedBlock, AI_SERVICE_TEST_BOT_ACCOUNT_HASHES: createHash("sha256").update(account).digest("hex"), AI_SERVICE_SKILL_SECRET: secret, AI_SERVICE_SKILL_TEST_BOT_SECRET: testSecret, AI_SERVICE_ENCRYPTION_KEYS: JSON.stringify({ v1: randomBytes(32).toString("base64") }), AI_SERVICE_HMAC_KEYS: JSON.stringify({ v1: randomBytes(32).toString("base64") }), AI_SERVICE_ENCRYPTION_ACTIVE: "v1", AI_SERVICE_HMAC_ACTIVE: "v1" };
        for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
        const body = { bot: { id: "synthetic-bot" }, userRequest: { user: { id: account }, block: { id: approved.expectedBlock }, utterance: approved.expectedMessage }, action: { id: "action", name: "action", clientExtra: { nonce: nonce.nonce } } };
        const { scope } = validateTestBotScope(JSON.stringify(body), process.env);
        const auth = authenticateSkillContext(new Headers({ "x-yaho-skill-key": testSecret }), { prod: secret, test: testSecret }, "PREVIEW");
        const f = fakeDb(); seedConfig(f);
        const deps: Dependencies = createTestBotDependencies({ env: process.env, db: Object.assign(f.db, { aiServiceSkillDiag: {} as never }), environment: "PREVIEW", botId: "synthetic-bot", scope, nonce, auth, correlationId: "correlation-1" });
        deps.clock = () => now;
        await handleSkillOutcome(headers, raw, "synthetic-request-0001", deps, auth);
        expect(claim).toHaveBeenCalledOnce();
        claim.mockClear();
        delete deps[missing];
        expect((await handleSkillOutcome(headers, raw, "synthetic-request-0001", deps, auth)).kind).toBe("GENERAL_HANDOFF");
        expect(claim).not.toHaveBeenCalled();
    });
});
