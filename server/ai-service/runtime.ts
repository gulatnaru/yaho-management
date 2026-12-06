import { ServiceDenied, skillReply } from "./contracts";
import { SkillDiagCode as C, SkillDiagDenied } from "./skill-diag";
/** Retained for unrelated entry points whose operational lock remains closed. */
export function assertDeploymentApproved(): never { throw new ServiceDenied(); }
export function assertPreviewEnvironment(env: Readonly<Record<string, string | undefined>> = process.env): void {
    if (env.VERCEL_ENV !== "preview") throw new ServiceDenied();
}
export function assertAdminEnabled(env: Readonly<Record<string, string | undefined>> = process.env): void {
    assertPreviewEnvironment(env);
    if (env.AI_SERVICE_ADMIN_ENABLED !== "true") throw new ServiceDenied();
}
export function assertSyntheticSkillEnabled(env: Readonly<Record<string, string | undefined>> = process.env): void {
    try { assertPreviewEnvironment(env); } catch (error) {
        if (error instanceof ServiceDenied) throw new SkillDiagDenied(C.S1_ENV_NOT_PREVIEW);
        throw error;
    }
    if (env.AI_SERVICE_SYNTHETIC_ENABLED !== "true") throw new SkillDiagDenied(C.S1_GATE_OFF);
}
export function assertTestBotSkillEnabled(env: Readonly<Record<string, string | undefined>> = process.env, now = new Date()): void {
    if (env.VERCEL_ENV !== "preview") throw new SkillDiagDenied(C.S9_ENV_NOT_PREVIEW);
    if (env.AI_SERVICE_TEST_BOT_ENABLED !== "true") throw new SkillDiagDenied(C.S9_GATE_OFF);
    const run = env.AI_SERVICE_TEST_BOT_RUN_ID;
    if (!run) throw new SkillDiagDenied(C.S9_RUN_MISSING);
    if (!/^[a-z0-9-]{8,64}$/.test(run)) throw new SkillDiagDenied(C.S9_RUN_FORMAT);
    const expiry = env.AI_SERVICE_TEST_BOT_EXPIRES_AT;
    if (!expiry) throw new SkillDiagDenied(C.S9_EXPIRY_MISSING);
    const expires = Date.parse(expiry);
    if (!Number.isFinite(expires)) throw new SkillDiagDenied(C.S9_EXPIRY_INVALID);
    if (!Number.isFinite(now.getTime())) throw new SkillDiagDenied(C.S9_CLOCK_INVALID);
    if (expires <= now.getTime()) throw new SkillDiagDenied(C.S9_EXPIRY_PASSED);
    const starts = Date.parse(env.AI_SERVICE_TEST_BOT_STARTS_AT ?? "");
    if (!Number.isFinite(starts) || starts > now.getTime()) throw new SkillDiagDenied(C.S9_WINDOW_NOT_STARTED);
}
export function assertKakaoSkillEnabled(env: Readonly<Record<string, string | undefined>> = process.env): void {
    if (env.AI_SERVICE_KAKAO_SKILL_ENABLED !== "true") throw new ServiceDenied();
}
export function disabledResponse() {
    return Response.json(skillReply(), { status: 503, headers: { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" } });
}
