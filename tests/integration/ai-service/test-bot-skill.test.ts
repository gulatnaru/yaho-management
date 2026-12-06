import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { prisma } from "@/lib/db/prisma";
import { POST } from "@/app/api/ai-service/v1/test-bot/skill/route";
import { POST as syntheticPost } from "@/app/api/ai-service/v1/skill/route";
import { skillHandoffCard, skillReply } from "@/server/ai-service/contracts";
import { GENERAL_HANDOFF } from "@/server/ai-service/guard-v2";
import { hashes, hmacPins } from "@/server/ai-service/crypto";
import { issueNonce, readNonce } from "@/server/ai-service/nonce";
import { hashNonce } from "@/server/ai-service/nonce-binding";
import * as nonceRegistry from "@/server/ai-service/nonce-registry";
import * as nonceClock from "@/server/ai-service/nonce-clock";
import * as ledger from "@/server/ai-service/ledger";
import * as diag from "@/server/ai-service/skill-diag";
import { realRequestPayload } from "@/tests/unit/ai-service/real-request-fixture";
import { assertSafeE2eDatabaseUrls } from "../../e2e/support/db-safety";

const urls = assertSafeE2eDatabaseUrls({ DATABASE_URL: process.env.DATABASE_URL, DIRECT_URL: process.env.DIRECT_URL }, { additionalPorts: ["55435"] });
if (Object.values(urls).some(url => url.port !== "55435")) throw new Error("TEST_BOT_REQUIRES_55435");
const prod = "synthetic-integration-prod-secret-0123456789abcdef";
const synthetic = "synthetic-integration-synthetic-secret-0123456789abcdef";
const test = "synthetic-integration-test-bot-secret-0123456789abcdef";
const keys = { encryption: { v1: Buffer.alloc(32, 1) }, hmac: { v1: Buffer.alloc(32, 2) }, activeEncryption: "v1", activeHmac: "v1" };
const message = "야호 준비물을 알려 주세요";
const guidance = readFileSync(new URL("../../fixtures/approved-guidance-v1/preparation-v1.txt", import.meta.url), "utf8");
type Body = { bot: { id: string }; userRequest: { user: { id: string; properties?: Record<string, string> }; block: { id: string }; utterance: string; callbackUrl?: string }; action: { id: string; name: string; clientExtra?: Record<string, unknown>; params?: Record<string, unknown> } };
const request = (body: unknown, secret = test) => new Request("https://localhost/test", { method: "POST", headers: { "content-type": "application/json", "x-yaho-skill-key": secret }, body: JSON.stringify(body) });

let blockCounter = 0;
async function fixture<T>(runTest: (f: { body: Body; issue: (at?: Date) => Promise<string>; rows: () => ReturnType<typeof prisma.aiServiceRequest.findMany>; nonceCount: (presented: unknown) => Promise<number>; block: string }) => Promise<T>): Promise<T> {
    const run = `test-${randomUUID()}`, account = `account-${randomUUID()}`, block = `block-test-${++blockCounter}`;
    const subject = hashes(keys, "subject", "PREVIEW", `synthetic-${run}`);
    const rows = () => prisma.aiServiceRequest.findMany({ where: { environment: "PREVIEW", subjectHashes: { hasSome: subject } } });
    const owned: string[] = [], correlations: string[] = [];
    const prior = await prisma.aiServiceConfig.findUnique({ where: { environment: "PREVIEW" } });
    const priorQuota = await prisma.aiServiceQuotaBucket.findMany({ where: { environment: "PREVIEW" } });
    const now = new Date();
    const globalWindow = now.toISOString().slice(0, 16), subjectWindow = now.toISOString().slice(0, 13);
    const expected = hmacPins(keys, "PREVIEW");
    const [requests, nonces, budgets, quotas, pins] = await Promise.all([
        prisma.aiServiceRequest.count({ where: { environment: "PREVIEW", subjectHashes: { hasSome: subject } } }),
        prisma.aiServiceNonce.count({ where: { environment: "PREVIEW", nonceHash: { in: owned } } }),
        prisma.aiServiceBudgetMonth.count({ where: { environment: "PREVIEW", OR: [{ unknownCount: { gt: 0 } }, { reservedKrw: { gt: 0 } }] } }),
        prisma.aiServiceQuotaBucket.count({ where: { environment: "PREVIEW", OR: [
            { kind: "GLOBAL_MINUTE", window: globalWindow, aliases: { hasSome: ["GLOBAL"] }, accepted: { gte: 60 } },
            { kind: "SUBJECT_HOUR", window: subjectWindow, aliases: { hasSome: subject }, accepted: { gte: 10 } },
        ] } }),
        prisma.aiServiceKeyPin.findMany({ where: { environment: "PREVIEW" } }),
    ]);
    if (requests || nonces || budgets || quotas || pins.some(pin => !expected.some(p => p.version === pin.version && p.fingerprint === pin.fingerprint)))
        throw new Error("TEST_BOT_CONFLICTING_ISOLATED_STATE");
    const emit = diag.emitSkillDiag;
    const diagSpy = vi.spyOn(diag, "emitSkillDiag").mockImplementation(async input => { correlations.push(input.correlationId); await emit(input); });
    const strict = diag.writeSkillDiagStrict;
    const strictSpy = vi.spyOn(diag, "writeSkillDiagStrict").mockImplementation(async input => { correlations.push(input.correlationId); await strict(input); });
    try {
        vi.stubEnv("VERCEL_ENV", "preview"); vi.stubEnv("AI_SERVICE_TEST_BOT_ENABLED", "true");
        vi.stubEnv("AI_SERVICE_TEST_BOT_STARTS_AT", new Date(Date.now() - 60000).toISOString()); vi.stubEnv("AI_SERVICE_TEST_BOT_RUN_ID", run); vi.stubEnv("AI_SERVICE_TEST_BOT_EXPIRES_AT", new Date(Date.now() + 3600000).toISOString());
        vi.stubEnv("AI_SERVICE_TEST_BOT_ID", "synthetic-bot"); vi.stubEnv("AI_SERVICE_TEST_BOT_ACCOUNT_HASHES", createHash("sha256").update(account).digest("hex"));
        vi.stubEnv("AI_SERVICE_TEST_BOT_BLOCK_ID", block); vi.stubEnv("AI_SERVICE_SKILL_SECRET", prod);
        vi.stubEnv("AI_SERVICE_SKILL_TEST_SECRET", synthetic); vi.stubEnv("AI_SERVICE_SKILL_TEST_BOT_SECRET", test);
        vi.stubEnv("AI_SERVICE_ENCRYPTION_KEYS", JSON.stringify({ v1: keys.encryption.v1.toString("base64") }));
        vi.stubEnv("AI_SERVICE_HMAC_KEYS", JSON.stringify({ v1: keys.hmac.v1.toString("base64") }));
        vi.stubEnv("AI_SERVICE_ENCRYPTION_ACTIVE", "v1"); vi.stubEnv("AI_SERVICE_HMAC_ACTIVE", "v1");
        vi.spyOn(nonceRegistry, "approvedProgramList").mockReturnValue({ expectedBlock: block, expectedMessage: message });
        const missingPins = expected.filter(pin => !pins.some(existing => existing.version === pin.version));
        await prisma.aiServiceKeyPin.createMany({ data: missingPins.map(pin => ({ environment: "PREVIEW", ...pin })) });
        const data = { hmacVersions: expected.map(pin => pin.version), paused: false, schedulerEnabled: false, provider: "TEST_DOUBLE", model: "gpt-6-luna", priceVersion: "price-v1", inputNanoUsdPerToken: 100, outputNanoUsdPerToken: 500, fxMilliKrwPerUsd: 1400000, fxCheckedAt: new Date(), fxSource: "synthetic-bank", updatedById: "test-bot-integration" };
        await prisma.aiServiceConfig.upsert({ where: { environment: "PREVIEW" }, update: data, create: { environment: "PREVIEW", ...data } });
        const body: Body = { bot: { id: "synthetic-bot" }, userRequest: { user: { id: account }, block: { id: block }, utterance: message }, action: { id: "action", name: "action", clientExtra: { nonce: "a".repeat(64) } } };
        const issue = async (at?: Date) => {
            const clock = at ? vi.spyOn(nonceClock, "issuanceClock").mockReturnValue(at) : undefined;
            try { const n = await issueNonce(prisma, "PREVIEW", "PROGRAM_LIST"); owned.push(hashNonce(n)); return n; }
            finally { clock?.mockRestore(); }
        };
        const nonceCount = (presented: unknown) => prisma.aiServiceNonce.count({ where: { environment: "PREVIEW", nonceHash: { in: [...owned, ...(typeof presented === "string" && /^[a-f0-9]{64}$/.test(presented) ? [hashNonce(presented)] : [])] } } });
        return await runTest({ body, issue, rows, nonceCount, block });
    } finally {
        await prisma.aiServiceRequest.deleteMany({ where: { environment: "PREVIEW", subjectHashes: { hasSome: subject } } });
        await prisma.aiServiceNonce.deleteMany({ where: { environment: "PREVIEW", nonceHash: { in: owned } } });
        await prisma.aiServiceKeyPin.deleteMany({ where: { environment: "PREVIEW", version: { notIn: pins.map(pin => pin.version) } } });
        await prisma.aiServiceSkillDiag.deleteMany({ where: { correlationId: { in: correlations } } });
        await prisma.$transaction(async tx => {
            await tx.aiServiceQuotaBucket.deleteMany({ where: { environment: "PREVIEW", id: { notIn: priorQuota.map(row => row.id) } } });
            for (const row of priorQuota) {
                const { id, window, kind, aliases, accepted, expiresAt } = row;
                const updated = await tx.aiServiceQuotaBucket.updateMany({ where: { id, environment: "PREVIEW" }, data: { window, kind, aliases, accepted, expiresAt } });
                if (!updated.count) await tx.aiServiceQuotaBucket.create({ data: row });
            }
        });
        if (prior) await prisma.aiServiceConfig.update({ where: { environment: "PREVIEW" }, data: prior });
        else await prisma.aiServiceConfig.deleteMany({ where: { environment: "PREVIEW" } });
        diagSpy.mockRestore(); strictSpy.mockRestore(); vi.restoreAllMocks(); vi.unstubAllEnvs();
    }
}
afterAll(async () => { await prisma.$disconnect(); });
describe.sequential("test bot route on isolated PostgreSQL", () => {
    const seededIds = [randomUUID(), randomUUID()];
    let seededQuota: Awaited<ReturnType<typeof prisma.aiServiceQuotaBucket.findMany>> = [];
    beforeAll(async () => {
        const expiresAt = new Date(Date.now() + 86400000);
        await prisma.aiServiceQuotaBucket.createMany({ data: [
            { id: seededIds[0], environment: "PREVIEW", window: "2000-01-01T00:00", kind: "GLOBAL_MINUTE", aliases: ["GLOBAL"], accepted: 3, expiresAt },
            { id: seededIds[1], environment: "PREVIEW", window: "2000-01-01T00", kind: "SUBJECT_HOUR", aliases: [`seed-${randomUUID()}`], accepted: 2, expiresAt },
        ] });
        seededQuota = await prisma.aiServiceQuotaBucket.findMany({ where: { id: { in: seededIds } }, orderBy: { id: "asc" } });
    });
    afterAll(async () => { await prisma.aiServiceQuotaBucket.deleteMany({ where: { environment: "PREVIEW", id: { in: seededIds } } }); });
    it("rolls back a timed-out diagnostic transition on a locked row and permits a later transition", async () => {
        const correlationId = `test-diag-${randomUUID()}`;
        await prisma.aiServiceSkillDiag.create({ data: { correlationId, environment: "PREVIEW", stageCode: diag.SkillDiagCode.S9_SCOPE_PASSED } });
        let release!: () => void;
        let locked!: () => void;
        const acquired = new Promise<void>(resolve => { locked = resolve; });
        const hold = new Promise<void>(resolve => { release = resolve; });
        const lock = prisma.$transaction(async tx => {
            await tx.$queryRaw`SELECT "correlationId" FROM "AiServiceSkillDiag" WHERE "correlationId" = ${correlationId} FOR UPDATE`;
            locked();
            await hold;
        }, { timeout: 20000 });
        try {
            try {
                await Promise.race([acquired, lock]);
                await expect(diag.transitionSkillDiagStrict(correlationId, diag.SkillDiagCode.S9_CLAIM_SETTLED)).rejects.toThrow();
                expect(await prisma.aiServiceSkillDiag.findUniqueOrThrow({ where: { correlationId } })).toMatchObject({ stageCode: diag.SkillDiagCode.S9_SCOPE_PASSED });
            } finally {
                release();
                await lock;
            }
            await diag.transitionSkillDiagStrict(correlationId, diag.SkillDiagCode.S9_CLAIM_SETTLED);
            expect(await prisma.aiServiceSkillDiag.findUniqueOrThrow({ where: { correlationId } })).toMatchObject({ stageCode: diag.SkillDiagCode.S9_CLAIM_SETTLED });
        } finally {
            await prisma.aiServiceSkillDiag.deleteMany({ where: { correlationId } });
        }
    }, 25000);
    it("correlates CLAIMED, CONSUMED and the same persisted request with the fixed guidance", async () => fixture(async ({ body, issue, rows }) => {
        const nonce = await issue(); body.action.clientExtra = { nonce };
        const claim = vi.spyOn(ledger, "claim");
        const response = await POST(request(body));
        expect(response.status).toBe(200); expect(await response.json()).toEqual(skillReply(guidance));
        expect(claim).toHaveBeenCalledOnce();
        const result = await claim.mock.results[0].value;
        expect(result.kind).toBe("CLAIMED");
        const created = await rows(); expect(created).toHaveLength(1);
        if (result.kind !== "CLAIMED") throw new Error("claim not created");
        expect(created[0].id).toBe(result.row.id); expect(created[0]).toMatchObject({ authKind: "test", status: "SETTLED" });
        expect(await readNonce(prisma, "PREVIEW", nonce)).toMatchObject({ state: "CONSUMED" });
        expect(claim.mock.calls[0][1].nonce?.nonce).toBe(nonce);
    }));
    it.each(["gate", "window", "bot", "account", "block", "utterance", "callback", "missing", "format", "ambiguous", "binding"] as const)("rejects %s at the route boundary with no business rows", async failure => fixture(async ({ body, rows, nonceCount }) => {
        if (failure === "gate") vi.stubEnv("AI_SERVICE_TEST_BOT_ENABLED", "false");
        if (failure === "window") vi.stubEnv("AI_SERVICE_TEST_BOT_EXPIRES_AT", new Date(0).toISOString());
        if (failure === "bot") body.bot.id = "other";
        if (failure === "account") body.userRequest.user.id = "other";
        if (failure === "block") body.userRequest.block.id = "other";
        if (failure === "utterance") body.userRequest.utterance = "other";
        if (failure === "callback") body.userRequest.callbackUrl = "";
        if (failure === "missing") delete body.action.clientExtra;
        if (failure === "format") body.action.clientExtra = { nonce: "bad" };
        if (failure === "ambiguous") body.action.clientExtra = { nonce: "a".repeat(64), other: true };
        if (failure === "binding") vi.stubEnv("AI_SERVICE_TEST_BOT_BLOCK_ID", "other");
        const response = await POST(request(body)); expect(response.status).toBe(503);
        expect(await response.json()).toEqual(skillReply()); expect(response.headers.get("cache-control")).toBe("no-store");
        const codes = { gate: "S9_GATE_OFF", window: "S9_EXPIRY_PASSED", bot: "S9_BOT_MISMATCH", account: "S9_ACCOUNT_UNKNOWN", block: "S9_BLOCK_MISMATCH", utterance: "S9_UTTERANCE_UNKNOWN", callback: "S9_CALLBACK_PRESENT", missing: "S9_NONCE_MISSING", format: "S9_NONCE_FORMAT", ambiguous: "S9_NONCE_AMBIGUOUS", binding: "S9_BINDING_UNAPPROVED" };
        expect(vi.mocked(diag.emitSkillDiag)).toHaveBeenCalledWith(expect.objectContaining({ code: codes[failure] }));
        expect(await rows()).toHaveLength(0); expect(await nonceCount(body.action.clientExtra?.nonce)).toBe(0);
        expect(await prisma.aiServiceConfig.findUniqueOrThrow({ where: { environment: "PREVIEW" } })).toMatchObject({ paused: false });
    }));
    it("denies replay with the original request and consumed nonce unchanged", async () => fixture(async ({ body, issue, rows }) => {
        const nonce = await issue(); body.action.clientExtra = { nonce };
        expect((await POST(request(body))).status).toBe(200); const before = await rows(); expect(before).toHaveLength(1);
        const replay = await POST(request(body)); expect(replay.status).toBe(200); expect(await replay.json()).toEqual(skillHandoffCard(GENERAL_HANDOFF));
        expect(await rows()).toEqual(before); expect(await readNonce(prisma, "PREVIEW", nonce)).toMatchObject({ state: "CONSUMED" });
    }));
    it.each(["expired", "unissued", "binding"] as const)("keeps %s claim failure separate by DB state", async failure => fixture(async ({ body, issue, rows, block }) => {
        if (failure === "binding") vi.mocked(nonceRegistry.approvedProgramList).mockReturnValue({ expectedBlock: "other-block", expectedMessage: message });
        const nonce = failure === "unissued" ? randomBytes(32).toString("hex") : await issue(failure === "expired" ? new Date(Date.now() - 31 * 60000) : undefined);
        if (failure === "binding") vi.mocked(nonceRegistry.approvedProgramList).mockReturnValue({ expectedBlock: block, expectedMessage: message });
        body.action.clientExtra = { nonce };
        const response = await POST(request(body)); expect(response.status).toBe(200); expect(await response.json()).toEqual(skillHandoffCard(GENERAL_HANDOFF));
        expect(await rows()).toHaveLength(0);
        const row = await readNonce(prisma, "PREVIEW", nonce);
        if (failure === "unissued") expect(row).toBeNull();
        else { expect(row).toMatchObject({ state: "ISSUED" }); if (failure === "expired") expect(row!.expiresAt.getTime()).toBeLessThan(Date.now()); if (failure === "binding") expect(row!.expectedBlock).toBe("other-block"); }
        expect(await prisma.aiServiceConfig.findUniqueOrThrow({ where: { environment: "PREVIEW" } })).toMatchObject({ paused: false });
    }));
    it("rolls back nonce consumption when the Config row lock cannot be acquired", async () => fixture(async ({ body, issue, rows }) => {
        const nonce = await issue(); body.action.clientExtra = { nonce };
        let release!: () => void;
        let locked!: () => void;
        const acquired = new Promise<void>(resolve => { locked = resolve; });
        const hold = new Promise<void>(resolve => { release = resolve; });
        const lock = prisma.$transaction(async tx => {
            await tx.$queryRaw`SELECT environment FROM "AiServiceConfig" WHERE environment::text = 'PREVIEW' FOR UPDATE`;
            locked();
            await hold;
        }, { timeout: 20000 });
        try {
            await Promise.race([acquired, lock]);
            const response = await POST(request(body));
            expect(response.status).toBe(200); expect(await response.json()).toEqual(skillHandoffCard(GENERAL_HANDOFF));
        } finally {
            release();
            await lock;
        }
        expect(await rows()).toHaveLength(0);
        expect(await readNonce(prisma, "PREVIEW", nonce)).toMatchObject({ state: "ISSUED" });
    }), 25000);
    it("claims with paused Config unchanged and transitions the scope audit after settlement", async () => fixture(async ({ body, issue, rows }) => {
        await prisma.aiServiceConfig.update({ where: { environment: "PREVIEW" }, data: { paused: true } });
        const before = await prisma.aiServiceConfig.findUniqueOrThrow({ where: { environment: "PREVIEW" } });
        const nonce = await issue(); body.action.clientExtra = { nonce };
        const claim = vi.spyOn(ledger, "claim");
        const transition = diag.transitionSkillDiagStrict;
        const audit = vi.spyOn(diag, "transitionSkillDiagStrict").mockImplementation(async (id, code, options) => {
            expect(await prisma.aiServiceSkillDiag.findUniqueOrThrow({ where: { correlationId: id } })).toMatchObject({ stageCode: "S9_SCOPE_PASSED" });
            await transition(id, code, options);
        });
        const response = await POST(request(body));
        expect(response.status).toBe(200); expect(await response.json()).toEqual(skillReply(guidance));
        const result = await claim.mock.results[0].value;
        expect(result.kind).toBe("CLAIMED");
        if (result.kind !== "CLAIMED") throw new Error("claim not created");
        const created = await rows(); expect(created).toHaveLength(1); expect(created[0].id).toBe(result.row.id);
        expect(await readNonce(prisma, "PREVIEW", nonce)).toMatchObject({ state: "CONSUMED" });
        expect(await prisma.aiServiceConfig.findUniqueOrThrow({ where: { environment: "PREVIEW" } })).toEqual(before);
        expect(audit).toHaveBeenCalledOnce();
        const id = audit.mock.calls[0][0];
        expect(audit.mock.calls[0][1]).toBe("S9_CLAIM_SETTLED");
        expect(await prisma.aiServiceSkillDiag.findUniqueOrThrow({ where: { correlationId: id } })).toMatchObject({ stageCode: "S9_CLAIM_SETTLED" });
    }));
    it("excludes an audit transition failure while preserving the claimed request", async () => fixture(async ({ body, issue, rows }) => {
        const nonce = await issue(); body.action.clientExtra = { nonce };
        const claim = vi.spyOn(ledger, "claim");
        const audit = vi.spyOn(diag, "transitionSkillDiagStrict").mockRejectedValue(new Error("audit failure"));
        const response = await POST(request(body));
        expect(response.status).toBe(200); expect(await response.json()).toEqual(skillHandoffCard(GENERAL_HANDOFF));
        const result = await claim.mock.results[0].value;
        expect(result.kind).toBe("CLAIMED");
        if (result.kind !== "CLAIMED") throw new Error("claim not created");
        const created = await rows(); expect(created).toHaveLength(1); expect(created[0].id).toBe(result.row.id);
        expect(await readNonce(prisma, "PREVIEW", nonce)).toMatchObject({ state: "CONSUMED" });
        expect(audit).toHaveBeenCalledOnce();
        expect(await prisma.aiServiceSkillDiag.findUniqueOrThrow({ where: { correlationId: audit.mock.calls[0][0] } })).toMatchObject({ stageCode: "S9_SCOPE_PASSED" });
    }));
    it("blocks claim entry when the scope audit write fails", async () => fixture(async ({ body, issue, rows }) => {
        const nonce = await issue(); body.action.clientExtra = { nonce };
        const log = vi.spyOn(console, "error").mockImplementation(() => {});
        vi.spyOn(prisma.aiServiceSkillDiag, "create").mockRejectedValue(new Error("audit unavailable"));
        const response = await POST(request(body));
        expect(response.status).toBe(503); expect(await response.json()).toEqual(skillReply());
        expect(response.headers.get("cache-control")).toBe("no-store");
        expect(await rows()).toHaveLength(0);
        expect(await readNonce(prisma, "PREVIEW", nonce)).toMatchObject({ state: "ISSUED" });
        expect(log).toHaveBeenCalledOnce();
    }));
    it("keeps the synthetic path denied while Config is paused", async () => fixture(async () => {
        await prisma.aiServiceConfig.update({ where: { environment: "PREVIEW" }, data: { paused: true } });
        vi.stubEnv("AI_SERVICE_SYNTHETIC_ENABLED", "true"); vi.stubEnv("AI_SERVICE_SYNTHETIC_RUN_ID", "synthetic-run-001");
        vi.stubEnv("AI_SERVICE_SYNTHETIC_EXPIRES_AT", new Date(Date.now() + 3600000).toISOString()); vi.stubEnv("AI_SERVICE_BOT_ID", "synthetic-bot");
        const body = realRequestPayload(); body.userRequest.user.id = "synthetic-synthetic-run-001"; body.userRequest.utterance = message;
        const before = await prisma.aiServiceRequest.count({ where: { environment: "PREVIEW" } });
        const response = await syntheticPost(request(body, synthetic));
        expect(response.status).toBe(200); expect(await response.json()).toEqual(skillHandoffCard(GENERAL_HANDOFF));
        expect(await prisma.aiServiceRequest.count({ where: { environment: "PREVIEW" } })).toBe(before);
        expect(await prisma.aiServiceConfig.findUniqueOrThrow({ where: { environment: "PREVIEW" } })).toMatchObject({ paused: true });
    }));
    it("preserves synthetic route separation", async () => fixture(async ({ rows }) => {
        vi.stubEnv("AI_SERVICE_SYNTHETIC_ENABLED", "true"); vi.stubEnv("AI_SERVICE_SYNTHETIC_RUN_ID", "synthetic-run-001");
        vi.stubEnv("AI_SERVICE_SYNTHETIC_EXPIRES_AT", new Date(Date.now() + 3600000).toISOString()); vi.stubEnv("AI_SERVICE_BOT_ID", "synthetic-bot");
        const body = realRequestPayload(); body.userRequest.user.id = "synthetic-synthetic-run-001"; body.userRequest.utterance = "야호 예약을 도와 주세요";
        const denied = await syntheticPost(request(body, test)); expect(denied.status).toBe(503);
        const allowed = await syntheticPost(request(body, synthetic)); expect(allowed.status).toBe(200); expect(await allowed.json()).toEqual(skillHandoffCard(GENERAL_HANDOFF));
        expect(await rows()).toHaveLength(0);
    }));
    it("preserves pre-existing quota buckets across fixtures", async () => {
        expect(seededQuota).toHaveLength(2);
        expect(await prisma.aiServiceQuotaBucket.findMany({ where: { id: { in: seededIds } }, orderBy: { id: "asc" } })).toEqual(seededQuota);
    });
});
