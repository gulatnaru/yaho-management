import { expect, it } from "vitest";
import { verifyCapacityEvidence } from "@/server/ai-service/capacity-evidence";
import { isSelectedGuidance } from "@/server/ai-service/tools";
import { CAPACITY_EVIDENCE_CASE_IDS, CASE_AS_OF, CASE_REASONS, createFakeDbCapacityStore, formatCapacityHandoff, makeCapacityEvidenceCase, splitGeneralPolicy, toApprovedStructuredInput, type CapacityEvidenceCaseId } from "./capacity-evidence-cases";
import { fakeDb, seedConfig } from "./fake-db";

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

async function evaluateCase(caseId: CapacityEvidenceCaseId) {
    const fake = fakeDb();
    seedConfig(fake);
    const c = await makeCapacityEvidenceCase(caseId, fake.db, createFakeDbCapacityStore(fake));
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

it.each(CAPACITY_EVIDENCE_CASE_IDS)("hands off the class capacity for %s — 구조적 유효 입력, 실제 승인 아님", async (caseId) => {
    expect(await evaluateCase(caseId)).toEqual({ syntheticRefreshed: null, approvedDoctored: EXPECTED_VERIFY[caseId].doctored, approvedRefreshed: EXPECTED_VERIFY[caseId].refreshed, reason: CASE_REASONS[caseId], closedFormat: EXPECTED_CLOSED, policySelected: true });
});

it("rejects an unknown case id", async () => {
    const fake = fakeDb();
    seedConfig(fake);
    await expect(makeCapacityEvidenceCase("not-a-case" as CapacityEvidenceCaseId, fake.db, createFakeDbCapacityStore(fake))).rejects.toThrow("UNKNOWN_CAPACITY_EVIDENCE_CASE");
});
