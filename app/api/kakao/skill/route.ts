import { randomUUID } from "node:crypto";
import { prisma } from "@/lib/db/prisma";
import { HANDOFF, environmentSchema } from "@/server/ai-service/contracts";
import { createKakaoLiveDependencies } from "@/server/ai-service/factory";
import { GENERAL_HANDOFF, HEADCOUNT_HANDOFF } from "@/server/ai-service/guard-v2";
import type { Dependencies } from "@/server/ai-service/handler";
import { QUICK_REPLY_MENUS, createQuickReply } from "@/server/ai-service/quick-replies";
import { checkQuickReplyInbound } from "@/server/ai-service/quick-reply-inbound";
import { deriveStableRequestId } from "@/server/ai-service/request-id";
import { assertKakaoSkillEnabled, disabledResponse } from "@/server/ai-service/runtime";
import { handleKakaoSkill } from "@/server/ai-service/skill";
import { SkillDiagDenied, emitSkillDiag } from "@/server/ai-service/skill-diag";
import { authenticateSkillContext, verifiedSkillKind, type VerifiedSkillAuth } from "@/server/ai-service/transport";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export async function POST(request: Request) {
    let raw: string;
    let stableRequestId: string;
    let deps: Dependencies;
    let auth: VerifiedSkillAuth;
    try {
        assertKakaoSkillEnabled();
        const environment = environmentSchema.parse(process.env.VERCEL_ENV === "preview" ? "PREVIEW" : process.env.VERCEL_ENV === "production" ? "PRODUCTION" : null);
        auth = authenticateSkillContext(request.headers, { prod: process.env.AI_SERVICE_SKILL_SECRET, test: process.env.AI_SERVICE_SKILL_TEST_SECRET }, environment);
        if (verifiedSkillKind(auth, environment) !== "prod") return disabledResponse();
        raw = await request.text();
        if (Buffer.byteLength(raw, "utf8") > 16384) return disabledResponse();
        const parsed: unknown = JSON.parse(raw);
        checkQuickReplyInbound(parsed, environment);
        const asRecord = (value: unknown): Record<string, unknown> => typeof value === "object" && value !== null ? value as Record<string, unknown> : {};
        const asString = (value: unknown): string => typeof value === "string" ? value : "";
        const root = asRecord(parsed);
        const bot = asRecord(root.bot);
        const userRequest = asRecord(root.userRequest);
        const user = asRecord(userRequest.user);
        const properties = asRecord(user.properties);
        const block = asRecord(userRequest.block);
        stableRequestId = deriveStableRequestId({ botId: asString(bot.id), userId: asString(user.id) || asString(properties.plusfriendUserKey),
            blockId: asString(block.id), utterance: asString(userRequest.utterance), now: new Date() });
        const botId = process.env.AI_SERVICE_BOT_ID ?? "";
        if (!botId) return disabledResponse();
        deps = createKakaoLiveDependencies({ env: process.env, db: prisma, environment, botId });
    } catch (error) {
        if (error instanceof SkillDiagDenied) {
            await emitSkillDiag({ code: error.diagCode, correlationId: randomUUID(), testSecretConfigured: error.testSecretConfigured });
        }
        return disabledResponse();
    }
    const reply = await handleKakaoSkill(request.headers, raw, stableRequestId, deps, undefined, auth);
    const text = "simpleText" in reply.template.outputs[0] ? reply.template.outputs[0].simpleText.text : undefined;
    const response = text && ![HANDOFF, GENERAL_HANDOFF, HEADCOUNT_HANDOFF].some(handoff => text.includes(handoff))
        ? { ...reply, template: { ...reply.template, quickReplies: QUICK_REPLY_MENUS.map(menu => createQuickReply(menu.id)) } }
        : reply;
    return Response.json(response, { status: 200, headers: { "cache-control": "no-store", "X-Content-Type-Options": "nosniff" } });
}
