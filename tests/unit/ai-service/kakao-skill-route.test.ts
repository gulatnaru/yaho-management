import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { POST } from "@/app/api/kakao/skill/route";
import { HANDOFF, skillHandoffCard, skillReply } from "@/server/ai-service/contracts";
import * as factory from "@/server/ai-service/factory";
import { GENERAL_HANDOFF, HEADCOUNT_HANDOFF } from "@/server/ai-service/guard-v2";
import { APPROVED_MESSAGE_TEXTS, QUICK_REPLY_MENUS, quickReplySchema } from "@/server/ai-service/quick-replies";
import { deriveStableRequestId } from "@/server/ai-service/request-id";
import * as skill from "@/server/ai-service/skill";
import { SkillDiagCode as C } from "@/server/ai-service/skill-diag";
import { verifiedSkillKind } from "@/server/ai-service/transport";
import { fakeDb, now, seedConfig } from "./fake-db";
import { realRequestPayload } from "./real-request-fixture";

const mocks = vi.hoisted(() => ({ transaction: vi.fn(), diag: vi.fn() }));
vi.mock("@/lib/db/prisma", () => ({ prisma: { $transaction: mocks.transaction, aiServiceSkillDiag: { create: mocks.diag } } }));

const prod = "synthetic-kakao-prod-secret-0123456789";
const test = "synthetic-kakao-test-secret-0123456789";
const payload = JSON.stringify(realRequestPayload());
const expectedQuickReplies = QUICK_REPLY_MENUS.map(menu => ({
    label: menu.label, action: "message", messageText: APPROVED_MESSAGE_TEXTS[menu.id],
}));
let f: ReturnType<typeof fakeDb>;
function request(body = payload, key: string | null = prod) {
    return new Request("http://localhost/api/kakao/skill", { method: "POST", body,
        headers: { "content-type": "application/json", ...(key === null ? {} : { "x-yaho-skill-key": key }) } });
}
async function expectDisabled(input: Request) {
    const response = await POST(input);
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual(skillReply());
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(skill.handleKakaoSkill).not.toHaveBeenCalled();
    expect(factory.createKakaoLiveDependencies).not.toHaveBeenCalled();
    expect(mocks.transaction).not.toHaveBeenCalled();
}

beforeEach(() => {
    f = fakeDb();
    mocks.transaction.mockReset().mockImplementation(f.db.$transaction.bind(f.db));
    mocks.diag.mockReset().mockResolvedValue({});
    vi.spyOn(factory, "createKakaoLiveDependencies");
    vi.spyOn(skill, "handleKakaoSkill");
    vi.stubEnv("VERCEL_ENV", "preview");
    vi.stubEnv("AI_SERVICE_KAKAO_SKILL_ENABLED", "true");
    vi.stubEnv("AI_SERVICE_SKILL_SECRET", prod);
    vi.stubEnv("AI_SERVICE_SKILL_TEST_SECRET", test);
    vi.stubEnv("AI_SERVICE_BOT_ID", "synthetic-bot");
    vi.stubEnv("AI_SERVICE_ENCRYPTION_KEYS", JSON.stringify({ v1: Buffer.alloc(32, 1).toString("base64") }));
    vi.stubEnv("AI_SERVICE_HMAC_KEYS", JSON.stringify({ v1: Buffer.alloc(32, 2).toString("base64") }));
    vi.stubEnv("AI_SERVICE_ENCRYPTION_ACTIVE", "v1");
    vi.stubEnv("AI_SERVICE_HMAC_ACTIVE", "v1");
    vi.stubGlobal("fetch", vi.fn(() => { throw new Error("NETWORK_FORBIDDEN"); }));
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.useRealTimers(); });

describe("Kakao live Skill route", () => {
    it("attaches six ordered, schema-valid quick replies to a TEXT response", async () => {
        const reply = skillReply("합성 프로그램 안내입니다.");
        vi.mocked(skill.handleKakaoSkill).mockResolvedValueOnce(reply);
        const response = await POST(request());
        const body = await response.json();
        expect(response.status).toBe(200);
        expect(body).toEqual({ ...reply, template: { ...reply.template, quickReplies: expectedQuickReplies } });
        expect(body.template.quickReplies).toHaveLength(6);
        for (const item of body.template.quickReplies) expect(quickReplySchema.safeParse(item).success).toBe(true);
    });

    it("keeps a HANDOFF textCard without quick replies", async () => {
        const reply = skillHandoffCard();
        vi.mocked(skill.handleKakaoSkill).mockResolvedValueOnce(reply);
        const response = await POST(request());
        const body = await response.json();
        expect(response.status).toBe(200);
        expect(body).toEqual(reply);
        expect(body.template).not.toHaveProperty("quickReplies");
    });

    it.each([
        { kind: "HANDOFF", text: HANDOFF },
        { kind: "GENERAL_HANDOFF", text: GENERAL_HANDOFF },
        { kind: "HEADCOUNT", text: HEADCOUNT_HANDOFF },
        { kind: "embedded HANDOFF", text: `합성 안내 시작\n${HANDOFF}\n합성 안내 끝` },
        { kind: "embedded GENERAL_HANDOFF", text: `합성 안내 시작\n${GENERAL_HANDOFF}\n합성 안내 끝` },
        { kind: "embedded HEADCOUNT", text: `합성 안내 시작\n${HEADCOUNT_HANDOFF}\n합성 안내 끝` },
    ])("keeps $kind simpleText without quick replies", async ({ text }) => {
        const reply = skillReply(text);
        vi.mocked(skill.handleKakaoSkill).mockResolvedValueOnce(reply);
        const response = await POST(request());
        const body = await response.json();
        expect(response.status).toBe(200);
        expect(body).toEqual(reply);
        expect(body.template).not.toHaveProperty("quickReplies");
    });

    it("keeps the gate-OFF 503 response without quick replies", async () => {
        vi.stubEnv("AI_SERVICE_KAKAO_SKILL_ENABLED", "false");
        const response = await POST(request());
        const body = await response.json();
        expect(response.status).toBe(503);
        expect(body).toEqual(skillReply());
        expect(body.template).not.toHaveProperty("quickReplies");
        expect(skill.handleKakaoSkill).not.toHaveBeenCalled();
        expect(factory.createKakaoLiveDependencies).not.toHaveBeenCalled();
        expect(mocks.transaction).not.toHaveBeenCalled();
    });

    it.each([undefined, "", "false", "TRUE", " true"])("rejects the closed gate %s before reading or accessing DB", async value => {
        vi.stubEnv("AI_SERVICE_KAKAO_SKILL_ENABLED", value);
        vi.stubEnv("AI_SERVICE_SYNTHETIC_ENABLED", "true");
        vi.stubEnv("AI_SERVICE_TEST_BOT_ENABLED", "true");
        const input = request();
        const read = vi.spyOn(input, "text");
        await expectDisabled(input);
        expect(read).not.toHaveBeenCalled();
        expect(input.bodyUsed).toBe(false);
        expect(mocks.diag).not.toHaveBeenCalled();
    });

    it.each([undefined, "", "development", "PREVIEW"])("rejects VERCEL_ENV=%s before reading or authenticating", async value => {
        vi.stubEnv("VERCEL_ENV", value);
        const input = request(undefined, null);
        await expectDisabled(input);
        expect(input.bodyUsed).toBe(false);
        expect(mocks.diag).not.toHaveBeenCalled();
    });

    it.each(["preview", "production"])("rejects test credentials before reading in %s", async environment => {
        vi.stubEnv("VERCEL_ENV", environment);
        const input = request(undefined, test);
        await expectDisabled(input);
        expect(input.bodyUsed).toBe(false);
    });

    it.each([null, "wrong-key"])("rejects invalid authentication %s before reading", async key => {
        const input = request(undefined, key);
        await expectDisabled(input);
        expect(input.bodyUsed).toBe(false);
        expect(mocks.diag).toHaveBeenCalledOnce();
        expect(mocks.diag.mock.calls[0][0].data.stageCode).toBe(key === null ? C.S3_SUPPLIED_ABSENT : C.S3_MISMATCH);
    });

    it("retains the fixed 503 when best-effort diagnostics fail", async () => {
        mocks.diag.mockRejectedValue(new Error("synthetic diagnostic failure"));
        const log = vi.spyOn(console, "error").mockImplementation(() => {});
        await expectDisabled(request(undefined, "wrong-key"));
        expect(log).toHaveBeenCalledOnce();
    });

    it("rejects an unreadable body before dependency assembly", async () => {
        const input = request();
        vi.spyOn(input, "text").mockRejectedValue(new Error("synthetic read failure"));
        await expectDisabled(input);
    });

    it("rejects more than 16KiB measured as UTF-8 bytes", async () => {
        const padded = realRequestPayload();
        padded.bot.name = "";
        const paddingBytes = 16385 - Buffer.byteLength(JSON.stringify(padded), "utf8");
        padded.bot.name = "한".repeat(Math.floor(paddingBytes / 3)) + "a".repeat(paddingBytes % 3);
        const body = JSON.stringify(padded);
        expect(Buffer.byteLength(body, "utf8")).toBe(16385);
        expect(body.length).toBeLessThan(16384);
        expect(JSON.parse(body)).toEqual(padded);
        // A missing size check must reach a successful handler, not another rejection.
        vi.mocked(skill.handleKakaoSkill).mockResolvedValueOnce(skillReply("합성 안내 응답"));
        await expectDisabled(request(body));
    });

    it.each(["preview", "production"])("rejects nonce-bearing input before handler or dependencies in %s", async environment => {
        vi.stubEnv("VERCEL_ENV", environment);
        const body = realRequestPayload();
        body.action.clientExtra = { nonce: "a1".repeat(32) };
        const logs = ["log", "info", "warn", "error"] as const;
        const spies = logs.map(method => vi.spyOn(console, method));
        const input = request(JSON.stringify(body));
        await expectDisabled(input);
        expect(input.bodyUsed).toBe(true);
        expect(f.operations).toHaveLength(0);
        expect(f.state.aiServiceRequest).toHaveLength(0);
        expect(mocks.diag).not.toHaveBeenCalled();
        expect(fetch).not.toHaveBeenCalled();
        for (const spy of spies) expect(spy).not.toHaveBeenCalled();
    });

    it("calls the handler when clientExtra is absent", async () => {
        const body = realRequestPayload();
        const raw = JSON.stringify({ ...body, action: { id: body.action.id, name: body.action.name } });
        const reply = skillReply("합성 일반 안내");
        vi.mocked(skill.handleKakaoSkill).mockResolvedValueOnce(reply);
        const response = await POST(request(raw));
        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({ ...reply, template: { ...reply.template, quickReplies: expectedQuickReplies } });
        expect(factory.createKakaoLiveDependencies).toHaveBeenCalledOnce();
        expect(skill.handleKakaoSkill).toHaveBeenCalledOnce();
        expect(vi.mocked(skill.handleKakaoSkill).mock.calls[0][1]).toBe(raw);
        expect(mocks.diag).not.toHaveBeenCalled();
    });

    it.each(["{", "null", "[]"])("rejects malformed or identity-less body %s before the handler", async body => {
        await expectDisabled(request(body));
    });

    it("rejects a missing configured bot id after reading and deriving identity", async () => {
        vi.stubEnv("AI_SERVICE_BOT_ID", "");
        const input = request();
        await expectDisabled(input);
        expect(input.bodyUsed).toBe(true);
    });

    it.each(["preview", "production"])("passes the untouched 16KiB body and prod auth to live deps in %s", async environment => {
        vi.stubEnv("VERCEL_ENV", environment);
        vi.useFakeTimers();
        vi.setSystemTime(now);
        const reply = skillReply("합성 안내 응답");
        vi.mocked(skill.handleKakaoSkill).mockResolvedValueOnce(reply);
        const body = payload + " ".repeat(16384 - Buffer.byteLength(payload, "utf8"));
        expect(Buffer.byteLength(body, "utf8")).toBe(16384);
        const input = request(body);
        const response = await POST(input);
        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({ ...reply, template: { ...reply.template, quickReplies: expectedQuickReplies } });
        expect(response.headers.get("cache-control")).toBe("no-store");
        expect(response.headers.get("x-content-type-options")).toBe("nosniff");
        expect(factory.createKakaoLiveDependencies).toHaveBeenCalledOnce();
        const deps = vi.mocked(factory.createKakaoLiveDependencies).mock.results[0].value;
        const target = environment === "preview" ? "PREVIEW" : "PRODUCTION";
        expect(deps.environment).toBe(target);
        expect(deps.botId).toBe("synthetic-bot");
        expect(deps).not.toHaveProperty("syntheticScope");
        expect(deps).not.toHaveProperty("testSecret");
        const expectedId = deriveStableRequestId({ botId: "synthetic-bot", userId: "synthetic-subject", blockId: "synthetic-block",
            utterance: realRequestPayload().userRequest.utterance, now });
        expect(skill.handleKakaoSkill).toHaveBeenCalledWith(input.headers, body, expectedId, deps, undefined, expect.any(Object));
        const auth = vi.mocked(skill.handleKakaoSkill).mock.calls[0][5];
        expect(verifiedSkillKind(auth, target)).toBe("prod");
        expect(mocks.diag).not.toHaveBeenCalled();
    });

    it("derives identity from plusfriendUserKey when user id is absent", async () => {
        vi.useFakeTimers();
        vi.setSystemTime(now);
        vi.mocked(skill.handleKakaoSkill).mockResolvedValueOnce(skillReply());
        const body = realRequestPayload();
        body.userRequest.user.id = "";
        delete (body.userRequest as { block?: unknown }).block;
        const response = await POST(request(JSON.stringify(body)));
        expect(response.status).toBe(200);
        const expectedId = deriveStableRequestId({ botId: "synthetic-bot", userId: "synthetic-plusfriend-key", blockId: "",
            utterance: body.userRequest.utterance, now });
        expect(vi.mocked(skill.handleKakaoSkill).mock.calls[0][2]).toBe(expectedId);
    });

    it("returns 200 HANDOFF for a paused Config without claiming a request", async () => {
        seedConfig(f);
        Object.assign(f.state.aiServiceConfig[0], { paused: true, fxCheckedAt: new Date() });
        const response = await POST(request());
        expect(response.status).toBe(200);
        expect(await response.json()).toEqual(skillHandoffCard(GENERAL_HANDOFF));
        expect(skill.handleKakaoSkill).toHaveBeenCalledOnce();
        expect(f.operations).toContain("aiServiceConfig.findUnique");
        expect(f.state.aiServiceRequest).toHaveLength(0);
        expect(mocks.diag).not.toHaveBeenCalled();
        expect(fetch).not.toHaveBeenCalled();
    });

    it("keeps handler DB failure as 200 HANDOFF instead of 503", async () => {
        mocks.transaction.mockRejectedValue(new Error("synthetic DB failure"));
        const response = await POST(request());
        expect(response.status).toBe(200);
        expect(await response.json()).toEqual(skillHandoffCard(GENERAL_HANDOFF));
        expect(skill.handleKakaoSkill).toHaveBeenCalledOnce();
        expect(mocks.diag).not.toHaveBeenCalled();
        expect(fetch).not.toHaveBeenCalled();
    });
});
