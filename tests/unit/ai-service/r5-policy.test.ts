import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { HANDOFF } from "@/server/ai-service/contracts";
import { executeDecision, rainYahoSideRefundReply, type RefundQuestionScope } from "@/server/ai-service/decision-executor";
import { decide, GENERAL_HANDOFF } from "@/server/ai-service/guard-v2";
import { createTools, groundedReply, isSelectedGuidance, selectApprovedSentences, type Tools } from "@/server/ai-service/tools";
import { fakeDb } from "./fake-db";

/** 승인 원문은 런타임에 파일을 바이트로 읽는다. 제품 코드에 원문을 복제하지
 *  않으며, 원본에 접근할 수 없으면 테스트를 PASS가 아닌 BLOCKED로 기록한다. */
function readApprovedOriginal(filename: string): string {
    try {
        return readFileSync(new URL(`../../../../yaho-oq16-approved-v1/${filename}`, import.meta.url), "utf8");
    } catch {
        throw new Error(`BLOCKED: approved original ${filename} is unreadable; RAIN :9 comparison is impossible`);
    }
}
const rain = readApprovedOriginal("yaho_oq16_rain_v1.txt");
const policy = readApprovedOriginal("yaho_oq16_policy_v2.txt");
const signal = () => new AbortController().signal;

describe("R-5 POLICY v2 / RAIN v1 limited application (continue-8 stage 4)", () => {
    it("selects POLICY P2, P3 and all of P4 without P1", () => {
        const text = selectApprovedSentences("POLICY", policy, "POLICY_GENERAL");
        expect(text).toBe("신청 링크를 통해 접수할 수 있고, 입금 확인 후 예약이 확정됩니다.\n야호 숲체험은 만 4세부터 만 7세까지의 어린이를 대상으로 합니다.\n보호자 없이 아이들만 선생님과 함께 참여하는 수업이며, 한 반의 아동 정원은 기본 8명입니다.");
        expect(text).not.toContain("6시");
    });
    it.each(["COLD", "WEATHER_NOTICE", "YAHO_CANCELLATION", "RAIN_PERSONAL_CANCELLATION"] as const)("selects only the approved RAIN scope %s", scope => {
        const text = selectApprovedSentences("RAIN", rain, scope);
        expect(text).not.toBeNull();
        for (const line of text!.split("\n")) expect(rain).toContain(line);
    });
    it("rejects modified raw content and wrong question scope", () => {
        expect(selectApprovedSentences("POLICY", policy + " ", "POLICY_GENERAL")).toBeNull();
        expect(selectApprovedSentences("RAIN", rain + " ", "COLD")).toBeNull();
        expect(selectApprovedSentences("POLICY", policy, "COLD")).toBeNull();
    });
    it.each([" ", "\n", "8명", " 신청 5명", ".", "\u200b"])("rejects extra text on the selected POLICY (%j)", suffix => {
        const selected = selectApprovedSentences("POLICY", policy, "POLICY_GENERAL")!;
        expect(isSelectedGuidance("POLICY_GENERAL", selected + suffix)).toBe(false);
    });
    it.each(["정원", "8명", "선생님", "보호자", "수업", "기본"])("rejects a modified P4 word (%s)", word => {
        expect(selectApprovedSentences("POLICY", policy.replace(word, `${word}변조`), "POLICY_GENERAL")).toBeNull();
    });
    it("only returns selected POLICY sentences for an approved matching version", async () => {
        const f = fakeDb();
        f.seed("aiServiceKnowledgeEntry", { environment: "PREVIEW", topic: "POLICY", content: policy, approved: true, version: 2 });
        const tools = createTools(f.db, "PREVIEW");
        const decision = decide("야호 운영정책", { refDate: new Date("2026-10-15T00:00:00Z") });
        if (decision.verdict !== "ALLOW") throw new Error("expected POLICY");
        const reply = await executeDecision(decision, null, tools, signal());
        expect(reply.text).toBe(`일반 정책:\n${selectApprovedSentences("POLICY", policy, "POLICY_GENERAL")}`);
        f.state.aiServiceKnowledgeEntry[0].approved = false;
        expect((await executeDecision(decision, null, tools, signal())).text).toBe(GENERAL_HANDOFF);
    });
    it.each(["정원이 몇 명이에요?", "정원 몇 명까지예요?", "야호 수업 정원 알려주세요", "클래스의 정원 안내해 주세요"])("answers %s with only the general policy", async question => {
        const f = fakeDb();
        f.seed("aiServiceKnowledgeEntry", { environment: "PREVIEW", topic: "POLICY", content: policy, approved: true, version: 2 });
        const decision = decide(question);
        expect(decision).toEqual({ verdict: "ALLOW", type: "POLICY", params: { guidanceScope: "POLICY_GENERAL" } });
        if (decision.verdict !== "ALLOW") throw new Error("expected POLICY");
        const reply = await executeDecision(decision, null, createTools(f.db, "PREVIEW"), signal());
        expect(reply.text).toBe(`일반 정책:\n${selectApprovedSentences("POLICY", policy, "POLICY_GENERAL")}`);
        expect(reply.text).not.toContain("해당 클래스 정원");
    });
    it("returns R1 and R2 for cold weather", () => {
        expect(selectApprovedSentences("RAIN", rain, "COLD")).toBe([rain.split("\n")[2], rain.split("\n")[4]].join("\n"));
    });
    it("returns exactly R3 and R4 for weather notice", () => {
        expect(selectApprovedSentences("RAIN", rain, "WEATHER_NOTICE")).toBe(rain.split("\n")[6].replace(". ", ".\n"));
    });
    it("returns only R5 for YAHO cancellation", () => {
        expect(selectApprovedSentences("RAIN", rain, "YAHO_CANCELLATION")).toBe(rain.split("\n")[8].split(". ")[0] + ".");
    });
    it("returns only R6 for individual rain cancellation", () => {
        expect(selectApprovedSentences("RAIN", rain, "RAIN_PERSONAL_CANCELLATION")).toBe(rain.split("\n")[8].split(". ")[1]);
    });
    it("rejects unapproved RAIN", async () => {
        const f = fakeDb(); f.seed("aiServiceKnowledgeEntry", { environment: "PREVIEW", topic: "RAIN", content: rain, approved: false, version: 1 });
        expect(await createTools(f.db, "PREVIEW").selectApprovedGuidance!("COLD")).toBeNull();
    });
    it("rejects changed RAIN bytes", async () => {
        const f = fakeDb(); f.seed("aiServiceKnowledgeEntry", { environment: "PREVIEW", topic: "RAIN", content: rain + " ", approved: true, version: 1 });
        expect(await createTools(f.db, "PREVIEW").selectApprovedGuidance!("COLD")).toBeNull();
    });
    it("rejects forged selected text from a tool", async () => {
        const tools: Tools = { execute: async () => ({ kind: "GUIDANCE", content: null }), selectApprovedGuidance: async () => "보호자 없이 아이들만 참여합니다." };
        expect(await executeDecision({ verdict: "ALLOW", type: "POLICY", params: {} }, null, tools, signal())).toEqual({ text: GENERAL_HANDOFF, category: "HUMAN_HANDOFF" });
    });
    it("withholds POLICY from the tool and hands off both general and cold-weather questions", async () => {
        const f = fakeDb();
        f.seed("aiServiceKnowledgeEntry", { environment: "PREVIEW", topic: "POLICY", content: policy, approved: true });
        const tools = createTools(f.db, "PREVIEW");
        expect(policy).toMatch(/정원[^\n]*8명/);
        const payload = await tools.execute({ name: "get_approved_guidance", args: { topic: "POLICY" } }, signal());
        expect(payload).toEqual({ kind: "GUIDANCE", content: null });
        expect(JSON.stringify(payload)).not.toContain("8명");
        expect(groundedReply({ kind: "GUIDANCE", content: policy }, "POLICY")).toBe(HANDOFF);
        for (const question of ["야호 운영정책", "추우면 수업하나요"]) {
            const decision = decide(question, { refDate: new Date("2026-10-15T00:00:00Z") });
            expect(decision).toMatchObject({ verdict: "ALLOW", type: "POLICY" });
            if (decision.verdict !== "ALLOW") throw new Error("expected POLICY");
            const reply = await executeDecision(decision, null, tools, signal());
            expect(reply).toEqual({ text: GENERAL_HANDOFF, category: "HUMAN_HANDOFF" });
            expect(reply.text).not.toMatch(/정원|8명/);
        }
    });
    it("applies RAIN :9 first sentence only to a proven yaho-side cancellation and hands off every other refund scope", async () => {
        const line9 = rain.replace(/\r\n?/g, "\n").split("\n")[8];
        const firstSentence = line9.slice(0, line9.indexOf(".") + 1);
        expect(firstSentence).toContain("전액 환불");
        expect(firstSentence).not.toContain("기존 취소");
        // 원문 한정 조건: 야호 측 취소에만 첫 문장이 적용된다.
        expect(rainYahoSideRefundReply("YAHO_SIDE_CANCELLATION", rain)).toBe(firstSentence);
        // 음성 대상: 다른 사유·기한·절차·결제·가격으로는 일반화하지 않는다.
        const negatives: RefundQuestionScope[] = ["PERSONAL_CANCELLATION", "RAIN_PERSONAL_CANCELLATION", "DEADLINE_OR_PROCEDURE", "PAYMENT_OR_PRICE", "UNSPECIFIED"];
        for (const scope of negatives) expect(rainYahoSideRefundReply(scope, rain)).toBe(HANDOFF);
        // 원문 부재·변조 시에도 HANDOFF다.
        expect(rainYahoSideRefundReply("YAHO_SIDE_CANCELLATION", null)).toBe(HANDOFF);
        expect(rainYahoSideRefundReply("YAHO_SIDE_CANCELLATION", rain.replace("전액 환불", "일부 환불"))).toBe(HANDOFF);
        // executor 경계: scope가 증명된 합성 판정만 첫 문장을 반환한다.
        const tools: Tools = { execute: async () => ({ kind: "GUIDANCE", content: rain }) };
        const proven = await executeDecision(
            { verdict: "ALLOW", type: "CANCELLATION_REFUND", params: { refundScope: "YAHO_SIDE_CANCELLATION" } },
            null, tools, signal());
        expect(proven).toEqual({ text: firstSentence, category: "GUIDANCE" });
        expect(proven.text).not.toContain("2시간");
        // scope 없는 실경로 판정은 HANDOFF다.
        expect(await executeDecision({ verdict: "ALLOW", type: "CANCELLATION_REFUND", params: {} }, null, tools, signal()))
            .toEqual({ text: GENERAL_HANDOFF, category: "HUMAN_HANDOFF" });
        expect(await executeDecision(
            { verdict: "ALLOW", type: "CANCELLATION_REFUND", params: { refundScope: "PERSONAL_CANCELLATION" } },
            null, tools, signal())).toEqual({ text: GENERAL_HANDOFF, category: "HUMAN_HANDOFF" });
    });
});
