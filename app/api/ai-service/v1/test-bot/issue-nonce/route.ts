import { z } from "zod";
import { prisma } from "@/lib/db/prisma";
import { environmentSchema, skillReply } from "@/server/ai-service/contracts";
import { hashNonce } from "@/server/ai-service/nonce-binding";
import { issueNonce } from "@/server/ai-service/nonce";
import { assertTestBotSkillEnabled, disabledResponse } from "@/server/ai-service/runtime";
import { authenticateSkillContext, verifiedSkillKind } from "@/server/ai-service/transport";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const issueNonceBodySchema = z.object({ menuId: z.literal("PROGRAM_LIST") }).strict();

function rateLimitedResponse() {
    return Response.json(skillReply(), { status: 429, headers: { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" } });
}

export async function POST(request: Request) {
    try {
        const environment = environmentSchema.parse(process.env.VERCEL_ENV === "preview" ? "PREVIEW" : process.env.VERCEL_ENV === "production" ? "PRODUCTION" : null);
        if (environment !== "PREVIEW") return disabledResponse();
        assertTestBotSkillEnabled();
        const auth = authenticateSkillContext(request.headers, { prod: process.env.AI_SERVICE_SKILL_SECRET, test: process.env.AI_SERVICE_SKILL_TEST_BOT_SECRET }, environment);
        if (verifiedSkillKind(auth, environment) !== "test") return disabledResponse();
        const raw = await request.text();
        if (Buffer.byteLength(raw, "utf8") > 1024) return disabledResponse();
        let body: unknown;
        try { body = JSON.parse(raw); } catch { return disabledResponse(); }
        if (!issueNonceBodySchema.safeParse(body).success) return disabledResponse();
        const startsAt = new Date(process.env.AI_SERVICE_TEST_BOT_STARTS_AT ?? "");
        if (!Number.isFinite(startsAt.getTime())) return disabledResponse();
        const windowCount = await prisma.aiServiceNonce.count({ where: { environment: "PREVIEW", issuedAt: { gte: startsAt } } });
        if (windowCount >= 10) return rateLimitedResponse();
        const recentCount = await prisma.aiServiceNonce.count({ where: { environment: "PREVIEW", issuedAt: { gte: new Date(Date.now() - 60_000) } } });
        if (recentCount >= 3) return rateLimitedResponse();
        const nonce = await issueNonce(prisma, "PREVIEW", "PROGRAM_LIST");
        const nonceHash = hashNonce(nonce);
        const row = await prisma.aiServiceNonce.findUnique({ where: { environment_nonceHash: { environment: "PREVIEW", nonceHash } } });
        if (!row || row.menuId !== "PROGRAM_LIST" || row.nonceHash !== nonceHash) return disabledResponse();
        return Response.json({
            nonce,
            nonceHash,
            menuId: "PROGRAM_LIST",
            expectedMessage: row.expectedMessage,
            issuedAt: row.issuedAt.toISOString(),
            expiresAt: row.expiresAt.toISOString(),
        }, { status: 200, headers: { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" } });
    } catch {
        return disabledResponse();
    }
}
