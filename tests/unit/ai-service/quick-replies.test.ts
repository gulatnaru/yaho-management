import { describe, expect, it } from "vitest";
import { ServiceDenied } from "@/server/ai-service/contracts";
import { APPROVED_MESSAGE_TEXTS, createQuickReply, getQuickReplyMenuConfig, QUICK_REPLY_BLOCK_CONFIGS, QUICK_REPLY_MENU_CONFIGS, QUICK_REPLY_MENUS, quickReplySchema, quickReplyTriggerSchema } from "@/server/ai-service/quick-replies";

describe("Q1 quick replies", () => {
    it("defines the six approved button labels and types as immutable data", () => {
        expect(QUICK_REPLY_MENUS).toEqual([
            { id: "PROGRAM_LIST", label: "프로그램 안내", types: ["PROGRAM_LIST"] },
            { id: "PERIOD_SCHEDULE", label: "이번 주 일정", types: ["PERIOD_SCHEDULE"] },
            { id: "AVAILABILITY", label: "신청 가능 여부", types: ["AVAILABILITY"] },
            { id: "PRICE + PAYMENT", label: "가격·결제", types: ["PRICE", "PAYMENT"] },
            { id: "PREPARATION", label: "준비물·복장", types: ["PREPARATION"] },
            { id: "CANCELLATION_REFUND", label: "취소·환불", types: ["CANCELLATION_REFUND"] },
        ]);
        expect(Object.isFrozen(QUICK_REPLY_MENUS)).toBe(true);
        for (const menu of QUICK_REPLY_MENUS) {
            expect(Object.isFrozen(menu)).toBe(true);
            expect(Object.isFrozen(menu.types)).toBe(true);
        }
    });

    it("accepts only the lowercase action", () => {
        const reply = { label: "프로그램 안내", action: "message", messageText: "fixture" };
        expect(quickReplySchema.safeParse(reply).success).toBe(true);
        expect(quickReplySchema.safeParse({ ...reply, action: "Message" }).success).toBe(false);
    });

    it("checks both trigger mappings and rejects their opposites", () => {
        expect(quickReplyTriggerSchema.safeParse({ connection: "message", trigger: "QUICKREPLY_BUTTON_MESSAGE" }).success).toBe(true);
        expect(quickReplyTriggerSchema.safeParse({ connection: "block", trigger: "QUICKREPLY_BUTTON_BLOCK" }).success).toBe(true);
        expect(quickReplyTriggerSchema.safeParse({ connection: "message", trigger: "QUICKREPLY_BUTTON_BLOCK" }).success).toBe(false);
        expect(quickReplyTriggerSchema.safeParse({ connection: "block", trigger: "QUICKREPLY_BUTTON_MESSAGE" }).success).toBe(false);
    });

    // R-5 일괄 승인으로 6개 메뉴에 전송값이 등록됐다. 등록 전에는 이 테스트가
    // 전원 거부를 단언했지만, 이제는 미등록 ID만 거부하고 등록 메뉴는 승인
    // 전송값을 반환한다 (동작 변경 — 기대값 완화가 아니라 승인된 동작 반영).
    it("rejects unregistered menus and returns the approved text for registered menus", () => {
        expect(() => createQuickReply("unregistered")).toThrow();
        for (const menu of QUICK_REPLY_MENUS) {
            const expectedMessageText = menu.id === "PROGRAM_LIST" ? "프로그램 전체를 알려 주세요" : menu.label;
            expect(createQuickReply(menu.id).messageText).toBe(expectedMessageText);
        }
    });

    it("rejects empty, missing, and additional quick reply fields", () => {
        const reply = { label: "fixture", action: "message", messageText: "fixture" };
        expect(quickReplySchema.safeParse({ ...reply, label: "" }).success).toBe(false);
        expect(quickReplySchema.safeParse({ ...reply, messageText: "" }).success).toBe(false);
        expect(quickReplySchema.safeParse({ action: "message", messageText: "fixture" }).success).toBe(false);
        expect(quickReplySchema.safeParse({ label: "fixture", messageText: "fixture" }).success).toBe(false);
        expect(quickReplySchema.safeParse({ label: "fixture", action: "message" }).success).toBe(false);
        expect(quickReplySchema.safeParse({ ...reply, extra: "fixture" }).success).toBe(false);
    });

    it("rejects missing and additional trigger mapping fields", () => {
        for (const mapping of [
            { connection: "message", trigger: "QUICKREPLY_BUTTON_MESSAGE" },
            { connection: "block", trigger: "QUICKREPLY_BUTTON_BLOCK" },
        ]) {
            expect(quickReplyTriggerSchema.safeParse({ ...mapping, extra: "fixture" }).success).toBe(false);
            expect(quickReplyTriggerSchema.safeParse({ connection: mapping.connection }).success).toBe(false);
            expect(quickReplyTriggerSchema.safeParse({ trigger: mapping.trigger }).success).toBe(false);
        }
    });

    it("denies an unregistered ID with ServiceDenied and serves all six registered menus", () => {
        expect(() => createQuickReply("unregistered")).toThrow(ServiceDenied);
        for (const menu of QUICK_REPLY_MENUS) expect(() => createQuickReply(menu.id)).not.toThrow(ServiceDenied);
    });
});

describe("R-5 approved message texts (continue-8 stage 1)", () => {
    // 6건: 전송값 정확 + UTF-8 라벨 동등
    it.each([
        ["PROGRAM_LIST", "프로그램 안내", "프로그램 전체를 알려 주세요"],
        ["PERIOD_SCHEDULE", "이번 주 일정", "이번 주 일정"],
        ["AVAILABILITY", "신청 가능 여부", "신청 가능 여부"],
        ["PRICE + PAYMENT", "가격·결제", "가격·결제"],
        ["PREPARATION", "준비물·복장", "준비물·복장"],
        ["CANCELLATION_REFUND", "취소·환불", "취소·환불"],
    ] as const)("menu %s sends its approved messageText as UTF-8 (label for five menus, separate text for PROGRAM_LIST)", (menuId, label, messageText) => {
        const reply = createQuickReply(menuId);
        expect(reply.label).toBe(label);
        expect(reply.messageText).toBe(messageText);
        expect(Buffer.from(reply.messageText, "utf8")).toEqual(Buffer.from(messageText, "utf8"));
        expect(new TextEncoder().encode(reply.messageText)).toEqual(new TextEncoder().encode(messageText));
        expect(quickReplySchema.safeParse(reply).success).toBe(true);
        expect(APPROVED_MESSAGE_TEXTS[menuId]).toBe(messageText);
    });

    // 1건: 정확한 message trigger
    it("binds every menu to the message connection and QUICKREPLY_BUTTON_MESSAGE trigger", () => {
        expect(QUICK_REPLY_MENU_CONFIGS).toHaveLength(6);
        for (const config of QUICK_REPLY_MENU_CONFIGS) {
            expect(config.connection).toBe("message");
            expect(config.trigger).toBe("QUICKREPLY_BUTTON_MESSAGE");
            expect(quickReplyTriggerSchema.safeParse({ connection: config.connection, trigger: config.trigger }).success).toBe(true);
            expect(getQuickReplyMenuConfig(config.id)).toBe(config);
        }
    });

    // 1건: frozen
    it("freezes the approved map and every menu config", () => {
        expect(Object.isFrozen(APPROVED_MESSAGE_TEXTS)).toBe(true);
        expect(Object.isFrozen(QUICK_REPLY_MENU_CONFIGS)).toBe(true);
        expect(Object.isFrozen(QUICK_REPLY_BLOCK_CONFIGS)).toBe(true);
        for (const config of QUICK_REPLY_MENU_CONFIGS) expect(Object.isFrozen(config)).toBe(true);
        expect(() => { (APPROVED_MESSAGE_TEXTS as Record<string, string>).PROGRAM_LIST = "위조"; }).toThrow();
        expect(APPROVED_MESSAGE_TEXTS.PROGRAM_LIST).toBe("프로그램 전체를 알려 주세요");
    });

    // 1건: 미등록 ID 거부
    it("rejects unregistered menu IDs with ServiceDenied", () => {
        for (const id of ["unregistered", "program_list", "PROGRAM-LIST", ""]) {
            expect(() => createQuickReply(id)).toThrow(ServiceDenied);
            expect(() => getQuickReplyMenuConfig(id)).toThrow(ServiceDenied);
        }
    });

    // 1건: 대문자 action 거부 (승인된 전송값 기준)
    it("rejects the uppercase action on an approved reply", () => {
        const reply = createQuickReply("PROGRAM_LIST");
        expect(quickReplySchema.safeParse({ ...reply, action: "Message" }).success).toBe(false);
        expect(quickReplySchema.safeParse({ ...reply, action: "MESSAGE" }).success).toBe(false);
        expect(quickReplySchema.safeParse(reply).success).toBe(true);
    });

    // 1건: 잘못된 trigger 거부 (승인된 구성 기준)
    it("rejects a mismatched trigger for the approved message config", () => {
        const config = getQuickReplyMenuConfig("PREPARATION");
        expect(quickReplyTriggerSchema.safeParse({ connection: "message", trigger: "QUICKREPLY_BUTTON_BLOCK" }).success).toBe(false);
        expect(quickReplyTriggerSchema.safeParse({ connection: "block", trigger: config.trigger }).success).toBe(false);
        expect(quickReplyTriggerSchema.safeParse({ connection: config.connection, trigger: config.trigger }).success).toBe(true);
    });

    // 1건: block 허용 행 0
    it("approves zero block-connection rows for any menu", () => {
        expect(QUICK_REPLY_BLOCK_CONFIGS).toHaveLength(0);
        expect(QUICK_REPLY_MENU_CONFIGS.filter(config => (config.connection as string) === "block")).toHaveLength(0);
        expect(QUICK_REPLY_MENU_CONFIGS.filter(config => (config.trigger as string) === "QUICKREPLY_BUTTON_BLOCK")).toHaveLength(0);
    });
});
