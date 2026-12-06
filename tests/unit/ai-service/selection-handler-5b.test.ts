import { randomBytes } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { decrypt } from "@/server/ai-service/crypto";
import { GENERAL_HANDOFF } from "@/server/ai-service/guard-v2";
import { handleSkill, type Dependencies } from "@/server/ai-service/handler";
import { classDigest, programDigest } from "@/server/ai-service/publication-digest";
import { type Tools } from "@/server/ai-service/tools";
import { fakeDb, now, seedConfig } from "./fake-db";

const { groundedReplySpy } = vi.hoisted(() => ({ groundedReplySpy: vi.fn() }));
vi.mock("@/server/ai-service/tools", async (importOriginal) => {
    const original = await importOriginal<typeof import("@/server/ai-service/tools")>();
    groundedReplySpy.mockImplementation(original.groundedReply);
    return { ...original, groundedReply: groundedReplySpy };
});

const secret = "synthetic-5b-secret-0123456789-abcdef";
const availabilityQuestion = "야호 public-class-00 신청 가능한가요";

function setup() {
    const f = fakeDb();
    seedConfig(f);
    const program = { id: "program-0", name: "합성 탐험숲", description: null, status: "ACTIVE", updatedAt: now };
    const schedule = { id: "class-0", programId: program.id, startsAt: new Date("2026-10-17T01:00:00Z"),
        endsAt: new Date("2026-10-17T02:00:00Z"), location: "합성 숲 입구", status: "SCHEDULED", updatedAt: now };
    f.seed("program", program);
    f.seed("aiServiceProgramPublication", { id: "public-program-0", environment: "PREVIEW", programId: program.id,
        enabled: true, sourceUpdatedAt: now, sourceDigest: programDigest(program) });
    f.seed("classSchedule", schedule);
    f.seed("aiServiceClassPublication", { id: "public-class-00", environment: "PREVIEW", classScheduleId: schedule.id,
        enabled: true, sourceUpdatedAt: now, sourceDigest: classDigest(schedule) });
    const execute = vi.fn<Tools["execute"]>(async () => ({ kind: "AVAILABILITY", status: "UNKNOWN" }));
    const deps: Dependencies = { db: f.db, environment: "PREVIEW", secret, botId: "synthetic-bot", clock: () => now,
        keys: { encryption: { v1: randomBytes(32) }, hmac: { v1: randomBytes(32) }, activeEncryption: "v1", activeHmac: "v1" }, tools: { execute } };
    const run = async (utterance: string) => {
        const raw = JSON.stringify({ bot: { id: "synthetic-bot" }, userRequest: { utterance, user: { id: "synthetic-subject" } }, action: { id: "synthetic-action", name: "synthetic" } });
        return (await handleSkill(new Headers({ "x-yaho-skill-key": secret }), raw, "synthetic-5b-request-001", deps)).template.outputs[0].simpleText.text;
    };
    const settledReply = () => {
        const row = f.state.aiServiceRequest[0];
        return decrypt(deps.keys, { id: row.id as string, environment: "PREVIEW", createdAt: row.createdAt as Date, expiresAt: row.expiresAt as Date }, row.rawCiphertext as string, () => now).reply;
    };
    return { f, deps, execute, run, settledReply };
}

function expectKnown(f: ReturnType<typeof fakeDb>) {
    expect(f.state.aiServiceRequest).toHaveLength(1);
    expect(f.state.aiServiceRequest[0]).toMatchObject({ status: "SETTLED", dispatched: true });
    expect(f.state.aiServiceBudgetMonth).toHaveLength(1);
    expect(f.state.aiServiceBudgetMonth[0]).toMatchObject({ usedKrw: 0, reservedKrw: 0, unknownCount: 0 });
}

describe("5b selected execution and settlement", () => {
    it("hands off when the deadline passes during availability execution", async () => {
        const { deps, execute, run } = setup();
        let time = new Date("2026-10-16T08:59:59.999Z");
        deps.clock = () => time;
        execute.mockImplementation(async () => {
            time = new Date("2026-10-16T09:00:00Z");
            return { kind: "AVAILABILITY", status: "UNKNOWN" };
        });
        expect(await run(availabilityQuestion)).toBe(GENERAL_HANDOFF);
        expect(execute).toHaveBeenCalledTimes(1);
    });
    it("N1 hands off before capacity-only availability can be announced", async () => {
        const { f, execute, run, settledReply } = setup();
        groundedReplySpy.mockClear();
        execute.mockResolvedValueOnce({ kind: "AVAILABILITY", status: "UNKNOWN" })
            .mockResolvedValueOnce({ kind: "AVAILABILITY", status: "UNKNOWN" });
        expect(await run(availabilityQuestion)).toBe(GENERAL_HANDOFF);
        expect(execute).toHaveBeenCalledTimes(1);
        expectKnown(f);
        expect(settledReply()).toBe(GENERAL_HANDOFF);
        expect(groundedReplySpy).toHaveBeenCalledTimes(1);
        expect(groundedReplySpy).toHaveBeenNthCalledWith(1, { kind: "AVAILABILITY", status: "UNKNOWN" }, undefined);
    });

    it("N2 settles a handoff before a subsequent publication revocation", async () => {
        const { f, execute, run, settledReply } = setup();
        const original = f.db.$transaction.bind(f.db);
        let injection: { reads: number; calls: number; settledReply: string } | undefined;
        const wrapped = async (...args: Parameters<typeof original>) => {
            const value = await original(...args);
            if (!injection && f.state.aiServiceRequest[0]?.status === "SETTLED") {
                injection = { reads: f.operations.filter(op => op === "aiServiceClassPublication.findMany").length,
                    calls: execute.mock.calls.length, settledReply: settledReply() };
                f.state.aiServiceClassPublication[0].enabled = false;
            }
            return value;
        };
        f.db.$transaction = wrapped as typeof f.db.$transaction;
        expect(await run(availabilityQuestion)).toBe(GENERAL_HANDOFF);
        expect(injection).toEqual({ reads: 3, calls: 1, settledReply: GENERAL_HANDOFF });
        expect(f.operations.filter(op => op === "aiServiceClassPublication.findMany")).toHaveLength(3);
        expect(execute).toHaveBeenCalledTimes(1);
        expectKnown(f);
    });

    it("rejects schedule publication revocation during final recheck before settlement", async () => {
        const { f, execute, run, settledReply } = setup();
        let revoked = false;
        execute.mockImplementation(async () => {
            if (execute.mock.calls.length === 2) { revoked = true; f.state.aiServiceClassPublication[0].enabled = false; }
            return { kind: "CLASSES", items: [{ handle: "public-class-00", programHandle: "public-program-0", startsAt: "2026-10-17T01:00:00.000Z", endsAt: "2026-10-17T02:00:00.000Z", location: "합성 숲 입구" }] };
        });
        expect(await run("합성 탐험숲 일정")).toBe(GENERAL_HANDOFF);
        expect(revoked).toBe(true);
        expect(settledReply()).toBe(GENERAL_HANDOFF);
        expect(execute).toHaveBeenCalledTimes(2);
        expectKnown(f);
    });

    it("N3 settles a thrown selected guidance tool as known and hides its error", async () => {
        const { f, execute, run } = setup();
        execute.mockRejectedValueOnce(new Error("synthetic secret failure"));
        const reply = await run("야호 준비물 알려 주세요");
        expect(reply).toBe(GENERAL_HANDOFF);
        expect(reply).not.toContain("synthetic secret failure");
        expect(execute).toHaveBeenCalledTimes(1);
        expect(execute.mock.calls[0][0]).toMatchObject({ name: "get_approved_guidance" });
        expectKnown(f);
    });

    it("N4 times out a stuck guidance tool at 200ms and holds the unknown reservation", async () => {
        vi.useFakeTimers();
        try {
            const { f, execute, run } = setup();
            execute.mockImplementation(() => new Promise(() => {}));
            let done = false;
            const response = run("야호 준비물 알려 주세요").then(value => { done = true; return value; });
            await vi.advanceTimersByTimeAsync(199);
            expect(execute).toHaveBeenCalledTimes(1);
            expect(done).toBe(false);
            await vi.advanceTimersByTimeAsync(2);
            expect(await response).toBe(GENERAL_HANDOFF);
            expect(f.state.aiServiceRequest).toHaveLength(1);
            expect(f.state.aiServiceRequest[0]).toMatchObject({ status: "UNKNOWN", dispatched: true });
            expect(f.state.aiServiceBudgetMonth).toHaveLength(1);
            expect(f.state.aiServiceBudgetMonth[0]).toMatchObject({ usedKrw: 0, reservedKrw: 2, unknownCount: 1 });
        } finally { vi.useRealTimers(); }
    });

    it("R-1 returns the handoff card without surfacing a failed timeout settlement", async () => {
        vi.useFakeTimers();
        try {
            const { f, execute, run } = setup();
            const original = f.db.$transaction.bind(f.db);
            const wrapped = async (...args: Parameters<typeof original>) => {
                if (f.state.aiServiceRequest[0]?.dispatched === true) throw new Error("synthetic settle failure");
                return original(...args);
            };
            f.db.$transaction = wrapped as typeof f.db.$transaction;
            execute.mockImplementation(() => new Promise(() => {}));
            let done = false;
            const response = run("야호 준비물 알려 주세요").then(value => { done = true; return value; });
            await vi.advanceTimersByTimeAsync(199);
            expect(execute).toHaveBeenCalledTimes(1);
            expect(done).toBe(false);
            await vi.advanceTimersByTimeAsync(2);
            const reply = await response;
            expect(reply).toBe(GENERAL_HANDOFF);
            expect(reply).not.toContain("synthetic settle failure");
            expect(f.state.aiServiceRequest).toHaveLength(1);
            expect(f.state.aiServiceRequest[0]).toMatchObject({ status: "PROCESSING", dispatched: true });
            expect(f.state.aiServiceBudgetMonth).toHaveLength(1);
            expect(f.state.aiServiceBudgetMonth[0]).toMatchObject({ reservedKrw: 2, unknownCount: 0 });
        } finally { vi.useRealTimers(); }
    });
});
