import { randomUUID } from "node:crypto";
import { PrismaClient } from "@prisma/client";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { assertSafeE2eDatabaseUrls } from "../../e2e/support/db-safety";
import { HANDOFF } from "@/server/ai-service/contracts";
import { decrypt } from "@/server/ai-service/crypto";
import { createTools, groundedReply, isApprovedGuidance, isSelectedGuidance } from "@/server/ai-service/tools";
import { possibleCounts, type ApprovedObservationRules, type ObservableHistory } from "../../unit/ai-service/possible-counts";
import { runPhase20PostgresRace, type Phase20RaceObserver, type Phase20RaceTransactionAdapter } from "../../e2e/support/phase20-race-barrier";

const urls = assertSafeE2eDatabaseUrls({ DATABASE_URL: process.env.DATABASE_URL, DIRECT_URL: process.env.DIRECT_URL }, { additionalPorts: ["55435"] });
if (Object.values(urls).some(url => url.port !== "55435")) throw new Error("CAPACITY_INVERSION_REQUIRES_55435");
const db = new PrismaClient();
const dbA = new PrismaClient();
const dbB = new PrismaClient();
const observer = new PrismaClient();
const suiteStart = new Date();
const testKeys = { encryption: { v1: Buffer.alloc(32, 1) }, hmac: { v1: Buffer.alloc(32, 2) }, activeEncryption: "v1", activeHmac: "v1" };

type InversionFixture = { programId: string; classId: string; childIds: string[]; reservationIds: string[] };
const created: InversionFixture[] = [];

afterEach(async () => {
    for (const fixture of created.splice(0)) {
        await db.reservation.deleteMany({ where: { id: { in: fixture.reservationIds } } });
        await db.classSchedule.deleteMany({ where: { id: fixture.classId } });
        await db.program.deleteMany({ where: { id: fixture.programId } });
        await db.child.deleteMany({ where: { id: { in: fixture.childIds } } });
    }
});

afterAll(async () => {
    await Promise.all([db.$disconnect(), dbA.$disconnect(), dbB.$disconnect(), observer.$disconnect()]);
});

async function seedClass(capacity: number, reserved: number): Promise<InversionFixture> {
    const programId = `cap-inv-${randomUUID()}-p`;
    const classId = `cap-inv-${randomUUID()}-c`;
    const startsAt = new Date(Date.now() + 86400000);
    await db.program.create({ data: { id: programId, name: "합성 역산 프로그램", description: null, status: "ACTIVE" } });
    await db.classSchedule.create({ data: { id: classId, programId, startsAt, endsAt: new Date(startsAt.getTime() + 3600000), location: "합성 숲 입구", capacity, status: "SCHEDULED" } });
    const childIds: string[] = [];
    const reservationIds: string[] = [];
    for (let i = 0; i < reserved; i++) {
        const childId = `cap-inv-${randomUUID()}-ch`;
        const reservationId = `cap-inv-${randomUUID()}-r`;
        await db.child.create({ data: { id: childId, name: "합성 역산 아동" } });
        await db.reservation.create({ data: { id: reservationId, childId, classScheduleId: classId, status: "RESERVED" } });
        childIds.push(childId);
        reservationIds.push(reservationId);
    }
    const fixture = { programId, classId, childIds, reservationIds };
    created.push(fixture);
    return fixture;
}

async function availabilityResponse(classId: string) {
    const tools = createTools(db, "PREVIEW");
    const result = await tools.execute({ name: "get_class_availability", args: { classHandle: classId } }, new AbortController().signal);
    return groundedReply(result);
}

function rules(initialMaximum: number): ApprovedObservationRules {
    return { complete: true, initialMaximum, initialMaximumProven: true, searchMaximum: 16, availability: "BELOW_CAPACITY" };
}

function fulfilledValue<T>(result: PromiseSettledResult<unknown>): T {
    if (result.status !== "fulfilled") throw new Error("EXPECTED_FULFILLED_RACE_SIDE");
    return result.value as T;
}

type HistoryLookup = { kind: "FOUND"; store: string } | { kind: "BLOCKED"; reason: string; checked: Array<{ store: string; rows: number; holdsResponseBody: boolean }> };

async function findRecordedPublicHistory(kind: "capacity" | "status"): Promise<HistoryLookup> {
    const checked: Array<{ store: string; rows: number; holdsResponseBody: boolean }> = [];
    const guidance = await db.aiServiceGuidanceAudit.findMany({ where: { environment: "PREVIEW" }, select: { id: true } });
    checked.push({ store: "AiServiceGuidanceAudit", rows: guidance.length, holdsResponseBody: false });
    const diag = await db.aiServiceSkillDiag.findMany({ where: { environment: "PREVIEW" }, select: { id: true } });
    checked.push({ store: "AiServiceSkillDiag", rows: diag.length, holdsResponseBody: false });
    const recon = await db.aiServiceReconciliation.findMany({ where: { environment: "PREVIEW" }, select: { id: true } });
    checked.push({ store: "AiServiceReconciliation", rows: recon.length, holdsResponseBody: false });
    const requests = await db.aiServiceRequest.findMany({ where: { environment: "PREVIEW", createdAt: { gte: suiteStart }, rawCiphertext: { not: null } }, select: { id: true, createdAt: true, expiresAt: true, rawCiphertext: true } });
    let disclosures = 0;
    for (const row of requests) {
        try {
            const plain = decrypt(testKeys, { id: row.id, environment: "PREVIEW", createdAt: row.createdAt, expiresAt: row.expiresAt }, String(row.rawCiphertext), () => new Date());
            const reply = (plain as { reply?: unknown }).reply;
            if (typeof reply === "string" && !isApprovedGuidance(reply, "POLICY") && !isSelectedGuidance("POLICY_GENERAL", reply) && !reply.startsWith("일반 정책:") && /정원[^0-9]{0,12}[0-9]+명|신청 가능|잔여석|남은 자리/.test(reply)) disclosures++;
        } catch { /* unreadable with the suite keys */ }
    }
    checked.push({ store: "AiServiceRequest", rows: requests.length, holdsResponseBody: disclosures > 0 });
    if (disclosures > 0) return { kind: "FOUND", store: "AiServiceRequest" };
    return { kind: "BLOCKED", reason: `no-recorded-public-${kind}-history`, checked };
}

function blockedSummary(lookup: HistoryLookup) {
    if (lookup.kind !== "BLOCKED") return { kind: lookup.kind, stores: [], holdsAny: false };
    return { kind: lookup.kind, stores: lookup.checked.map(entry => entry.store), holdsAny: lookup.checked.some(entry => entry.holdsResponseBody) };
}

describe("capacity inversion on isolated PostgreSQL", () => {
    it("hands off when capacity one would single out the count (가설 이력(counterfactual) — 실제 공개 이력 아님)", async () => {
        const fixture = await seedClass(1, 0);
        const classRow = await db.classSchedule.findUniqueOrThrow({ where: { id: fixture.classId }, select: { capacity: true } });
        const reserved = await db.reservation.count({ where: { classScheduleId: fixture.classId, status: "RESERVED" } });
        const candidates = possibleCounts({ complete: true, events: [{ kind: "capacity", value: classRow.capacity }, { kind: "status", value: "AVAILABLE" }] }, rules(1));
        expect({ candidates, actual: reserved, response: await availabilityResponse(fixture.classId) }).toEqual({ candidates: { kind: "KNOWN", values: new Set([0]) }, actual: 0, response: HANDOFF });
    });

    it("hands off at full capacity (가설 이력(counterfactual) — 실제 공개 이력 아님)", async () => {
        const fixture = await seedClass(2, 2);
        const classRow = await db.classSchedule.findUniqueOrThrow({ where: { id: fixture.classId }, select: { capacity: true } });
        const reserved = await db.reservation.count({ where: { classScheduleId: fixture.classId, status: "RESERVED" } });
        const candidates = possibleCounts({ complete: true, events: [{ kind: "capacity", value: classRow.capacity }, { kind: "status", value: "UNAVAILABLE" }] }, rules(2));
        expect({ candidates, actual: reserved, response: await availabilityResponse(fixture.classId) }).toEqual({ candidates: { kind: "KNOWN", values: new Set([2]) }, actual: 2, response: HANDOFF });
    });

    it("does not cap candidates at capacity when overbooking is allowed (가설 이력(counterfactual) — 실제 공개 이력 아님)", async () => {
        const fixture = await seedClass(2, 5);
        const classRow = await db.classSchedule.findUniqueOrThrow({ where: { id: fixture.classId }, select: { capacity: true } });
        const reserved = await db.reservation.count({ where: { classScheduleId: fixture.classId, status: "RESERVED" } });
        const candidates = possibleCounts({ complete: true, events: [{ kind: "capacity", value: classRow.capacity }, { kind: "status", value: "UNAVAILABLE" }] }, rules(8));
        expect({ candidates, actualIncluded: candidates.kind === "KNOWN" && candidates.values.has(reserved), aboveCapacity: candidates.kind === "KNOWN" && [...candidates.values].some(value => value > classRow.capacity), response: await availabilityResponse(fixture.classId) }).toEqual({ candidates: { kind: "KNOWN", values: new Set([2, 3, 4, 5, 6, 7, 8]) }, actualIncluded: true, aboveCapacity: true, response: HANDOFF });
    });

    it("recomputes candidates after a real cancellation transition (가설 이력(counterfactual) — 실제 공개 이력 아님)", async () => {
        const fixture = await seedClass(4, 4);
        await db.reservation.update({ where: { id: fixture.reservationIds[0] }, data: { status: "CANCELLED", cancelledAt: new Date() } });
        const reserved = await db.reservation.count({ where: { classScheduleId: fixture.classId, status: "RESERVED" } });
        const candidates = possibleCounts({ complete: true, events: [{ kind: "capacity", value: 4 }, { kind: "status", value: "UNAVAILABLE" }, { kind: "transition", minimum: -1, maximum: -1 }] }, rules(4));
        expect({ candidates, actual: reserved, response: await availabilityResponse(fixture.classId) }).toEqual({ candidates: { kind: "KNOWN", values: new Set([3]) }, actual: 3, response: HANDOFF });
    });

    it("orders reservation creation before a capacity change (가설 이력(counterfactual) — 실제 공개 이력 아님)", async () => {
        const fixture = await seedClass(8, 0);
        const childId = `cap-inv-${randomUUID()}-ch`;
        await db.child.create({ data: { id: childId, name: "합성 역산 아동" } });
        fixture.childIds.push(childId);
        const reservationId = `cap-inv-${randomUUID()}-r`;
        fixture.reservationIds.push(reservationId);
        const createReservation = (client: Phase20RaceTransactionAdapter) => client.$transaction(async (tx) => {
            const prismaTx = tx as unknown as PrismaClient;
            await tx.$queryRaw`SELECT "id" FROM "ClassSchedule" WHERE "id" = ${fixture.classId} FOR UPDATE`;
            const classRow = await prismaTx.classSchedule.findUniqueOrThrow({ where: { id: fixture.classId }, select: { capacity: true } });
            const count = await prismaTx.reservation.count({ where: { classScheduleId: fixture.classId, status: "RESERVED" } });
            await prismaTx.reservation.create({ data: { id: reservationId, childId, classScheduleId: fixture.classId, status: "RESERVED" } });
            return { capacityAtRead: classRow.capacity, countAtRead: count };
        });
        const changeCapacity = (client: Phase20RaceTransactionAdapter) => client.$transaction(async (tx) => {
            const prismaTx = tx as unknown as PrismaClient;
            await tx.$queryRaw`SELECT "id" FROM "ClassSchedule" WHERE "id" = ${fixture.classId} FOR UPDATE`;
            const updated = await prismaTx.classSchedule.update({ where: { id: fixture.classId }, data: { capacity: 12 } });
            return { capacityAfter: updated.capacity };
        });
        const results = await runPhase20PostgresRace({ observer: observer as unknown as Phase20RaceObserver, a: dbA as unknown as Phase20RaceTransactionAdapter, b: dbB as unknown as Phase20RaceTransactionAdapter, target: "ClassSchedule", left: createReservation, right: changeCapacity, transactionOptions: { maxWait: 10000, timeout: 20000 } });
        const finalCapacity = (await db.classSchedule.findUniqueOrThrow({ where: { id: fixture.classId }, select: { capacity: true } })).capacity;
        const finalReserved = await db.reservation.count({ where: { classScheduleId: fixture.classId, status: "RESERVED" } });
        const history: ObservableHistory = { complete: true, events: [{ kind: "capacity", value: 8 }, { kind: "transition", minimum: 1, maximum: 1 }, { kind: "capacity", value: 12 }] };
        const candidates = possibleCounts(history, rules(8));
        expect({ settled: results.map(result => result.status), capacityAtRead: fulfilledValue<{ capacityAtRead: number }>(results[0]).capacityAtRead, finalCapacity, finalReserved, candidates, response: await availabilityResponse(fixture.classId) }).toEqual({ settled: ["fulfilled", "fulfilled"], capacityAtRead: 8, finalCapacity: 12, finalReserved: 1, candidates: { kind: "KNOWN", values: new Set([1, 2, 3, 4, 5, 6, 7, 8, 9]) }, response: HANDOFF });
    });

    it("orders a capacity change before reservation creation (가설 이력(counterfactual) — 실제 공개 이력 아님)", async () => {
        const fixture = await seedClass(8, 0);
        const childId = `cap-inv-${randomUUID()}-ch`;
        await db.child.create({ data: { id: childId, name: "합성 역산 아동" } });
        fixture.childIds.push(childId);
        const reservationId = `cap-inv-${randomUUID()}-r`;
        fixture.reservationIds.push(reservationId);
        const createReservation = (client: Phase20RaceTransactionAdapter) => client.$transaction(async (tx) => {
            const prismaTx = tx as unknown as PrismaClient;
            await tx.$queryRaw`SELECT "id" FROM "ClassSchedule" WHERE "id" = ${fixture.classId} FOR UPDATE`;
            const classRow = await prismaTx.classSchedule.findUniqueOrThrow({ where: { id: fixture.classId }, select: { capacity: true } });
            const count = await prismaTx.reservation.count({ where: { classScheduleId: fixture.classId, status: "RESERVED" } });
            await prismaTx.reservation.create({ data: { id: reservationId, childId, classScheduleId: fixture.classId, status: "RESERVED" } });
            return { capacityAtRead: classRow.capacity, countAtRead: count };
        });
        const changeCapacity = (client: Phase20RaceTransactionAdapter) => client.$transaction(async (tx) => {
            const prismaTx = tx as unknown as PrismaClient;
            await tx.$queryRaw`SELECT "id" FROM "ClassSchedule" WHERE "id" = ${fixture.classId} FOR UPDATE`;
            const updated = await prismaTx.classSchedule.update({ where: { id: fixture.classId }, data: { capacity: 12 } });
            return { capacityAfter: updated.capacity };
        });
        const results = await runPhase20PostgresRace({ observer: observer as unknown as Phase20RaceObserver, a: dbA as unknown as Phase20RaceTransactionAdapter, b: dbB as unknown as Phase20RaceTransactionAdapter, target: "ClassSchedule", left: changeCapacity, right: createReservation, transactionOptions: { maxWait: 10000, timeout: 20000 } });
        const finalCapacity = (await db.classSchedule.findUniqueOrThrow({ where: { id: fixture.classId }, select: { capacity: true } })).capacity;
        const finalReserved = await db.reservation.count({ where: { classScheduleId: fixture.classId, status: "RESERVED" } });
        const history: ObservableHistory = { complete: true, events: [{ kind: "capacity", value: 12 }, { kind: "transition", minimum: 1, maximum: 1 }] };
        const candidates = possibleCounts(history, rules(8));
        expect({ settled: results.map(result => result.status), capacityAtRead: fulfilledValue<{ capacityAtRead: number }>(results[1]).capacityAtRead, finalCapacity, finalReserved, candidates, response: await availabilityResponse(fixture.classId) }).toEqual({ settled: ["fulfilled", "fulfilled"], capacityAtRead: 12, finalCapacity: 12, finalReserved: 1, candidates: { kind: "KNOWN", values: new Set([1, 2, 3, 4, 5, 6, 7, 8, 9]) }, response: HANDOFF });
    });

    it("narrows candidates across repeated queries with a real creation between them (가설 이력(counterfactual) — 실제 공개 이력 아님)", async () => {
        const fixture = await seedClass(4, 0);
        const first = possibleCounts({ complete: true, events: [{ kind: "capacity", value: 4 }, { kind: "status", value: "AVAILABLE" }] }, rules(4));
        const firstResponse = await availabilityResponse(fixture.classId);
        const childId = `cap-inv-${randomUUID()}-ch`;
        const reservationId = `cap-inv-${randomUUID()}-r`;
        await db.child.create({ data: { id: childId, name: "합성 역산 아동" } });
        await db.reservation.create({ data: { id: reservationId, childId, classScheduleId: fixture.classId, status: "RESERVED" } });
        fixture.childIds.push(childId);
        fixture.reservationIds.push(reservationId);
        const second = possibleCounts({ complete: true, events: [{ kind: "capacity", value: 4 }, { kind: "status", value: "AVAILABLE" }, { kind: "transition", minimum: 1, maximum: 1 }, { kind: "status", value: "AVAILABLE" }] }, rules(4));
        const secondResponse = await availabilityResponse(fixture.classId);
        expect({ first, second, shrank: first.kind === "KNOWN" && second.kind === "KNOWN" && [...second.values].every(value => first.values.has(value)) && second.values.size < first.values.size, firstResponse, secondResponse }).toEqual({ first: { kind: "KNOWN", values: new Set([0, 1, 2, 3]) }, second: { kind: "KNOWN", values: new Set([1, 2, 3]) }, shrank: true, firstResponse: HANDOFF, secondResponse: HANDOFF });
    });

    it("reports BLOCKED for a status inversion without a recorded capacity history", async () => {
        expect(blockedSummary(await findRecordedPublicHistory("capacity"))).toEqual({ kind: "BLOCKED", stores: ["AiServiceGuidanceAudit", "AiServiceSkillDiag", "AiServiceReconciliation", "AiServiceRequest"], holdsAny: false });
    });

    it("reports BLOCKED for a capacity inversion without a recorded status history", async () => {
        expect(blockedSummary(await findRecordedPublicHistory("status"))).toEqual({ kind: "BLOCKED", stores: ["AiServiceGuidanceAudit", "AiServiceSkillDiag", "AiServiceReconciliation", "AiServiceRequest"], holdsAny: false });
    });

    it("reports INCOMPLETE when the history order is missing", async () => {
        const fixture = await seedClass(4, 2);
        const reserved = await db.reservation.count({ where: { classScheduleId: fixture.classId, status: "RESERVED" } });
        const candidates = possibleCounts({ complete: true, events: [{ kind: "status", value: "AVAILABLE" }] }, rules(4));
        expect({ candidates, actual: reserved, response: await availabilityResponse(fixture.classId) }).toEqual({ candidates: { kind: "INCOMPLETE" }, actual: 2, response: HANDOFF });
    });

    it("reports BLOCKED when no public history is recorded in any store", async () => {
        const capacity = await findRecordedPublicHistory("capacity");
        const status = await findRecordedPublicHistory("status");
        expect({ capacity: blockedSummary(capacity), status: blockedSummary(status) }).toEqual({
            capacity: { kind: "BLOCKED", stores: ["AiServiceGuidanceAudit", "AiServiceSkillDiag", "AiServiceReconciliation", "AiServiceRequest"], holdsAny: false },
            status: { kind: "BLOCKED", stores: ["AiServiceGuidanceAudit", "AiServiceSkillDiag", "AiServiceReconciliation", "AiServiceRequest"], holdsAny: false },
        });
    });
});
