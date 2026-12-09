import "server-only";
import { z } from "zod";
import { ServiceDenied } from "./contracts";

const menuDefinitions = [
    { id: "PROGRAM_LIST", label: "프로그램 안내", types: ["PROGRAM_LIST"] },
    { id: "PERIOD_SCHEDULE", label: "이번 주 일정", types: ["PERIOD_SCHEDULE"] },
    { id: "AVAILABILITY", label: "신청 가능 여부", types: ["AVAILABILITY"] },
    { id: "PRICE + PAYMENT", label: "가격·결제", types: ["PRICE", "PAYMENT"] },
    { id: "PREPARATION", label: "준비물·복장", types: ["PREPARATION"] },
    { id: "CANCELLATION_REFUND", label: "취소·환불", types: ["CANCELLATION_REFUND"] },
] as const;

export const QUICK_REPLY_MENUS = Object.freeze(menuDefinitions.map(menu => Object.freeze({
    ...menu,
    types: Object.freeze([...menu.types]),
})));

export const quickReplySchema = z.object({
    label: z.string().min(1),
    action: z.literal("message"),
    messageText: z.string().min(1),
}).strict();

export const quickReplyTriggerSchema = z.discriminatedUnion("connection", [
    z.object({ connection: z.literal("message"), trigger: z.literal("QUICKREPLY_BUTTON_MESSAGE") }).strict(),
    z.object({ connection: z.literal("block"), trigger: z.literal("QUICKREPLY_BUTTON_BLOCK") }).strict(),
]);

// R-5 일괄 승인 (2026-12-02 흥영 결정): 6개 메뉴의 전송값은 라벨과 동일하다 — 단, PROGRAM_LIST는 결정 611·614(D1)에 따라 예외로, 전송값은 "프로그램 전체를 알려 주세요"이다.
// messageText는 전송값일 뿐 신뢰 증거가 아니다 — 가드·핸들러는 이 값을
// 검증 입력으로 사용하지 않는다.
export const APPROVED_MESSAGE_TEXTS: Readonly<Record<string, string>> = Object.freeze({
    PROGRAM_LIST: "프로그램 전체를 알려 주세요",
    PERIOD_SCHEDULE: "이번 주 일정",
    AVAILABILITY: "신청 가능 여부",
    "PRICE + PAYMENT": "가격·결제",
    PREPARATION: "준비물·복장",
    CANCELLATION_REFUND: "취소·환불",
});

export type QuickReplyMenuConfig = {
    readonly id: string;
    readonly connection: "message";
    readonly trigger: "QUICKREPLY_BUTTON_MESSAGE";
    readonly messageText: string;
};

/** 로컬 구성 계약: 메뉴 ID·연결 방식·trigger·승인 전송값을 하나로 묶는다. */
export const QUICK_REPLY_MENU_CONFIGS: readonly QuickReplyMenuConfig[] = Object.freeze(
    QUICK_REPLY_MENUS.map(menu => Object.freeze({
        id: menu.id,
        connection: "message" as const,
        trigger: "QUICKREPLY_BUTTON_MESSAGE" as const,
        messageText: APPROVED_MESSAGE_TEXTS[menu.id]!,
    })),
);

/** 블록 연결 허용 행은 어떤 메뉴에도 없다 (Q4 P-3/P-5 미확정). */
export const QUICK_REPLY_BLOCK_CONFIGS: readonly never[] = Object.freeze([]);

export function getQuickReplyMenuConfig(menuId: string): QuickReplyMenuConfig {
    const config = QUICK_REPLY_MENU_CONFIGS.find(item => item.id === menuId);
    if (!config) throw new ServiceDenied();
    return config;
}

export function createQuickReply(menuId: string): z.infer<typeof quickReplySchema> {
    const config = getQuickReplyMenuConfig(menuId);
    const menu = QUICK_REPLY_MENUS.find(item => item.id === menuId);
    if (!menu) throw new ServiceDenied();
    return quickReplySchema.parse({ label: menu.label, action: "message", messageText: config.messageText });
}
