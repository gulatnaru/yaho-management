import { describe, expect, it, vi } from "vitest";
import { assertTestBotSkillEnabled } from "@/server/ai-service/runtime";
import { SkillDiagCode, SkillDiagDenied, transitionSkillDiagStrict } from "@/server/ai-service/skill-diag";

describe("test bot diagnostics", () => {
    it("uses the fixed S9 code set", () => {
        const codes = ["ENV_NOT_PREVIEW", "GATE_OFF", "REG_TEST_BOT_MISSING", "REG_TEST_BOT_LENGTH", "REG_TEST_BOT_EQUALS_PROD", "REG_TEST_BOT_EQUALS_SYNTHETIC", "RUN_MISSING", "RUN_FORMAT", "EXPIRY_MISSING", "EXPIRY_INVALID", "EXPIRY_PASSED", "CLOCK_INVALID", "BODY_JSON_INVALID", "BODY_SCHEMA_INVALID", "SCHEMA_BOT", "SCHEMA_USER_REQUEST", "SCHEMA_ACTION", "BODY_SENSITIVE", "BOT_ID_MISSING", "BOT_MISMATCH", "ACCOUNT_UNKNOWN", "ACCOUNT_AMBIGUOUS", "BLOCK_MISMATCH", "UTTERANCE_UNKNOWN", "CALLBACK_PRESENT", "NONCE_MISSING", "NONCE_FORMAT", "NONCE_AMBIGUOUS", "NONCE_BINDING_MISMATCH", "BINDING_UNAPPROVED", "SCOPE_EXPIRED", "SCOPE_PASSED", "WINDOW_NOT_STARTED", "CLAIM_SETTLED", "CLAIM_UNRESOLVED"].map((code) => `S9_${code}`);
        expect(Object.values(SkillDiagCode).filter((code) => code.startsWith("S9_")).sort()).toEqual(codes.sort());
    });
    it.each([
        [{}, SkillDiagCode.S9_ENV_NOT_PREVIEW],
        [{ VERCEL_ENV: "preview" }, SkillDiagCode.S9_GATE_OFF],
    ])("rejects a disabled boundary with its fixed code", (env, code) => {
        expect(() => assertTestBotSkillEnabled(env)).toThrowError(SkillDiagDenied);
        expect(() => assertTestBotSkillEnabled(env)).toThrowError(expect.objectContaining({ diagCode: code }));
    });
    it("permits an enabled preview boundary", () => {
        expect(() => assertTestBotSkillEnabled({ VERCEL_ENV: "preview", AI_SERVICE_TEST_BOT_ENABLED: "true", AI_SERVICE_TEST_BOT_RUN_ID: "test-run-001", AI_SERVICE_TEST_BOT_STARTS_AT: new Date(Date.now() - 60000).toISOString(), AI_SERVICE_TEST_BOT_EXPIRES_AT: new Date(Date.now() + 60000).toISOString() })).not.toThrow();
    });
    it("requires a valid run and active window", () => {
        const now = new Date("2026-12-06T12:00:00.000Z");
        const env = { VERCEL_ENV: "preview", AI_SERVICE_TEST_BOT_ENABLED: "true", AI_SERVICE_TEST_BOT_RUN_ID: "test-run-001", AI_SERVICE_TEST_BOT_STARTS_AT: "2026-12-06T11:00:00.000Z", AI_SERVICE_TEST_BOT_EXPIRES_AT: "2026-12-06T13:00:00.000Z" };
        for (const [key, value, code] of [
            ["AI_SERVICE_TEST_BOT_RUN_ID", "", SkillDiagCode.S9_RUN_MISSING],
            ["AI_SERVICE_TEST_BOT_RUN_ID", "!", SkillDiagCode.S9_RUN_FORMAT],
            ["AI_SERVICE_TEST_BOT_EXPIRES_AT", "", SkillDiagCode.S9_EXPIRY_MISSING],
            ["AI_SERVICE_TEST_BOT_EXPIRES_AT", "!", SkillDiagCode.S9_EXPIRY_INVALID],
            ["AI_SERVICE_TEST_BOT_EXPIRES_AT", "2026-12-06T11:30:00.000Z", SkillDiagCode.S9_EXPIRY_PASSED],
            ["AI_SERVICE_TEST_BOT_STARTS_AT", "", SkillDiagCode.S9_WINDOW_NOT_STARTED],
            ["AI_SERVICE_TEST_BOT_STARTS_AT", "!", SkillDiagCode.S9_WINDOW_NOT_STARTED],
            ["AI_SERVICE_TEST_BOT_STARTS_AT", "2026-12-06T12:30:00.000Z", SkillDiagCode.S9_WINDOW_NOT_STARTED],
        ]) expect(() => assertTestBotSkillEnabled({ ...env, [key]: value }, now)).toThrowError(expect.objectContaining({ diagCode: code }));
        expect(() => assertTestBotSkillEnabled(env, new Date(NaN))).toThrowError(expect.objectContaining({ diagCode: SkillDiagCode.S9_CLOCK_INVALID }));
    });
    it.each([0, 1, 2])("requires exactly one audit transition", async count => {
        const updateMany = vi.fn().mockResolvedValue({ count });
        const db = { $transaction: async (fn: (tx: unknown) => unknown) => fn({ $executeRaw: async () => 0, aiServiceSkillDiag: { updateMany } }) } as never;
        const result = transitionSkillDiagStrict("correlation", SkillDiagCode.S9_CLAIM_SETTLED, { db });
        if (count === 1) await expect(result).resolves.toBeUndefined();
        else await expect(result).rejects.toThrow();
        expect(updateMany).toHaveBeenCalledWith({ where: { correlationId: "correlation", environment: "PREVIEW", stageCode: SkillDiagCode.S9_SCOPE_PASSED }, data: { stageCode: SkillDiagCode.S9_CLAIM_SETTLED } });
    });
    it("fails closed when the audit transition times out", async () => {
        vi.useFakeTimers();
        try {
            let resolveUpdate!: (value: { count: number }) => void;
            const updateMany = vi.fn(() => new Promise<{ count: number }>(resolve => { resolveUpdate = resolve; }));
            const transaction = vi.fn(async (fn: (tx: unknown) => unknown) => fn({ $executeRaw: async () => 0, aiServiceSkillDiag: { updateMany } }));
            const db = { $transaction: transaction } as never;
            const result = transitionSkillDiagStrict("correlation", SkillDiagCode.S9_CLAIM_UNRESOLVED, { db });
            const assertion = expect(result).rejects.toThrow("timeout");
            await vi.advanceTimersByTimeAsync(3000);
            await assertion;
            const late = expect(transaction.mock.results[0].value).rejects.toThrow();
            resolveUpdate({ count: 1 });
            await late;
        } finally { vi.useRealTimers(); }
    });
});
