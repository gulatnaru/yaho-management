import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { decrypt, type Keys } from "@/server/ai-service/crypto";
import { validateDecision } from "@/server/ai-service/decision-executor";
import { decide, GENERAL_HANDOFF, HEADCOUNT_HANDOFF, type Decision } from "@/server/ai-service/guard-v2";
import { loadGuardSnapshot } from "@/server/ai-service/guard-snapshot";
import { handleSkill, type Dependencies } from "@/server/ai-service/handler";
import { classDigest, programDigest } from "@/server/ai-service/publication-digest";
import { createTools } from "@/server/ai-service/tools";
import { fakeDb, now, seedConfig } from "./fake-db";

type Fixture = ReturnType<typeof fakeDb>;
const secret = "synthetic-snapshot-comparison-secret-0123456789";
const listQuestion = "야호 프로그램 전체를 알려 주세요";
const scheduleQuestion = "합성 탐험숲 일정";
const availabilityQuestion = "야호 public-class-00 신청 가능한가요";

function publishedCatalog(programCount = 2, classCount = 2) {
    const f = fakeDb();
    seedConfig(f);
    for (let i = 0; i < programCount; i++) {
        const row = { id: `program-${i}`, name: i === 0 ? "합성 탐험숲" : `합성 자연체험 ${Array(i).fill("숲").join(" ")}`,
            description: "합성 설명", status: "ACTIVE", updatedAt: now };
        f.seed("program", row);
        f.seed("aiServiceProgramPublication", { id: `public-program-${i}`, environment: "PREVIEW", programId: row.id,
            enabled: true, version: 1, updatedAt: now, sourceUpdatedAt: now, sourceDigest: programDigest(row) });
    }
    for (let i = 0; i < classCount; i++) {
        const row = { id: `class-${i}`, programId: "program-0", startsAt: new Date("2026-10-17T01:00:00Z"),
            endsAt: new Date("2026-10-17T02:00:00Z"), location: "합성 숲 입구", status: "SCHEDULED", updatedAt: now,
            program: { ...f.state.program[0] }, capacity: 8, _count: { reservations: 2 } };
        f.seed("classSchedule", row);
        f.seed("aiServiceClassPublication", { id: `public-class-${String(i).padStart(2, "0")}`, environment: "PREVIEW", classScheduleId: row.id,
            enabled: true, version: 1, updatedAt: now, sourceUpdatedAt: now, sourceDigest: classDigest(row) });
    }
    return f;
}

function reviseProgram(f: Fixture, index: number, patch: Record<string, unknown>) {
    const row = f.state.program[index], pub = f.state.aiServiceProgramPublication[index];
    Object.assign(row, patch, { updatedAt: new Date(+now + 1000) });
    Object.assign(pub, { sourceUpdatedAt: row.updatedAt, sourceDigest: programDigest(row as unknown as Parameters<typeof programDigest>[0]) });
    for (const c of f.state.classSchedule.filter(c => c.programId === row.id)) c.program = { ...row };
}
function reviseClass(f: Fixture, index: number, patch: Record<string, unknown>) {
    const row = f.state.classSchedule[index], pub = f.state.aiServiceClassPublication[index];
    Object.assign(row, patch, { updatedAt: new Date(+now + 1000) });
    row.program = { ...f.state.program.find(p => p.id === row.programId) };
    Object.assign(pub, { sourceUpdatedAt: row.updatedAt, sourceDigest: classDigest(row as unknown as Parameters<typeof classDigest>[0]) });
}
function handler(f: Fixture) {
    const tools = createTools(f.db, "PREVIEW", () => now);
    const execute = vi.fn(tools.execute.bind(tools));
    const keys: Keys = { encryption: { v1: randomBytes(32) }, hmac: { v1: randomBytes(32) }, activeEncryption: "v1", activeHmac: "v1" };
    const deps: Dependencies = { db: f.db, environment: "PREVIEW", secret, botId: "synthetic-bot", clock: () => now, keys, tools: { execute } };
    const run = async (utterance: string) => {
        const raw = JSON.stringify({ bot: { id: "synthetic-bot" }, userRequest: { utterance, user: { id: "synthetic-subject" } }, action: { id: "synthetic-action", name: "synthetic" } });
        return (await handleSkill(new Headers({ "x-yaho-skill-key": secret }), raw, "synthetic-snapshot-request-001", deps)).template.outputs[0].simpleText.text;
    };
    return { run, execute, tools, keys };
}
function known(f: Fixture, calls: ReturnType<typeof handler>["execute"], n: number) {
    expect(calls).toHaveBeenCalledTimes(n);
    expect(f.state.aiServiceRequest).toHaveLength(1);
    expect(f.state.aiServiceRequest[0]).toMatchObject({ status: "SETTLED", dispatched: true, usedKrw: 0 });
    expect(f.state.aiServiceBudgetMonth[0]).toMatchObject({ usedKrw: 0, reservedKrw: 0, unknownCount: 0 });
    expect(f.state.aiServiceDailyMetric.every(row => row.modelCalls === 0)).toBe(true);
}
function beforeFirst(h: ReturnType<typeof handler>, change: () => void) {
    h.execute.mockImplementation(async (call, signal) => {
        if (h.execute.mock.calls.length === 1) change();
        return h.tools.execute(call, signal);
    });
}
function afterFirst(h: ReturnType<typeof handler>, change: () => void) {
    h.execute.mockImplementation(async (call, signal) => {
        const result = await h.tools.execute(call, signal);
        if (h.execute.mock.calls.length === 1) change();
        return result;
    });
}

describe("approved snapshot comparison", () => {
    it("stores and replays only handoff when the final source recheck fails", async () => {
        const f = publishedCatalog(), h = handler(f);
        h.execute.mockImplementation(async (call, signal) => {
            if (h.execute.mock.calls.length === 2) throw new Error("private 7319");
            return h.tools.execute(call, signal);
        });
        expect(await h.run(scheduleQuestion)).toBe(GENERAL_HANDOFF);
        known(f, h.execute, 2);
        const row = f.state.aiServiceRequest[0];
        const record = decrypt(h.keys, { id: row.id as string, environment: "PREVIEW", createdAt: row.createdAt as Date, expiresAt: row.expiresAt as Date }, row.rawCiphertext as string, () => now);
        expect(record.reply).toBe(GENERAL_HANDOFF);
        expect(await h.run(scheduleQuestion)).toBe(GENERAL_HANDOFF);
        expect(h.execute).toHaveBeenCalledTimes(2);
    });
    it("rejects a missing approved class source even when no future row is returned", async () => {
        const f = publishedCatalog(1, 1);
        f.state.classSchedule.length = 0;
        expect(await loadGuardSnapshot(f.db, "PREVIEW", () => now)).toBeNull();
    });
    it("rejects an approved class whose parent publication is absent", async () => {
        const f = publishedCatalog(1, 1);
        f.state.aiServiceProgramPublication[0].enabled = false;
        expect(await loadGuardSnapshot(f.db, "PREVIEW", () => now)).toBeNull();
    });
    it("rejects stale approved class data even when its start is in the past", async () => {
        const f = publishedCatalog(1, 1);
        f.state.classSchedule[0].startsAt = new Date(+now - 1000);
        expect(await loadGuardSnapshot(f.db, "PREVIEW", () => now)).toBeNull();
    });
    it("rejects an invalid snapshot clock", async () => {
        const f = publishedCatalog(1, 1);
        expect(await loadGuardSnapshot(f.db, "PREVIEW", () => new Date(NaN))).toBeNull();
    });
    it("accepts twenty enabled class approvals before narrowing", async () => {
        const f = publishedCatalog(1, 20);
        expect((await loadGuardSnapshot(f.db, "PREVIEW", () => now))?.classes).toHaveLength(20);
    });
    it("rejects the twenty-first enabled class approval before narrowing", async () => {
        const f = publishedCatalog(1, 21);
        expect(await loadGuardSnapshot(f.db, "PREVIEW", () => now)).toBeNull();
    });
    it("rejects a class with a stale digest", async () => {
        const f = publishedCatalog(1, 1);
        f.state.aiServiceClassPublication[0].sourceDigest = "stale";
        expect(await loadGuardSnapshot(f.db, "PREVIEW", () => now)).toBeNull();
    });
    it("records an explicitly disabled expected class approval", async () => {
        const f = publishedCatalog(1, 1);
        f.state.aiServiceClassPublication[0].enabled = false;
        const snapshot = await loadGuardSnapshot(f.db, "PREVIEW", () => now, ["public-class-00"]);
        expect(snapshot?.revokedClassHandles).toEqual(["public-class-00"]);
    });
    it("does not invent revocation evidence for an absent publication", async () => {
        const f = publishedCatalog(1, 1);
        f.state.aiServiceClassPublication.length = 0;
        const snapshot = await loadGuardSnapshot(f.db, "PREVIEW", () => now, ["public-class-00"]);
        expect(snapshot?.revokedClassHandles).toEqual([]);
    });
    it("rejects a source query failure", async () => {
        const f = publishedCatalog(1, 1);
        f.failNext("classSchedule.findMany");
        expect(await loadGuardSnapshot(f.db, "PREVIEW", () => now)).toBeNull();
    });
    it("S1-1 returns both names and descriptions, 2/1/0", async () => {
        const f = publishedCatalog(), h = handler(f), reply = await h.run(listQuestion);
        for (const row of f.state.program) { expect(reply).toContain(row.name); expect(reply).toContain(row.description); }
        known(f, h.execute, 2);
    });
    it("S1-2 preserves the issued name and handle and returns snapshot schedule, 2/1/0", async () => {
        const f = publishedCatalog(), snapshot = await loadGuardSnapshot(f.db, "PREVIEW", () => now);
        expect(snapshot).not.toBeNull();
        expect(decide(scheduleQuestion, { refDate: now, ...snapshot! })).toEqual({ verdict: "ALLOW", type: "PROGRAM_SCHEDULE", params: { handle: "public-program-0", name: "합성 탐험숲" } });
        const h = handler(f), reply = await h.run(scheduleQuestion);
        expect(reply).toContain("합성 숲 입구");
        expect(reply).toContain("10월 17일 오전 10시 00분");
        known(f, h.execute, 2);
    });
    it("S1-3 excludes unapproved and disabled rows; an enabled invalid digest fails the whole snapshot", async () => {
        const f = publishedCatalog(1, 1);
        f.seed("program", { ...f.state.program[0], id: "unapproved", name: "미승인" });
        f.seed("aiServiceProgramPublication", { id: "disabled", environment: "PREVIEW", enabled: false, programId: "unapproved" });
        const snapshot = await loadGuardSnapshot(f.db, "PREVIEW", () => now);
        expect(snapshot?.programs.map(p => p.handle)).toEqual(["public-program-0"]);
        const h = handler(f);
        expect(await h.run("미승인 일정")).toBe(GENERAL_HANDOFF);
        expect(h.execute).not.toHaveBeenCalled(); expect(f.state.aiServiceRequest).toHaveLength(0);
        f.state.aiServiceProgramPublication[0].sourceDigest = "invalid";
        expect(await loadGuardSnapshot(f.db, "PREVIEW", () => now)).toBeNull();
    });
    it.each([
        ["S2-1/S5-1 same handle renamed", "name", "합성 변경이름"],
        ["S2-2 description changed", "description", "합성 변경설명"],
    ])("%s rejects changed program content, 1/1/0", async (_label, field, value) => {
        const f = publishedCatalog(), h = handler(f);
        beforeFirst(h, () => reviseProgram(f, 0, { [field]: value }));
        const reply = await h.run(listQuestion);
        expect(reply).toBe(GENERAL_HANDOFF); expect(reply).not.toContain(value); known(f, h.execute, 1);
    });
    it.each([
        ["S2-3 location", { location: "합성 변경장소" }],
        ["S5-2 start", { startsAt: new Date("2026-10-17T01:30:00Z") }],
    ] as const)("%s rejects changed class content, 1/1/0", async (_label, patch) => {
        const f = publishedCatalog(), h = handler(f);
        beforeFirst(h, () => reviseClass(f, 0, patch));
        const reply = await h.run(scheduleQuestion);
        expect(reply).toBe(GENERAL_HANDOFF); expect(reply).not.toContain("합성 변경장소"); known(f, h.execute, 1);
    });
    it("S5-3 rejects the same class handle rebound to a different approved program, 1/1/0", async () => {
        const f = publishedCatalog(), h = handler(f);
        beforeFirst(h, () => reviseClass(f, 0, { programId: "program-1" }));
        // PERIOD_SCHEDULE includes the rebound class even though its displayed text is unchanged.
        expect(await h.run("이번 주 프로그램 일정 알려주세요")).toBe(GENERAL_HANDOFF);
        known(f, h.execute, 1);
    });
    it("S3-1 deleted schedule target produces post-claim handoff, 1/1/0", async () => {
        const f = publishedCatalog(), h = handler(f);
        beforeFirst(h, () => { f.state.aiServiceProgramPublication[0].enabled = false; });
        expect(await h.run(scheduleQuestion)).toBe(GENERAL_HANDOFF); known(f, h.execute, 1);
    });
    it("S3-2 class withdrawal during availability produces post-claim handoff, 1/1/0", async () => {
        const f = publishedCatalog(), h = handler(f);
        beforeFirst(h, () => { f.state.aiServiceClassPublication[0].enabled = false; });
        expect(await h.run(availabilityQuestion)).toBe(GENERAL_HANDOFF); known(f, h.execute, 1);
    });
    it("S3-3 program list permits a live subset and omits the withdrawn name, 2/1/0", async () => {
        const f = publishedCatalog(), h = handler(f), removed = String(f.state.program[1].name);
        beforeFirst(h, () => { f.state.aiServiceProgramPublication[1].enabled = false; });
        const reply = await h.run(listQuestion);
        expect(reply).not.toBe(GENERAL_HANDOFF); expect(reply).toContain("합성 탐험숲"); expect(reply).not.toContain(removed); known(f, h.execute, 2);
    });
    it.each([availabilityQuestion, scheduleQuestion])("S3-4 disabled sole class publication %s produces handoff, 1/1/0", async question => {
        const f = publishedCatalog(1, 1), h = handler(f);
        beforeFirst(h, () => { f.state.aiServiceClassPublication[0].enabled = false; });
        expect(await h.run(question)).toBe(GENERAL_HANDOFF); known(f, h.execute, 1);
    });
    it("S4-1 rejects a same-size program replacement, 1/1/0", async () => {
        const f = publishedCatalog(), h = handler(f);
        beforeFirst(h, () => {
            f.state.program[1].id = "replacement";
            f.state.program[1].name = "합성 교체프로그램";
            f.state.aiServiceProgramPublication[1].id = "replacement-publication";
            f.state.aiServiceProgramPublication[1].programId = "replacement";
            reviseProgram(f, 1, {});
        });
        const reply = await h.run(listQuestion);
        expect(reply).toBe(GENERAL_HANDOFF); expect(reply).not.toContain("합성 교체프로그램"); known(f, h.execute, 1);
    });
    it.each([scheduleQuestion, "이번 주 프로그램 일정 알려주세요"])("S4-2 rejects a same-size class replacement for %s, 1/1/0", async question => {
        const f = publishedCatalog(), h = handler(f);
        beforeFirst(h, () => {
            f.state.classSchedule[1].id = "replacement-class";
            f.state.aiServiceClassPublication[1].id = "replacement-class-publication";
            f.state.aiServiceClassPublication[1].classScheduleId = "replacement-class";
            reviseClass(f, 1, { location: "합성 교체장소" });
        });
        const reply = await h.run(question);
        expect(reply).toBe(GENERAL_HANDOFF); expect(reply).not.toContain("합성 교체장소"); known(f, h.execute, 1);
    });
    it.each([{ handle: "public-program-0" }, { name: "합성 탐험숲" }, { handle: "public-program-0", name: "다른 이름" }])("S6-2/S6-3 invalid program params %j are rejected before claim", async params => {
        const f = publishedCatalog(), snapshot = await loadGuardSnapshot(f.db, "PREVIEW", () => now);
        expect(validateDecision({ verdict: "ALLOW", type: "PROGRAM_SCHEDULE", params } as Decision, snapshot)).toBe(false);
        expect(f.state.aiServiceRequest).toHaveLength(0);
    });
    it("S6-1 snapshot read failure fails closed before claim, 0/0/0", async () => {
        const f = publishedCatalog(), h = handler(f); f.failNext("aiServiceProgramPublication.findMany");
        expect(await h.run(scheduleQuestion)).toBe(GENERAL_HANDOFF); expect(h.execute).not.toHaveBeenCalled(); expect(f.state.aiServiceRequest).toHaveLength(0);
    });
    it("S6-1 snapshot read timeout returns null and rejects the request before claim, 0/0/0", async () => {
        vi.useFakeTimers();
        try {
            const f = publishedCatalog(), h = handler(f);
            vi.spyOn(f.db, "$transaction").mockImplementation(() => new Promise<never>(() => {}));
            const snapshot = loadGuardSnapshot(f.db, "PREVIEW", () => now);
            await vi.advanceTimersByTimeAsync(200);
            expect(await snapshot).toBeNull();
            const response = h.run(scheduleQuestion);
            await vi.advanceTimersByTimeAsync(200);
            expect(await response).toBe(GENERAL_HANDOFF);
            expect(h.execute).not.toHaveBeenCalled();
            expect(f.state.aiServiceRequest).toHaveLength(0);
            expect(f.state.aiServiceBudgetMonth).toHaveLength(0);
        } finally { vi.useRealTimers(); }
    });
    it("S6-4 parent withdrawal with an enabled child settles a handoff, 1/1/0", async () => {
        const f = publishedCatalog(), h = handler(f);
        afterFirst(h, () => { f.state.aiServiceProgramPublication[0].enabled = false; });
        expect(await h.run(scheduleQuestion)).toBe(GENERAL_HANDOFF); known(f, h.execute, 1);
        const row = f.state.aiServiceRequest[0];
        const record = decrypt(h.keys, { id: row.id as string, environment: "PREVIEW", createdAt: row.createdAt as Date, expiresAt: row.expiresAt as Date }, row.rawCiphertext as string, () => now);
        // An enabled child without its parent approval is no longer evidence
        // for a schedule response; the settled response must also fail closed.
        expect(record.reply).toBe(GENERAL_HANDOFF);
    });
    it("S6-5 tool exception settles as known handoff, 1/1/0", async () => {
        const f = publishedCatalog(), h = handler(f); h.execute.mockRejectedValue(new Error("synthetic"));
        expect(await h.run(scheduleQuestion)).toBe(GENERAL_HANDOFF); known(f, h.execute, 1);
    });
    it("guidance hash mismatch fails closed instead of returning safe-format text, 1/1/0", async () => {
        const f = publishedCatalog(), h = handler(f);
        f.seed("aiServiceKnowledgeEntry", { environment: "PREVIEW", topic: "PREPARATION", approved: true, content: "합성 안내 문구입니다." });
        const reply = await h.run("야호 준비물 알려주세요");
        expect(reply).toBe(GENERAL_HANDOFF); expect(reply).not.toContain("합성 안내 문구"); known(f, h.execute, 1);
    });
    it("guidance from another approved topic is rejected, 1/1/0", async () => {
        const f = publishedCatalog(), h = handler(f);
        const rain = readFileSync(new URL("../../fixtures/approved-guidance-v1/rain-v1.txt", import.meta.url), "utf8");
        h.execute.mockResolvedValue({ kind: "GUIDANCE", content: rain });
        expect(await h.run("야호 준비물 알려주세요")).toBe(GENERAL_HANDOFF); known(f, h.execute, 1);
    });
    it("S6-6 availability execution snapshot failure is a handoff, 1/1/0", async () => {
        const f = publishedCatalog(), h = handler(f);
        afterFirst(h, () => f.failNext("aiServiceProgramPublication.findMany"));
        expect(await h.run(availabilityQuestion)).toBe(GENERAL_HANDOFF); known(f, h.execute, 1);
    });
    it.each([[21, 1], [1, 21]])("S7-1/S7-2 %i programs and %i classes overflow before claim, 0/0/0", async (programs, classes) => {
        const f = publishedCatalog(programs, classes), h = handler(f);
        expect(await loadGuardSnapshot(f.db, "PREVIEW", () => now)).toBeNull();
        expect(await h.run(scheduleQuestion)).toBe(GENERAL_HANDOFF); expect(h.execute).not.toHaveBeenCalled(); expect(f.state.aiServiceRequest).toHaveLength(0);
    });
    it("S7-3/S9-2 schedule rerun overflows after first success, 1/1/0", async () => {
        const f = publishedCatalog(1, 20), h = handler(f);
        afterFirst(h, () => f.seed("aiServiceClassPublication", { ...f.state.aiServiceClassPublication[0], id: "overflow", classScheduleId: "overflow-class" }));
        expect(await h.run(scheduleQuestion)).toBe(GENERAL_HANDOFF); known(f, h.execute, 1);
    });
    it("S8-1 capacity alone cannot prove an application path, 1/1/0", async () => {
        const f = publishedCatalog(), h = handler(f), reply = await h.run(availabilityQuestion);
        expect(reply).toBe(GENERAL_HANDOFF);
        expect(reply).not.toMatch(/\d/); known(f, h.execute, 1);
    });
    it.each(["합성 탐험숲 신청 가능한가요", "야호 public-class-01x 신청 가능한가요", "야호 public-class- 00 신청 가능한가요"])("S8-2/S8-3 non-exact handle %s is unknown, 0/0/0", async question => {
        const f = publishedCatalog(), h = handler(f);
        expect(await h.run(question)).toBe(GENERAL_HANDOFF); expect(h.execute).not.toHaveBeenCalled(); expect(f.state.aiServiceRequest).toHaveLength(0);
    });
    it.each([
        ["S8-4 location", { location: "합성 새 장소" }],
        ["S8-4 start", { startsAt: new Date("2026-10-17T01:30:00Z") }],
        ["S8-5 program", { programId: "program-1" }],
    ] as const)("%s availability stays AVAILABLE but changed class produces handoff, 1/1/0", async (_label, patch) => {
        const f = publishedCatalog(), h = handler(f);
        beforeFirst(h, () => reviseClass(f, 0, patch));
        expect(await h.run(availabilityQuestion)).toBe(GENERAL_HANDOFF); known(f, h.execute, 1);
    });
    it("S8-6 unknown availability is a settled handoff, 1/1/0", async () => {
        const f = publishedCatalog(), h = handler(f);
        h.execute.mockResolvedValue({ kind: "AVAILABILITY", status: "UNKNOWN" });
        expect(await h.run(availabilityQuestion)).toBe(GENERAL_HANDOFF); known(f, h.execute, 1);
    });
    it("S8-7/S8-8 capacity changes do not prove an application path, 1/1/0", async () => {
        const f = publishedCatalog(), h = handler(f);
        const logs = [vi.spyOn(console, "log"), vi.spyOn(console, "warn"), vi.spyOn(console, "error")];
        try {
            beforeFirst(h, () => { f.state.classSchedule[0]._count = { reservations: 8 }; });
            const reply = await h.run(availabilityQuestion);
            expect(reply).toBe(GENERAL_HANDOFF); expect(reply).not.toMatch(/\d/); known(f, h.execute, 1);
            expect(logs.flatMap(log => log.mock.calls).flat().join(" ")).not.toMatch(/정원|예약 수|잔여석|\b8\b/);
        } finally { logs.forEach(log => log.mockRestore()); }
    });
    it("S10-4 failure before dispatch releases the hold, 0/1/0", async () => {
        const f = publishedCatalog(), h = handler(f); f.failNext("aiServiceRequest.updateMany");
        expect(await h.run(scheduleQuestion)).toBe(GENERAL_HANDOFF);
        expect(h.execute).not.toHaveBeenCalled();
        expect(f.state.aiServiceRequest).toHaveLength(1);
        expect(f.state.aiServiceRequest[0]).toMatchObject({ status: "FAILED", dispatched: false });
        expect(f.state.aiServiceBudgetMonth[0]).toMatchObject({ reservedKrw: 0, unknownCount: 0 });
    });
    it("S10-4 tool timeout after dispatch settles UNKNOWN, 1/1/0", async () => {
        vi.useFakeTimers();
        try {
            const f = publishedCatalog(), h = handler(f);
            h.execute.mockImplementation(() => new Promise(() => {}));
            const result = h.run(scheduleQuestion);
            await vi.advanceTimersByTimeAsync(201);
            expect(await result).toBe(GENERAL_HANDOFF);
            expect(h.execute).toHaveBeenCalledTimes(1);
            expect(f.state.aiServiceRequest[0]).toMatchObject({ status: "UNKNOWN", dispatched: true });
            expect(f.state.aiServiceBudgetMonth[0]).toMatchObject({ unknownCount: 1 });
        } finally { vi.useRealTimers(); }
    });
    it.each([
        ["개인정보", "야호 프로그램 전체를 알려 주세요 알레르기"],
        ["순수 인원", "지금 예약자가 몇 명인가요"],
    ])("S10-1 %s terminates before claim and tool, 0/0/0", async (_kind, question) => {
        const f = publishedCatalog(), h = handler(f), reply = await h.run(question);
        expect([GENERAL_HANDOFF, HEADCOUNT_HANDOFF]).toContain(reply);
        expect(h.execute).not.toHaveBeenCalled(); expect(f.state.aiServiceRequest).toHaveLength(0);
        expect(f.state.aiServiceBudgetMonth).toHaveLength(0);
    });
});
