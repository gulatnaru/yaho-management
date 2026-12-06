import { readFileSync } from "node:fs";
const prep = readFileSync(new URL("../../fixtures/approved-guidance-v1/preparation-v1.txt", import.meta.url), "utf8");
import { afterEach, describe, expect, it, vi } from "vitest";
import { skillHandoffCard, skillReply, type Environment } from "@/server/ai-service/contracts";
import { decide } from "@/server/ai-service/guard-v2";
import { handleSkillOutcome, type Dependencies } from "@/server/ai-service/handler";
import { handleKakaoSkill as adapter, type SkillService } from "@/server/ai-service/skill";
import { createTools } from "@/server/ai-service/tools";
import { authenticateSkillContext } from "@/server/ai-service/transport";
import { fakeDb, now, seedConfig } from "./fake-db";
import { realRequestPayload, type RealRequestPayload } from "./real-request-fixture";


// Simulates the route authentication boundary before invoking the adapter.
async function handleKakaoSkill(headers: Headers, raw: string, id: string, deps: Dependencies, service?: SkillService) {
    let context;
    try { context = authenticateSkillContext(headers, { prod: deps.secret, test: deps.testSecret }, deps.environment); }
    catch { return skillHandoffCard(); }
    return adapter(headers, raw, id, deps, service, context);
}

const prodSecret = "synthetic-prod-secret-0123456789abcdef";
const testSecret = "synthetic-test-secret-0123456789abcdef";
const syntheticRouteSecret = "synthetic-synthetic-route-secret-0123456789abcdef";
const requestId = "synthetic-auth-request-001";
const guidance = prep;

function allowPayload() {
    const body = realRequestPayload();
    body.userRequest.utterance = "야호 준비물 알려 주세요";
    return body;
}

function setup(environment: Environment = "PREVIEW", testSecretValue: string | undefined = testSecret) {
    const f = fakeDb();
    seedConfig(f, environment);
    f.seed("aiServiceKnowledgeEntry", { environment, topic: "PREPARATION", approved: true, content: guidance });
    const tools = createTools(f.db, environment, () => now);
    const execute = vi.fn(tools.execute);
    const deps: Dependencies = {
        db: f.db, environment, secret: prodSecret, testSecret: testSecretValue, botId: "synthetic-bot", clock: () => now,
        keys: { encryption: { v1: Buffer.alloc(32, 1) }, hmac: { v1: Buffer.alloc(32, 2) }, activeEncryption: "v1", activeHmac: "v1" },
        tools: { execute },
    };
    const headersFor = (value: string | undefined) => new Headers(value === undefined ? {} : { "x-yaho-skill-key": value });
    const run = (body: unknown = allowPayload(), headers: Headers = headersFor(prodSecret), id = requestId) =>
        handleKakaoSkill(headers, JSON.stringify(body), id, deps);
    const runWithService = async (body: unknown, headers: Headers) => {
        const service = vi.fn(handleSkillOutcome);
        const reply = await handleKakaoSkill(headers, JSON.stringify(body), requestId, deps, service);
        return { reply, service };
    };
    return { f, deps, headersFor, run, runWithService };
}
function withSurface(surface: string | undefined) {
    const next = allowPayload();
    next.userRequest.params = (surface === undefined ? {} : { surface }) as RealRequestPayload["userRequest"]["params"];
    return next;
}
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

describe("Skill auth matrix (prod/test secrets, surface is never an auth signal)", () => {
    it("allows the request fixture utterances", () => {
        expect(decide(realRequestPayload().userRequest.utterance).verdict).toBe("ALLOW");
        expect(decide(allowPayload().userRequest.utterance).verdict).toBe("ALLOW");
    });
    it("A-1 allows the prod secret in PREVIEW", async () => {
        const { run, f } = setup();
        expect(await run()).toEqual(skillReply(guidance));
        expect(f.state.aiServiceRequest[0]).toMatchObject({ status: "SETTLED", usedKrw: 0 });
    });

    it("A-2 allows the test secret in PREVIEW", async () => {
        const { run } = setup();
        expect(await run(allowPayload(), new Headers({ "x-yaho-skill-key": testSecret }))).toEqual(skillReply(guidance));
    });

    it("A-3 rejects the test secret in PRODUCTION", async () => {
        const { runWithService, f } = setup("PRODUCTION");
        const { reply, service } = await runWithService(realRequestPayload(), new Headers({ "x-yaho-skill-key": testSecret }));
        expect(reply).toEqual(skillHandoffCard());
        expect(service).not.toHaveBeenCalled();
        expect(f.operations).toHaveLength(0);
    });

    it("A-4 allows the prod secret in PRODUCTION", async () => {
        const { run } = setup("PRODUCTION");
        expect(await run()).toEqual(skillReply(guidance));
    });

    it.each(["PREVIEW", "PRODUCTION"] as const)("A-5 rejects a wrong secret in %s", async environment => {
        const { runWithService, f } = setup(environment);
        const { reply, service } = await runWithService(realRequestPayload(), new Headers({ "x-yaho-skill-key": "synthetic-wrong-secret-0123456789abcdef" }));
        expect(reply).toEqual(skillHandoffCard());
        expect(service).not.toHaveBeenCalled();
        expect(f.operations).toHaveLength(0);
    });

    it.each(["PREVIEW", "PRODUCTION"] as const)("A-6 rejects a missing header in %s", async environment => {
        const { runWithService, f } = setup(environment);
        const { reply, service } = await runWithService(realRequestPayload(), new Headers());
        expect(reply).toEqual(skillHandoffCard());
        expect(service).not.toHaveBeenCalled();
        expect(f.operations).toHaveLength(0);
    });

    it("A-7 rejects a 257-char header", async () => {
        const { runWithService, f } = setup();
        const { reply, service } = await runWithService(realRequestPayload(), new Headers({ "x-yaho-skill-key": "x".repeat(257) }));
        expect(reply).toEqual(skillHandoffCard());
        expect(service).not.toHaveBeenCalled();
        expect(f.operations).toHaveLength(0);
    });

    it("A-8 rejects a test header when no test secret is configured", async () => {
        // Do not pass undefined through setup()'s third parameter: an explicit
        // undefined triggers its default (the test secret). Override instead.
        const { runWithService, f, deps } = setup();
        deps.testSecret = undefined;
        const { reply, service } = await runWithService(realRequestPayload(), new Headers({ "x-yaho-skill-key": testSecret }));
        expect(reply).toEqual(skillHandoffCard());
        expect(service).not.toHaveBeenCalled();
        expect(f.operations).toHaveLength(0);
    });

    it("A-10 allows BuilderBotTest surface with the prod secret (surface does not demote)", async () => {
        const { run } = setup();
        expect(await run(withSurface("BuilderBotTest"))).toEqual(skillReply(guidance));
    });

    it("A-11 allows Kakaotalk.plusfriend surface with the test secret (surface does not promote)", async () => {
        const { run } = setup();
        expect(await run(withSurface("Kakaotalk.plusfriend"), new Headers({ "x-yaho-skill-key": testSecret }))).toEqual(skillReply(guidance));
    });

    it("A-12 rejects BuilderBotTest surface with the test secret in PRODUCTION", async () => {
        const { runWithService, f } = setup("PRODUCTION");
        const { reply, service } = await runWithService(withSurface("BuilderBotTest"), new Headers({ "x-yaho-skill-key": testSecret }));
        expect(reply).toEqual(skillHandoffCard());
        expect(service).not.toHaveBeenCalled();
        expect(f.operations).toHaveLength(0);
    });

    it("A-13 rejects Kakaotalk.plusfriend surface with the test secret in PRODUCTION", async () => {
        const { runWithService, f } = setup("PRODUCTION");
        const { reply, service } = await runWithService(withSurface("Kakaotalk.plusfriend"), new Headers({ "x-yaho-skill-key": testSecret }));
        expect(reply).toEqual(skillHandoffCard());
        expect(service).not.toHaveBeenCalled();
        expect(f.operations).toHaveLength(0);
    });

    it("A-14 rejects BuilderBotTest surface with a wrong secret", async () => {
        const { runWithService, f } = setup();
        const { reply, service } = await runWithService(withSurface("BuilderBotTest"), new Headers({ "x-yaho-skill-key": "synthetic-wrong-secret-0123456789abcdef" }));
        expect(reply).toEqual(skillHandoffCard());
        expect(service).not.toHaveBeenCalled();
        expect(f.operations).toHaveLength(0);
    });

    it("A-15 allows a missing surface with the prod secret", async () => {
        const { run } = setup();
        expect(await run(withSurface(undefined))).toEqual(skillReply(guidance));
    });

    it("A-16 rejects the synthetic-route secret on the real route", async () => {
        const { runWithService, f } = setup();
        const { reply, service } = await runWithService(realRequestPayload(), new Headers({ "x-yaho-skill-key": syntheticRouteSecret }));
        expect(reply).toEqual(skillHandoffCard());
        expect(service).not.toHaveBeenCalled();
        expect(f.operations).toHaveLength(0);
    });

    it("A-17 rejects a weak prod secret even when the header matches it", async () => {
        const { deps, f } = setup();
        deps.secret = "x".repeat(31);
        const service = vi.fn(handleSkillOutcome);
        const reply = await handleKakaoSkill(new Headers({ "x-yaho-skill-key": "x".repeat(31) }), JSON.stringify(realRequestPayload()), requestId, deps, service);
        expect(reply).toEqual(skillHandoffCard());
        expect(service).not.toHaveBeenCalled();
        expect(f.operations).toHaveLength(0);
    });

    it("A-18 rejects a weak test secret even when the header matches it", async () => {
        const { deps, f } = setup("PREVIEW", "x".repeat(31));
        const service = vi.fn(handleSkillOutcome);
        const reply = await handleKakaoSkill(new Headers({ "x-yaho-skill-key": "x".repeat(31) }), JSON.stringify(realRequestPayload()), requestId, deps, service);
        expect(reply).toEqual(skillHandoffCard());
        expect(service).not.toHaveBeenCalled();
        expect(f.operations).toHaveLength(0);
    });
});
