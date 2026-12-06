import { afterEach, describe, expect, it, vi } from "vitest";
import { ServiceDenied } from "@/server/ai-service/contracts";
import { assertKakaoSkillEnabled } from "@/server/ai-service/runtime";

afterEach(() => { vi.unstubAllEnvs(); });

describe("Kakao Skill gate", () => {
    it.each([undefined, "preview", "production"])("accepts exactly true independently of VERCEL_ENV=%s", environment => {
        expect(() => assertKakaoSkillEnabled({ AI_SERVICE_KAKAO_SKILL_ENABLED: "true", VERCEL_ENV: environment })).not.toThrow();
    });

    it.each([undefined, "", "false", "TRUE", " true", "true ", "1"])("rejects the flag value %s", value => {
        expect(() => assertKakaoSkillEnabled({ AI_SERVICE_KAKAO_SKILL_ENABLED: value })).toThrow(ServiceDenied);
    });

    it("reads the process environment by default", () => {
        vi.stubEnv("AI_SERVICE_KAKAO_SKILL_ENABLED", "true");
        expect(() => assertKakaoSkillEnabled()).not.toThrow();
        vi.stubEnv("AI_SERVICE_KAKAO_SKILL_ENABLED", "false");
        expect(() => assertKakaoSkillEnabled()).toThrow(ServiceDenied);
    });
});
