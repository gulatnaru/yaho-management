import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { PrismaClient } from "@prisma/client";
import { decide, GENERAL_HANDOFF } from "@/server/ai-service/guard-v2";
import { executeDecision } from "@/server/ai-service/decision-executor";
import { loadGuardSnapshot, type GuardSnapshot } from "@/server/ai-service/guard-snapshot";
import { classDigest, programDigest } from "@/server/ai-service/publication-digest";
import { createTools, selectApprovedSentences, type Tools } from "@/server/ai-service/tools";
import type { Database } from "@/server/ai-service/repository";
import { assertSafeE2eDatabaseUrls } from "../../e2e/support/db-safety";

if (process.env.VERCEL_ENV || process.env.PLAYWRIGHT_PREVIEW_E2E === "1") throw new Error("UX_INTEGRATION_LOCAL_ONLY");
assertSafeE2eDatabaseUrls({ DATABASE_URL: process.env.DATABASE_URL, DIRECT_URL: process.env.DIRECT_URL }, { additionalPorts: ["55435"] });

const db = new PrismaClient();
const clock = () => new Date();
const signal = () => new AbortController().signal;

const programId = "r5-dynamic-program-0";
const classId = "r5-dynamic-class-0";
const programPublicationId = "r5-dynamic-pub-program-0";
const classPublicationId = "r5-dynamic-pub-class-00";
const programName = "합성 탐험숲";
const programDescription = "합성 설명";
const location = "합성 숲 입구";

async function deleteCatalog() {
    await db.aiServiceClassPublication.deleteMany({ where: { id: classPublicationId } });
    await db.aiServiceProgramPublication.deleteMany({ where: { id: programPublicationId } });
    await db.classSchedule.deleteMany({ where: { id: classId } });
    await db.program.deleteMany({ where: { id: programId } });
}

async function seedCatalog() {
    await deleteCatalog();
    // 마감(수업 전날 18:00 KST)이 충분히 미래가 되도록 3일 뒤 수업을 둔다.
    const startsAt = new Date(Date.now() + 3 * 86400000);
    const endsAt = new Date(startsAt.getTime() + 3600000);
    await db.program.create({ data: { id: programId, name: programName, description: programDescription, status: "ACTIVE" } });
    await db.classSchedule.create({ data: { id: classId, programId, startsAt, endsAt, location, status: "SCHEDULED", capacity: 8 } });
    const storedProgram = await db.program.findUniqueOrThrow({ where: { id: programId } });
    const storedClass = await db.classSchedule.findUniqueOrThrow({ where: { id: classId } });
    await db.aiServiceProgramPublication.create({ data: { id: programPublicationId, environment: "PREVIEW", programId,
        enabled: true, sourceUpdatedAt: storedProgram.updatedAt, sourceDigest: programDigest(storedProgram), updatedById: "synthetic-admin" } });
    await db.aiServiceClassPublication.create({ data: { id: classPublicationId, environment: "PREVIEW", classScheduleId: classId,
        enabled: true, sourceUpdatedAt: storedClass.updatedAt, sourceDigest: classDigest(storedClass), updatedById: "synthetic-admin" } });
    return { startsAt };
}

function wiredTools(): Tools {
    const tools = createTools(db, "PREVIEW", clock);
    return { execute: tools.execute.bind(tools), loadExecutionSnapshot: (asOf, expected, scope) => loadGuardSnapshot(db, "PREVIEW", asOf ? () => asOf : clock, expected, scope) };
}
async function freshSnapshot(): Promise<GuardSnapshot> {
    const snapshot = await loadGuardSnapshot(db, "PREVIEW", clock);
    expect(snapshot).not.toBeNull();
    return snapshot!;
}

beforeAll(async () => {
    await seedCatalog();
});

afterAll(async () => {
    await deleteCatalog();
    await db.$disconnect();
});

describe.sequential("R-5 dynamic lookup on real PostgreSQL (isolated DB 55435)", () => {
    it("renders the approved synthetic catalog deterministically", async () => {
        const snapshot = await freshSnapshot();
        expect(snapshot.programs.some(p => p.handle === programPublicationId && p.name === programName)).toBe(true);
        expect(snapshot.classes.some(c => c.handle === classPublicationId)).toBe(true);
        const tools = wiredTools();
        const programs = await tools.execute({ name: "list_public_programs", args: {} }, signal());
        expect(programs).toEqual({ kind: "PROGRAMS", items: [{ handle: programPublicationId, name: programName, description: programDescription }] });
        const list = await executeDecision({ verdict: "ALLOW", type: "PROGRAM_LIST", params: {} }, snapshot, tools, signal(), clock);
        expect(list).toEqual({ text: `${programName} — ${programDescription}`, category: "PROGRAMS" });
        const schedule = await executeDecision(
            { verdict: "ALLOW", type: "PROGRAM_SCHEDULE", params: { handle: programPublicationId, name: programName } },
            snapshot, tools, signal(), clock);
        expect(schedule.category).toBe("CLASSES");
        expect(schedule.text).toContain(location);
        const stored = await db.classSchedule.findUniqueOrThrow({ where: { id: classId } });
        const parts = new Intl.DateTimeFormat("en-US", { timeZone: "Asia/Seoul", month: "numeric", day: "numeric", hour: "numeric", minute: "2-digit", hourCycle: "h23" }).formatToParts(stored.startsAt);
        const part = (type: Intl.DateTimeFormatPartTypes) => parts.find(value => value.type === type)?.value;
        const hour = Number(part("hour"));
        expect(schedule.text).toContain(`${part("month")}월 ${part("day")}일 ${hour < 12 ? "오전" : "오후"} ${hour % 12 || 12}시 ${part("minute")}분`);
        const availability = await executeDecision(
            { verdict: "ALLOW", type: "AVAILABILITY", params: { handle: classPublicationId } }, snapshot, tools, signal(), clock);
        expect(availability).toEqual({ text: GENERAL_HANDOFF, category: "HUMAN_HANDOFF" });
        expect(availability.text).not.toMatch(/\d/);
    });

    it("hands off when the approval changes mid-flight", async () => {
        const snapshot = await freshSnapshot();
        const tools = wiredTools();
        await db.program.update({ where: { id: programId }, data: { name: "합성 변경이름 R5" } });
        try {
            expect(await executeDecision({ verdict: "ALLOW", type: "PROGRAM_LIST", params: {} }, snapshot, tools, signal(), clock))
                .toEqual({ text: GENERAL_HANDOFF, category: "HUMAN_HANDOFF" });
        } finally {
            await seedCatalog();
        }
    });

    it("hands off when the capacity basis changes between snapshots", async () => {
        const snapshot = await freshSnapshot();
        const tools = wiredTools();
        // 정원만 바꾼다. 간행물 digest에는 정원이 없어 digest는 그대로고,
        // sourceUpdatedAt만 새 값으로 맞춰 간행물을 유효하게 유지한다.
        const updated = await db.classSchedule.update({ where: { id: classId }, data: { capacity: 6 } });
        await db.aiServiceClassPublication.update({ where: { id: classPublicationId },
            data: { sourceUpdatedAt: updated.updatedAt, sourceDigest: classDigest(updated) } });
        try {
            expect(await executeDecision(
                { verdict: "ALLOW", type: "AVAILABILITY", params: { handle: classPublicationId } }, snapshot, tools, signal(), clock))
                .toEqual({ text: GENERAL_HANDOFF, category: "HUMAN_HANDOFF" });
        } finally {
            await seedCatalog();
        }
    });

    it("exposes no headcount, capacity, or remaining-seat numbers in any response or tool payload", async () => {
        const snapshot = await freshSnapshot();
        const tools = wiredTools();
        const programs = await tools.execute({ name: "list_public_programs", args: {} }, signal());
        const classes = await tools.execute({ name: "list_public_classes", args: { programHandle: null } }, signal());
        const availability = await tools.execute({ name: "get_class_availability", args: { classHandle: classPublicationId } }, signal());
        expect(availability).toEqual({ kind: "AVAILABILITY", status: "UNKNOWN" });
        for (const payload of [programs, classes, availability]) {
            expect(JSON.stringify(payload)).not.toMatch(/capacity|reservations|remaining|_count|reservedCount/i);
        }
        const list = await executeDecision({ verdict: "ALLOW", type: "PROGRAM_LIST", params: {} }, snapshot, tools, signal(), clock);
        const schedule = await executeDecision(
            { verdict: "ALLOW", type: "PROGRAM_SCHEDULE", params: { handle: programPublicationId, name: programName } },
            snapshot, tools, signal(), clock);
        const available = await executeDecision(
            { verdict: "ALLOW", type: "AVAILABILITY", params: { handle: classPublicationId } }, snapshot, tools, signal(), clock);
        for (const text of [list.text, schedule.text, available.text]) {
            expect(text).not.toMatch(/정원|예약 수|잔여석|몇 명|인원|남은 자리/);
        }
        expect(available.text).not.toMatch(/\d/);
    });
});

describe.sequential("current Seoul week with isolated approval data", () => {
    const t = new Date("2026-10-15T00:00:00Z");
    const scope = { start: new Date("2026-10-11T15:00:00Z"), end: new Date("2026-10-18T15:00:00Z") };
    const decision = { verdict: "ALLOW", type: "PERIOD_SCHEDULE", params: { period: { kind: "week", start: "2026-10-12", end: "2026-10-18" } } } as const;
    const setupWeek = async () => {
        const row = await db.classSchedule.update({ where: { id: classId }, data: { startsAt: new Date("2026-10-17T01:00:00Z"), endsAt: new Date("2026-10-17T02:00:00Z") } });
        await db.aiServiceClassPublication.update({ where: { id: classPublicationId }, data: { enabled: true, sourceUpdatedAt: row.updatedAt, sourceDigest: classDigest(row) } });
        const snapshot = await loadGuardSnapshot(db, "PREVIEW", () => t, [], scope);
        expect(snapshot).not.toBeNull();
        return snapshot!;
    };
    const invoke = (snapshot: GuardSnapshot, tools: Tools, now: () => Date = () => t) => executeDecision(decision, snapshot, tools, signal(), now);
    it("renders an approved future class", async () => {
        const snapshot = await setupWeek();
        expect((await invoke(snapshot, wiredTools())).text).toContain(location);
    });
    it("renders empty only with successful same-scope evidence", async () => {
        await setupWeek();
        const later = new Date("2026-10-17T02:00:00Z");
        const snapshot = await loadGuardSnapshot(db, "PREVIEW", () => later, [], scope);
        expect(snapshot).not.toBeNull();
        expect((await invoke(snapshot!, wiredTools(), () => later)).text).toBe("남은 일정 없음");
    });
    it("rejects a stale class source", async () => {
        const snapshot = await setupWeek();
        await db.classSchedule.update({ where: { id: classId }, data: { location: "합성 공원" } });
        try { expect((await invoke(snapshot, wiredTools())).text).toBe(GENERAL_HANDOFF); } finally { await setupWeek(); }
    });
    it("rejects the twenty-first enabled class publication", async () => {
        await setupWeek();
        const ids = Array.from({ length: 20 }, (_, i) => `r5-week-overflow-${i}`);
        try {
            for (const id of ids) {
                const row = await db.classSchedule.create({ data: { id, programId, startsAt: new Date("2026-10-17T01:00:00Z"), endsAt: new Date("2026-10-17T02:00:00Z"), location, status: "SCHEDULED", capacity: 8 } });
                await db.aiServiceClassPublication.create({ data: { id: `${id}-pub`, environment: "PREVIEW", classScheduleId: id, enabled: true, sourceUpdatedAt: row.updatedAt, sourceDigest: classDigest(row), updatedById: "synthetic-admin" } });
            }
            expect(await loadGuardSnapshot(db, "PREVIEW", () => t, [], scope)).toBeNull();
        } finally {
            await db.aiServiceClassPublication.deleteMany({ where: { id: { in: ids.map(id => `${id}-pub`) } } });
            await db.classSchedule.deleteMany({ where: { id: { in: ids } } });
        }
    });
    it("rejects a failed execution snapshot query", async () => {
        const snapshot = await setupWeek(), real = wiredTools();
        const tools: Tools = { ...real, loadExecutionSnapshot: async () => { throw new Error("synthetic query failure"); } };
        expect((await invoke(snapshot, tools)).text).toBe(GENERAL_HANDOFF);
    });
    it("allows a withdrawal only when the execution snapshot proves it", async () => {
        const snapshot = await setupWeek();
        await db.aiServiceClassPublication.update({ where: { id: classPublicationId }, data: { enabled: false } });
        try { expect((await invoke(snapshot, wiredTools())).text).toBe("남은 일정 없음"); } finally { await setupWeek(); }
    });
    it("rejects a class that starts during the query", async () => {
        const snapshot = await setupWeek(); let calls = 0;
        expect((await invoke(snapshot, wiredTools(), () => ++calls < 3 ? t : new Date("2026-10-17T01:00:00Z"))).text).toBe(GENERAL_HANDOFF);
    });
    it("rejects a week transition during the query", async () => {
        const snapshot = await setupWeek(); let calls = 0;
        expect((await invoke(snapshot, wiredTools(), () => ++calls === 1 ? t : new Date("2026-10-18T15:00:00Z"))).text).toBe(GENERAL_HANDOFF);
    });
    it("rejects an omitted tool result against an approved source", async () => {
        const snapshot = await setupWeek(), real = wiredTools();
        const tools: Tools = { ...real, execute: async () => ({ kind: "CLASSES", items: [] }) };
        expect((await invoke(snapshot, tools)).text).toBe(GENERAL_HANDOFF);
    });
    it("rejects an omitted source read while the real foreign key prevents a missing source", async () => {
        await setupWeek();
        // ON DELETE RESTRICT prevents constructing an orphan publication in
        // the real isolated schema. Keep the real transaction and all other
        // queries, but suppress this synthetic source read after it executes.
        await expect(db.classSchedule.delete({ where: { id: classId } })).rejects.toMatchObject({ code: "P2003" });
        const omittedDb = { $transaction: async (fn: (tx: unknown) => Promise<unknown>, options: object) =>
            db.$transaction(async tx => fn(new Proxy(tx, {
                get(target, property, receiver) {
                    const value = Reflect.get(target, property, receiver);
                    if (property !== "classSchedule") return value;
                    return new Proxy(value, { get(delegate, method, delegateReceiver) {
                        const original = Reflect.get(delegate, method, delegateReceiver);
                        return method === "findMany" ? async (...args: unknown[]) => { await Reflect.apply(original, delegate, args); return []; } : original;
                    } });
                },
            })), options) } as unknown as Database;
        expect(await loadGuardSnapshot(omittedDb, "PREVIEW", () => t, [], scope)).toBeNull();
        expect(await db.classSchedule.findUnique({ where: { id: classId } })).not.toBeNull();
    });
    it("keeps a capacity-only application path in handoff before and after the deadline", async () => {
        const snapshot = await setupWeek(), tools = wiredTools();
        const availability = { verdict: "ALLOW", type: "AVAILABILITY", params: { handle: classPublicationId } } as const;
        expect((await executeDecision(availability, snapshot, tools, signal(), () => t)).text).toBe(GENERAL_HANDOFF);
        expect((await executeDecision(availability, snapshot, tools, signal(), () => new Date("2026-10-16T09:00:00Z"))).text).toBe(GENERAL_HANDOFF);
    });
});

describe.sequential("capacity without independent disclosure evidence", () => {
    it.each([1, 8, 99, 100])("keeps capacity %i and status private across repeated real database reads", async capacity => {
        await seedCatalog();
        const row = await db.classSchedule.update({ where: { id: classId }, data: { capacity } });
        await db.aiServiceClassPublication.update({ where: { id: classPublicationId },
            data: { sourceUpdatedAt: row.updatedAt, sourceDigest: classDigest(row) } });
        const tools = wiredTools();
        for (let i = 0; i < 2; i++) {
            const snapshot = await freshSnapshot();
            const result = await executeDecision(
                { verdict: "ALLOW", type: "AVAILABILITY", params: { handle: classPublicationId } },
                snapshot, tools, signal(), clock);
            expect(result).toEqual({ text: GENERAL_HANDOFF, category: "HUMAN_HANDOFF" });
        }
    });
});

describe.sequential("approved general policy and unverified class capacity", () => {
    const content = readFileSync(new URL("../../fixtures/approved-guidance-v1/policy-v2-draft.txt", import.meta.url), "utf8");
    const where = { environment_topic: { environment: "PREVIEW", topic: "POLICY" } };
    let original: Awaited<ReturnType<typeof db.aiServiceKnowledgeEntry.findUnique>>;

    beforeAll(async () => {
        original = await db.aiServiceKnowledgeEntry.findUnique({ where });
        await db.aiServiceKnowledgeEntry.upsert({ where,
            create: { environment: "PREVIEW", topic: "POLICY", content, approved: true, updatedById: "synthetic-admin" },
            update: { content, approved: true, version: 1, updatedById: "synthetic-admin" } });
    });
    afterAll(async () => {
        if (original) await db.aiServiceKnowledgeEntry.upsert({ where, create: original, update: original });
        else await db.aiServiceKnowledgeEntry.deleteMany({ where: { environment: "PREVIEW", topic: "POLICY" } });
    });

    async function setCapacity(capacity: number) {
        await seedCatalog();
        const row = await db.classSchedule.update({ where: { id: classId }, data: { capacity } });
        await db.aiServiceClassPublication.update({ where: { id: classPublicationId },
            data: { sourceUpdatedAt: row.updatedAt, sourceDigest: classDigest(row) } });
    }

    it.each([1, 8, 99, 100])("selects the complete approved P4 with class capacity %i", async capacity => {
        await setCapacity(capacity);
        const row = await db.aiServiceKnowledgeEntry.findUniqueOrThrow({ where });
        const selected = await createTools(db, "PREVIEW", clock).selectApprovedGuidance!("POLICY_GENERAL");
        expect(selected).toBe(selectApprovedSentences("POLICY", row.content, "POLICY_GENERAL"));
        expect(selected).toContain("보호자 없이 아이들만 선생님과 함께 참여하는 수업이며, 한 반의 아동 정원은 기본 8명입니다.");
    });

    it.each([1, 8, 99, 100])("labels approved policy as general with class capacity %i", async capacity => {
        await setCapacity(capacity);
        const reply = await executeDecision({ verdict: "ALLOW", type: "POLICY", params: {} }, null, createTools(db, "PREVIEW", clock), signal(), clock);
        expect(reply).toEqual({ text: `일반 정책:\n${selectApprovedSentences("POLICY", content, "POLICY_GENERAL")}`, category: "GUIDANCE" });
        expect(reply.text).not.toContain("해당 클래스 정원");
    });

    it.each(["정원이 몇 명이에요?", "정원 몇 명까지예요?", "야호 수업 정원 알려주세요", "클래스의 정원 안내해 주세요"])("routes the actual capacity question %s to general policy", async question => {
        await setCapacity(99);
        const decision = decide(question);
        expect(decision).toEqual({ verdict: "ALLOW", type: "POLICY", params: { guidanceScope: "POLICY_GENERAL" } });
        if (decision.verdict !== "ALLOW") throw new Error("expected POLICY");
        const reply = await executeDecision(decision, null, createTools(db, "PREVIEW", clock), signal(), clock);
        expect(reply).toEqual({ text: `일반 정책:\n${selectApprovedSentences("POLICY", content, "POLICY_GENERAL")}`, category: "GUIDANCE" });
        expect(reply.text).not.toContain("99명");
        expect(reply.text).not.toContain("해당 클래스 정원");
    });

    it.each([1, 8, 99, 100])("keeps class capacity %i out of handoff while labeling the general policy", async capacity => {
        await setCapacity(capacity);
        const tools = wiredTools();
        const handoff = await executeDecision({ verdict: "ALLOW", type: "AVAILABILITY", params: { handle: classPublicationId } }, await freshSnapshot(), tools, signal(), clock);
        expect(handoff).toEqual({ text: GENERAL_HANDOFF, category: "HUMAN_HANDOFF" });
        expect(handoff.text).not.toContain("8명");
        expect(handoff.text).not.toContain("한 반의 아동 정원은 기본 8명입니다");
        expect(handoff.text).not.toContain(`${capacity}명`);
        expect(handoff.text).not.toMatch(/\d/);

        const policy = await executeDecision({ verdict: "ALLOW", type: "POLICY", params: { guidanceScope: "POLICY_GENERAL" } }, null, createTools(db, "PREVIEW", clock), signal(), clock);
        expect(policy).toEqual({ text: `일반 정책:\n${selectApprovedSentences("POLICY", content, "POLICY_GENERAL")}`, category: "GUIDANCE" });
        expect(policy.text).toMatch(/^일반 정책:\n/);
        expect(policy.text).toContain("한 반의 아동 정원은 기본 8명입니다");
        expect(policy.text).not.toContain("해당 클래스 정원");
    });
});

describe.sequential("synthetic repeated availability and disclosure boundaries", () => {
    it.each([
        [1, 8, 1], [8, 99, 8], [99, 100, 99], [100, 1, 100],
    ])("keeps every query UNKNOWN across synthetic capacity changes %j", async (...capacities) => {
        await seedCatalog();
        const tools = wiredTools();
        for (const capacity of capacities) {
            const row = await db.classSchedule.update({ where: { id: classId }, data: { capacity } });
            await db.aiServiceClassPublication.update({ where: { id: classPublicationId },
                data: { sourceUpdatedAt: row.updatedAt, sourceDigest: classDigest(row) } });
            const snapshot = await freshSnapshot();
            expect(await tools.execute({ name: "get_class_availability", args: { classHandle: classPublicationId } }, signal()))
                .toEqual({ kind: "AVAILABILITY", status: "UNKNOWN" });
            expect(await executeDecision({ verdict: "ALLOW", type: "AVAILABILITY", params: { handle: classPublicationId } }, snapshot, tools, signal(), clock))
                .toEqual({ text: GENERAL_HANDOFF, category: "HUMAN_HANDOFF" });
        }
    });

    it("does not expose counts in the availability DTO", async () => {
        await seedCatalog();
        expect(await wiredTools().execute({ name: "get_class_availability", args: { classHandle: classPublicationId } }, signal()))
            .toEqual({ kind: "AVAILABILITY", status: "UNKNOWN" });
    });
    it("does not put capacity or counts as raw snapshot fields", async () => {
        await seedCatalog();
        const item = (await freshSnapshot()).classes.find(value => value.handle === classPublicationId);
        expect(item).toBeDefined();
        expect(item).not.toHaveProperty("capacity");
        expect(item).not.toHaveProperty("_count");
        expect(item).not.toHaveProperty("reservedCount");
    });
    it("returns only handoff for the availability response", async () => {
        await seedCatalog();
        const reply = await executeDecision({ verdict: "ALLOW", type: "AVAILABILITY", params: { handle: classPublicationId } }, await freshSnapshot(), wiredTools(), signal(), clock);
        expect(reply).toEqual({ text: GENERAL_HANDOFF, category: "HUMAN_HANDOFF" });
    });
    it("returns only handoff when the execution snapshot query fails", async () => {
        await seedCatalog();
        const snapshot = await freshSnapshot();
        const tools: Tools = { ...wiredTools(), loadExecutionSnapshot: async () => { throw new Error("synthetic private count 73"); } };
        const reply = await executeDecision({ verdict: "ALLOW", type: "AVAILABILITY", params: { handle: classPublicationId } }, snapshot, tools, signal(), clock);
        expect(reply).toEqual({ text: GENERAL_HANDOFF, category: "HUMAN_HANDOFF" });
        expect(reply.text).not.toContain("73");
    });
});
