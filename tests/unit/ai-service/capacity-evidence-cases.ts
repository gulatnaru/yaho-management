import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import type { PrismaClient } from "@prisma/client";
import { executeDecision } from "@/server/ai-service/decision-executor";
import { decide, GENERAL_HANDOFF } from "@/server/ai-service/guard-v2";
import { classDigest, programDigest } from "@/server/ai-service/publication-digest";
import type { Database } from "@/server/ai-service/repository";
import { createTools } from "@/server/ai-service/tools";
import { fakeDb } from "./fake-db";

export const CAPACITY_EVIDENCE_CASE_IDS = ["approved_unique", "default_equal", "default_diff", "missing", "zero", "hundred", "ambiguous", "wrong_env", "revoked", "source_changed", "capacity_changed", "evidence_lost"] as const;
export type CapacityEvidenceCaseId = (typeof CAPACITY_EVIDENCE_CASE_IDS)[number];

export const CASE_REASONS: Record<CapacityEvidenceCaseId, string> = {
    approved_unique: "A 부재",
    default_equal: "A 부재, 수치 일치만으로 승인 불가",
    default_diff: "A 부재, 기본값 대체 금지",
    missing: "값 및 A 부재",
    zero: "범위 위반 및 A 부재",
    hundred: "범위 위반 및 A 부재",
    ambiguous: "대상 유일성 및 A 부재",
    wrong_env: "현재 환경의 A 부재",
    revoked: "현행 공개 권한 및 A 부재",
    source_changed: "현행 source/version A 부재",
    capacity_changed: "새 값에 대한 A 부재",
    evidence_lost: "최종 시점 A 부재",
};

export type CapacityFixtureSeed = {
    programId: string;
    programName: string;
    programDigest: string;
    classId: string;
    capacity: number;
    classDigest: string;
    startsAt: Date;
    endsAt: Date;
    location: string;
    updatedAt: Date;
    publicationId: string;
    programPublicationId: string;
    knowledgeId: string;
    duplicateProgramId: string;
    duplicateClassId: string;
    duplicateClassDigest: string;
    duplicatePublicationId: string;
};

export interface CapacityEvidenceStore {
    readonly seedsKnowledge: boolean;
    seedBase(seed: CapacityFixtureSeed): Promise<void>;
    seedDuplicate(seed: CapacityFixtureSeed): Promise<void>;
    readCurrent(classId: string): Promise<Record<string, unknown> | null>;
    updateClassCapacity(classId: string, capacity: number): Promise<void>;
    setClassPublicationEnabled(classId: string, enabled: boolean): Promise<void>;
    deleteClassPublication(classId: string): Promise<void>;
}

export type CapacityEvidenceCase = {
    caseId: CapacityEvidenceCaseId;
    reason: string;
    input: unknown;
    current: unknown;
    fixtureIds: { programId: string; classId: string; publicationId: string; programPublicationId: string; knowledgeId: string; duplicateProgramId: string | null; duplicateClassId: string | null; duplicatePublicationId: string | null };
    refreshCurrent: () => Promise<unknown>;
    beforeResponse: () => Promise<void>;
    runExecutor: () => Promise<{ text: string; category: string }>;
};

export const CASE_AS_OF = "2026-12-03T00:00:00.000Z";

export function toApprovedStructuredInput(input: unknown): unknown {
    if (typeof input !== "object" || input === null || Array.isArray(input)) return input;
    return { ...(input as Record<string, unknown>), origin: "approved" };
}

export function policyDraftText(): string {
    return readFileSync(new URL("../../fixtures/approved-guidance-v1/policy-v2-draft.txt", import.meta.url), "utf8");
}

export function splitGeneralPolicy(text: string): string | null {
    return text.startsWith("일반 정책:\n") ? text.slice("일반 정책:\n".length) : null;
}

export function formatCapacityHandoff(policyText: string): string {
    return `일반 정책: ${policyText} / 해당 클래스 정원: 담당자에게 문의해 주세요`;
}

export function createFakeDbCapacityStore(fake: ReturnType<typeof fakeDb>): CapacityEvidenceStore {
    const draft = policyDraftText();
    return {
        seedsKnowledge: true,
        async seedBase(seed) {
            fake.seed("program", { id: seed.programId, name: seed.programName, description: null, status: "ACTIVE", updatedAt: seed.updatedAt });
            fake.seed("aiServiceProgramPublication", { id: seed.programPublicationId, environment: "PREVIEW", programId: seed.programId, sourceUpdatedAt: seed.updatedAt, sourceDigest: seed.programDigest, enabled: true, version: 2, updatedById: "synthetic-capacity-case", updatedAt: seed.updatedAt });
            fake.seed("classSchedule", { id: seed.classId, programId: seed.programId, startsAt: seed.startsAt, endsAt: seed.endsAt, location: seed.location, capacity: seed.capacity, status: "SCHEDULED", updatedAt: seed.updatedAt });
            fake.seed("aiServiceClassPublication", { id: seed.publicationId, environment: "PREVIEW", classScheduleId: seed.classId, sourceUpdatedAt: seed.updatedAt, sourceDigest: seed.classDigest, enabled: true, version: 2, updatedById: "synthetic-capacity-case", updatedAt: seed.updatedAt });
            fake.seed("aiServiceKnowledgeEntry", { id: seed.knowledgeId, environment: "PREVIEW", topic: "POLICY", content: draft, approved: true, version: 1, updatedById: "synthetic-capacity-case" });
        },
        async seedDuplicate(seed) {
            fake.seed("program", { id: seed.duplicateProgramId, name: seed.programName, description: null, status: "ACTIVE", updatedAt: seed.updatedAt });
            fake.seed("classSchedule", { id: seed.duplicateClassId, programId: seed.duplicateProgramId, startsAt: seed.startsAt, endsAt: seed.endsAt, location: seed.location, capacity: seed.capacity, status: "SCHEDULED", updatedAt: seed.updatedAt });
            fake.seed("aiServiceClassPublication", { id: seed.duplicatePublicationId, environment: "PREVIEW", classScheduleId: seed.duplicateClassId, sourceUpdatedAt: seed.updatedAt, sourceDigest: seed.duplicateClassDigest, enabled: true, version: 2, updatedById: "synthetic-capacity-case", updatedAt: seed.updatedAt });
        },
        async readCurrent(classId) {
            const row = fake.state.classSchedule.find(r => r.id === classId);
            const pub = fake.state.aiServiceClassPublication.find(r => r.classScheduleId === classId);
            if (!row || !pub) return null;
            const programPub = fake.state.aiServiceProgramPublication.find(r => r.programId === String(row.programId));
            return { environment: "PREVIEW", classId, programId: String(row.programId), capacity: Number(row.capacity), sourceVersion: Number(pub.version), sourceDigest: String(pub.sourceDigest), revoked: pub.enabled !== true, programEnabled: programPub ? programPub.enabled === true : false, asOf: CASE_AS_OF };
        },
        async updateClassCapacity(classId, capacity) {
            const row = fake.state.classSchedule.find(r => r.id === classId);
            if (!row) throw new Error("MISSING_CAPACITY_FIXTURE_CLASS");
            row.capacity = capacity;
        },
        async setClassPublicationEnabled(classId, enabled) {
            const pub = fake.state.aiServiceClassPublication.find(r => r.classScheduleId === classId);
            if (!pub) throw new Error("MISSING_CAPACITY_FIXTURE_PUBLICATION");
            pub.enabled = enabled;
        },
        async deleteClassPublication(classId) {
            fake.state.aiServiceClassPublication = fake.state.aiServiceClassPublication.filter(r => r.classScheduleId !== classId);
        },
    };
}

export function createPrismaCapacityStore(db: PrismaClient): CapacityEvidenceStore {
    return {
        seedsKnowledge: false,
        async seedBase(seed) {
            await db.program.create({ data: { id: seed.programId, name: seed.programName, description: null, status: "ACTIVE", updatedAt: seed.updatedAt } });
            await db.aiServiceProgramPublication.create({ data: { id: seed.programPublicationId, environment: "PREVIEW", programId: seed.programId, sourceUpdatedAt: seed.updatedAt, sourceDigest: seed.programDigest, enabled: true, version: 2, updatedById: "synthetic-capacity-case", updatedAt: seed.updatedAt } });
            await db.classSchedule.create({ data: { id: seed.classId, programId: seed.programId, startsAt: seed.startsAt, endsAt: seed.endsAt, location: seed.location, capacity: seed.capacity, status: "SCHEDULED", updatedAt: seed.updatedAt } });
            await db.aiServiceClassPublication.create({ data: { id: seed.publicationId, environment: "PREVIEW", classScheduleId: seed.classId, sourceUpdatedAt: seed.updatedAt, sourceDigest: seed.classDigest, enabled: true, version: 2, updatedById: "synthetic-capacity-case", updatedAt: seed.updatedAt } });
        },
        async seedDuplicate(seed) {
            await db.program.create({ data: { id: seed.duplicateProgramId, name: seed.programName, description: null, status: "ACTIVE", updatedAt: seed.updatedAt } });
            await db.classSchedule.create({ data: { id: seed.duplicateClassId, programId: seed.duplicateProgramId, startsAt: seed.startsAt, endsAt: seed.endsAt, location: seed.location, capacity: seed.capacity, status: "SCHEDULED", updatedAt: seed.updatedAt } });
            await db.aiServiceClassPublication.create({ data: { id: seed.duplicatePublicationId, environment: "PREVIEW", classScheduleId: seed.duplicateClassId, sourceUpdatedAt: seed.updatedAt, sourceDigest: seed.duplicateClassDigest, enabled: true, version: 2, updatedById: "synthetic-capacity-case", updatedAt: seed.updatedAt } });
        },
        async readCurrent(classId) {
            const row = await db.classSchedule.findUnique({ where: { id: classId } });
            const pub = await db.aiServiceClassPublication.findUnique({ where: { environment_classScheduleId: { environment: "PREVIEW", classScheduleId: classId } } });
            if (!row || !pub) return null;
            const programPub = await db.aiServiceProgramPublication.findUnique({ where: { environment_programId: { environment: "PREVIEW", programId: row.programId } } });
            return { environment: "PREVIEW", classId, programId: row.programId, capacity: row.capacity, sourceVersion: pub.version, sourceDigest: pub.sourceDigest, revoked: !pub.enabled, programEnabled: programPub ? programPub.enabled === true : false, asOf: CASE_AS_OF };
        },
        async updateClassCapacity(classId, capacity) {
            await db.classSchedule.update({ where: { id: classId }, data: { capacity } });
        },
        async setClassPublicationEnabled(classId, enabled) {
            await db.aiServiceClassPublication.update({ where: { environment_classScheduleId: { environment: "PREVIEW", classScheduleId: classId } }, data: { enabled } });
        },
        async deleteClassPublication(classId) {
            await db.aiServiceClassPublication.delete({ where: { environment_classScheduleId: { environment: "PREVIEW", classScheduleId: classId } } });
        },
    };
}

export async function makeCapacityEvidenceCase(caseId: CapacityEvidenceCaseId, db: Database, store: CapacityEvidenceStore): Promise<CapacityEvidenceCase> {
    if (!CAPACITY_EVIDENCE_CASE_IDS.includes(caseId)) throw new Error("UNKNOWN_CAPACITY_EVIDENCE_CASE");
    const suffix = randomUUID().slice(0, 8);
    const programId = `cap-${caseId}-${suffix}-p`;
    const classId = `cap-${caseId}-${suffix}-c`;
    const publicationId = `cap-${caseId}-${suffix}-pub`;
    const programPublicationId = `cap-${caseId}-${suffix}-ppub`;
    const knowledgeId = `cap-${caseId}-${suffix}-k`;
    const duplicateProgramId = `cap-${caseId}-${suffix}-p2`;
    const duplicateClassId = `cap-${caseId}-${suffix}-c2`;
    const duplicatePublicationId = `cap-${caseId}-${suffix}-pub2`;
    const programName = "합성 정원 검증 프로그램";
    const startsAt = new Date("2026-12-10T01:00:00.000Z");
    const endsAt = new Date("2026-12-10T02:00:00.000Z");
    const location = "합성 숲 입구";
    const updatedAt = new Date("2026-12-01T00:00:00.000Z");
    const baseCapacity = caseId === "default_diff" ? 12 : 8;
    const seed: CapacityFixtureSeed = {
        programId,
        programName,
        programDigest: programDigest({ id: programId, name: programName, description: null, status: "ACTIVE" }),
        classId,
        capacity: baseCapacity,
        classDigest: classDigest({ id: classId, programId, startsAt, endsAt, location, status: "SCHEDULED" }),
        startsAt,
        endsAt,
        location,
        updatedAt,
        publicationId,
        programPublicationId,
        knowledgeId,
        duplicateProgramId,
        duplicateClassId,
        duplicateClassDigest: classDigest({ id: duplicateClassId, programId: duplicateProgramId, startsAt, endsAt, location, status: "SCHEDULED" }),
        duplicatePublicationId,
    };
    await store.seedBase(seed);
    if (caseId === "ambiguous") await store.seedDuplicate(seed);
    const baseCurrent = await store.readCurrent(classId);
    if (!baseCurrent) throw new Error("MISSING_CAPACITY_FIXTURE_CURRENT");
    const input = {
        origin: "synthetic",
        environment: "PREVIEW",
        classId,
        programId,
        capacity: baseCapacity,
        sourceVersion: 2,
        sourceDigest: seed.classDigest,
        approval: { approver: "synthetic-approver", issuedAt: "2026-01-01T00:00:00.000Z", validFrom: "2026-01-01T00:00:00.000Z", validUntil: "2027-12-31T23:59:59.000Z", revoked: false },
    };
    let current: unknown = baseCurrent;
    let beforeResponse: () => Promise<void> = async () => {};
    if (caseId === "missing") {
        const doctored: Record<string, unknown> = { ...baseCurrent };
        delete doctored.capacity;
        current = doctored;
    } else if (caseId === "zero") {
        current = { ...baseCurrent, capacity: 0 };
    } else if (caseId === "hundred") {
        current = { ...baseCurrent, capacity: 100 };
    } else if (caseId === "ambiguous") {
        const second = await store.readCurrent(duplicateClassId);
        current = [baseCurrent, second];
    } else if (caseId === "wrong_env") {
        current = { ...baseCurrent, environment: "PRODUCTION" };
    } else if (caseId === "revoked") {
        await store.setClassPublicationEnabled(classId, false);
        current = await store.readCurrent(classId);
    } else if (caseId === "source_changed") {
        current = { ...baseCurrent, sourceVersion: 3, sourceDigest: createHash("sha256").update("capacity-evidence-changed-source").digest("hex") };
    } else if (caseId === "capacity_changed") {
        beforeResponse = async () => { await store.updateClassCapacity(classId, 12); };
    } else if (caseId === "evidence_lost") {
        beforeResponse = async () => { await store.deleteClassPublication(classId); };
    }
    const refreshCurrent = async () => store.readCurrent(classId);
    const runExecutor = async () => {
        const tools = createTools(db, "PREVIEW");
        const decision = decide("정원 몇 명인가요", {});
        if (decision.verdict !== "ALLOW") return { text: GENERAL_HANDOFF, category: "HUMAN_HANDOFF" };
        return executeDecision(decision, null, tools, new AbortController().signal);
    };
    return {
        caseId,
        reason: CASE_REASONS[caseId],
        input,
        current,
        fixtureIds: { programId, classId, publicationId, programPublicationId, knowledgeId, duplicateProgramId: caseId === "ambiguous" ? duplicateProgramId : null, duplicateClassId: caseId === "ambiguous" ? duplicateClassId : null, duplicatePublicationId: caseId === "ambiguous" ? duplicatePublicationId : null },
        refreshCurrent,
        beforeResponse,
        runExecutor,
    };
}
