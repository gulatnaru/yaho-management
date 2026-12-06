import { randomBytes } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { decide, GENERAL_HANDOFF } from "@/server/ai-service/guard-v2";
import { handleSkill } from "@/server/ai-service/handler";
import { deriveStableRequestId } from "@/server/ai-service/request-id";
import type { ToolResult } from "@/server/ai-service/tools";
import { syntheticContext, syntheticHandlerDependencies } from "@/tests/eval/ai-service/synthetic";
import { now } from "./fake-db";

const secret = "synthetic-duplicate-secret-0123456789abcdef";
const headers = () => new Headers({ "x-yaho-skill-key": secret });
const utterance = "야호 준비물 알려 주세요";
const raw = JSON.stringify({ bot: { id: "synthetic-bot" },
    userRequest: { utterance, user: { id: "synthetic-guardian" } },
    action: { id: "synthetic-action", name: "synthetic" } });
const keys = () => ({ encryption: { v1: randomBytes(32) }, hmac: { v1: randomBytes(32) }, activeEncryption: "v1", activeHmac: "v1" });

function setup() {
    const context = syntheticContext();
    const deps = syntheticHandlerDependencies(context);
    deps.keys = keys();
    deps.secret = secret;
    deps.botId = "synthetic-bot";
    return { context, deps };
}
const stableId = (userId = "synthetic-guardian", text = utterance) =>
    deriveStableRequestId({ botId: "synthetic-bot", userId, blockId: "", utterance: text, now });

describe("duplicate, concurrency, and quota (flow 10)", () => {
    it("classifies preparation, schedule, and payment input fixtures", () => {
        expect(decide("야호 준비물을 알려 주세요").verdict).toBe("ALLOW");
        expect(decide(utterance).verdict).toBe("ALLOW");
        expect(decide("12월 숲체험 일정 알려주세요.").verdict).toBe("UNKNOWN");
        expect(decide("야호 결제 방법 알려 주세요").verdict).toBe("ALLOW");
    });
    it("replays the same stable request id as a handoff without dispatching again", async () => {
        const { context, deps } = setup();
        const id = stableId();
        const first = await handleSkill(headers(), raw, id, deps);
        expect(first.template.outputs[0].simpleText.text).toBe(GENERAL_HANDOFF);
        const second = await handleSkill(headers(), raw, id, deps);
        expect(second.template.outputs[0].simpleText.text).toBe(GENERAL_HANDOFF);
        expect(context.fake.state.aiServiceRequest).toHaveLength(1);
        expect(context.fake.state.aiServiceRequest[0]).toMatchObject({ status: "SETTLED", dispatched: true, usedKrw: 0 });
    });

    it("rejects the same stable request id with a different utterance and never dispatches again", async () => {
        const { context, deps } = setup();
        const id = stableId();
        const execute = vi.spyOn(context.tools, "execute");
        await handleSkill(headers(), raw, id, deps);
        expect(execute).toHaveBeenCalledTimes(1);
        const otherRaw = JSON.stringify({ bot: { id: "synthetic-bot" },
            userRequest: { utterance: "야호 결제 방법 알려 주세요", user: { id: "synthetic-guardian" } },
            action: { id: "synthetic-action", name: "synthetic" } });
        const second = await handleSkill(headers(), otherRaw, id, deps);
        expect(second.template.outputs[0].simpleText.text).toBe(GENERAL_HANDOFF);
        expect(context.fake.state.aiServiceRequest).toHaveLength(1);
        expect(execute).toHaveBeenCalledTimes(1);
    });

    it("blocks the call when the global minute quota is already full", async () => {
        const { context, deps } = setup();
        context.fake.seed("aiServiceQuotaBucket", { environment: "PREVIEW", kind: "GLOBAL_MINUTE",
            window: now.toISOString().slice(0, 16), aliases: ["GLOBAL"], accepted: 60, expiresAt: new Date(now.getTime() + 120000) });
        const result = await handleSkill(headers(), raw, stableId(), deps);
        expect(result.template.outputs[0].simpleText.text).toBe(GENERAL_HANDOFF);
        expect(context.fake.state.aiServiceRequest).toHaveLength(0);
        expect(context.fake.operations).toContain("aiServiceQuotaBucket.findFirst");
    });

    it("admits four concurrent requests and rejects the fifth while the first four are processing", async () => {
        const context = syntheticContext();
        let resolvePreload!: (v: ToolResult) => void;
        const preload = new Promise<ToolResult>(r => { resolvePreload = r; });
        const realExecute = context.tools.execute.bind(context.tools);
        context.tools.execute = vi.fn(async (call, signal) => call.name === "get_approved_guidance" ? preload : realExecute(call, signal));
        const deps = syntheticHandlerDependencies(context);
        deps.keys = keys();
        deps.secret = secret;
        deps.botId = "synthetic-bot";
        const calls = [0, 1, 2, 3, 4].map(i =>
            handleSkill(headers(), raw, stableId("synthetic-guardian-" + i), deps));
        for (let i = 0; i < 100 && context.fake.state.aiServiceRequest.length < 4; i++)
            await new Promise(r => setTimeout(r, 5));
        expect(context.fake.state.aiServiceRequest).toHaveLength(4);
        expect((await calls[4]).template.outputs[0].simpleText.text).toBe(GENERAL_HANDOFF);
        resolvePreload({ kind: "GUIDANCE", content: "합성 안내: 움직이기 편한 복장과 신발을 준비해 주세요." });
        const replies = await Promise.all(calls);
        const texts = replies.map(r => r.template.outputs[0].simpleText.text);
        expect(texts.filter(t => t === "합성 안내: 움직이기 편한 복장과 신발을 준비해 주세요.")).toHaveLength(0);
        expect(texts.filter(t => t === GENERAL_HANDOFF)).toHaveLength(5);
        expect(context.fake.state.aiServiceRequest.filter(r => r.status === "SETTLED")).toHaveLength(4);
        expect(context.fake.state.aiServiceBudgetMonth[0]).toMatchObject({ usedKrw: 0, reservedKrw: 0 });
    });
});
