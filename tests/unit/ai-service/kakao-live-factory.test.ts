import { describe, expect, it } from "vitest";
import { createKakaoLiveDependencies } from "@/server/ai-service/factory";
import { programDigest } from "@/server/ai-service/publication-digest";
import { SkillDiagCode as C, SkillDiagDenied } from "@/server/ai-service/skill-diag";
import { fakeDb, now } from "./fake-db";

const secret = "synthetic-kakao-prod-secret-0123456789";
const encryption = Buffer.alloc(32, 1);
const hmac = Buffer.alloc(32, 2);
function serviceEnv(extra: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
    return {
        NODE_ENV: "test",
        AI_SERVICE_ENCRYPTION_KEYS: JSON.stringify({ v1: encryption.toString("base64") }),
        AI_SERVICE_HMAC_KEYS: JSON.stringify({ v1: hmac.toString("base64") }),
        AI_SERVICE_ENCRYPTION_ACTIVE: "v1",
        AI_SERVICE_HMAC_ACTIVE: "v1",
        AI_SERVICE_SKILL_SECRET: secret,
        ...extra,
    };
}

describe("Kakao live dependencies", () => {
    it.each(["PREVIEW", "PRODUCTION"] as const)("assembles real tools reading approved programs in %s", async environment => {
        const f = fakeDb();
        const program = { id: "kakao-program", name: "합성 탐험숲", description: null, status: "ACTIVE", updatedAt: now };
        f.seed("program", program);
        for (const target of ["PREVIEW", "PRODUCTION"]) {
            f.seed("aiServiceProgramPublication", { id: `kakao-program-${target}`, programId: program.id, environment: target,
                enabled: true, sourceUpdatedAt: now, sourceDigest: programDigest(program) });
        }
        const botId = `configured-kakao-bot-${environment}`;
        const deps = createKakaoLiveDependencies({ env: serviceEnv({ AI_SERVICE_SKILL_TEST_SECRET: "synthetic-test-secret-0123456789abcdef" }), db: f.db, environment, botId });
        expect(deps.db).toBe(f.db);
        expect(deps.environment).toBe(environment);
        expect(deps.botId).toBe(botId);
        expect(deps.secret).toBe(secret);
        expect(deps.keys).toEqual({ encryption: { v1: encryption }, hmac: { v1: hmac }, activeEncryption: "v1", activeHmac: "v1" });
        for (const field of ["testSecret", "syntheticScope", "testBotScope", "verifiedNonce", "testBotAuthorization"]) {
            expect(deps).not.toHaveProperty(field);
        }
        expect(f.operations).toHaveLength(0);
        await expect(deps.tools.execute({ name: "list_public_programs", args: {} }, new AbortController().signal)).resolves.toEqual({
            kind: "PROGRAMS", items: [{ handle: `kakao-program-${environment}`, name: program.name, description: null }],
        });
        expect(f.operations).toContain("aiServiceProgramPublication.findMany");
    });

    it.each([
        [undefined, C.S8B_REG_PROD_MISSING],
        ["", C.S8B_REG_PROD_MISSING],
        ["x".repeat(31), C.S8B_REG_PROD_LENGTH],
        ["x".repeat(257), C.S8B_REG_PROD_LENGTH],
    ])("rejects invalid operational secret %# with its S8B code", (value, code) => {
        const f = fakeDb();
        expect(() => createKakaoLiveDependencies({ env: serviceEnv({ AI_SERVICE_SKILL_SECRET: value }), db: f.db, environment: "PREVIEW", botId: "configured-bot" }))
            .toThrow(expect.objectContaining({ constructor: SkillDiagDenied, diagCode: code }));
        expect(f.operations).toHaveLength(0);
    });

    it.each([32, 256])("accepts the operational secret boundary of %s characters", length => {
        const deps = createKakaoLiveDependencies({ env: serviceEnv({ AI_SERVICE_SKILL_SECRET: "x".repeat(length) }), db: fakeDb().db, environment: "PREVIEW", botId: "configured-bot" });
        expect(deps.secret).toBe("x".repeat(length));
    });

    it("rejects missing service keys through readServiceKeys", () => {
        expect(() => createKakaoLiveDependencies({ env: serviceEnv({ AI_SERVICE_ENCRYPTION_KEYS: undefined }), db: fakeDb().db, environment: "PREVIEW", botId: "configured-bot" }))
            .toThrow(expect.objectContaining({ constructor: SkillDiagDenied, diagCode: C.S8B_KEYS_ENC_PARSE }));
    });
});
