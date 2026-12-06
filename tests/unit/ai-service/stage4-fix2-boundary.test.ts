import { describe, expect, it } from "vitest";
import { decide, HEADCOUNT_HANDOFF } from "@/server/ai-service/guard-v2";
import { groundedReply } from "@/server/ai-service/tools";

describe("capacity and participant questions", () => {
    it.each([
        "수업 정원은 몇 명까지인가요", "클래스 정원이 얼마인가요",
        "야호 수업 정원 어떻게 되나요", "클래스의 정원 안내해 주세요",
        "수업 정원 확인해주세요", "정원이 몇 명이에요?", "정원 몇 명까지예요?", "야호 수업 정원 알려주세요",
    ])("routes %s to general policy", question => {
        expect(decide(question)).toEqual({ verdict: "ALLOW", type: "POLICY", params: { guidanceScope: "POLICY_GENERAL" } });
    });
    it.each([
        "현재 신청자 수 알려 주세요", "지금 예약 인원은 몇 명인가요",
        "수업의 현재 참여 인원이 얼마나 되나요", "야호 클래스 신청자 안내해주세요",
        "클래스 지금 예약자 수 안내해 주세요",
    ])("withholds the participant count for %s", question => {
        expect(decide(question)).toEqual({ verdict: "HANDOFF", type: null, phrase: HEADCOUNT_HANDOFF });
    });
    it.each(["정원 몇 명이에요? 현재 신청자 수 알려주세요", "정원 몇 명이에요? test@example.com", "수업정원 몇 명이에요", "정원 몇 명이에요 추가"]) ("does not allow mixed or partial capacity question %s", question => {
        expect(decide(question).verdict).not.toBe("ALLOW");
    });
    it("does not turn a mixed question into a count-only question", () => {
        expect(decide("현재 신청자 수 알려 주세요 그리고 준비물").verdict).not.toBe("ALLOW");
    });
});

describe("published schedule numeric fields", () => {
    const item = { handle: "class", programHandle: "program", startsAt: "2026-12-05T09:00:00.000Z", endsAt: "2026-12-05T10:00:00.000Z", location: "숲" };
    it("renders an approved canonical calendar day and time", () => {
        expect(groundedReply({ kind: "CLASSES", items: [item] })).toBe("12월 5일 오후 6시 00분 숲");
    });
    it("fails closed for a leap day lacking an approved yearless atom", () => {
        expect(() => groundedReply({ kind: "CLASSES", items: [{ ...item, startsAt: "2028-02-29T09:00:00.000Z" }] })).toThrow();
    });
    it("does not allow count text in a location", () => {
        expect(() => groundedReply({ kind: "CLASSES", items: [{ ...item, location: "3자리 남음" }] })).toThrow();
    });
});
