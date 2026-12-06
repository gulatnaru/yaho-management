import { randomUUID } from "node:crypto";
import { prisma } from "@/lib/db/prisma";
import { environmentSchema } from "@/server/ai-service/contracts";
import { deriveStableRequestId } from "@/server/ai-service/request-id";
import { assertTestBotSkillEnabled, disabledResponse } from "@/server/ai-service/runtime";
import { handleKakaoSkill } from "@/server/ai-service/skill";
import { SkillDiagCode as C, SkillDiagDenied, emitSkillDiag, writeSkillDiagStrict } from "@/server/ai-service/skill-diag";
import { createTestBotDependencies } from "@/server/ai-service/test-bot-factory";
import { pseudonymizeTestBotBody, validateTestBotScope } from "@/server/ai-service/test-bot-scope";
import { authenticateSkillContext, verifiedSkillKind } from "@/server/ai-service/transport";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export async function POST(request: Request) {
    const correlationId = randomUUID();
    try {
        assertTestBotSkillEnabled();
        let environment: ReturnType<typeof environmentSchema.parse>;
        try { environment = environmentSchema.parse(process.env.VERCEL_ENV === "preview" ? "PREVIEW" : process.env.VERCEL_ENV === "production" ? "PRODUCTION" : null); }
        catch { throw new SkillDiagDenied(C.S2_ENV_INVALID); }
        const auth = authenticateSkillContext(request.headers, { prod: process.env.AI_SERVICE_SKILL_SECRET, test: process.env.AI_SERVICE_SKILL_TEST_BOT_SECRET }, environment);
        let kind: ReturnType<typeof verifiedSkillKind>;
        try { kind = verifiedSkillKind(auth, environment); } catch { throw new SkillDiagDenied(C.S4_CONTEXT_INVALID); }
        if (kind !== "test") throw new SkillDiagDenied(C.S4_PROD_KIND);
        let raw: string;
        try { raw = await request.text(); } catch { throw new SkillDiagDenied(C.S5_BODY_READ_FAILED); }
        if (Buffer.byteLength(raw, "utf8") > 16384) throw new SkillDiagDenied(C.S5_BODY_TOO_LARGE);
        const { scope, nonce } = validateTestBotScope(raw);
        raw = "";
        const pseudonym = pseudonymizeTestBotBody(scope);
        const stableRequestId = deriveStableRequestId({ botId: pseudonym.botId, userId: pseudonym.userId, blockId: pseudonym.blockId, utterance: pseudonym.utterance, now: new Date() });
        const botId = process.env.AI_SERVICE_TEST_BOT_ID ?? "";
        if (!botId) throw new SkillDiagDenied(C.S9_BOT_ID_MISSING);
        const deps = createTestBotDependencies({ env: process.env, db: prisma, environment, botId, scope, nonce, auth, correlationId });
        await writeSkillDiagStrict({ code: C.S9_SCOPE_PASSED, correlationId });
        const reply = await handleKakaoSkill(request.headers, pseudonym.raw, stableRequestId, deps, undefined, auth);
        return Response.json(reply, { status: 200, headers: { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" } });
    } catch (error) {
        await emitSkillDiag({ code: error instanceof SkillDiagDenied ? error.diagCode : C.S0_UNKNOWN, correlationId, testSecretConfigured: error instanceof SkillDiagDenied ? error.testSecretConfigured : undefined });
        return disabledResponse();
    }
}
