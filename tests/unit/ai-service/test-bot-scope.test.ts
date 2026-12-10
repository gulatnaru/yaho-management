import { createHash, randomBytes } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as registry from "@/server/ai-service/nonce-registry";
import { assertTestBotScope, pseudonymizeTestBotBody, validateTestBotScope } from "@/server/ai-service/test-bot-scope";
import { SkillDiagCode as C } from "@/server/ai-service/skill-diag";

const value = () => randomBytes(16).toString("hex").replace(/\d/g, "a");
function fixture() {
    const bot = value(), account = value(), block = value(), message = value();
    const env = { VERCEL_ENV: "preview", AI_SERVICE_TEST_BOT_ENABLED: "true", AI_SERVICE_TEST_BOT_RUN_ID: value(), AI_SERVICE_TEST_BOT_STARTS_AT: new Date(Date.now() - 60000).toISOString(), AI_SERVICE_TEST_BOT_EXPIRES_AT: new Date(Date.now() + 60000).toISOString(), AI_SERVICE_TEST_BOT_ID: bot, AI_SERVICE_TEST_BOT_BLOCK_ID: block, AI_SERVICE_TEST_BOT_ACCOUNT_HASHES: createHash("sha256").update(account).digest("hex") };
    const body = { bot: { id: bot }, userRequest: { user: { id: account, properties: { plusfriendUserKey: account } }, block: { id: block }, utterance: message }, action: { id: value(), name: value(), clientExtra: { nonce: randomBytes(32).toString("hex") } } };
    vi.spyOn(registry, "approvedProgramList").mockReturnValue({ expectedBlock: block, expectedMessage: message });
    return { env, body, account };
}
afterEach(() => vi.restoreAllMocks());
describe("test bot scope", () => {
    it("checks the allowlist and removes original account identifiers", () => {
        const { env, body, account } = fixture();
        const result = validateTestBotScope(JSON.stringify(body), env);
        expect(result.nonce.nonce).toBe(body.action.clientExtra.nonce);
        const { raw: pseudonym } = pseudonymizeTestBotBody(result.scope);
        expect(pseudonym).not.toContain(account);
        expect(JSON.parse(pseudonym).userRequest.user.id).toBe(`synthetic-${env.AI_SERVICE_TEST_BOT_RUN_ID}`);
        expect(JSON.parse(pseudonym).userRequest.user.properties).toEqual({});
    });
    it("rejects oversized, malformed and incomplete bodies in that order", () => {
        const { env, body } = fixture();
        expect(() => validateTestBotScope(" ".repeat(16385), env)).toThrowError(expect.objectContaining({ diagCode: C.S5_BODY_TOO_LARGE }));
        expect(() => validateTestBotScope("{", env)).toThrowError(expect.objectContaining({ diagCode: C.S9_BODY_JSON_INVALID }));
        expect(() => validateTestBotScope("{}", env)).toThrowError(expect.objectContaining({ diagCode: C.S9_SCHEMA_BOT_INVALID_TYPE }));
        const invalidBotId = structuredClone(body);
        invalidBotId.bot.id = "!";
        expect(() => validateTestBotScope(JSON.stringify(invalidBotId), env)).toThrowError(expect.objectContaining({ diagCode: C.S9_SCHEMA_BOT_ID_INVALID_STRING }));
        const invalidParams = { ...body, action: { ...body.action, params: { fixedKey: 1 } } };
        let paramsCode: C | undefined;
        try { validateTestBotScope(JSON.stringify(invalidParams), env); } catch (error) { paramsCode = (error as { diagCode: C }).diagCode; }
        expect(paramsCode).toBe(C.S9_SCHEMA_ACTION_PARAMS_PARAM_KEY_INVALID_TYPE);
        expect(String(paramsCode)).not.toContain("fixedKey");
    });
    it("logs bot.id only when the first schema issue is bot.id invalid_string", () => {
        const { env, body } = fixture();
        const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
        const now = new Date("2026-12-11T06:00:00.000Z");
        const invalidBotId = structuredClone(body);
        invalidBotId.bot.id = "bot/id?";
        expect(() => validateTestBotScope(JSON.stringify(invalidBotId), env, now)).toThrowError(expect.objectContaining({ diagCode: C.S9_SCHEMA_BOT_ID_INVALID_STRING }));
        expect(errorSpy).toHaveBeenCalledTimes(1);
        const logged = JSON.parse(errorSpy.mock.calls[0][0] as string) as Record<string, unknown>;
        expect(Object.keys(logged).sort()).toEqual(["botId", "dep", "diag", "stageCode", "temp", "ts", "v"]);
        expect(logged).toEqual({ diag: "yaho-temp-bot-id", v: 1, temp: true, botId: "bot/id?", stageCode: "S9_SCHEMA_BOT_ID_INVALID_STRING", ts: "2026-12-11T06:00:00.000Z", dep: null });
        expect(() => validateTestBotScope("{}", env)).toThrowError(expect.objectContaining({ diagCode: C.S9_SCHEMA_BOT_INVALID_TYPE }));
        const numericBotId = structuredClone(body);
        numericBotId.bot.id = 123 as never;
        expect(() => validateTestBotScope(JSON.stringify(numericBotId), env)).toThrowError(expect.objectContaining({ diagCode: C.S9_SCHEMA_BOT_ID_INVALID_TYPE }));
        const invalidActionId = structuredClone(body);
        invalidActionId.action.id = "!";
        expect(() => validateTestBotScope(JSON.stringify(invalidActionId), env)).toThrowError(expect.objectContaining({ diagCode: C.S9_SCHEMA_ACTION_ID_INVALID_STRING }));
        expect(validateTestBotScope(JSON.stringify(body), env).nonce.nonce).toBe(body.action.clientExtra.nonce);
        expect(errorSpy).toHaveBeenCalledTimes(1);
    });
    it.each([
        ["VERCEL_ENV", "", C.S9_ENV_NOT_PREVIEW], ["AI_SERVICE_TEST_BOT_ENABLED", "", C.S9_GATE_OFF],
        ["AI_SERVICE_TEST_BOT_RUN_ID", "", C.S9_RUN_MISSING], ["AI_SERVICE_TEST_BOT_RUN_ID", "!", C.S9_RUN_FORMAT],
        ["AI_SERVICE_TEST_BOT_EXPIRES_AT", "", C.S9_EXPIRY_MISSING], ["AI_SERVICE_TEST_BOT_EXPIRES_AT", "!", C.S9_EXPIRY_INVALID],
        ["AI_SERVICE_TEST_BOT_EXPIRES_AT", new Date(0).toISOString(), C.S9_EXPIRY_PASSED], ["AI_SERVICE_TEST_BOT_ID", "", C.S9_BOT_ID_MISSING],
        ["AI_SERVICE_TEST_BOT_ID", "other", C.S9_BOT_MISMATCH], ["AI_SERVICE_TEST_BOT_ACCOUNT_HASHES", "", C.S9_ACCOUNT_UNKNOWN],
        ["AI_SERVICE_TEST_BOT_BLOCK_ID", "other", C.S9_BINDING_UNAPPROVED],
    ])("rejects invalid environment configuration", (key, invalid, code) => {
        const { env, body } = fixture();
        expect(() => validateTestBotScope(JSON.stringify(body), { ...env, [key]: invalid })).toThrowError(expect.objectContaining({ diagCode: code }));
    });
    it("rejects invalid clocks", () => {
        const { env, body } = fixture();
        expect(() => validateTestBotScope(JSON.stringify(body), env, new Date(NaN))).toThrowError(expect.objectContaining({ diagCode: C.S9_CLOCK_INVALID }));
    });
    it("rejects a scope before the test window starts", () => {
        const { env, body } = fixture();
        const now = new Date();
        const futureStart = new Date(now.getTime() + 10000).toISOString();
        expect(() => validateTestBotScope(JSON.stringify(body), { ...env, AI_SERVICE_TEST_BOT_STARTS_AT: futureStart }, now))
            .toThrowError(expect.objectContaining({ diagCode: C.S9_WINDOW_NOT_STARTED }));
    });
    it("rejects mismatched identifiers, block, utterance and callbacks", () => {
        const { env, body } = fixture();
        const base = JSON.parse(JSON.stringify(body));
        const check = (mutate: (item: typeof base) => void, code: C) => { const item = structuredClone(base); mutate(item); expect(() => validateTestBotScope(JSON.stringify(item), env)).toThrowError(expect.objectContaining({ diagCode: code })); };
        check(item => { item.userRequest.user.properties.plusfriendUserKey = value(); }, C.S9_ACCOUNT_AMBIGUOUS);
        check(item => { item.userRequest.block.id = value(); }, C.S9_BLOCK_MISMATCH);
        check(item => { item.userRequest.utterance = value(); }, C.S9_UTTERANCE_UNKNOWN);
        check(item => { item.userRequest.callbackUrl = ""; }, C.S9_CALLBACK_PRESENT);
        check(item => { item.action.params = { nonce: value() }; }, C.S9_NONCE_AMBIGUOUS);
        check(item => { delete item.action.clientExtra; }, C.S9_NONCE_MISSING);
        check(item => { item.action.clientExtra.nonce = ""; }, C.S9_NONCE_FORMAT);
        check(item => { item.action.clientExtra.extra = value(); }, C.S9_NONCE_AMBIGUOUS);
    });
    it.each([
        ["missing", C.S9_NONCE_MISSING], ["format", C.S9_NONCE_FORMAT], ["ambiguous", C.S9_NONCE_AMBIGUOUS],
    ] as const)("rejects %s nonce after the approved scope checks", (failure, code) => {
        const { env, body } = fixture();
        expect(validateTestBotScope(JSON.stringify(body), env).nonce.nonce).toBe(body.action.clientExtra.nonce);
        const value = structuredClone(body) as typeof body & { action: { clientExtra?: Record<string, unknown> } };
        if (failure === "missing") delete (value.action as { clientExtra?: unknown }).clientExtra;
        if (failure === "format") value.action.clientExtra.nonce = "invalid";
        if (failure === "ambiguous") Object.assign(value.action.clientExtra, { extra: true });
        expect(() => validateTestBotScope(JSON.stringify(value), env)).toThrowError(expect.objectContaining({ diagCode: code }));
    });
    it("rejects sensitive input outside account and nonce fields", () => {
        const { env, body } = fixture();
        const item = { ...body, metadata: { contact: ["person", "example.test"].join("@") } };
        expect(() => validateTestBotScope(JSON.stringify(item), env)).toThrowError(expect.objectContaining({ diagCode: C.S9_BODY_SENSITIVE }));
    });
    it("rejects unavailable bindings and forged or expired scopes", () => {
        const { env, body } = fixture();
        vi.mocked(registry.approvedProgramList).mockReturnValue(undefined);
        expect(() => validateTestBotScope(JSON.stringify(body), env)).toThrowError(expect.objectContaining({ diagCode: C.S9_BINDING_UNAPPROVED }));
        expect(() => assertTestBotScope({} as never)).toThrowError(expect.objectContaining({ diagCode: C.S9_SCOPE_EXPIRED }));
    });
});
