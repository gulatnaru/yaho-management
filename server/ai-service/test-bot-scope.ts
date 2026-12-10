import { createHash } from "node:crypto";
import { z } from "zod";
import { healthKeywordPattern, skillSchema } from "./contracts";
import { programListPayloadHash } from "./nonce-binding";
import * as registry from "./nonce-registry";
import type { NonceSubmission } from "./nonce";
import { assertTestBotSkillEnabled } from "./runtime";
import { SkillDiagCode as C, SkillDiagDenied } from "./skill-diag";

const requestSchema = skillSchema.extend({
    userRequest: skillSchema.shape.userRequest.omit({ callbackUrl: true }).extend({
        block: z.object({ id: z.string() }).passthrough(),
    }).passthrough(),
    action: skillSchema.shape.action.extend({ clientExtra: z.record(z.unknown()).nullish() }),
});
type RequestBody = z.infer<typeof requestSchema>;
export type TestBotScope = object & { readonly __testBotScope: unique symbol };
const scopes = new WeakMap<object, { expires: number; run: string; body?: RequestBody }>();
const sensitive = [/\d{6}[-\s]?\d{7}/, /(?:0\d{1,2}|\+82[-.\s]?\d{1,2})[-.\s]?\d{3,4}[-.\s]?\d{4}/, /[\w.+-]+@[\w.-]+\.[a-z]{2,}/i, healthKeywordPattern, /(생년월일|생일|출생|태어난)[^\d]{0,8}(19|20)\d{2}[-./년\s]?\d{1,2}[-./월\s]?\d{1,2}/, /(19|20)\d{2}년\s?\d{1,2}월\s?\d{1,2}일\s?생/, /(19|20)\d{2}년생/];
function fail(code: C): never { throw new SkillDiagDenied(code); }
const schemaDiagEntries: ReadonlyArray<readonly [readonly string[], string, C]> = [
    [[], "invalid_type", C.S9_SCHEMA_ROOT_INVALID_TYPE],
    [["bot"], "invalid_type", C.S9_SCHEMA_BOT_INVALID_TYPE],
    [["bot", "id"], "invalid_type", C.S9_SCHEMA_BOT_ID_INVALID_TYPE],
    [["bot", "id"], "invalid_string", C.S9_SCHEMA_BOT_ID_INVALID_STRING],
    [["userRequest"], "invalid_type", C.S9_SCHEMA_USER_REQUEST_INVALID_TYPE],
    [["userRequest", "utterance"], "invalid_type", C.S9_SCHEMA_USER_REQUEST_UTTERANCE_INVALID_TYPE],
    [["userRequest", "utterance"], "too_small", C.S9_SCHEMA_USER_REQUEST_UTTERANCE_TOO_SMALL],
    [["userRequest", "utterance"], "too_big", C.S9_SCHEMA_USER_REQUEST_UTTERANCE_TOO_BIG],
    [["userRequest", "user"], "invalid_type", C.S9_SCHEMA_USER_REQUEST_USER_INVALID_TYPE],
    [["userRequest", "user", "id"], "invalid_type", C.S9_SCHEMA_USER_REQUEST_USER_ID_INVALID_TYPE],
    [["userRequest", "user", "id"], "too_small", C.S9_SCHEMA_USER_REQUEST_USER_ID_TOO_SMALL],
    [["userRequest", "user", "id"], "too_big", C.S9_SCHEMA_USER_REQUEST_USER_ID_TOO_BIG],
    [["userRequest", "user", "type"], "invalid_type", C.S9_SCHEMA_USER_REQUEST_USER_TYPE_INVALID_TYPE],
    [["userRequest", "user", "type"], "too_big", C.S9_SCHEMA_USER_REQUEST_USER_TYPE_TOO_BIG],
    [["userRequest", "block"], "invalid_type", C.S9_SCHEMA_USER_REQUEST_BLOCK_INVALID_TYPE],
    [["userRequest", "block", "id"], "invalid_type", C.S9_SCHEMA_USER_REQUEST_BLOCK_ID_INVALID_TYPE],
    [["action"], "invalid_type", C.S9_SCHEMA_ACTION_INVALID_TYPE],
    [["action", "id"], "invalid_type", C.S9_SCHEMA_ACTION_ID_INVALID_TYPE],
    [["action", "id"], "invalid_string", C.S9_SCHEMA_ACTION_ID_INVALID_STRING],
    [["action", "name"], "invalid_type", C.S9_SCHEMA_ACTION_NAME_INVALID_TYPE],
    [["action", "name"], "too_big", C.S9_SCHEMA_ACTION_NAME_TOO_BIG],
    [["action", "params"], "invalid_type", C.S9_SCHEMA_ACTION_PARAMS_INVALID_TYPE],
    [["action", "params", "PARAM_KEY"], "invalid_type", C.S9_SCHEMA_ACTION_PARAMS_PARAM_KEY_INVALID_TYPE],
    [["action", "detailParams"], "invalid_type", C.S9_SCHEMA_ACTION_DETAIL_PARAMS_INVALID_TYPE],
    [["action", "clientExtra"], "invalid_type", C.S9_SCHEMA_ACTION_CLIENT_EXTRA_INVALID_TYPE],
];
function schemaDiagCode(issue: { path: readonly (string | number)[]; code: string } | undefined): C | undefined {
    if (!issue) return undefined;
    const path = issue.path.length === 3 && issue.path[0] === "action" && issue.path[1] === "params" && typeof issue.path[2] === "string"
        ? ["action", "params", "PARAM_KEY"]
        : issue.path;
    return schemaDiagEntries.find(([entryPath, entryCode]) => entryCode === issue.code && entryPath.length === path.length && entryPath.every((segment, index) => segment === path[index]))?.[2];
}
function hasNonce(value: unknown): boolean {
    if (Array.isArray(value)) return value.some(hasNonce);
    return typeof value === "object" && value !== null && Object.entries(value).some(([key, item]) => key === "nonce" || hasNonce(item));
}
function hasSensitive(value: unknown, path: string[] = []): boolean {
    if (typeof value === "string") {
        const location = path.join(".");
        if (["action.clientExtra.nonce", "userRequest.user.id", "userRequest.user.properties.plusfriendUserKey", "userRequest.user.properties.botUserKey", "userRequest.user.properties.appUserId"].includes(location)) return false;
        const normalized = value.normalize("NFKC").replace(/\p{Cf}/gu, "");
        return sensitive.some(pattern => pattern.test(normalized));
    }
    if (Array.isArray(value)) return value.some((item, i) => hasSensitive(item, [...path, String(i)]));
    return typeof value === "object" && value !== null && Object.entries(value).some(([key, item]) => hasSensitive(item, [...path, key]));
}
export function validateTestBotScope(raw: string, env: Readonly<Record<string, string | undefined>> = process.env, now = new Date()): { scope: TestBotScope; nonce: NonceSubmission } {
    if (Buffer.byteLength(raw, "utf8") > 16384) fail(C.S5_BODY_TOO_LARGE);
    let value: unknown;
    try { value = JSON.parse(raw); } catch { return fail(C.S9_BODY_JSON_INVALID); }
    const result = requestSchema.safeParse(value);
    if (!result.success) {
        // TEMPORARY (M12, decision 662): log bot.id once to identify the real Kakao value; remove in the log-removal round.
        try {
            const firstIssue = result.error.issues[0];
            const botId = typeof value === "object" && value !== null ? (value as { bot?: { id?: unknown } }).bot?.id : undefined;
            if (firstIssue?.path.length === 2 && firstIssue.path[0] === "bot" && firstIssue.path[1] === "id" && firstIssue.code === "invalid_string" && typeof botId === "string") {
                console.error(JSON.stringify({ diag: "yaho-temp-bot-id", v: 1, temp: true, botId, stageCode: "S9_SCHEMA_BOT_ID_INVALID_STRING", ts: Number.isFinite(now.getTime()) ? now.toISOString() : new Date().toISOString(), dep: env.VERCEL_DEPLOYMENT_ID ?? null }));
            }
        } catch {}
        fail(schemaDiagCode(result.error.issues[0]) ?? C.S9_BODY_SCHEMA_INVALID);
    }
    const body = result.data;
    assertTestBotSkillEnabled(env, now);
    const run = env.AI_SERVICE_TEST_BOT_RUN_ID;
    if (!run) fail(C.S9_RUN_MISSING);
    if (!/^[a-z0-9-]{8,64}$/.test(run)) fail(C.S9_RUN_FORMAT);
    const expiry = env.AI_SERVICE_TEST_BOT_EXPIRES_AT;
    if (!expiry) fail(C.S9_EXPIRY_MISSING);
    const expires = Date.parse(expiry);
    if (!Number.isFinite(expires)) fail(C.S9_EXPIRY_INVALID);
    if (!Number.isFinite(now.getTime())) fail(C.S9_CLOCK_INVALID);
    if (expires <= now.getTime()) fail(C.S9_EXPIRY_PASSED);
    if (!env.AI_SERVICE_TEST_BOT_ID) fail(C.S9_BOT_ID_MISSING);
    if (body.bot.id !== env.AI_SERVICE_TEST_BOT_ID) fail(C.S9_BOT_MISMATCH);
    const properties = body.userRequest.user.properties;
    if (properties !== undefined && (properties === null || typeof properties !== "object" || Array.isArray(properties))) fail(C.S9_ACCOUNT_UNKNOWN);
    const props = (properties ?? {}) as Record<string, unknown>;
    const ids = [body.userRequest.user.id, ...["plusfriendUserKey", "botUserKey", "appUserId"].filter(key => Object.hasOwn(props, key)).map(key => props[key])];
    if (ids.some(id => typeof id !== "string" || !id)) fail(C.S9_ACCOUNT_UNKNOWN);
    if (new Set(ids).size !== 1) fail(C.S9_ACCOUNT_AMBIGUOUS);
    const approvedHashes = new Set((env.AI_SERVICE_TEST_BOT_ACCOUNT_HASHES ?? "").split(",").map(s => s.trim()));
    if (ids.some(id => !approvedHashes.has(createHash("sha256").update(id as string).digest("hex")))) fail(C.S9_ACCOUNT_UNKNOWN);
    const binding = registry.approvedProgramList("PREVIEW", "PROGRAM_LIST");
    if (!binding || binding.expectedBlock !== env.AI_SERVICE_TEST_BOT_BLOCK_ID) fail(C.S9_BINDING_UNAPPROVED);
    if (body.userRequest.block.id !== env.AI_SERVICE_TEST_BOT_BLOCK_ID) fail(C.S9_BLOCK_MISMATCH);
    if (body.userRequest.utterance !== binding.expectedMessage) fail(C.S9_UTTERANCE_UNKNOWN);
    if (Object.hasOwn(body.userRequest, "callbackUrl")) fail(C.S9_CALLBACK_PRESENT);
    const { clientExtra, ...action } = body.action;
    if (hasNonce({ ...body, action })) fail(C.S9_NONCE_AMBIGUOUS);
    if (hasSensitive(body)) fail(C.S9_BODY_SENSITIVE);
    if (clientExtra == null || !Object.hasOwn(clientExtra, "nonce")) fail(C.S9_NONCE_MISSING);
    if (Object.keys(clientExtra).length !== 1) fail(C.S9_NONCE_AMBIGUOUS);
    if (typeof clientExtra.nonce !== "string" || !/^[a-f0-9]{64}$/.test(clientExtra.nonce)) fail(C.S9_NONCE_FORMAT);
    const scope = Object.freeze({}) as TestBotScope;
    scopes.set(scope, { expires, run, body });
    return { scope, nonce: { nonce: clientExtra.nonce, binding: { menuId: "PROGRAM_LIST", ...binding, payloadHash: programListPayloadHash(binding.expectedBlock) } } };
}
export function assertTestBotScope(scope: TestBotScope): void {
    if ((scopes.get(scope)?.expires ?? 0) <= Date.now()) fail(C.S9_SCOPE_EXPIRED);
}
export function pseudonymizeTestBotBody(scope: TestBotScope): { raw: string; botId: string; userId: string; blockId: string; utterance: string } {
    assertTestBotScope(scope);
    const state = scopes.get(scope);
    if (!state?.body) return fail(C.S9_SCOPE_EXPIRED);
    const body = state.body;
    delete state.body;
    const account = body.userRequest.user.id;
    const pseudonym = `synthetic-${state.run}`;
    function replaceAccount(value: unknown): unknown {
        if (value === account) return pseudonym;
        if (Array.isArray(value)) return value.map(replaceAccount);
        if (typeof value !== "object" || value === null) return value;
        return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, replaceAccount(item)]));
    }
    body.userRequest.user.id = pseudonym;
    const properties = body.userRequest.user.properties;
    if (properties && typeof properties === "object") for (const key of ["plusfriendUserKey", "botUserKey", "appUserId"]) delete (properties as Record<string, unknown>)[key];
    return { raw: JSON.stringify(replaceAccount(body)), botId: body.bot.id, userId: pseudonym, blockId: body.userRequest.block.id, utterance: body.userRequest.utterance };
}
