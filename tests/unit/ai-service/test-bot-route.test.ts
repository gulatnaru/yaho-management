import { createHash, randomBytes } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as registry from "@/server/ai-service/nonce-registry";
import * as diag from "@/server/ai-service/skill-diag";
import { skillReply } from "@/server/ai-service/contracts";
import { POST } from "@/app/api/ai-service/v1/test-bot/skill/route";
import { handleKakaoSkill } from "@/server/ai-service/skill";

vi.mock("@/server/ai-service/skill", () => ({ handleKakaoSkill: vi.fn(async () => skillReply()) }));
const mocks = vi.hoisted(() => ({ create: vi.fn().mockResolvedValue({}) }));
vi.mock("@/lib/db/prisma", () => ({ prisma: { aiServiceSkillDiag: { create: mocks.create } } }));
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); vi.clearAllMocks(); });
function setupValid() {
    const id = () => randomBytes(16).toString("hex").replace(/\d/g, "a");
    const key = () => randomBytes(32).toString("base64");
    const bot = id(), account = id(), block = id(), message = id(), run = id(), secret = key();
    const env = { VERCEL_ENV: "preview", AI_SERVICE_TEST_BOT_ENABLED: "true", AI_SERVICE_TEST_BOT_RUN_ID: run, AI_SERVICE_TEST_BOT_STARTS_AT: new Date(Date.now() - 60000).toISOString(), AI_SERVICE_TEST_BOT_EXPIRES_AT: new Date(Date.now() + 60000).toISOString(), AI_SERVICE_TEST_BOT_ID: bot, AI_SERVICE_TEST_BOT_BLOCK_ID: block, AI_SERVICE_TEST_BOT_ACCOUNT_HASHES: createHash("sha256").update(account).digest("hex"), AI_SERVICE_SKILL_SECRET: key(), AI_SERVICE_SKILL_TEST_BOT_SECRET: secret, AI_SERVICE_SKILL_TEST_SECRET: key(), AI_SERVICE_ENCRYPTION_KEYS: JSON.stringify({ v1: key() }), AI_SERVICE_HMAC_KEYS: JSON.stringify({ v1: key() }), AI_SERVICE_ENCRYPTION_ACTIVE: "v1", AI_SERVICE_HMAC_ACTIVE: "v1" };
    for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
    vi.spyOn(registry, "approvedProgramList").mockReturnValue({ expectedBlock: block, expectedMessage: message });
    const body = { bot: { id: bot }, userRequest: { user: { id: account }, block: { id: block }, utterance: message }, action: { id: id(), name: id(), clientExtra: { nonce: randomBytes(32).toString("hex") } } };
    return { secret, body };
}
describe("test bot route", () => {
    it("rejects before authentication or body reading when the gate is closed", async () => {
        vi.stubEnv("VERCEL_ENV", "preview"); vi.stubEnv("AI_SERVICE_TEST_BOT_ENABLED", "false");
        const emit = vi.spyOn(diag, "emitSkillDiag").mockResolvedValue();
        const request = new Request("https://example.test", { method: "POST" });
        const read = vi.spyOn(request, "text");
        const response = await POST(request);
        expect(response.status).toBe(503);
        expect(await response.json()).toEqual(skillReply());
        expect(response.headers.get("cache-control")).toBe("no-store");
        expect(response.headers.get("x-content-type-options")).toBe("nosniff");
        expect(emit).toHaveBeenCalledWith(expect.objectContaining({ code: diag.SkillDiagCode.S9_GATE_OFF }));
        expect(read).not.toHaveBeenCalled();
        expect(handleKakaoSkill).not.toHaveBeenCalled();
    });
    it("authenticates before reading the body", async () => {
        vi.stubEnv("VERCEL_ENV", "preview"); vi.stubEnv("AI_SERVICE_TEST_BOT_ENABLED", "true");
        vi.stubEnv("AI_SERVICE_TEST_BOT_RUN_ID", "test-run-001"); vi.stubEnv("AI_SERVICE_TEST_BOT_STARTS_AT", new Date(Date.now() - 60000).toISOString()); vi.stubEnv("AI_SERVICE_TEST_BOT_EXPIRES_AT", new Date(Date.now() + 60000).toISOString());
        vi.stubEnv("AI_SERVICE_SKILL_SECRET", randomBytes(32).toString("base64"));
        vi.stubEnv("AI_SERVICE_SKILL_TEST_BOT_SECRET", randomBytes(32).toString("base64"));
        vi.spyOn(diag, "emitSkillDiag").mockResolvedValue();
        const request = new Request("https://example.test", { method: "POST", body: "{}" });
        const read = vi.spyOn(request, "text");
        const response = await POST(request);
        expect(response.status).toBe(503); expect(await response.json()).toEqual(skillReply());
        expect(read).not.toHaveBeenCalled(); expect(handleKakaoSkill).not.toHaveBeenCalled();
    });
    it("keeps body and scope failures fixed and excludes the adapter", async () => {
        const prod = randomBytes(32).toString("base64"), bot = randomBytes(32).toString("base64"), synthetic = randomBytes(32).toString("base64");
        vi.stubEnv("VERCEL_ENV", "preview"); vi.stubEnv("AI_SERVICE_TEST_BOT_ENABLED", "true");
        vi.stubEnv("AI_SERVICE_TEST_BOT_RUN_ID", "test-run-001"); vi.stubEnv("AI_SERVICE_TEST_BOT_STARTS_AT", new Date(Date.now() - 60000).toISOString()); vi.stubEnv("AI_SERVICE_TEST_BOT_EXPIRES_AT", new Date(Date.now() + 60000).toISOString());
        vi.stubEnv("AI_SERVICE_SKILL_SECRET", prod); vi.stubEnv("AI_SERVICE_SKILL_TEST_BOT_SECRET", bot); vi.stubEnv("AI_SERVICE_SKILL_TEST_SECRET", synthetic);
        const emit = vi.spyOn(diag, "emitSkillDiag").mockResolvedValue();
        const cases = [
            { secret: prod, body: "{}", code: diag.SkillDiagCode.S4_PROD_KIND },
            { secret: synthetic, body: "{}", code: diag.SkillDiagCode.S3_MISMATCH },
            { secret: bot, body: " ".repeat(16385), code: diag.SkillDiagCode.S5_BODY_TOO_LARGE },
            { secret: bot, body: "{", code: diag.SkillDiagCode.S9_BODY_JSON_INVALID },
            { secret: bot, body: "{}", code: diag.SkillDiagCode.S9_SCHEMA_BOT_INVALID_TYPE },
        ];
        for (const item of cases) {
            const response = await POST(new Request("https://example.test", { method: "POST", headers: { "x-yaho-skill-key": item.secret }, body: item.body }));
            expect(response.status).toBe(503);
            expect(await response.json()).toEqual(skillReply());
            expect(response.headers.get("cache-control")).toBe("no-store");
            expect(response.headers.get("x-content-type-options")).toBe("nosniff");
            expect(emit).toHaveBeenLastCalledWith(expect.objectContaining({ code: item.code }));
        }
        expect(handleKakaoSkill).not.toHaveBeenCalled();
    });
    it("passes only a pseudonymized body and returns the adapter response", async () => {
        const id = () => randomBytes(16).toString("hex").replace(/\d/g, "a");
        const key = () => randomBytes(32).toString("base64");
        const bot = id(), account = id(), block = id(), message = id(), run = id(), secret = key();
        const env = { VERCEL_ENV: "preview", AI_SERVICE_TEST_BOT_ENABLED: "true", AI_SERVICE_TEST_BOT_RUN_ID: run, AI_SERVICE_TEST_BOT_STARTS_AT: new Date(Date.now() - 60000).toISOString(), AI_SERVICE_TEST_BOT_EXPIRES_AT: new Date(Date.now() + 60000).toISOString(), AI_SERVICE_TEST_BOT_ID: bot, AI_SERVICE_TEST_BOT_BLOCK_ID: block, AI_SERVICE_TEST_BOT_ACCOUNT_HASHES: createHash("sha256").update(account).digest("hex"), AI_SERVICE_SKILL_SECRET: key(), AI_SERVICE_SKILL_TEST_BOT_SECRET: secret, AI_SERVICE_SKILL_TEST_SECRET: key(), AI_SERVICE_ENCRYPTION_KEYS: JSON.stringify({ v1: key() }), AI_SERVICE_HMAC_KEYS: JSON.stringify({ v1: key() }), AI_SERVICE_ENCRYPTION_ACTIVE: "v1", AI_SERVICE_HMAC_ACTIVE: "v1" };
        for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
        vi.spyOn(registry, "approvedProgramList").mockReturnValue({ expectedBlock: block, expectedMessage: message });
        const body = { bot: { id: bot }, userRequest: { user: { id: account }, block: { id: block }, utterance: message }, action: { id: id(), name: id(), clientExtra: { nonce: randomBytes(32).toString("hex") } } };
        const response = await POST(new Request("https://example.test", { method: "POST", headers: { "x-yaho-skill-key": secret }, body: JSON.stringify(body) }));
        expect(response.status).toBe(200); expect(await response.json()).toEqual(skillReply());
        const sent = vi.mocked(handleKakaoSkill).mock.calls[0][1];
        expect(sent).not.toContain(account); expect(JSON.parse(sent).userRequest.user.id).toBe(`synthetic-${run}`);
    });
    it("records S9_SCOPE_PASSED and proceeds when the audit write succeeds", async () => {
        const { secret, body } = setupValid();
        const response = await POST(new Request("https://example.test", { method: "POST", headers: { "x-yaho-skill-key": secret }, body: JSON.stringify(body) }));
        expect(response.status).toBe(200); expect(await response.json()).toEqual(skillReply());
        expect(mocks.create).toHaveBeenCalledOnce();
        expect(mocks.create.mock.calls[0][0].data).toMatchObject({ stageCode: diag.SkillDiagCode.S9_SCOPE_PASSED, environment: "PREVIEW", diagVersion: 1 });
        expect(mocks.create.mock.calls[0][0].data.correlationId).toMatch(/^[0-9a-f-]{36}$/);
        expect(handleKakaoSkill).toHaveBeenCalledOnce();
    });
    it.each([
        ["missing", diag.SkillDiagCode.S9_NONCE_MISSING],
        ["format", diag.SkillDiagCode.S9_NONCE_FORMAT],
        ["ambiguous", diag.SkillDiagCode.S9_NONCE_AMBIGUOUS],
    ] as const)("returns fixed 503 for %s nonce", async (failure, code) => {
        const { secret, body } = setupValid();
        const emit = vi.spyOn(diag, "emitSkillDiag").mockResolvedValue();
        if (failure === "missing") delete (body.action as { clientExtra?: unknown }).clientExtra;
        if (failure === "format") body.action.clientExtra.nonce = "bad";
        if (failure === "ambiguous") Object.assign(body.action.clientExtra, { extra: true });
        const response = await POST(new Request("https://example.test", { method: "POST", headers: { "x-yaho-skill-key": secret }, body: JSON.stringify(body) }));
        expect(response.status).toBe(503); expect(await response.json()).toEqual(skillReply());
        expect(emit).toHaveBeenCalledWith(expect.objectContaining({ code }));
        expect(mocks.create).not.toHaveBeenCalled(); expect(handleKakaoSkill).not.toHaveBeenCalled();
    });
    it("passes the same correlation ID to the factory and strict audit before the adapter", async () => {
        const { secret, body } = setupValid();
        const factory = await import("@/server/ai-service/test-bot-factory");
        const create = vi.spyOn(factory, "createTestBotDependencies");
        const response = await POST(new Request("https://example.test", { method: "POST", headers: { "x-yaho-skill-key": secret }, body: JSON.stringify(body) }));
        expect(response.status).toBe(200);
        const correlationId = mocks.create.mock.calls[0][0].data.correlationId;
        expect(create).toHaveBeenCalledOnce();
        expect(create).toHaveBeenCalledWith(expect.objectContaining({ correlationId }));
        expect(create.mock.invocationCallOrder[0]).toBeLessThan(mocks.create.mock.invocationCallOrder[0]);
        expect(mocks.create.mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(handleKakaoSkill).mock.invocationCallOrder[0]);
    });
    it("returns fixed 503 without claiming when the audit write fails", async () => {
        const { secret, body } = setupValid();
        mocks.create.mockRejectedValueOnce(new Error("audit unavailable"));
        const emit = vi.spyOn(diag, "emitSkillDiag").mockResolvedValue();
        const response = await POST(new Request("https://example.test", { method: "POST", headers: { "x-yaho-skill-key": secret }, body: JSON.stringify(body) }));
        expect(response.status).toBe(503); expect(await response.json()).toEqual(skillReply());
        expect(response.headers.get("cache-control")).toBe("no-store");
        expect(response.headers.get("x-content-type-options")).toBe("nosniff");
        expect(handleKakaoSkill).not.toHaveBeenCalled();
        expect(emit).toHaveBeenCalledWith(expect.objectContaining({ code: diag.SkillDiagCode.S0_UNKNOWN, correlationId: mocks.create.mock.calls[0][0].data.correlationId }));
    });
});
