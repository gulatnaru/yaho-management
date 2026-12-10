import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { POST } from "@/app/api/kakao/skill/route";
import { skillHandoffCard, skillReply } from "@/server/ai-service/contracts";
import { hashes, hmacPins } from "@/server/ai-service/crypto";
import { applicationDeadlinePassed } from "@/server/ai-service/decision-executor";
import { decide, GENERAL_HANDOFF } from "@/server/ai-service/guard-v2";
import { loadGuardSnapshot } from "@/server/ai-service/guard-snapshot";
import { settle } from "@/server/ai-service/ledger";
import { classDigest, programDigest } from "@/server/ai-service/publication-digest";
import { APPROVED_MESSAGE_TEXTS, QUICK_REPLY_MENUS, quickReplySchema } from "@/server/ai-service/quick-replies";
import { createTools } from "@/server/ai-service/tools";
import { realRequestPayload } from "@/tests/unit/ai-service/real-request-fixture";
import { assertSafeE2eDatabaseUrls } from "../../e2e/support/db-safety";

if (process.env.VERCEL_ENV || process.env.PLAYWRIGHT_PREVIEW_E2E === "1") throw new Error("KAKAO_M3_LOCAL_ONLY");
const urls = assertSafeE2eDatabaseUrls({ DATABASE_URL: process.env.DATABASE_URL, DIRECT_URL: process.env.DIRECT_URL }, { additionalPorts: ["55435"] });
if (Object.values(urls).some(url => url.port !== "55435")) throw new Error("KAKAO_M3_REQUIRES_55435");

const db = new PrismaClient();
const run = randomUUID();
const prod = "synthetic-integration-prod-secret-0123456789abcdef";
const test = "synthetic-integration-test-secret-0123456789abcdef";
const keys = { encryption: { v1: Buffer.alloc(32, 1) }, hmac: { v1: Buffer.alloc(32, 2) }, activeEncryption: "v1", activeHmac: "v1" };
const preparation = readFileSync(new URL("../../fixtures/approved-guidance-v1/preparation-v1.txt", import.meta.url), "utf8");
const rain = readFileSync(new URL("../../fixtures/approved-guidance-v1/rain-v1.txt", import.meta.url), "utf8");
const programId = `kakao-m3-program-${run}`;
const unpublishedProgramId = `kakao-m3-unpublished-${run}`;
const programPublicationId = `kakao-m3-program-pub-${run}`;
const programName = "합성 탐험숲";
const unpublishedProgramName = "합성 자연미술";
const classIds = ["past", "remaining", "next", "deadline"].map(kind => `kakao-m3-${kind}-${run}`);
const classPublicationIds = classIds.map(id => `${id.replace(/[0-9]/g, "x")}-pub`);
const locations = { past: "합성 숲 입구", remaining: "합성 공원 입구", next: "합성 산책로", deadline: "합성 생태숲" };
const environment = "PREVIEW";
const subject = (id: string) => `kakao-m3-${run}-${id}`;
const subjectHashes = (id: string) => hashes(keys, "subject", environment, subject(id));
const testIds = ["1", "2", "3", "4", "5b", "5", "6", "7", "8", "9", "10", "11", "12"];
const requestWhere = { environment, subjectHashes: { hasSome: testIds.flatMap(subjectHashes) } };
const rows = (id: string) => db.aiServiceRequest.findMany({ where: { environment, subjectHashes: { hasSome: subjectHashes(id) } } });

function payload(id: string, utterance: string) {
    const body = realRequestPayload();
    body.userRequest.user.id = subject(id);
    body.userRequest.utterance = utterance;
    return body;
}

function request(body: ReturnType<typeof realRequestPayload>, secret = prod) {
    return new Request("https://localhost/api/kakao/skill", {
        method: "POST", headers: { "content-type": "application/json", "x-yaho-skill-key": secret }, body: JSON.stringify(body),
    });
}

async function expectText(response: Response) {
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.version).toBe("2.0");
    expect(body.template.outputs).toHaveLength(1);
    expect(body.template.outputs[0].simpleText.text).toEqual(expect.any(String));
    expect(body.template.quickReplies).toHaveLength(6);
    expect(body.template.quickReplies.map((reply: unknown) => quickReplySchema.parse(reply))).toEqual(
        QUICK_REPLY_MENUS.map(menu => ({ label: menu.label, action: "message", messageText: APPROVED_MESSAGE_TEXTS[menu.id]! })),
    );
    return body.template.outputs[0].simpleText.text as string;
}

async function expectHandoff(response: Response) {
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body).toEqual(skillHandoffCard(GENERAL_HANDOFF));
    expect(body.template).not.toHaveProperty("quickReplies");
}

async function expectDisabled(response: Response) {
    expect(response.status).toBe(503);
    const body = await response.json();
    expect(body).toEqual(skillReply());
    expect(body.template).not.toHaveProperty("quickReplies");
}

async function expectSettled(id: string, category: string) {
    const saved = await rows(id);
    expect(saved).toHaveLength(1);
    expect(saved[0]).toMatchObject({ status: "SETTLED", usedKrw: 0, category, authKind: "prod", dispatched: true });
}

async function seedClass(index: number, startsAt: Date, location: string) {
    const row = await db.classSchedule.create({ data: {
        id: classIds[index], programId, startsAt, endsAt: new Date(+startsAt + 3600000), location, status: "SCHEDULED", capacity: 8,
    } });
    await db.aiServiceClassPublication.create({ data: {
        id: classPublicationIds[index], environment, classScheduleId: row.id, enabled: true,
        sourceUpdatedAt: row.updatedAt, sourceDigest: classDigest(row), updatedById: "synthetic-kakao-m3",
    } });
}

function seoulWeek(now: Date) {
    const date = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Seoul", year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
    const midnight = new Date(`${date}T00:00:00+09:00`);
    const weekday = new Date(+midnight + 9 * 3600000).getUTCDay();
    const start = new Date(+midnight - ((weekday + 6) % 7) * 86400000);
    return { start, end: new Date(+start + 7 * 86400000) };
}

async function readPrior() {
    return db.$transaction(async tx => {
        const programPublications = await tx.aiServiceProgramPublication.findMany({ where: { environment } });
        const classPublications = await tx.aiServiceClassPublication.findMany({ where: { environment } });
        return {
            config: await tx.aiServiceConfig.findUnique({ where: { environment } }),
            guidance: await tx.aiServiceKnowledgeEntry.findMany({ where: { environment, topic: { in: ["PREPARATION", "RAIN"] } } }),
            programPublications, classPublications,
            programs: await tx.program.findMany({ where: { id: { in: programPublications.map(row => row.programId) } }, orderBy: { id: "asc" } }),
            classes: await tx.classSchedule.findMany({ where: { id: { in: classPublications.map(row => row.classScheduleId) } }, orderBy: { id: "asc" } }),
            quotas: await tx.aiServiceQuotaBucket.findMany({ where: { environment } }),
            metrics: await tx.aiServiceDailyMetric.findMany({ where: { environment } }),
            budgets: await tx.aiServiceBudgetMonth.findMany({ where: { environment } }),
            pins: await tx.aiServiceKeyPin.findMany({ where: { environment } }),
            requests: await tx.aiServiceRequest.findMany({ where: { environment }, select: { id: true }, orderBy: { id: "asc" } }),
            nonces: await tx.aiServiceNonce.findMany({ where: { environment }, select: { id: true }, orderBy: { id: "asc" } }),
        };
    });
}

let prior: Awaited<ReturnType<typeof readPrior>> | undefined;
let fixturesStarted = false;

beforeAll(async () => {
    const stale = await db.aiServiceRequest.count({ where: { environment, status: "PROCESSING", attemptDeadline: { lte: new Date(Date.now() + 120000) } } });
    if (stale) throw new Error(`KAKAO_M3_STALE_PROCESSING_ROWS:${stale}`);
    prior = await readPrior();
    vi.stubEnv("VERCEL_ENV", "preview");
    vi.stubEnv("AI_SERVICE_KAKAO_SKILL_ENABLED", "true");
    vi.stubEnv("AI_SERVICE_SKILL_SECRET", prod);
    vi.stubEnv("AI_SERVICE_SKILL_TEST_SECRET", test);
    vi.stubEnv("AI_SERVICE_BOT_ID", "synthetic-bot");
    vi.stubEnv("AI_SERVICE_ENCRYPTION_KEYS", JSON.stringify({ v1: keys.encryption.v1.toString("base64") }));
    vi.stubEnv("AI_SERVICE_HMAC_KEYS", JSON.stringify({ v1: keys.hmac.v1.toString("base64") }));
    vi.stubEnv("AI_SERVICE_ENCRYPTION_ACTIVE", "v1");
    vi.stubEnv("AI_SERVICE_HMAC_ACTIVE", "v1");
    fixturesStarted = true;
    await db.aiServiceClassPublication.updateMany({ where: { environment, enabled: true }, data: { enabled: false } });
    await db.aiServiceProgramPublication.updateMany({ where: { environment, enabled: true }, data: { enabled: false } });
    const config = {
        paused: false, schedulerEnabled: false, provider: "TEST_DOUBLE", model: "gpt-6-luna", priceVersion: "price-v1", hmacVersions: ["v1"],
        inputNanoUsdPerToken: 100, outputNanoUsdPerToken: 500, fxMilliKrwPerUsd: 1400000, fxCheckedAt: new Date(),
        fxSource: "synthetic-bank", updatedById: "synthetic-kakao-m3",
    };
    await db.aiServiceConfig.upsert({ where: { environment }, create: { environment, ...config }, update: config });
    for (const [topic, content] of [["PREPARATION", preparation], ["RAIN", rain]]) {
        const data = { content, approved: true, version: 1, updatedById: "synthetic-kakao-m3" };
        await db.aiServiceKnowledgeEntry.upsert({ where: { environment_topic: { environment, topic } }, create: { environment, topic, ...data }, update: data });
    }
    const program = await db.program.create({ data: { id: programId, name: programName, description: "합성 설명", status: "ACTIVE" } });
    await db.program.create({ data: { id: unpublishedProgramId, name: unpublishedProgramName, description: "다른 설명", status: "ACTIVE" } });
    await db.aiServiceProgramPublication.create({ data: {
        id: programPublicationId, environment, programId, enabled: true, sourceUpdatedAt: program.updatedAt,
        sourceDigest: programDigest(program), updatedById: "synthetic-kakao-m3",
    } });
});

afterAll(async () => {
    try {
        if (!fixturesStarted || !prior) return;
        const saved = prior;
        for (const row of await db.aiServiceRequest.findMany({ where: requestWhere })) {
            if (row.status === "PROCESSING" && !row.dispatched) await settle(db, environment, row.id, row.attempt, { kind: "UNDISPATCHED" }, new Date());
        }
        const requests = await db.aiServiceRequest.findMany({ where: requestWhere });
        await db.$transaction(async tx => {
            await tx.aiServiceRequest.deleteMany({ where: requestWhere });
            await tx.aiServiceClassPublication.deleteMany({ where: { id: { in: classPublicationIds } } });
            await tx.aiServiceProgramPublication.deleteMany({ where: { id: programPublicationId } });
            await tx.classSchedule.deleteMany({ where: { id: { in: classIds } } });
            await tx.program.deleteMany({ where: { id: { in: [programId, unpublishedProgramId] } } });
            for (const row of saved.programPublications) await tx.aiServiceProgramPublication.update({ where: { id: row.id }, data: row });
            for (const row of saved.classPublications) await tx.aiServiceClassPublication.update({ where: { id: row.id }, data: row });
            await tx.aiServiceKnowledgeEntry.deleteMany({ where: { environment, topic: { in: ["PREPARATION", "RAIN"] }, id: { notIn: saved.guidance.map(row => row.id) } } });
            for (const row of saved.guidance) await tx.aiServiceKnowledgeEntry.update({ where: { id: row.id }, data: row });
            if (saved.config) await tx.aiServiceConfig.update({ where: { environment }, data: saved.config });
            else await tx.aiServiceConfig.deleteMany({ where: { environment } });
            await tx.aiServiceQuotaBucket.deleteMany({ where: { environment, id: { notIn: saved.quotas.map(row => row.id) } } });
            for (const row of saved.quotas) await tx.aiServiceQuotaBucket.upsert({ where: { id: row.id }, create: row, update: row });
            await tx.aiServiceDailyMetric.deleteMany({ where: { environment, id: { notIn: saved.metrics.map(row => row.id) } } });
            for (const row of saved.metrics) await tx.aiServiceDailyMetric.upsert({ where: { id: row.id }, create: row, update: row });
        });
        const restored = await readPrior();
        expect(restored.config).toEqual(saved.config);
        expect(restored.guidance).toEqual(expect.arrayContaining(saved.guidance));
        expect(restored.guidance).toHaveLength(saved.guidance.length);
        expect(restored.programPublications).toEqual(expect.arrayContaining(saved.programPublications));
        expect(restored.programPublications).toHaveLength(saved.programPublications.length);
        expect(restored.classPublications).toEqual(expect.arrayContaining(saved.classPublications));
        expect(restored.classPublications).toHaveLength(saved.classPublications.length);
        expect(restored.programs).toEqual(saved.programs);
        expect(restored.classes).toEqual(saved.classes);
        expect(restored.quotas).toEqual(expect.arrayContaining(saved.quotas));
        expect(restored.quotas).toHaveLength(saved.quotas.length);
        expect(restored.metrics).toEqual(expect.arrayContaining(saved.metrics));
        expect(restored.metrics).toHaveLength(saved.metrics.length);
        expect(restored.requests).toEqual(saved.requests);
        expect(restored.nonces).toEqual(saved.nonces);
        expect(requests.every(row => row.status !== "PROCESSING" && row.status !== "UNKNOWN")).toBe(true);
        for (const budget of restored.budgets) {
            const baseline = saved.budgets.find(row => row.id === budget.id);
            for (const field of ["usedKrw", "reservedKrw", "correctionKrw", "billedKrw", "unknownCount"] as const) {
                expect(budget[field] - (baseline?.[field] ?? 0)).toBe(0);
            }
            expect(budget.dispatchGeneration - (baseline?.dispatchGeneration ?? 0)).toBe(requests.filter(row => row.month === budget.month && row.dispatched).length);
        }
        expect(restored.budgets.map(row => row.id)).toEqual(expect.arrayContaining(saved.budgets.map(row => row.id)));
        expect(restored.pins).toEqual(expect.arrayContaining(saved.pins));
        const addedPins = restored.pins.filter(row => !saved.pins.some(old => old.id === row.id));
        expect(addedPins.map(({ version, fingerprint }) => ({ version, fingerprint }))).toEqual(
            hmacPins(keys, environment).filter(pin => !saved.pins.some(row => row.version === pin.version)),
        );
    } finally {
        vi.unstubAllEnvs();
        await db.$disconnect();
    }
});

describe.sequential("M3 real Kakao route on isolated PostgreSQL 55435", () => {
    it("1: returns the disabled reply without a request when the gate is off", async () => {
        vi.stubEnv("AI_SERVICE_KAKAO_SKILL_ENABLED", "false");
        try {
            await expectDisabled(await POST(request(payload("1", "야호 준비물을 알려 주세요"))));
            expect(await rows("1")).toHaveLength(0);
        } finally {
            vi.stubEnv("AI_SERVICE_KAKAO_SKILL_ENABLED", "true");
        }
    });

    it("2: rejects the test secret before creating a request", async () => {
        await expectDisabled(await POST(request(payload("2", "야호 준비물을 알려 주세요"), test)));
        expect(await rows("2")).toHaveLength(0);
    });

    it("3: keeps the paused claim gate closed for an allowed question", async () => {
        await db.aiServiceConfig.update({ where: { environment }, data: { paused: true } });
        try {
            await expectHandoff(await POST(request(payload("3", "야호 준비물을 알려 주세요"))));
            expect(await rows("3")).toHaveLength(0);
        } finally {
            await db.aiServiceConfig.update({ where: { environment }, data: { paused: false } });
        }
    });

    it("4: lists only approved programs with six quick replies and a zero-cost settled claim", async () => {
        const text = await expectText(await POST(request(payload("4", "야호 프로그램 전체를 알려 주세요"))));
        expect(text).toBe(`${programName} — 합성 설명`);
        expect(text).toContain(programName);
        expect(text).not.toContain(unpublishedProgramName);
        await expectSettled("4", "PROGRAMS");
    });

    it("5: renders an empty current week before seeding, then only its remaining class through free-text grammar", async () => {
        const captured = new Date();
        const capturedWeek = seoulWeek(captured);
        const offsetMs = 3600000;
        // seoulWeek is [start, end): at end - 1ms no Date can satisfy now < remaining < end.
        // "This week" therefore uses a fixed reference with an hour of room on both sides.
        // In the first hour use Monday 01:00; in the last hour use NEXT week's Monday 01:00.
        // Monday 00:00 +/-1ms therefore shares that Monday 01:00 reference (new week for -1ms).
        // Otherwise start + 1h <= now < end - 1h; now +/- 1h gives start <= past < now
        // < remaining < end. The >= below also handles exactly end - 1h without equality.
        // Moving only forward (at most 2h) preserves the seeded FX timestamp's freshness.
        const reference = +captured < +capturedWeek.start + offsetMs ? +capturedWeek.start + offsetMs
            : +captured >= +capturedWeek.end - offsetMs ? +capturedWeek.end + offsetMs : +captured;
        vi.useFakeTimers({ toFake: ["Date"] });
        vi.setSystemTime(reference);
        try {
            const now = new Date();
            const week = seoulWeek(now);
            const past = new Date(+now - offsetMs);
            const remaining = new Date(+now + offsetMs);
            const next = new Date(+week.end + 12 * 3600000);
            expect(+past).toBeGreaterThanOrEqual(+week.start);
            expect(+past).toBeLessThan(+now);
            expect(+remaining).toBeGreaterThan(+now);
            expect(+remaining).toBeLessThan(+week.end);

            expect(await db.classSchedule.count({ where: { programId: { in: [programId, unpublishedProgramId] } } })).toBe(0);
            const empty = await expectText(await POST(request(payload("5b", "이번 주 일정"))));
            expect(empty).toBe("남은 일정 없음");
            await expectSettled("5b", "CLASSES");

            await seedClass(0, past, locations.past);
            await seedClass(1, remaining, locations.remaining);
            await seedClass(2, next, locations.next);
            expect(await db.classSchedule.count({ where: { programId: unpublishedProgramId } })).toBe(0);
            expect(decide("이번 주 일정", { refDate: now })).toMatchObject({ verdict: "ALLOW", type: "PERIOD_SCHEDULE" });
            const text = await expectText(await POST(request(payload("5", "이번 주 일정"))));
            expect(text).toContain(locations.remaining);
            expect(text).not.toContain(locations.past);
            expect(text).not.toContain(locations.next);
            await expectSettled("5", "CLASSES");
        } finally {
            vi.useRealTimers();
        }
    });

    it("6: returns the complete approved preparation source with six quick replies", async () => {
        expect(await expectText(await POST(request(payload("6", "야호 준비물을 알려 주세요"))))).toBe(preparation);
        await expectSettled("6", "GUIDANCE");
    });

    it("7: returns only the first full-refund sentence from approved RAIN line nine", async () => {
        const line = rain.split("\n")[8];
        const sentence = line.slice(0, line.indexOf(".") + 1);
        expect(sentence).toContain("전액 환불");
        const text = await expectText(await POST(request(payload("7", "야호 측 취소 환불 알려주세요"))));
        expect(text).toBe(sentence);
        expect(text).not.toContain("기존 취소");
        await expectSettled("7", "GUIDANCE");
    });

    it("8: hands off the bare price/payment label before claim", async () => {
        await expectHandoff(await POST(request(payload("8", "가격·결제"))));
        expect(await rows("8")).toHaveLength(0);
    });

    it("9: hands off the bare program label before claim", async () => {
        await expectHandoff(await POST(request(payload("9", "프로그램 안내"))));
        expect(await rows("9")).toHaveLength(0);
    });

    it("10: rejects a well-formed nonce absent from the approved registry before claim", async () => {
        const body = payload("10", "야호 프로그램 전체를 알려 주세요");
        body.action.clientExtra = { nonce: "a".repeat(64) };
        await expectDisabled(await POST(request(body)));
        expect(await rows("10")).toHaveLength(0);
    });

    it("11: hands off an issued class handle after the previous-day 18:00 Seoul deadline", async () => {
        const now = new Date();
        const startsAt = new Date(+now + 2 * 3600000);
        await seedClass(3, startsAt, locations.deadline);
        const date = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Seoul", year: "numeric", month: "2-digit", day: "2-digit" }).format(startsAt);
        const deadline = new Date(Date.parse(`${date}T18:00:00+09:00`) - 86400000);
        expect(deadline.getUTCHours()).toBe(9);
        expect(+deadline).toBeLessThan(+now);
        expect(applicationDeadlinePassed(startsAt.toISOString(), new Date(+deadline - 1))).toBe(false);
        expect(applicationDeadlinePassed(startsAt.toISOString(), deadline)).toBe(true);
        expect(applicationDeadlinePassed(startsAt.toISOString(), now)).toBe(true);
        const snapshot = await loadGuardSnapshot(db, environment, () => now);
        expect(snapshot?.issuedHandles.has(classPublicationIds[3])).toBe(true);
        const utterance = `${classPublicationIds[3]} 신청 가능한가요`;
        expect(decide(utterance, { refDate: now, ...snapshot })).toMatchObject({ verdict: "ALLOW", type: "AVAILABILITY", params: { handle: classPublicationIds[3] } });
        await expectHandoff(await POST(request(payload("11", utterance))));
        await expectSettled("11", "HUMAN_HANDOFF");
    });

    it("12: hands off after program publication withdrawal and excludes its data from real tools", async () => {
        expect((await loadGuardSnapshot(db, environment, () => new Date()))?.programs.some(row => row.handle === programPublicationId)).toBe(true);
        const publication = await db.aiServiceProgramPublication.findUniqueOrThrow({ where: { id: programPublicationId } });
        await db.aiServiceProgramPublication.update({ where: { id: programPublicationId }, data: { enabled: false } });
        try {
            expect(await loadGuardSnapshot(db, environment, () => new Date())).toBeNull();
            const tools = createTools(db, environment);
            expect(await tools.execute({ name: "list_public_programs", args: {} }, new AbortController().signal)).toEqual({ kind: "PROGRAMS", items: [] });
            expect(await tools.execute({ name: "list_public_classes", args: { programHandle: null } }, new AbortController().signal)).toEqual({ kind: "CLASSES", items: [] });
            await expectHandoff(await POST(request(payload("12", "야호 프로그램 전체를 알려 주세요"))));
            await expectSettled("12", "HUMAN_HANDOFF");
        } finally {
            await db.aiServiceProgramPublication.update({ where: { id: programPublicationId }, data: publication });
        }
    });
});
