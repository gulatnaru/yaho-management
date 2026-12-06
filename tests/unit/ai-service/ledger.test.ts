import { afterEach, describe, it, expect, vi } from "vitest";
import { createHash, randomBytes } from "node:crypto";
import * as registry from "@/server/ai-service/nonce-registry";
import * as nonceModule from "@/server/ai-service/nonce";
import { createTestBotDependencies } from "@/server/ai-service/test-bot-factory";
import { validateTestBotScope } from "@/server/ai-service/test-bot-scope";
import { authenticateSkillContext } from "@/server/ai-service/transport";
import { claim, markDispatched, settle, reconcileMonth } from "@/server/ai-service/ledger";
import { purgeExpired } from "@/server/ai-service/retention";
import { fakeDb, seedConfig, now } from "./fake-db";
import { claimAuth } from "./auth-fixture";
const hash = (c: string) => "v1:" + c.repeat(64);
function input(id = "a", date = now) { return { authContext: claimAuth(), environment: "PREVIEW" as const, hmacPins: [{ version: "v1", fingerprint: "1".repeat(64) }], now: date, requestHashes: [hash(id)], payloadHashes: [hash("b")], subjectHashes: [hash("c")] }; }
const actor = { userId: "synthetic-admin", role: "ADMIN", active: true };
function testBotFixture() {
    const key = () => randomBytes(32).toString("base64");
    const current = new Date();
    const env = { VERCEL_ENV: "preview", AI_SERVICE_TEST_BOT_ENABLED: "true", AI_SERVICE_TEST_BOT_RUN_ID: "test-run-001", AI_SERVICE_TEST_BOT_STARTS_AT: new Date(+current - 60000).toISOString(), AI_SERVICE_TEST_BOT_EXPIRES_AT: new Date(+current + 60000).toISOString(), AI_SERVICE_TEST_BOT_ID: "bot", AI_SERVICE_TEST_BOT_BLOCK_ID: "block", AI_SERVICE_TEST_BOT_ACCOUNT_HASHES: createHash("sha256").update("account").digest("hex"), AI_SERVICE_SKILL_SECRET: key(), AI_SERVICE_SKILL_TEST_BOT_SECRET: key(), AI_SERVICE_ENCRYPTION_KEYS: JSON.stringify({ v1: key() }), AI_SERVICE_HMAC_KEYS: JSON.stringify({ v1: key() }), AI_SERVICE_ENCRYPTION_ACTIVE: "v1", AI_SERVICE_HMAC_ACTIVE: "v1" };
    for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
    vi.spyOn(registry, "approvedProgramList").mockReturnValue({ expectedBlock: "block", expectedMessage: "message" });
    vi.spyOn(nonceModule, "consumeIssuedNonce").mockResolvedValue(undefined);
    const body = { bot: { id: "bot" }, userRequest: { user: { id: "account" }, block: { id: "block" }, utterance: "message" }, action: { id: "action", name: "action", clientExtra: { nonce: "a".repeat(64) } } };
    const pair = validateTestBotScope(JSON.stringify(body), env);
    const auth = authenticateSkillContext(new Headers({ "x-yaho-skill-key": env.AI_SERVICE_SKILL_TEST_BOT_SECRET }), { prod: env.AI_SERVICE_SKILL_SECRET, test: env.AI_SERVICE_SKILL_TEST_BOT_SECRET }, "PREVIEW");
    const f = fakeDb(); seedConfig(f); f.setServerNow(current);
    Object.assign(f.state.aiServiceConfig[0], { paused: true, hmacVersions: ["v1"], fxCheckedAt: current });
    f.seed("aiServiceKeyPin", { environment: "PREVIEW", version: "v1", fingerprint: "1".repeat(64) });
    const deps = createTestBotDependencies({ env: { ...env, NODE_ENV: "test" }, db: Object.assign(f.db, { aiServiceSkillDiag: {} as never }), environment: "PREVIEW", botId: "bot", auth, correlationId: "correlation-1", ...pair });
    return { f, current, claimInput: { ...input("a", current), authContext: auth, nonce: pair.nonce, testBotScope: pair.scope, testBotAuthorization: deps.testBotAuthorization } };
}
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });
describe("authorized test bot claims", () => {
    it("claims with matching pins without changing config or inserting pins", async () => {
        const { f, claimInput } = testBotFixture();
        const before = structuredClone(f.state.aiServiceConfig);
        expect((await claim(f.db, claimInput)).kind).toBe("CLAIMED");
        expect(f.state.aiServiceConfig).toEqual(before);
        expect(f.operations).not.toContain("aiServiceConfig.update");
        expect(f.operations).not.toContain("aiServiceKeyPin.create");
    });
    it.each(["config mismatch", "stored missing", "stored extra", "fingerprint", "empty", "duplicate", "missing config"])("rejects %s", async variant => {
        const { f, claimInput } = testBotFixture();
        if (variant === "config mismatch") f.state.aiServiceConfig[0].hmacVersions = ["v2"];
        if (variant === "stored missing") f.state.aiServiceKeyPin.length = 0;
        if (variant === "stored extra") f.seed("aiServiceKeyPin", { environment: "PREVIEW", version: "v2", fingerprint: "2".repeat(64) });
        if (variant === "fingerprint") f.state.aiServiceKeyPin[0].fingerprint = "2".repeat(64);
        if (variant === "empty") claimInput.hmacPins = [];
        if (variant === "duplicate") claimInput.hmacPins.push({ ...claimInput.hmacPins[0] });
        if (variant === "missing config") f.state.aiServiceConfig.length = 0;
        await expect(claim(f.db, claimInput)).rejects.toThrow();
        expect(f.state.aiServiceRequest).toHaveLength(0);
        expect(f.operations).not.toContain("aiServiceKeyPin.create");
    });
    it("rejects forged authorization and database clocks outside the window", async () => {
        const { f, claimInput, current } = testBotFixture();
        await expect(claim(f.db, { ...claimInput, testBotAuthorization: {} as typeof claimInput.testBotAuthorization })).rejects.toThrow();
        f.setServerNow(new Date(+current + 120000));
        await expect(claim(f.db, claimInput)).rejects.toThrow();
        expect(f.state.aiServiceRequest).toHaveLength(0);
    });
    it("rolls back when the config lock fails", async () => {
        const { f, claimInput } = testBotFixture();
        const original = f.db.$transaction.bind(f.db);
        const db = { $transaction: (async (fn: (tx: unknown) => Promise<unknown>, ...args: unknown[]) => original(async tx => {
            const proxy = new Proxy(tx, { get(target, prop, receiver) {
                if (prop === "$queryRaw") return async (strings: TemplateStringsArray) => {
                    if (strings.join("").includes("AiServiceConfig")) throw new Error("lock contention");
                    return [{ now: new Date() }];
                };
                return Reflect.get(target, prop, receiver);
            } });
            return fn(proxy);
        }, ...args as [])) as typeof f.db.$transaction };
        await expect(claim(db, claimInput)).rejects.toThrow();
        expect(f.state.aiServiceRequest).toHaveLength(0);
    });
    it("rolls back when the window expires immediately before creation", async () => {
        const { f, claimInput, current } = testBotFixture();
        const original = f.db.$transaction.bind(f.db);
        let clocks = 0;
        const db = { $transaction: (async (fn: (tx: unknown) => Promise<unknown>, ...args: unknown[]) => original(async tx => {
            const proxy = new Proxy(tx, { get(target, prop, receiver) {
                if (prop === "$queryRaw") return async (strings: TemplateStringsArray) => strings.join("").includes("AiServiceConfig")
                    ? [{ environment: "PREVIEW" }] : [{ now: new Date(+current + (++clocks >= 3 ? 120000 : 0)) }];
                return Reflect.get(target, prop, receiver);
            } });
            return fn(proxy);
        }, ...args as [])) as typeof f.db.$transaction };
        await expect(claim(db, claimInput)).rejects.toThrow();
        expect(clocks).toBe(3);
        expect(f.state.aiServiceRequest).toHaveLength(0);
        expect(f.state.aiServiceBudgetMonth).toHaveLength(0);
        expect(f.state.aiServiceQuotaBucket).toHaveLength(0);
    });
});
async function setup() {
    const f = fakeDb();
    seedConfig(f);
    const c = await claim(f.db, input());
    if (c.kind !== "CLAIMED")
        throw Error();
    return { f, c };
}
describe("Prisma repository contracts (serialized doubles, NOT PostgreSQL proof)", () => {
    it("same concurrent request atomicallyclaims once", async () => {
        const f = fakeDb();
        seedConfig(f);
        const rows = await Promise.all([claim(f.db, input()), claim(f.db, input())]);
        expect(rows.map(r => r.kind).sort()).toEqual(["CLAIMED", "DUPLICATE"]);
        expect(f.state.aiServiceRequest).toHaveLength(1);
        expect(f.state.aiServiceBudgetMonth[0].reservedKrw).toBe(2);
        expect(f.operations).toContain("lock");
    });
    it("same IDdifferentbody rejected", async () => { const { f } = await setup(); await expect(claim(f.db, { ...input(), payloadHashes: [hash("d")] })).rejects.toThrow(); });
    it("last environmentcapacity claimed once under concurrent admission", async () => {
        const f = fakeDb();
        seedConfig(f);
        f.seed("aiServiceBudgetMonth", { id: "b", environment: "PREVIEW", month: "2026-10", capKrw: 1000, usedKrw: 998, reservedKrw: 0, correctionKrw: 0, unknownCount: 0, version: 1 });
        const rows = await Promise.allSettled([claim(f.db, input("a")), claim(f.db, input("d"))]);
        expect(rows.filter(r => r.status === "fulfilled")).toHaveLength(1);
    });
    it("productionuses7000 independently of Preview1000", async () => {
        const f = fakeDb();
        seedConfig(f, "PRODUCTION");
        const c = await claim(f.db, { ...input(), environment: "PRODUCTION", authContext: claimAuth("PRODUCTION") });
        expect(c.kind).toBe("CLAIMED");
        expect(f.state.aiServiceBudgetMonth[0].capKrw).toBe(7000);
    });
    it("rolls back reservations andquota onrequestcreatefailure", async () => {
        const f = fakeDb();
        seedConfig(f);
        f.failNext("aiServiceRequest.create");
        await expect(claim(f.db, input())).rejects.toThrow();
        expect(f.state.aiServiceBudgetMonth).toHaveLength(0);
        expect(f.state.aiServiceQuotaBucket).toHaveLength(0);
    });
    it("settlement duplicate increments spend andmetriconce", async () => {
        const { f, c } = await setup();
        await markDispatched(f.db, "PREVIEW", c.row.id, 1, now);
        const result = { kind: "KNOWN" as const, inputTokens: 100, outputTokens: 20, category: "GUIDANCE", modelCalled: true };
        const rows = await Promise.all([settle(f.db, "PREVIEW", c.row.id, 1, result, now), settle(f.db, "PREVIEW", c.row.id, 1, result, now)]);
        expect(rows.sort()).toEqual([false, true]);
        expect(f.state.aiServiceBudgetMonth[0]).toMatchObject({ usedKrw: 1, reservedKrw: 0 });
        expect(f.state.aiServiceDailyMetric[0].count).toBe(1);
    });
    it("deterministic 0-token settle records no model call", async () => {
        const { f, c } = await setup();
        await markDispatched(f.db, "PREVIEW", c.row.id, 1, now);
        await settle(f.db, "PREVIEW", c.row.id, 1, { kind: "KNOWN", inputTokens: 0, outputTokens: 0, category: "GUIDANCE", modelCalled: false }, now);
        expect(f.state.aiServiceBudgetMonth[0]).toMatchObject({ usedKrw: 0, reservedKrw: 0, unknownCount: 0 });
        expect(f.state.aiServiceDailyMetric[0]).toMatchObject({ count: 1, modelCalls: 0, usedKrw: 0 });
    });
    it("truthfullyhighercostsettlesabove cap andblocks nextclaim", async () => {
        const { f, c } = await setup();
        await markDispatched(f.db, "PREVIEW", c.row.id, 1, now);
        await settle(f.db, "PREVIEW", c.row.id, 1, { kind: "KNOWN", inputTokens: 10000000, outputTokens: 10000000, category: "HUMAN_HANDOFF", modelCalled: true }, now);
        expect(Number(f.state.aiServiceBudgetMonth[0].usedKrw)).toBeGreaterThan(1000);
        await expect(claim(f.db, input("d"))).rejects.toThrow();
    });
    it("knownundispatchedfailure releasescost but keepsquota", async () => {
        const { f, c } = await setup();
        await settle(f.db, "PREVIEW", c.row.id, 1, { kind: "UNDISPATCHED" }, now);
        expect(f.state.aiServiceBudgetMonth[0].reservedKrw).toBe(0);
        expect(f.state.aiServiceQuotaBucket[0].accepted).toBe(1);
    });
    it("dispatchedfailure cannot masquerade asunused", async () => {
        const { f, c } = await setup();
        await markDispatched(f.db, "PREVIEW", c.row.id, 1, now);
        await expect(settle(f.db, "PREVIEW", c.row.id, 1, { kind: "UNDISPATCHED" }, now)).rejects.toThrow();
        expect(f.state.aiServiceBudgetMonth[0].reservedKrw).toBe(2);
    });
    it("unknown keepshold andblocks everyprovider/month", async () => {
        const { f, c } = await setup();
        await markDispatched(f.db, "PREVIEW", c.row.id, 1, now);
        await settle(f.db, "PREVIEW", c.row.id, 1, { kind: "UNKNOWN" }, now);
        expect(f.state.aiServiceBudgetMonth[0]).toMatchObject({ reservedKrw: 2, unknownCount: 1 });
        f.state.aiServiceConfig[0].provider = "OPENAI";
        f.state.aiServiceConfig[0].fxCheckedAt = new Date("2026-11-01T00:00:00Z");
        await expect(claim(f.db, input("d", new Date("2026-11-01T00:00:00Z")))).rejects.toThrow();
    });
    it("90daypurge never clears olderfinancialhold", async () => {
        const { f, c } = await setup();
        await markDispatched(f.db, "PREVIEW", c.row.id, 1, now);
        await settle(f.db, "PREVIEW", c.row.id, 1, { kind: "UNKNOWN" }, now);
        const later = new Date(+now + 91 * 86400000);
        await purgeExpired(f.db, "PREVIEW", later);
        expect(f.state.aiServiceRequest).toHaveLength(0);
        expect(f.state.aiServiceBudgetMonth[0].unknownCount).toBe(1);
        f.state.aiServiceConfig[0].fxCheckedAt = later;
        await expect(claim(f.db, input("d", later))).rejects.toThrow();
    });
    it("staleundispatched recovers before newclaim", async () => {
        const { f } = await setup();
        const later = new Date(+now + 4000);
        f.setServerNow(later);
        await claim(f.db, input("d", later));
        expect(f.state.aiServiceRequest[0].status).toBe("FAILED");
        expect(f.state.aiServiceBudgetMonth[0].reservedKrw).toBe(2);
    });
    it("rolls back stale recovery when admission is rejected", async () => {
        const { f, c } = await setup();
        await markDispatched(f.db, "PREVIEW", c.row.id, 1, now);
        f.setServerNow(new Date(+now + 4000));
        await expect(claim(f.db, input("d", new Date(+now + 4000)))).rejects.toThrow();
        // Admission rejection rolls back recovery with the transaction.
        expect(f.state.aiServiceRequest[0].status).toBe("PROCESSING");
        expect(f.state.aiServiceBudgetMonth[0].unknownCount).toBe(0);
    });
    it("invoicepositivecorrection and version preventreopening spentbudget", async () => {
        const { f, c } = await setup();
        await settle(f.db, "PREVIEW", c.row.id, 1, { kind: "UNDISPATCHED" }, now);
        await reconcileMonth(f.db, "PREVIEW", actor, { month: "2026-10", expectedVersion: Number(f.state.aiServiceBudgetMonth[0].version), billedKrw: 1000, heldActualKrw: 0, resolveAllHeld: false, coveredThroughGeneration: Number(f.state.aiServiceBudgetMonth[0]?.dispatchGeneration ?? 0), coverageConfirmed: true, reference: "invoice-synthetic123" }, now);
        await expect(claim(f.db, input("d"))).rejects.toThrow();
        await expect(reconcileMonth(f.db, "PREVIEW", actor, { month: "2026-10", expectedVersion: 1, billedKrw: 0, heldActualKrw: 0, resolveAllHeld: true, coveredThroughGeneration: Number(f.state.aiServiceBudgetMonth[0]?.dispatchGeneration ?? 0), coverageConfirmed: true, reference: "invoice-synthetic123" }, now)).rejects.toThrow();
    });
    it("confirmedinvoice can resolve expiredunknownaggregate withoutrequestraw", async () => {
        const { f, c } = await setup();
        await markDispatched(f.db, "PREVIEW", c.row.id, 1, now);
        await settle(f.db, "PREVIEW", c.row.id, 1, { kind: "UNKNOWN" }, now);
        await reconcileMonth(f.db, "PREVIEW", actor, { month: "2026-10", expectedVersion: Number(f.state.aiServiceBudgetMonth[0].version),
            billedKrw: 2, heldActualKrw: 2, resolveAllHeld: true, coveredThroughGeneration: Number(f.state.aiServiceBudgetMonth[0]?.dispatchGeneration ?? 0), coverageConfirmed: true, reference: "invoice-synthetic123" }, now);
        expect(f.state.aiServiceBudgetMonth[0]).toMatchObject({ usedKrw: 2, reservedKrw: 0, unknownCount: 0, billedKrw: 2 });
    });
    it.each(["MANAGER", "TEACHER", "ANONYMOUS"])("refuses%s reconciliationbeforeDB", async (role) => {
        const f = fakeDb();
        await expect(reconcileMonth(f.db, "PREVIEW", { ...actor, role }, { month: "2026-10", expectedVersion: 1, billedKrw: 0, heldActualKrw: 0, resolveAllHeld: true, coveredThroughGeneration: Number(f.state.aiServiceBudgetMonth[0]?.dispatchGeneration ?? 0), coverageConfirmed: true, reference: "invoice-synthetic123" }, now)).rejects.toThrow();
        expect(f.operations).toHaveLength(0);
    });
    it("HMAC rotationaliases dedup againstoldkey", async () => {
        const { f } = await setup();
        const c = await claim(f.db, { ...input(), requestHashes: [hash("d"), hash("a")], payloadHashes: [hash("e"), hash("b")], subjectHashes: [hash("f"), hash("c")] });
        expect(c.kind).toBe("DUPLICATE");
    });
    it("subjectquota cannot refund viafailure", async () => {
        const f = fakeDb();
        seedConfig(f);
        for (let i = 0; i < 10; i++) {
            const c = await claim(f.db, input(i.toString(16)));
            if (c.kind === "CLAIMED")
                await settle(f.db, "PREVIEW", c.row.id, 1, { kind: "UNDISPATCHED" }, now);
        }
        await expect(claim(f.db, input("e"))).rejects.toThrow();
    });
});
describe("key continuity and invoice evidence", () => {
    it("dropping a pinned HMAC version cannot reopen request/quota identity", async () => {
        const f = fakeDb();
        seedConfig(f);
        const first = await claim(f.db, input());
        if (first.kind !== "CLAIMED")
            throw Error();
        await settle(f.db, "PREVIEW", first.row.id, 1, { kind: "UNDISPATCHED" }, now);
        await expect(claim(f.db, { ...input("d"), requestHashes: ["v2:" + "d".repeat(64)], payloadHashes: ["v2:" + "b".repeat(64)], subjectHashes: ["v2:" + "c".repeat(64)] })).rejects.toThrow();
    });
    it("contradictory invoice amount cannot clear unknown obligations", async () => {
        const { f, c } = await setup();
        await markDispatched(f.db, "PREVIEW", c.row.id, 1, now);
        await settle(f.db, "PREVIEW", c.row.id, 1, { kind: "UNKNOWN" }, now);
        await expect(reconcileMonth(f.db, "PREVIEW", actor, { month: "2026-10", expectedVersion: Number(f.state.aiServiceBudgetMonth[0].version),
            billedKrw: 0, heldActualKrw: 2, resolveAllHeld: true, coveredThroughGeneration: Number(f.state.aiServiceBudgetMonth[0]?.dispatchGeneration ?? 0), coverageConfirmed: true, reference: "invoice-synthetic123" }, now)).rejects.toThrow();
        expect(f.state.aiServiceBudgetMonth[0].unknownCount).toBe(1);
    });
});
