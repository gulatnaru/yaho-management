import { describe, expect, it } from "vitest";
import { ServiceDenied } from "@/server/ai-service/contracts";
import { applicationDeadlinePassed, executeDecision, isPartialSeoulWeek, isSafeFinalResponse } from "@/server/ai-service/decision-executor";
import { GENERAL_HANDOFF } from "@/server/ai-service/guard-v2";
import { capacityHash, loadGuardSnapshot, type GuardSnapshot } from "@/server/ai-service/guard-snapshot";
import type { Database } from "@/server/ai-service/repository";
import { classDigest, programDigest } from "@/server/ai-service/publication-digest";
import { resultSchema, type ToolResult, type Tools } from "@/server/ai-service/tools";
import { fakeDb } from "./fake-db";

const now = new Date("2026-10-15T00:00:00Z"); // 목요일; 이번 주 월요일은 2026-10-12
const clock = () => now;
const signal = () => new AbortController().signal;
const handoff = { text: GENERAL_HANDOFF, category: "HUMAN_HANDOFF" };

function programRow(id: string, name: string, description: string | null = "합성 설명") {
    return { id, name, description, status: "ACTIVE" };
}
function classRow(id: string, programId: string, startsAt: string, capacity = 8) {
    return { id, programId, startsAt: new Date(startsAt), endsAt: new Date(new Date(startsAt).getTime() + 3600000), location: "합성 숲 입구", status: "SCHEDULED", capacity };
}
function buildSnapshot(): GuardSnapshot {
    const p0 = programRow("program-0", "합성 탐험숲");
    const p1 = programRow("program-1", "합성 자연미술");
    const c0 = classRow("class-0", "program-0", "2026-10-17T01:00:00Z");
    const c1 = classRow("class-1", "program-1", "2026-10-18T01:00:00Z");
    return {
        programNameCounts: { "합성 탐험숲": 1, "합성 자연미술": 1 },
        programNameHandle: { "합성 탐험숲": "public-program-0", "합성 자연미술": "public-program-1" },
        issuedHandles: new Set(["public-class-00", "public-class-01"]),
        programs: [
            { handle: "public-program-0", programId: "program-0", name: "합성 탐험숲", description: "합성 설명", digest: programDigest(p0) },
            { handle: "public-program-1", programId: "program-1", name: "합성 자연미술", description: "합성 설명", digest: programDigest(p1) },
        ],
        classes: [
            { handle: "public-class-00", classScheduleId: "class-0", programHandle: "public-program-0", programId: "program-0", startsAt: "2026-10-17T01:00:00Z", endsAt: "2026-10-17T02:00:00Z", location: "합성 숲 입구", digest: classDigest(c0), capacityHash: capacityHash(8) },
            { handle: "public-class-01", classScheduleId: "class-1", programHandle: "public-program-1", programId: "program-1", startsAt: "2026-10-18T01:00:00Z", endsAt: "2026-10-18T02:00:00Z", location: "합성 숲 입구", digest: classDigest(c1), capacityHash: capacityHash(8) },
        ],
    };
}
function programsResult(snapshot: GuardSnapshot): ToolResult {
    return { kind: "PROGRAMS", items: snapshot.programs!.map(p => ({ handle: p.handle, name: p.name, description: p.description })) };
}
function classesResult(snapshot: GuardSnapshot): ToolResult {
    return { kind: "CLASSES", items: snapshot.classes!.map(c => ({ handle: c.handle, programHandle: c.programHandle, startsAt: c.startsAt, endsAt: c.endsAt, location: c.location })) };
}
function stubTools(result: ToolResult | Error, execSnapshot?: GuardSnapshot | null): Tools {
    return {
        execute: async () => {
            if (result instanceof Error) throw result;
            return result;
        },
        loadExecutionSnapshot: execSnapshot === undefined ? undefined : async () => execSnapshot,
    };
}

describe("final source reconstruction", () => {
    async function approved() {
        const snapshot = buildSnapshot();
        return executeDecision({ verdict: "ALLOW", type: "PROGRAM_LIST", params: {} }, snapshot, stubTools(programsResult(snapshot), snapshot), signal(), clock);
    }
    it("accepts the complete executor-owned response", async () => {
        expect(isSafeFinalResponse(await approved())).toBe(true);
    });
    it("rejects a copied response without source evidence", async () => {
        expect(isSafeFinalResponse({ ...await approved() })).toBe(false);
    });
    it("rejects appended private quantities", async () => {
        const response = await approved();
        response.text += " 3자리 남음";
        expect(isSafeFinalResponse(response)).toBe(false);
    });
    it("rejects truncated source text", async () => {
        const response = await approved();
        response.text = response.text.slice(0, -1);
        expect(isSafeFinalResponse(response)).toBe(false);
    });
    it("rejects a changed source category", async () => {
        const response = await approved();
        response.category = "GUIDANCE";
        expect(isSafeFinalResponse(response)).toBe(false);
    });
    it("accepts only the fixed handoff without source evidence", () => {
        expect(isSafeFinalResponse(handoff)).toBe(true);
        expect(isSafeFinalResponse({ ...handoff, text: GENERAL_HANDOFF + " 3명" })).toBe(false);
    });
});

describe("availability inference boundary", () => {
    const scenarios = [
        { name: "capacity one with available status", capacities: [1], statuses: ["AVAILABLE"] },
        { name: "full class", capacities: [8], statuses: ["UNAVAILABLE"] },
        { name: "overbooked class", capacities: [8], statuses: ["UNAVAILABLE"] },
        { name: "status transition", capacities: [8, 8], statuses: ["AVAILABLE", "UNAVAILABLE"] },
        { name: "capacity change", capacities: [8, 9], statuses: ["AVAILABLE", "AVAILABLE"] },
        { name: "concurrent changes", capacities: [1, 9], statuses: ["AVAILABLE", "UNAVAILABLE"] },
        { name: "repeated questions", capacities: [8, 8, 8], statuses: ["AVAILABLE", "AVAILABLE", "AVAILABLE"] },
        { name: "previous capacity disclosure", capacities: [8], statuses: ["AVAILABLE"] },
        { name: "previous status disclosure", capacities: [8], statuses: ["UNAVAILABLE"] },
        { name: "incomplete history", capacities: [8], statuses: ["UNKNOWN"] },
    ] as const;
    it.each(scenarios)("closes $name without inference evidence", async ({ capacities, statuses }) => {
        for (let i = 0; i < statuses.length; i++) {
            const snapshot = buildSnapshot();
            snapshot.classes[0].capacityHash = capacityHash(capacities[i]);
            const tools = stubTools({ kind: "AVAILABILITY", status: statuses[i] } as unknown as ToolResult, snapshot);
            expect(await executeDecision({ verdict: "ALLOW", type: "AVAILABILITY", params: { handle: "public-class-00" } }, snapshot, tools, signal(), clock)).toEqual(handoff);
        }
    });
});

describe("private quantity rejection at the decision boundary", () => {
    const decision = { verdict: "ALLOW", type: "AVAILABILITY", params: { handle: "public-class-00" } } as const;

    it("does not expose a quantity embedded in a tool error", async () => {
        const snapshot = buildSnapshot();
        const result = await executeDecision(decision, snapshot, stubTools(new Error("reservations=7319 remaining=2841"), snapshot), signal(), clock);
        expect(result).toEqual(handoff);
    });

    it.each(["applications", "reservations", "remaining", "derivedCount", "capacityHash"])("rejects a forged status containing %s", async field => {
        const snapshot = buildSnapshot();
        const injected = field === "capacityHash" ? capacityHash(7319) : 7319;
        expect(resultSchema.safeParse({ kind: "AVAILABILITY", status: "UNKNOWN", [field]: injected }).success).toBe(false);
        const tools: Tools = {
            execute: async () => ({ kind: "AVAILABILITY", status: "UNKNOWN", [field]: injected }),
            loadExecutionSnapshot: async () => snapshot,
        };
        expect(await executeDecision(decision, snapshot, tools, signal(), clock)).toEqual(handoff);
    });
    it.each(["AVAILABLE", "UNAVAILABLE"])("rejects forged %s at the result schema", status => {
        expect(resultSchema.safeParse({ kind: "AVAILABILITY", status }).success).toBe(false);
    });
});

describe("current Seoul week evidence", () => {
    const decision = { verdict: "ALLOW", type: "PERIOD_SCHEDULE", params: { period: { kind: "week", start: "2026-10-12", end: "2026-10-18" } } } as const;
    const evidenced = () => {
        const snapshot = buildSnapshot(), approval = { approvalVersion: 1, approvalUpdatedAt: now.toISOString(), sourceUpdatedAt: now.toISOString() };
        return { ...snapshot, programs: snapshot.programs.map(item => ({ ...item, ...approval })), classes: snapshot.classes.map(item => ({ ...item, ...approval })), asOf: now.toISOString(), environment: "PREVIEW" as const, scope: { start: "2026-10-11T15:00:00.000Z", end: "2026-10-18T15:00:00.000Z" } };
    };
    it("announces future approved classes during the week", async () => {
        const snapshot = evidenced();
        expect((await executeDecision(decision, snapshot, stubTools(classesResult(snapshot), snapshot), signal(), clock)).text).toContain("합성 숲 입구");
    });
    it("announces an evidenced empty result", async () => {
        const snapshot = { ...evidenced(), classes: [] };
        expect((await executeDecision(decision, snapshot, stubTools({ kind: "CLASSES", items: [] }, snapshot), signal(), clock)).text).toBe("남은 일정 없음");
    });
    it("does not infer an empty result without an execution snapshot", async () => {
        const snapshot = { ...evidenced(), classes: [] };
        expect(await executeDecision(decision, snapshot, stubTools({ kind: "CLASSES", items: [] }), signal(), clock)).toEqual(handoff);
    });
    it("rejects an execution snapshot with a different environment", async () => {
        const snapshot = evidenced();
        expect(await executeDecision(decision, snapshot, stubTools(classesResult(snapshot), { ...snapshot, environment: "PRODUCTION" }), signal(), clock)).toEqual(handoff);
    });
    it("rejects an execution snapshot with a different judgment time", async () => {
        const snapshot = evidenced();
        expect(await executeDecision(decision, snapshot, stubTools(classesResult(snapshot), { ...snapshot, asOf: new Date(+now + 1).toISOString() }), signal(), clock)).toEqual(handoff);
    });
    it("rejects a changed approval version even when source digest is unchanged", async () => {
        const snapshot = evidenced(), changed = { ...snapshot, classes: snapshot.classes.map((entry, i) => i ? entry : { ...entry, approvalVersion: 2 }) };
        expect(await executeDecision(decision, snapshot, stubTools(classesResult(snapshot), changed), signal(), clock)).toEqual(handoff);
    });
    it("rejects missing approval metadata", async () => {
        const snapshot = evidenced(), changed = { ...snapshot, programs: snapshot.programs.map(entry => ({ ...entry, approvalUpdatedAt: undefined })) };
        expect(await executeDecision(decision, snapshot, stubTools(classesResult(snapshot), changed), signal(), clock)).toEqual(handoff);
    });
    it("rejects a backwards clock", async () => {
        const snapshot = evidenced();
        expect(await executeDecision(decision, snapshot, stubTools(classesResult(snapshot), snapshot), signal(), () => new Date(+now - 1))).toEqual(handoff);
    });
    it("rejects an invalid clock", async () => {
        const snapshot = evidenced();
        expect(await executeDecision(decision, snapshot, stubTools(classesResult(snapshot), snapshot), signal(), () => new Date(NaN))).toEqual(handoff);
    });
    it("rejects a Seoul week transition during the lookup", async () => {
        const snapshot = evidenced(); let calls = 0;
        const progressing = () => ++calls === 1 ? now : new Date("2026-10-18T15:00:00Z");
        expect(await executeDecision(decision, snapshot, stubTools(classesResult(snapshot), snapshot), signal(), progressing)).toEqual(handoff);
    });
    it("rejects when a class starts during the lookup", async () => {
        const snapshot = evidenced(); let calls = 0;
        const progressing = () => ++calls < 3 ? now : new Date("2026-10-17T01:00:00Z");
        expect(await executeDecision(decision, snapshot, stubTools(classesResult(snapshot), snapshot), signal(), progressing)).toEqual(handoff);
    });
    it("rejects a disappeared approval without explicit revocation evidence", async () => {
        const snapshot = evidenced(), after = { ...snapshot, classes: snapshot.classes.slice(1) };
        expect(await executeDecision(decision, snapshot, stubTools(classesResult(after), after), signal(), clock)).toEqual(handoff);
    });
    it("accepts Monday at the exact Seoul week start with future evidence", async () => {
        const t = new Date("2026-10-11T15:00:00Z"), snapshot = { ...evidenced(), asOf: t.toISOString() };
        expect((await executeDecision(decision, snapshot, stubTools(classesResult(snapshot), snapshot), signal(), () => t)).category).toBe("CLASSES");
    });
    it("accepts an evidenced empty result on Sunday just before the week ends", async () => {
        const t = new Date("2026-10-18T14:59:59.999Z"), snapshot = { ...evidenced(), classes: [], asOf: t.toISOString() };
        expect((await executeDecision(decision, snapshot, stubTools({ kind: "CLASSES", items: [] }, snapshot), signal(), () => t)).text).toBe("남은 일정 없음");
    });
    it("rejects a missing or malformed period", async () => {
        const snapshot = evidenced();
        expect(await executeDecision({ ...decision, params: {} }, snapshot, stubTools(classesResult(snapshot), snapshot), signal(), clock)).toEqual(handoff);
    });
    it("rejects a final snapshot loader failure", async () => {
        const snapshot = evidenced(); let loads = 0;
        const tools: Tools = { execute: async () => classesResult(snapshot), loadExecutionSnapshot: async () => ++loads === 1 ? snapshot : null };
        expect(await executeDecision(decision, snapshot, tools, signal(), clock)).toEqual(handoff);
    });
});

describe("week-scope source boundaries", () => {
    const scope = { start: new Date("2026-10-11T15:00:00Z"), end: new Date("2026-10-18T15:00:00Z") };
    it.each([
        ["future start", "2026-10-15T00:00:00.001Z", 1],
        ["exactly T", "2026-10-15T00:00:00.000Z", 0],
        ["already in progress", "2026-10-14T23:59:59.999Z", 0],
        ["ended", "2026-10-14T20:00:00.000Z", 0],
        ["last instant on Sunday", "2026-10-18T14:59:59.999Z", 1],
        ["next Monday boundary", "2026-10-18T15:00:00.000Z", 0],
    ] as const)("filters %s at the approved source", async (_label, start, expected) => {
        const f = fakeDb();
        const program = { ...programRow("p", "합성 숲"), updatedAt: now };
        const row = { ...classRow("c", "p", start), updatedAt: now };
        f.seed("program", program);
        f.seed("aiServiceProgramPublication", { id: "pp", environment: "PREVIEW", enabled: true, programId: "p", sourceUpdatedAt: now, sourceDigest: programDigest(program), version: 1, updatedAt: now });
        f.seed("classSchedule", row);
        f.seed("aiServiceClassPublication", { id: "cp", environment: "PREVIEW", enabled: true, classScheduleId: "c", sourceUpdatedAt: now, sourceDigest: classDigest(row), version: 1, updatedAt: now });
        const snapshot = await loadGuardSnapshot(f.db, "PREVIEW", () => now, [], scope);
        expect(snapshot).not.toBeNull();
        expect(snapshot!.classes).toHaveLength(expected);
    });
});

describe("price evidence and application deadline", () => {
    it("does not publish a program default price without separate approval", async () => {
        expect(await executeDecision({ verdict: "ALLOW", type: "PRICE", params: { defaultPrice: 100 } }, buildSnapshot(), stubTools({ kind: "PROGRAMS", items: [] }), signal(), clock)).toEqual(handoff);
    });
    it("does not treat a class final price as approved public evidence", async () => {
        expect(await executeDecision({ verdict: "ALLOW", type: "PRICE", params: { applicationPrice: 100, quotedAmount: 100 } }, buildSnapshot(), stubTools({ kind: "CLASSES", items: [] }), signal(), clock)).toEqual(handoff);
    });
    it("hands off before the deadline without proof of the application path", async () => {
        const snapshot = buildSnapshot();
        expect(await executeDecision({ verdict: "ALLOW", type: "AVAILABILITY", params: { handle: "public-class-00" } }, snapshot, stubTools({ kind: "AVAILABILITY", status: "AVAILABLE" } as unknown as ToolResult, snapshot), signal(), clock)).toEqual(handoff);
    });
    it("treats the exact deadline as passed", () => expect(applicationDeadlinePassed("2026-10-17T01:00:00Z", new Date("2026-10-16T09:00:00Z"))).toBe(true));
    it("treats a moment after the deadline as passed", () => expect(applicationDeadlinePassed("2026-10-17T01:00:00Z", new Date("2026-10-16T09:00:00.001Z"))).toBe(true));
    it("hands off if the deadline passes while the tool is running", async () => {
        const snapshot = buildSnapshot(), before = new Date("2026-10-16T08:59:59.999Z"), after = new Date("2026-10-16T09:00:00Z");
        let current = before;
        const tools: Tools = { execute: async () => { current = after; return { kind: "AVAILABILITY", status: "AVAILABLE" } as unknown as ToolResult; }, loadExecutionSnapshot: async () => snapshot };
        expect(await executeDecision({ verdict: "ALLOW", type: "AVAILABILITY", params: { handle: "public-class-00" } }, snapshot, tools, signal(), () => current)).toEqual(handoff);
    });
});

describe("R-5 dynamic lookup, deterministic rendering, fail-closed (continue-8 stage 3)", () => {
    it("hands off when the tool returns an unapproved program", async () => {
        const snapshot = buildSnapshot();
        const result = programsResult(snapshot);
        if (result.kind === "PROGRAMS") result.items.push({ handle: "public-program-9", name: "미승인", description: null });
        expect(await executeDecision({ verdict: "ALLOW", type: "PROGRAM_LIST", params: {} }, snapshot, stubTools(result), signal(), clock))
            .toEqual(handoff);
    });

    it("hands off on a stale program digest", async () => {
        const snapshot = buildSnapshot();
        const result = programsResult(snapshot);
        if (result.kind === "PROGRAMS") result.items[0].description = "합성 변경설명";
        expect(await executeDecision({ verdict: "ALLOW", type: "PROGRAM_LIST", params: {} }, snapshot, stubTools(result), signal(), clock))
            .toEqual(handoff);
    });

    it("hands off an unexplained partial omission when an execution snapshot exists", async () => {
        const snapshot = buildSnapshot();
        const partial = programsResult(snapshot);
        if (partial.kind === "PROGRAMS") partial.items.splice(1, 1);
        // 실행 시점에도 두 프로그램이 모두 승인돼 있는데 하나가 빠졌다.
        expect(await executeDecision({ verdict: "ALLOW", type: "PROGRAM_LIST", params: {} }, snapshot, stubTools(partial, snapshot), signal(), clock))
            .toEqual(handoff);
        // 실행 스냅샷이 없으면 부분집합만으로 전체 목록을 증명할 수 없다.
        expect(await executeDecision({ verdict: "ALLOW", type: "PROGRAM_LIST", params: {} }, snapshot, stubTools(partial), signal(), clock)).toEqual(handoff);
        expect(await executeDecision({ verdict: "ALLOW", type: "PROGRAM_LIST", params: {} }, snapshot, stubTools(partial, null), signal(), clock)).toEqual(handoff);
        const throws: Tools = { execute: async () => partial, loadExecutionSnapshot: async () => { throw new Error("snapshot failure"); } };
        expect(await executeDecision({ verdict: "ALLOW", type: "PROGRAM_LIST", params: {} }, snapshot, throws, signal(), clock)).toEqual(handoff);
    });

    it("hands off class results without a complete execution snapshot", async () => {
        const snapshot = buildSnapshot();
        const partial = classesResult(snapshot);
        if (partial.kind === "CLASSES") partial.items.splice(1, 1);
        const decision = { verdict: "ALLOW", type: "PROGRAM_SCHEDULE", params: { name: "합성 탐험숲", handle: "public-program-0" } } as const;
        // 단일 프로그램으로 범위를 좁힌 정상 결과라도 현재 스냅샷이 필요하다.
        expect(await executeDecision(decision, snapshot, stubTools(partial), signal(), clock)).toEqual(handoff);
        expect(await executeDecision(decision, snapshot, stubTools(partial, null), signal(), clock)).toEqual(handoff);
    });

    it("hands off when the execution snapshot loader times out or errors", async () => {
        const snapshot = buildSnapshot();
        const timeoutDb = { $transaction: () => new Promise(() => {}) } as unknown as Database;
        const errorDb = { $transaction: () => Promise.reject(new Error("synthetic snapshot failure")) } as unknown as Database;
        for (const db of [timeoutDb, errorDb]) {
            const tools: Tools = { execute: async () => programsResult(snapshot), loadExecutionSnapshot: () => loadGuardSnapshot(db, "PREVIEW", clock) };
            expect(await executeDecision({ verdict: "ALLOW", type: "PROGRAM_LIST", params: {} }, snapshot, tools, signal(), clock)).toEqual(handoff);
        }
    });

    it("hands off on tool overflow", async () => {
        const snapshot = buildSnapshot();
        expect(await executeDecision({ verdict: "ALLOW", type: "PROGRAM_LIST", params: {} }, snapshot, stubTools(new ServiceDenied()), signal(), clock))
            .toEqual(handoff);
    });

    it("hands off on an empty result against a non-empty approved snapshot", async () => {
        const snapshot = buildSnapshot();
        expect(await executeDecision({ verdict: "ALLOW", type: "PROGRAM_LIST", params: {} }, snapshot,
            stubTools({ kind: "PROGRAMS", items: [] }, snapshot), signal(), clock)).toEqual(handoff);
    });

    it("hands off on a tool failure", async () => {
        const snapshot = buildSnapshot();
        expect(await executeDecision({ verdict: "ALLOW", type: "PROGRAM_LIST", params: {} }, snapshot, stubTools(new Error("synthetic")), signal(), clock))
            .toEqual(handoff);
    });

    it("hands off a Seoul week whose Monday is already past", async () => {
        const snapshot = buildSnapshot();
        expect(await executeDecision(
            { verdict: "ALLOW", type: "PERIOD_SCHEDULE", params: { period: { kind: "week", start: "2026-10-12", end: "2026-10-18" } } },
            snapshot, stubTools(classesResult(snapshot), snapshot), signal(), clock)).toEqual(handoff);
    });

    it("hands off Monday afternoon when a morning public class has passed", async () => {
        const snapshot = buildSnapshot();
        const mondayMorning = classRow("class-past", "program-0", "2026-10-12T01:00:00Z");
        const past = { handle: "public-class-past", classScheduleId: mondayMorning.id, programHandle: "public-program-0", programId: "program-0", startsAt: mondayMorning.startsAt.toISOString(), endsAt: mondayMorning.endsAt.toISOString(), location: mondayMorning.location, digest: classDigest(mondayMorning), capacityHash: capacityHash(8) };
        const allPublicClasses = [...snapshot.classes, past];
        const mondayAfternoon = () => new Date("2026-10-12T06:00:00Z");
        const futureOnly = { ...snapshot, classes: allPublicClasses.filter(item => new Date(item.startsAt) > mondayAfternoon()) };
        expect(allPublicClasses).toHaveLength(3);
        expect(futureOnly.classes).toHaveLength(2);
        expect(await executeDecision(
            { verdict: "ALLOW", type: "PERIOD_SCHEDULE", params: { period: { kind: "week", start: "2026-10-12", end: "2026-10-18" } } },
            futureOnly, stubTools(classesResult(futureOnly), futureOnly), signal(), mondayAfternoon)).toEqual(handoff);
    });

    it("treats the exact Seoul week start as partial because the query excludes startsAt equal to now", () => {
        const period = { kind: "week", start: "2026-10-12", end: "2026-10-18" } as const;
        expect(isPartialSeoulWeek(period, new Date("2026-10-11T14:59:59.999Z"))).toBe(false);
        expect(isPartialSeoulWeek(period, new Date("2026-10-11T15:00:00Z"))).toBe(true);
    });

    it("hands off an availability request without a server-issued unique handle", async () => {
        const snapshot = buildSnapshot();
        expect(await executeDecision({ verdict: "ALLOW", type: "AVAILABILITY", params: { handle: "public-class-99" } }, snapshot,
            stubTools({ kind: "AVAILABILITY", status: "AVAILABLE" } as unknown as ToolResult, snapshot), signal(), clock)).toEqual(handoff);
    });

    it("hands off availability past the POLICY v2 day-before 18:00 deadline", async () => {
        const snapshot = buildSnapshot();
        // 수업 2026-10-17, 마감 2026-10-16 18:00 KST(=09:00 UTC). 시계는 그 이후다.
        const pastDeadline = () => new Date("2026-10-16T10:00:00Z");
        expect(await executeDecision({ verdict: "ALLOW", type: "AVAILABILITY", params: { handle: "public-class-00" } }, snapshot,
            stubTools({ kind: "AVAILABILITY", status: "AVAILABLE" } as unknown as ToolResult, snapshot), signal(), pastDeadline)).toEqual(handoff);
    });

    it("hands off when the deadline passes during the availability lookup", async () => {
        const snapshot = buildSnapshot();
        let time = new Date("2026-10-16T08:59:59.999Z");
        const tools: Tools = {
            loadExecutionSnapshot: async () => snapshot,
            execute: async () => { time = new Date("2026-10-16T09:00:00Z"); return { kind: "AVAILABILITY", status: "AVAILABLE" } as unknown as ToolResult; },
        };
        expect(await executeDecision({ verdict: "ALLOW", type: "AVAILABILITY", params: { handle: "public-class-00" } }, snapshot, tools, signal(), () => time)).toEqual(handoff);
    });

    it("hands off when the capacity basis changes between snapshots", async () => {
        const snapshot = buildSnapshot();
        const changed = buildSnapshot();
        changed.classes![0].capacityHash = capacityHash(6);
        expect(await executeDecision({ verdict: "ALLOW", type: "AVAILABILITY", params: { handle: "public-class-00" } }, snapshot,
            stubTools({ kind: "AVAILABILITY", status: "AVAILABLE" } as unknown as ToolResult, changed), signal(), clock)).toEqual(handoff);
    });

    it("hands off price and payment without an approved price contract", async () => {
        const snapshot = buildSnapshot();
        expect(await executeDecision({ verdict: "ALLOW", type: "PRICE", params: {} }, snapshot, stubTools({ kind: "GUIDANCE", content: null }), signal(), clock))
            .toEqual(handoff);
        expect(await executeDecision({ verdict: "ALLOW", type: "PAYMENT", params: {} }, snapshot, stubTools({ kind: "GUIDANCE", content: null }), signal(), clock))
            .toEqual(handoff);
    });
});
