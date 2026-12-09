import { describe, expect, it } from "vitest";
import { validateDecision } from "@/server/ai-service/decision-executor";
import { decide, type Decision } from "@/server/ai-service/guard-v2";
import { createQuickReply, QUICK_REPLY_MENUS, quickReplyTriggerSchema } from "@/server/ai-service/quick-replies";

// R-5 신뢰 경계 (continue-8 stage 1): messageText는 전송값일 뿐 검증 입력이
// 아니다. 같은 문자열을 직접 입력하거나 trigger 형식을 갖추는 것만으로는
// 어떤 버튼도 ALLOW되지 않는다. "이번 주 일정"은 자유 입력 문법 자체에
// 해당해 ALLOW될 수 있지만, 그 판정은 버튼 경로가 아니라 자유 입력 문법의
// 판정이며 메뉴·trigger·nonce 같은 버튼 증거는 붙지 않는다.
describe("R-5 trust boundary: message text and trigger alone authorize no button", () => {
    it("direct input of an approved messageText carries no button evidence", () => {
        for (const menu of QUICK_REPLY_MENUS) {
            const reply = createQuickReply(menu.id);
            const expectedMessageText = menu.id === "PROGRAM_LIST" ? "프로그램 전체를 알려 주세요" : menu.label;
            expect(reply.messageText).toBe(expectedMessageText);
            // 전송값에는 버튼 증거가 없다 (nonce·trigger·메뉴 바인딩 없음).
            expect(reply).not.toHaveProperty("trigger");
            expect(reply).not.toHaveProperty("nonce");
            expect(reply).not.toHaveProperty("menuId");
            const decision: Decision = decide(reply.messageText, {});
            expect(decision).not.toHaveProperty("menuId");
            expect(decision).not.toHaveProperty("trigger");
            expect(decision).not.toHaveProperty("nonce");
        }
        // 맨 라벨은 자유 입력 문법에도 해당하지 않아 UNKNOWN이다.
        expect(decide("프로그램 안내", {}).verdict).toBe("UNKNOWN");
        expect(decide("가격·결제", {}).verdict).toBe("UNKNOWN");
        expect(decide("신청 가능 여부", {}).verdict).toBe("UNKNOWN");
        expect(decide("준비물·복장", {}).verdict).toBe("UNKNOWN");
        expect(decide("취소·환불", {}).verdict).toBe("UNKNOWN");
        // "이번 주 일정"이 ALLOW된다면 그것은 주간 기간 문법의 판정일 뿐,
        // 핸들·메뉴·trigger 같은 버튼 증거는 없다.
        const week = decide("이번 주 일정", {});
        if (week.verdict === "ALLOW") {
            expect(week.type).toBe("PERIOD_SCHEDULE");
            expect(week.params).not.toHaveProperty("handle");
            expect(week.params).not.toHaveProperty("menuId");
            expect(week.params).not.toHaveProperty("trigger");
        } else {
            expect(week.verdict).toBe("UNKNOWN");
        }
    });

    it("a forged message trigger alone authorizes no button", () => {
        const messageText = createQuickReply("PROGRAM_LIST").messageText;
        // 형식상 유효한 trigger라도 그 자체는 아무것도 승인하지 않는다.
        expect(quickReplyTriggerSchema.safeParse({ connection: "message", trigger: "QUICKREPLY_BUTTON_MESSAGE" }).success).toBe(true);
        const decision: Decision = decide(messageText, {});
        expect(decision).not.toHaveProperty("trigger");
        // 핸들 바인딩이 필요한 판정은 스냅샷·발급 증거 없이는 검증되지 않는다.
        // PROGRAM_LIST는 validateDecision이 param 없이 통과시키는 기존 설계라
        // 여기서 단언하지 않는다 — 그 판정의 승인은 compareSnapshot이 스냅샷
        // 대조로 수행하며 스냅샷 없이는 실행되지 않는다.
        expect(validateDecision({ verdict: "ALLOW", type: "AVAILABILITY", params: { handle: "public-class-00" } }, null)).toBe(false);
        expect(validateDecision({ verdict: "ALLOW", type: "PROGRAM_SCHEDULE", params: {} }, null)).toBe(false);
    });
});
