import type { PrismaClient } from "@prisma/client";
import { prisma } from "@/lib/db/prisma";
import { ServiceDenied } from "./contracts";

export enum SkillDiagCode {
    S1_ENV_NOT_PREVIEW = "S1_ENV_NOT_PREVIEW",
    S1_GATE_OFF = "S1_GATE_OFF",
    S2_ENV_INVALID = "S2_ENV_INVALID",
    S3_REG_PROD_MISSING = "S3_REG_PROD_MISSING",
    S3_REG_PROD_LENGTH = "S3_REG_PROD_LENGTH",
    S3_SUPPLIED_ABSENT = "S3_SUPPLIED_ABSENT",
    S3_SUPPLIED_EMPTY = "S3_SUPPLIED_EMPTY",
    S3_SUPPLIED_TOO_LONG = "S3_SUPPLIED_TOO_LONG",
    S3_REG_TEST_LENGTH = "S3_REG_TEST_LENGTH",
    S3_REG_TEST_EQUALS_PROD = "S3_REG_TEST_EQUALS_PROD",
    S3_MISMATCH = "S3_MISMATCH",
    S4_PROD_KIND = "S4_PROD_KIND",
    S4_CONTEXT_INVALID = "S4_CONTEXT_INVALID",
    S5_BODY_READ_FAILED = "S5_BODY_READ_FAILED",
    S5_BODY_TOO_LARGE = "S5_BODY_TOO_LARGE",
    S6_RUN_MISSING = "S6_RUN_MISSING",
    S6_RUN_FORMAT = "S6_RUN_FORMAT",
    S6_EXPIRY_MISSING = "S6_EXPIRY_MISSING",
    S6_EXPIRY_INVALID = "S6_EXPIRY_INVALID",
    S6_EXPIRY_PASSED = "S6_EXPIRY_PASSED",
    S6_CLOCK_INVALID = "S6_CLOCK_INVALID",
    S6_BODY_JSON_INVALID = "S6_BODY_JSON_INVALID",
    S6_BODY_SCHEMA_INVALID = "S6_BODY_SCHEMA_INVALID",
    S6_BOT_MISMATCH = "S6_BOT_MISMATCH",
    S6_USER_MISMATCH = "S6_USER_MISMATCH",
    S6_BLOCK_MISMATCH = "S6_BLOCK_MISMATCH",
    S6_UTTERANCE_UNKNOWN = "S6_UTTERANCE_UNKNOWN",
    S7_JSON_INVALID = "S7_JSON_INVALID",
    S7B_BOT_EMPTY = "S7B_BOT_EMPTY",
    S7B_USER_EMPTY = "S7B_USER_EMPTY",
    S7B_UTTERANCE_EMPTY = "S7B_UTTERANCE_EMPTY",
    S7B_CLOCK_INVALID = "S7B_CLOCK_INVALID",
    S8_BOT_ID_MISSING = "S8_BOT_ID_MISSING",
    S8B_KEYS_ENC_PARSE = "S8B_KEYS_ENC_PARSE",
    S8B_KEYS_HMAC_PARSE = "S8B_KEYS_HMAC_PARSE",
    S8B_KEYS_VALIDATE = "S8B_KEYS_VALIDATE",
    S8B_REG_PROD_MISSING = "S8B_REG_PROD_MISSING",
    S8B_REG_PROD_LENGTH = "S8B_REG_PROD_LENGTH",
    S8B_REG_TEST_LENGTH = "S8B_REG_TEST_LENGTH",
    S8B_REG_TEST_EQUALS_PROD = "S8B_REG_TEST_EQUALS_PROD",
    S8B_SCOPE_EXPIRED = "S8B_SCOPE_EXPIRED",
    S9_ENV_NOT_PREVIEW = "S9_ENV_NOT_PREVIEW",
    S9_GATE_OFF = "S9_GATE_OFF",
    S9_REG_TEST_BOT_MISSING = "S9_REG_TEST_BOT_MISSING",
    S9_REG_TEST_BOT_LENGTH = "S9_REG_TEST_BOT_LENGTH",
    S9_REG_TEST_BOT_EQUALS_PROD = "S9_REG_TEST_BOT_EQUALS_PROD",
    S9_REG_TEST_BOT_EQUALS_SYNTHETIC = "S9_REG_TEST_BOT_EQUALS_SYNTHETIC",
    S9_RUN_MISSING = "S9_RUN_MISSING",
    S9_RUN_FORMAT = "S9_RUN_FORMAT",
    S9_EXPIRY_MISSING = "S9_EXPIRY_MISSING",
    S9_EXPIRY_INVALID = "S9_EXPIRY_INVALID",
    S9_EXPIRY_PASSED = "S9_EXPIRY_PASSED",
    S9_CLOCK_INVALID = "S9_CLOCK_INVALID",
    S9_BODY_JSON_INVALID = "S9_BODY_JSON_INVALID",
    S9_BODY_SCHEMA_INVALID = "S9_BODY_SCHEMA_INVALID",
    S9_SCHEMA_ROOT_INVALID_TYPE = "S9_SCHEMA_ROOT_INVALID_TYPE",
    S9_SCHEMA_BOT_INVALID_TYPE = "S9_SCHEMA_BOT_INVALID_TYPE",
    S9_SCHEMA_BOT_ID_INVALID_TYPE = "S9_SCHEMA_BOT_ID_INVALID_TYPE",
    S9_SCHEMA_BOT_ID_INVALID_STRING = "S9_SCHEMA_BOT_ID_INVALID_STRING",
    S9_SCHEMA_USER_REQUEST_INVALID_TYPE = "S9_SCHEMA_USER_REQUEST_INVALID_TYPE",
    S9_SCHEMA_USER_REQUEST_UTTERANCE_INVALID_TYPE = "S9_SCHEMA_USER_REQUEST_UTTERANCE_INVALID_TYPE",
    S9_SCHEMA_USER_REQUEST_UTTERANCE_TOO_SMALL = "S9_SCHEMA_USER_REQUEST_UTTERANCE_TOO_SMALL",
    S9_SCHEMA_USER_REQUEST_UTTERANCE_TOO_BIG = "S9_SCHEMA_USER_REQUEST_UTTERANCE_TOO_BIG",
    S9_SCHEMA_USER_REQUEST_USER_INVALID_TYPE = "S9_SCHEMA_USER_REQUEST_USER_INVALID_TYPE",
    S9_SCHEMA_USER_REQUEST_USER_ID_INVALID_TYPE = "S9_SCHEMA_USER_REQUEST_USER_ID_INVALID_TYPE",
    S9_SCHEMA_USER_REQUEST_USER_ID_TOO_SMALL = "S9_SCHEMA_USER_REQUEST_USER_ID_TOO_SMALL",
    S9_SCHEMA_USER_REQUEST_USER_ID_TOO_BIG = "S9_SCHEMA_USER_REQUEST_USER_ID_TOO_BIG",
    S9_SCHEMA_USER_REQUEST_USER_TYPE_INVALID_TYPE = "S9_SCHEMA_USER_REQUEST_USER_TYPE_INVALID_TYPE",
    S9_SCHEMA_USER_REQUEST_USER_TYPE_TOO_BIG = "S9_SCHEMA_USER_REQUEST_USER_TYPE_TOO_BIG",
    S9_SCHEMA_USER_REQUEST_BLOCK_INVALID_TYPE = "S9_SCHEMA_USER_REQUEST_BLOCK_INVALID_TYPE",
    S9_SCHEMA_USER_REQUEST_BLOCK_ID_INVALID_TYPE = "S9_SCHEMA_USER_REQUEST_BLOCK_ID_INVALID_TYPE",
    S9_SCHEMA_ACTION_INVALID_TYPE = "S9_SCHEMA_ACTION_INVALID_TYPE",
    S9_SCHEMA_ACTION_ID_INVALID_TYPE = "S9_SCHEMA_ACTION_ID_INVALID_TYPE",
    S9_SCHEMA_ACTION_ID_INVALID_STRING = "S9_SCHEMA_ACTION_ID_INVALID_STRING",
    S9_SCHEMA_ACTION_NAME_INVALID_TYPE = "S9_SCHEMA_ACTION_NAME_INVALID_TYPE",
    S9_SCHEMA_ACTION_NAME_TOO_BIG = "S9_SCHEMA_ACTION_NAME_TOO_BIG",
    S9_SCHEMA_ACTION_PARAMS_INVALID_TYPE = "S9_SCHEMA_ACTION_PARAMS_INVALID_TYPE",
    S9_SCHEMA_ACTION_PARAMS_PARAM_KEY_INVALID_TYPE = "S9_SCHEMA_ACTION_PARAMS_PARAM_KEY_INVALID_TYPE",
    S9_SCHEMA_ACTION_DETAIL_PARAMS_INVALID_TYPE = "S9_SCHEMA_ACTION_DETAIL_PARAMS_INVALID_TYPE",
    S9_SCHEMA_ACTION_CLIENT_EXTRA_INVALID_TYPE = "S9_SCHEMA_ACTION_CLIENT_EXTRA_INVALID_TYPE",
    S9_BODY_SENSITIVE = "S9_BODY_SENSITIVE",
    S9_BOT_ID_MISSING = "S9_BOT_ID_MISSING",
    S9_BOT_MISMATCH = "S9_BOT_MISMATCH",
    S9_ACCOUNT_UNKNOWN = "S9_ACCOUNT_UNKNOWN",
    S9_ACCOUNT_AMBIGUOUS = "S9_ACCOUNT_AMBIGUOUS",
    S9_BLOCK_MISMATCH = "S9_BLOCK_MISMATCH",
    S9_UTTERANCE_UNKNOWN = "S9_UTTERANCE_UNKNOWN",
    S9_CALLBACK_PRESENT = "S9_CALLBACK_PRESENT",
    S9_NONCE_MISSING = "S9_NONCE_MISSING",
    S9_NONCE_FORMAT = "S9_NONCE_FORMAT",
    S9_NONCE_AMBIGUOUS = "S9_NONCE_AMBIGUOUS",
    S9_NONCE_BINDING_MISMATCH = "S9_NONCE_BINDING_MISMATCH",
    S9_BINDING_UNAPPROVED = "S9_BINDING_UNAPPROVED",
    S9_SCOPE_EXPIRED = "S9_SCOPE_EXPIRED",
    S9_SCOPE_PASSED = "S9_SCOPE_PASSED",
    S9_WINDOW_NOT_STARTED = "S9_WINDOW_NOT_STARTED",
    S9_CLAIM_SETTLED = "S9_CLAIM_SETTLED",
    S9_CLAIM_UNRESOLVED = "S9_CLAIM_UNRESOLVED",
    S0_UNKNOWN = "S0_UNKNOWN",
}
export class SkillDiagDenied extends ServiceDenied {
    readonly diagCode: SkillDiagCode;
    readonly testSecretConfigured?: boolean;
    constructor(code: SkillDiagCode, testSecretConfigured?: boolean) {
        super();
        this.diagCode = code;
        if (code === SkillDiagCode.S3_MISMATCH && testSecretConfigured !== undefined)
            this.testSecretConfigured = testSecretConfigured;
    }
}
type DiagInput = { code: SkillDiagCode; correlationId: string; testSecretConfigured?: boolean };
export async function emitSkillDiag(input: DiagInput, deps?: { db?: Pick<PrismaClient, "aiServiceSkillDiag"> }): Promise<void> {
    if (process.env.VERCEL_ENV !== "preview") return;
    try {
        const timestamp = new Date();
        const deploymentId = process.env.VERCEL_DEPLOYMENT_ID ?? null;
        const flag = input.code === SkillDiagCode.S3_MISMATCH ? input.testSecretConfigured : undefined;
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
            const insert = Promise.resolve((deps?.db ?? prisma).aiServiceSkillDiag.create({ data: {
                correlationId: input.correlationId, environment: "PREVIEW", stageCode: input.code,
                testSecretConfigured: flag ?? null, deploymentId, diagVersion: 1, emittedAt: timestamp,
            } }));
            // A timed-out insert can reject later; always attach a rejection handler.
            void insert.catch(() => {});
            await Promise.race([insert, new Promise<never>((_, reject) => {
                timer = setTimeout(() => reject(new Error("timeout")), 3000);
            })]);
        } catch {
            try {
                console.error(JSON.stringify({ diag: "yaho-skill-v1", v: 1, code: input.code,
                    corr: input.correlationId, dep: deploymentId, env: "preview", ts: timestamp.toISOString(),
                    ...(flag === undefined ? {} : { testSecretConfigured: flag }) }));
            } catch { /* Diagnostics must not affect the response. */ }
        } finally {
            if (timer !== undefined) clearTimeout(timer);
        }
    } catch { /* Diagnostics must not affect the response. */ }
}
export async function writeSkillDiagStrict(input: DiagInput, deps?: { db?: Pick<PrismaClient, "aiServiceSkillDiag"> }): Promise<void> {
    if (process.env.VERCEL_ENV !== "preview") return;
    const timestamp = new Date();
    const deploymentId = process.env.VERCEL_DEPLOYMENT_ID ?? null;
    const flag = input.code === SkillDiagCode.S3_MISMATCH ? input.testSecretConfigured : undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
        const insert = Promise.resolve((deps?.db ?? prisma).aiServiceSkillDiag.create({ data: {
            correlationId: input.correlationId, environment: "PREVIEW", stageCode: input.code,
            testSecretConfigured: flag ?? null, deploymentId, diagVersion: 1, emittedAt: timestamp,
        } }));
        void insert.catch(() => {});
        await Promise.race([insert, new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error("timeout")), 3000);
        })]);
    } finally {
        if (timer !== undefined) clearTimeout(timer);
    }
}
export async function transitionSkillDiagStrict(correlationId: string, code: SkillDiagCode.S9_CLAIM_SETTLED | SkillDiagCode.S9_CLAIM_UNRESOLVED, deps?: { db?: Pick<PrismaClient, "aiServiceSkillDiag" | "$transaction"> }): Promise<void> {
    if (code !== SkillDiagCode.S9_CLAIM_SETTLED && code !== SkillDiagCode.S9_CLAIM_UNRESOLVED) throw new ServiceDenied();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
        let expired = false;
        const update = (deps?.db ?? prisma).$transaction(async tx => {
            await tx.$executeRaw`SET LOCAL statement_timeout = '2500ms'`;
            if (expired) throw new ServiceDenied();
            const result = await tx.aiServiceSkillDiag.updateMany({
                where: { correlationId, environment: "PREVIEW", stageCode: SkillDiagCode.S9_SCOPE_PASSED },
                data: { stageCode: code },
            });
            if (expired || result.count !== 1) throw new ServiceDenied();
            return result;
        }, { maxWait: 2500, timeout: 2500 });
        const result = await Promise.race([update, new Promise<never>((_, reject) => {
            timer = setTimeout(() => { expired = true; reject(new Error("timeout")); }, 3000);
        })]);
        if (result.count !== 1) throw new ServiceDenied();
    } finally {
        if (timer !== undefined) clearTimeout(timer);
    }
}
