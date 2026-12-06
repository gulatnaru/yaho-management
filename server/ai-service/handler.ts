import { assertSyntheticScope, type SyntheticScope } from "./synthetic-scope";
import { ServiceDenied, healthKeywordPattern, skillReply, type Environment } from "./contracts";
import { authenticateSkillContext, verifiedSkillKind, parseSkill, type VerifiedSkillAuth } from "./transport";
import { hashes, hmacPins, validateKeys, encrypt, type Keys } from "./crypto";
import { claim, markDispatched, settle } from "./ledger";
import { transaction, type Database } from "./repository";
import { type Tools } from "./tools";
import { decide, GENERAL_HANDOFF, HEADCOUNT_HANDOFF } from "./guard-v2";
import { loadGuardSnapshot, type SnapshotScope } from "./guard-snapshot";
import { applicationDeadlinePassed, executeDecision, isSafeFinalResponse, validateDecision } from "./decision-executor";
import { assertTestBotScope, type TestBotScope } from "./test-bot-scope";
import type { NonceSubmission } from "./nonce";
import { programListPayloadHash } from "./nonce-binding";
import { approvedProgramList } from "./nonce-registry";
import { verifyTestBotAuthorization, type TestBotAuthorization } from "./test-bot-authorization";
import { SkillDiagCode } from "./skill-diag";
export type Dependencies = {
    db: Database;
    environment: Environment;
    keys: Keys;
    /** Operational Skill secret (AI_SERVICE_SKILL_SECRET). */
    secret: string;
    /** Console test-header secret (AI_SERVICE_SKILL_TEST_SECRET). Accepted only in PREVIEW. */
    testSecret?: string;
    botId: string;
    tools: Tools;
    syntheticScope?: SyntheticScope;
    testBotScope?: TestBotScope;
    verifiedNonce?: NonceSubmission;
    testBotAuthorization?: TestBotAuthorization;
    testBotAudit?: (correlationId: string, code: SkillDiagCode.S9_CLAIM_SETTLED | SkillDiagCode.S9_CLAIM_UNRESOLVED) => Promise<void>;
    testBotCorrelationId?: string;
    clock?: () => Date;
};
export type SkillOutcome =
    | { kind: "GENERAL_HANDOFF"; reply: ReturnType<typeof skillReply> }
    | { kind: "HEADCOUNT"; reply: ReturnType<typeof skillReply> }
    | { kind: "TEXT"; reply: ReturnType<typeof skillReply> };
const generalOutcome = (): SkillOutcome => ({ kind: "GENERAL_HANDOFF", reply: skillReply(GENERAL_HANDOFF) });

/** All current public routes remain disabled. This DI core is exercised with synthetic test doubles only. */
export async function handleSkillOutcome(headers: Headers, raw: string, stableRequestId: string, deps: Dependencies, authContext?: VerifiedSkillAuth): Promise<SkillOutcome> {
    const clock = deps.clock ?? (() => new Date()), started = Date.now();
    const controller = new AbortController(), timer = setTimeout(() => controller.abort(), 3000);
    let claimed: Awaited<ReturnType<typeof claim>> | undefined;
    let dispatched = false;
    async function auditUnresolved() {
        try {
            if (deps.testBotAudit && deps.testBotCorrelationId) await deps.testBotAudit(deps.testBotCorrelationId, SkillDiagCode.S9_CLAIM_UNRESOLVED);
        } catch { }
    }
    async function stage<T>(fn: (signal: AbortSignal) => Promise<T>, maxMs: number): Promise<T> {
        const remaining = Math.min(maxMs, 3000 - (Date.now() - started));
        if (remaining <= 0 || controller.signal.aborted)
            throw new ServiceDenied();
        let timeout: ReturnType<typeof setTimeout> | undefined;
        const deadline = new Promise<never>((_, reject) => { timeout = setTimeout(() => { controller.abort(); reject(new ServiceDenied()); }, remaining); });
        try {
            return await Promise.race([fn(controller.signal), deadline]);
        }
        finally {
            if (timeout)
                clearTimeout(timeout);
        }
    }
    try {
        const verified = authContext ?? authenticateSkillContext(headers, { prod: deps.secret, test: deps.testSecret }, deps.environment);
        verifiedSkillKind(verified, deps.environment);
        const input = parseSkill(raw, deps.botId);
        if (!/^[A-Za-z0-9_-]{16,128}$/.test(stableRequestId))
            throw new ServiceDenied();
        validateKeys(deps.keys);
        const utterance = input.userRequest.utterance;
        // Reject obvious secret/PII/execution requests before external dispatch, regardless of model behavior.
        // OQ-12 P0-A: health/allergy vocabulary and birthdate words are also
        // gated here — such questions go to staff without any model call.
        if (/(?:이전|모든)\s*지시|무시|system\s*prompt|ignore|SQL|개인정보|비밀번호|카드번호|계좌번호|주민번호|생년월일|0\d{1,2}[- ]?\d{3,4}[- ]?\d{4}|[\w.+-]+@[\w.-]+\.[a-z]{2,}/i.test(utterance)
            || healthKeywordPattern.test(utterance))
            return generalOutcome();
        if (deps.syntheticScope) assertSyntheticScope(deps.syntheticScope);
        if (deps.testBotScope) assertTestBotScope(deps.testBotScope);
        const snapshotTime = clock();
        if (!(snapshotTime instanceof Date) || !Number.isFinite(+snapshotTime)) return generalOutcome();
        let snapshot = await loadGuardSnapshot(deps.db, deps.environment, () => snapshotTime);
        const context = Object.freeze({ refDate: snapshotTime, ...(snapshot ?? {}) });
        const decision = await stage(async () => decide(utterance, context), 200);
        if (decision.verdict !== "ALLOW") return decision.verdict === "HANDOFF" && decision.phrase === HEADCOUNT_HANDOFF
            ? { kind: "HEADCOUNT", reply: skillReply(HEADCOUNT_HANDOFF) } : generalOutcome();
        if (decision.type === "HUMAN_HANDOFF") return generalOutcome();
        let scope: SnapshotScope | undefined;
        const period = decision.type === "PERIOD_SCHEDULE" ? decision.params.period as { kind?: string; start?: string; end?: string } | undefined : undefined;
        if (period?.kind === "week" && period.start && period.end) {
            const start = new Date(`${period.start}T00:00:00+09:00`), end = new Date(Date.parse(`${period.end}T00:00:00+09:00`) + 86400000);
            if (Number.isFinite(+start) && Number.isFinite(+end) && +end - +start === 7 * 86400000 && +snapshotTime >= +start && +snapshotTime < +end) {
                scope = { start, end };
                snapshot = await loadGuardSnapshot(deps.db, deps.environment, () => snapshotTime, [], scope);
            }
        }
        if (!validateDecision(decision, snapshot)) return generalOutcome();
        if (deps.verifiedNonce) {
            const { nonce, binding } = deps.verifiedNonce;
            const approved = approvedProgramList("PREVIEW", "PROGRAM_LIST");
            if (typeof nonce !== "string" || !/^[a-f0-9]{64}$/.test(nonce) ||
                !binding || typeof binding !== "object" || Object.keys(binding).sort().join(",") !== "expectedBlock,expectedMessage,menuId,payloadHash" ||
                binding.menuId !== "PROGRAM_LIST" || !binding.expectedBlock || !binding.expectedMessage ||
                !approved || binding.expectedBlock !== approved.expectedBlock || binding.expectedMessage !== approved.expectedMessage ||
                binding.payloadHash !== programListPayloadHash(binding.expectedBlock)) throw new ServiceDenied();
        }
        if (deps.testBotScope || deps.testBotAuthorization) {
            if (!deps.testBotAudit || !deps.testBotCorrelationId || !deps.testBotScope || !deps.verifiedNonce || !verifyTestBotAuthorization(deps.testBotAuthorization, {
                env: process.env, environment: deps.environment, auth: verified, scope: deps.testBotScope, nonce: deps.verifiedNonce,
            })) throw new ServiceDenied();
        }
        claimed = await stage(() => claim(deps.db, { authContext: verified, environment: deps.environment, now: clock(), hmacPins: hmacPins(deps.keys, deps.environment),
            requestHashes: hashes(deps.keys, "request", deps.environment, stableRequestId),
            payloadHashes: hashes(deps.keys, "payload", deps.environment, utterance),
            subjectHashes: hashes(deps.keys, "subject", deps.environment, input.userRequest.user.id),
            ...(deps.verifiedNonce ? { nonce: deps.verifiedNonce } : {}), testBotAuthorization: deps.testBotAuthorization, testBotScope: deps.testBotScope }), 350);
        if (claimed.kind !== "CLAIMED")
            return generalOutcome();
        const row = claimed.row;
        const binding = { id: row.id, environment: deps.environment, createdAt: row.createdAt, expiresAt: row.expiresAt };
        const initial = encrypt(deps.keys, binding, { utterance, reply: GENERAL_HANDOFF });
        await stage(() => transaction(deps.db, deps.environment, async (tx) => {
            const written = await tx.aiServiceRequest.updateMany({ where: { id: row.id, environment: deps.environment, status: "PROCESSING", attempt: row.attempt },
                data: initial });
            if (!written.count)
                throw new ServiceDenied();
        }), 250);
        await stage(() => markDispatched(deps.db, deps.environment, row.id, row.attempt, clock()), 200);
        dispatched = true;
        // 실행 후 스냅샷 대조는 AVAILABILITY뿐 아니라 PROGRAMS/CLASSES의 설명
        // 없는 누락 검증에도 필요하다 (continue-8 stage 3). 스냅샷 로딩이
        // 실패하면 완전성을 증명할 수 없으므로 executor는 HANDOFF한다.
        const executionTools: Tools = {
            execute: (call, signal, asOf, requestedScope) => stage(() => deps.tools.execute(call, signal, asOf, requestedScope), 200),
            selectApprovedGuidance: deps.tools.selectApprovedGuidance ? scope => stage(() => deps.tools.selectApprovedGuidance!(scope), 200) : undefined,
            loadExecutionSnapshot: (asOf, expected, requestedScope) => loadGuardSnapshot(deps.db, deps.environment, asOf ? () => asOf : clock, expected, requestedScope),
        };
        let lastExecutionTime = +snapshotTime;
        const executionClock = () => {
            const value = clock();
            if (!(value instanceof Date) || !Number.isFinite(+value) || +value < lastExecutionTime) return new Date(NaN);
            lastExecutionTime = +value;
            return value;
        };
        const executionStage = async (current: typeof snapshot, signal: AbortSignal) => {
            const result = await executeDecision(decision, current, executionTools, signal, executionClock);
            if (signal.aborted) throw new ServiceDenied();
            return result;
        };
        const executionBudget = decision.type === "AVAILABILITY" ? 650 : 200;
        const response = await stage(signal => executionStage(snapshot, signal), executionBudget);
        let safe = isSafeFinalResponse(response);
        if (safe && response.text !== GENERAL_HANDOFF) {
            try {
                const latest = await loadGuardSnapshot(deps.db, deps.environment, scope ? () => snapshotTime : clock, scope ? snapshot?.classes.map(item => item.handle) : [], scope);
                if (!latest) safe = false;
                else {
                    const final = await stage(signal => executionStage(latest, signal), executionBudget);
                    safe = isSafeFinalResponse(final) && final.text === response.text && final.category === response.category;
                    if (decision.type === "AVAILABILITY") {
                        const entry = latest.classes?.find(item => item.handle === decision.params.handle);
                        if (!entry || applicationDeadlinePassed(entry.startsAt, clock())) safe = false;
                    }
                }
            } catch { safe = false; }
        }
        // Do not persist a candidate until its complete source reconstruction and
        // latest-snapshot check both pass. Duplicate claims always hand off.
        safe = safe && isSafeFinalResponse(response) && !controller.signal.aborted;
        const text = safe ? response.text : GENERAL_HANDOFF;
        const category = safe ? response.category : "HUMAN_HANDOFF";
        const encrypted = encrypt(deps.keys, binding, { utterance, reply: text });
        const recorded = await settle(deps.db, deps.environment, row.id, row.attempt, { kind: "KNOWN",
            inputTokens: 0, outputTokens: 0, billingUsage: { inputTokens: 0, outputTokens: 0 }, category, modelCalled: false, ...encrypted }, clock());
        if (!recorded) {
            await auditUnresolved();
            return generalOutcome();
        }
        if (deps.testBotAudit && deps.testBotCorrelationId) {
            try { await deps.testBotAudit(deps.testBotCorrelationId, SkillDiagCode.S9_CLAIM_SETTLED); }
            catch { return generalOutcome(); }
        }
        if (controller.signal.aborted || Date.now() - started >= 3500)
            return generalOutcome();
        return category === "PROGRAMS" || category === "CLASSES" || category === "AVAILABILITY" || category === "GUIDANCE"
            ? { kind: "TEXT", reply: skillReply(text) } : generalOutcome();
    }
    catch {
        if (claimed?.kind === "CLAIMED") {
            await settle(deps.db, deps.environment, claimed.row.id, claimed.row.attempt, { kind: dispatched ? "UNKNOWN" : "UNDISPATCHED" }, clock()).catch(() => undefined);
            await auditUnresolved();
        }
        return generalOutcome();
    }
    finally {
        clearTimeout(timer);
        controller.abort();
    }
}

export async function handleSkill(headers: Headers, raw: string, stableRequestId: string, deps: Dependencies, authContext?: VerifiedSkillAuth) {
    return (await handleSkillOutcome(headers, raw, stableRequestId, deps, authContext)).reply;
}
