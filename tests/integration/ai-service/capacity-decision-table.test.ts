import { PrismaClient } from "@prisma/client";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { assertSafeE2eDatabaseUrls } from "../../e2e/support/db-safety";
import { verifyCapacityEvidence } from "@/server/ai-service/capacity-evidence";
import { isSelectedGuidance } from "@/server/ai-service/tools";
import { CAPACITY_EVIDENCE_CASE_IDS, CASE_AS_OF, CASE_REASONS, createPrismaCapacityStore, formatCapacityHandoff, makeCapacityEvidenceCase, policyDraftText, splitGeneralPolicy, toApprovedStructuredInput, type CapacityEvidenceCaseId } from "../../unit/ai-service/capacity-evidence-cases";

const urls = assertSafeE2eDatabaseUrls({ DATABASE_URL: process.env.DATABASE_URL, DIRECT_URL: process.env.DIRECT_URL }, { additionalPorts: ["55435"] });
if (Object.values(urls).some(url => url.port !== "55435")) throw new Error("CAPACITY_DECISION_TABLE_REQUIRES_55435");
const db = new PrismaClient();

const SELECTED_P4 = "신청 링크를 통해 접수할 수 있고, 입금 확인 후 예약이 확정됩니다.\n야호 숲체험은 만 4세부터 만 7세까지의 어린이를 대상으로 합니다.\n보호자 없이 아이들만 선생님과 함께 참여하는 수업이며, 한 반의 아동 정원은 기본 8명입니다.";
const EXPECTED_CLOSED = `일반 정책: ${SELECTED_P4} / 해당 클래스 정원: 담당자에게 문의해 주세요`;
const NOW = new Date(CASE_AS_OF);

const EXPECTED_VERIFY: Record<CapacityEvidenceCaseId, { doctored: number | null; refreshed: number | null }> = {
    approved_unique: { doctored: 8, refreshed: 8 },
    default_equal: { doctored: 8, refreshed: 8 },
    default_diff: { doctored: 12, refreshed: 12 },
    missing: { doctored: null, refreshed: 8 },
    zero: { doctored: null, refreshed: 8 },
    hundred: { doctored: null, refreshed: 8 },
    ambiguous: { doctored: null, refreshed: 8 },
    wrong_env: { doctored: null, refreshed: 8 },
    revoked: { doctored: null, refreshed: null },
    source_changed: { doctored: null, refreshed: 8 },
    capacity_changed: { doctored: 8, refreshed: null },
    evidence_lost: { doctored: 8, refreshed: null },
};

function verifiedCapacity(verified: ReturnType<typeof verifyCapacityEvidence>): number | null {
    return verified === null ? null : verified.capacity;
}

type FixtureIds = { programId: string; classId: string; publicationId: string; programPublicationId: string; duplicateProgramId: string | null; duplicateClassId: string | null; duplicatePublicationId: string | null };
type PriorKnowledge = { content: string; approved: boolean; version: number; updatedById: string };
let priorKnowledge: PriorKnowledge | null = null;
const created: FixtureIds[] = [];

beforeAll(async () => {
    const row = await db.aiServiceKnowledgeEntry.findUnique({ where: { environment_topic: { environment: "PREVIEW", topic: "POLICY" } } });
    priorKnowledge = row ? { content: row.content, approved: row.approved, version: row.version, updatedById: row.updatedById } : null;
    await db.aiServiceKnowledgeEntry.upsert({ where: { environment_topic: { environment: "PREVIEW", topic: "POLICY" } },
        create: { environment: "PREVIEW", topic: "POLICY", content: policyDraftText(), approved: true, version: 1, updatedById: "synthetic-capacity-case" },
        update: { content: policyDraftText(), approved: true, version: 1, updatedById: "synthetic-capacity-case" } });
});

afterEach(async () => {
    for (const ids of created.splice(0)) {
        await db.aiServiceClassPublication.deleteMany({ where: { id: ids.publicationId } });
        if (ids.duplicatePublicationId) await db.aiServiceClassPublication.deleteMany({ where: { id: ids.duplicatePublicationId } });
        await db.classSchedule.deleteMany({ where: { id: ids.classId } });
        if (ids.duplicateClassId) await db.classSchedule.deleteMany({ where: { id: ids.duplicateClassId } });
        await db.aiServiceProgramPublication.deleteMany({ where: { id: ids.programPublicationId } });
        await db.program.deleteMany({ where: { id: ids.programId } });
        if (ids.duplicateProgramId) await db.program.deleteMany({ where: { id: ids.duplicateProgramId } });
    }
});

afterAll(async () => {
    if (priorKnowledge) {
        await db.aiServiceKnowledgeEntry.upsert({ where: { environment_topic: { environment: "PREVIEW", topic: "POLICY" } },
            create: { environment: "PREVIEW", topic: "POLICY", ...priorKnowledge },
            update: priorKnowledge });
    } else {
        await db.aiServiceKnowledgeEntry.deleteMany({ where: { environment: "PREVIEW", topic: "POLICY" } });
    }
    await db.$disconnect();
});

async function evaluateCase(caseId: CapacityEvidenceCaseId) {
    const c = await makeCapacityEvidenceCase(caseId, db, createPrismaCapacityStore(db));
    created.push({ programId: c.fixtureIds.programId, classId: c.fixtureIds.classId, publicationId: c.fixtureIds.publicationId, programPublicationId: c.fixtureIds.programPublicationId, duplicateProgramId: c.fixtureIds.duplicateProgramId, duplicateClassId: c.fixtureIds.duplicateClassId, duplicatePublicationId: c.fixtureIds.duplicatePublicationId });
    const approvedInput = toApprovedStructuredInput(c.input);
    await c.beforeResponse();
    const current = await c.refreshCurrent();
    const syntheticRefreshed = verifiedCapacity(verifyCapacityEvidence(c.input, current, NOW));
    const approvedDoctored = verifiedCapacity(verifyCapacityEvidence(approvedInput, c.current, NOW));
    const approvedRefreshed = verifiedCapacity(verifyCapacityEvidence(approvedInput, current, NOW));
    const response = await c.runExecutor();
    const policyText = splitGeneralPolicy(response.text);
    return { syntheticRefreshed, approvedDoctored, approvedRefreshed, reason: c.reason, closedFormat: policyText === null ? null : formatCapacityHandoff(policyText), policySelected: policyText === null ? false : isSelectedGuidance("POLICY_GENERAL", policyText) };
}

describe("capacity decision table on isolated PostgreSQL", () => {
    it.each(CAPACITY_EVIDENCE_CASE_IDS)("hands off the class capacity for %s — 구조적 유효 입력, 실제 승인 아님", async (caseId) => {
        expect(await evaluateCase(caseId)).toEqual({ syntheticRefreshed: null, approvedDoctored: EXPECTED_VERIFY[caseId].doctored, approvedRefreshed: EXPECTED_VERIFY[caseId].refreshed, reason: CASE_REASONS[caseId], closedFormat: EXPECTED_CLOSED, policySelected: true });
    });
});
