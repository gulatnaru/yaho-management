import { describe, expect, it } from "vitest";
import { decide, GENERAL_HANDOFF } from "@/server/ai-service/guard-v2";
import { cases, checkGuard } from "./guard-v2-fixture";

describe("173 frozen guard fixtures", () => {
    it("retains the frozen fixture counts", () => {
        expect(cases).toHaveLength(173);
        for (const [group, count] of [["spec37", 37], ["l2", 12], ["new-example", 2], ["insert4", 52], ["insert-names", 39], ["insert-mid", 1]] as const) {
            expect(cases.filter(item => item.group === group)).toHaveLength(count);
        }
    });
    it.each(cases.map(({ id }) => [id]))("fixture %s", id => checkGuard(id));
});

describe("guard parameter and boundary contracts", () => {
    const context = { refDate: "2026-10-14", programNameCounts: { "합성 숲": 1, "합성 중복": 2 }, programNameHandle: { "합성 숲": "public-program-1" }, issuedHandles: new Set(["public-class-19"]) };
    it.each([
        ["PROGRAM", "합성 숲 일정", "PROGRAM_SCHEDULE"],
        ["PRICE", "야호 가격 알려주세요", "PRICE"],
        ["REFUND_PRICE", "야호 환불/가격", "REFUND_PRICE"],
        ["PREPARATION", "야호 준비물", "PREPARATION"],
        ["RAIN", "비 오면 진행하나요", "RAIN"],
        ["RAIN", "야호 비가 오면 운영하나요", "RAIN"],
        ["PREPARATION_RAIN", "준비물과 우천", "PREPARATION_RAIN"],
        ["POLICY", "야호 운영정책", "POLICY"],
        ["PAYMENT", "야호 결제 방법", "PAYMENT"],
        ["REFUND", "야호 환불 알려주세요", "CANCELLATION_REFUND"],
    ])("returns only interpreted parameters for %s", (_id, input, type) => {
        expect(decide(input, context)).toEqual({ verdict: "ALLOW", type, params: _id === "PROGRAM" ? { handle: "public-program-1", name: "합성 숲" } : {} });
    });
    it("fails closed when a program handle is missing", () => {
        expect(decide("합성 숲 일정", { refDate: "2026-10-14", programNameCounts: { "합성 숲": 1 } })).toEqual({ verdict: "UNKNOWN", type: null, phrase: GENERAL_HANDOFF });
    });
    it("returns only an issued handle", () => {
        expect(decide("public-class-19 신청 가능한가요", context)).toEqual({ verdict: "ALLOW", type: "AVAILABILITY", params: { handle: "public-class-19" } });
    });
    it.each([
        ["DUPLICATE", "합성 중복 일정"], ["UNKNOWN", "합성 미등록 일정"], ["PROGRAM_ASK", "합성 숲 일정 알려 주세요"],
        ["PAST", "10월 13일 일정"], ["INVALID", "2026년 2월 29일 일정"], ["WEEKDAY", "수요일 일정"],
        ["PHONE_ONLY", "운동화 123-456-789"], ["BIRTH_ONLY", "생년월일 1990년 5월 3일"],
    ])("rejects ambiguous fixture %s", (_id, input) => {
        expect(decide(input, context)).toEqual({ verdict: "UNKNOWN", type: null, phrase: GENERAL_HANDOFF });
    });
    it("includes the reference date in the remaining month", () => {
        expect(decide("10월 일정", context)).toEqual({ verdict: "ALLOW", type: "PERIOD_SCHEDULE", params: { period: { kind: "month", start: "2026-10-14", end: "2026-10-31" } } });
    });
});
