import "server-only";
import { ServiceDenied, type Environment } from "./contracts";
import { bindingsMatch, programListPayloadHash } from "./nonce-binding";
import { approvedProgramList } from "./nonce-registry";
import { assertTestBotSkillEnabled } from "./runtime";
import { assertTestBotScope, type TestBotScope } from "./test-bot-scope";
import { verifiedSkillKind, type VerifiedSkillAuth } from "./transport";
import type { NonceSubmission } from "./nonce";

export type TestBotAuthorization = object & { readonly __testBotAuthorization: unique symbol };
type AuthorizationInput = { env: Readonly<NodeJS.ProcessEnv>; environment: Environment; auth: VerifiedSkillAuth; scope: TestBotScope; nonce: NonceSubmission };
type Evidence = { auth: VerifiedSkillAuth; scope: TestBotScope; run: string; starts: string; expires: string; nonce: string; binding: NonceSubmission["binding"] };
const authorizations = new WeakMap<object, Evidence>();

function validInput(input: AuthorizationInput): boolean {
    try {
        assertTestBotSkillEnabled(input.env);
        if (input.environment !== "PREVIEW" || verifiedSkillKind(input.auth, input.environment) !== "test") return false;
        assertTestBotScope(input.scope);
        const { nonce, binding } = input.nonce;
        const approved = approvedProgramList("PREVIEW", "PROGRAM_LIST");
        return typeof nonce === "string" && /^[a-f0-9]{64}$/.test(nonce) && !!binding &&
            Object.keys(binding).sort().join(",") === "expectedBlock,expectedMessage,menuId,payloadHash" &&
            !!approved && !!approved.expectedBlock && !!approved.expectedMessage &&
            input.env.AI_SERVICE_TEST_BOT_BLOCK_ID === approved.expectedBlock &&
            bindingsMatch(binding, { menuId: "PROGRAM_LIST", ...approved, payloadHash: programListPayloadHash(approved.expectedBlock) });
    } catch { return false; }
}

function issueTestBotAuthorization(input: AuthorizationInput): TestBotAuthorization {
    if (!validInput(input)) throw new ServiceDenied();
    const authorization = Object.freeze({}) as TestBotAuthorization;
    authorizations.set(authorization, { auth: input.auth, scope: input.scope, run: input.env.AI_SERVICE_TEST_BOT_RUN_ID!, starts: input.env.AI_SERVICE_TEST_BOT_STARTS_AT!, expires: input.env.AI_SERVICE_TEST_BOT_EXPIRES_AT!, nonce: input.nonce.nonce, binding: { ...input.nonce.binding } });
    return authorization;
}

export function verifyTestBotAuthorization(authorization: unknown, input: AuthorizationInput): boolean {
    if (typeof authorization !== "object" || authorization === null) return false;
    const evidence = authorizations.get(authorization);
    if (!evidence || !validInput(input)) return false;
    return evidence.auth === input.auth && evidence.scope === input.scope && evidence.run === input.env.AI_SERVICE_TEST_BOT_RUN_ID &&
        evidence.starts === input.env.AI_SERVICE_TEST_BOT_STARTS_AT && evidence.expires === input.env.AI_SERVICE_TEST_BOT_EXPIRES_AT &&
        evidence.nonce === input.nonce.nonce && bindingsMatch(evidence.binding, input.nonce.binding);
}

import { readServiceKeys } from "./keys";
import { SkillDiagCode as C, SkillDiagDenied } from "./skill-diag";
import { createTestBotTools } from "./test-bot-tools";
import type { Database } from "./repository";
import type { Dependencies } from "./handler";


export function createTestBotDependencies(input: { env: NodeJS.ProcessEnv; db: Database; environment: Environment; botId: string; scope: TestBotScope; nonce: NonceSubmission; auth: VerifiedSkillAuth }): Dependencies & { testBotScope: TestBotScope; verifiedNonce: NonceSubmission; testBotAuthorization: TestBotAuthorization } {
    const keys = readServiceKeys(input.env);
    const secret = input.env.AI_SERVICE_SKILL_SECRET;
    if (!secret) throw new SkillDiagDenied(C.S8B_REG_PROD_MISSING);
    if (secret.length < 32 || secret.length > 256) throw new SkillDiagDenied(C.S8B_REG_PROD_LENGTH);
    const testSecret = input.env.AI_SERVICE_SKILL_TEST_BOT_SECRET;
    if (!testSecret) throw new SkillDiagDenied(C.S9_REG_TEST_BOT_MISSING);
    if (testSecret.length < 32 || testSecret.length > 256) throw new SkillDiagDenied(C.S9_REG_TEST_BOT_LENGTH);
    if (testSecret === secret) throw new SkillDiagDenied(C.S9_REG_TEST_BOT_EQUALS_PROD);
    if (input.env.AI_SERVICE_SKILL_TEST_SECRET && input.env.AI_SERVICE_SKILL_TEST_SECRET === secret) throw new SkillDiagDenied(C.S8B_REG_TEST_EQUALS_PROD);
    if (input.env.AI_SERVICE_SKILL_TEST_SECRET && input.env.AI_SERVICE_SKILL_TEST_SECRET === testSecret) throw new SkillDiagDenied(C.S9_REG_TEST_BOT_EQUALS_SYNTHETIC);
    const testBotAuthorization = issueTestBotAuthorization(input);
    return { db: input.db, environment: input.environment, keys, secret, testSecret, botId: input.botId, tools: createTestBotTools(input.scope), testBotScope: input.scope, verifiedNonce: input.nonce, testBotAuthorization };
}
