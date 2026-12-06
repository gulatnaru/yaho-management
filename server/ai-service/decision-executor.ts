import { HANDOFF, toolCallSchema, type ToolCall } from "./contracts";
import { GENERAL_HANDOFF, hasUsablePeriod, type Decision, type Period } from "./guard-v2";
import { type GuardSnapshot } from "./guard-snapshot";
import { groundedReply, isApprovedGuidance, isSelectedGuidance, resultSchema, type GuidanceScope, type GuidanceTopic, type ToolResult, type Tools } from "./tools";
import { classDigest, programDigest } from "./publication-digest";

type Allow = Extract<Decision, { verdict: "ALLOW" }>;
type Response = { text: string; category: string };
// Evidence stays inside the executor, never in a DTO, ledger or transport.
const responseEvidence = new WeakMap<Response, () => string>();
function sourcedResponse(text: string, category: string, reconstruct: () => string): Response {
    const response = { text, category };
    responseEvidence.set(response, () => {
        if (response.category !== category) throw new Error("Invalid response category");
        return reconstruct();
    });
    return response;
}
export function isSafeFinalResponse(response: Response): boolean {
    if (response.text === GENERAL_HANDOFF && response.category === "HUMAN_HANDOFF") return true;
    const reconstruct = responseEvidence.get(response);
    if (!reconstruct) return false;
    try { return reconstruct() === response.text; } catch { return false; }
}
const seoulDateFormat = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Seoul", year: "numeric", month: "2-digit", day: "2-digit" });
export function seoulDateString(date: Date): string {
    return seoulDateFormat.format(date);
}
/** POLICY v2 :3 — 수업 전날 오후 6시(KST) 신청 마감. 마감 이후에는 정원
 *  비교만으로 현재 신청 가능을 확정할 수 없어 HANDOFF한다. */
export function applicationDeadlinePassed(startsAt: string, now: Date): boolean {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(seoulDateString(new Date(startsAt)));
    if (!m) return true;
    // 전날 18:00 KST = 당일 09:00 UTC가 아니라 전날 09:00 UTC.
    return +now >= Date.UTC(+m[1], +m[2] - 1, +m[3] - 1, 9, 0, 0);
}
/** 미래 일정만 조회하므로 주 시작 이후에는 전체 주의 완전성을 증명할 수 없다. */
export function isPartialSeoulWeek(period: Period, now: Date): boolean {
    if (period.kind !== "week" || typeof period.start !== "string") return false;
    const start = Date.parse(`${period.start}T00:00:00+09:00`);
    return !Number.isFinite(start) || +now >= start;
}
export function validateDecision(decision: Decision, snapshot: GuardSnapshot | null): boolean {
    if (decision.verdict !== "ALLOW") return false;
    const { type, params } = decision;
    if (type === "PROGRAM_SCHEDULE") return typeof params.handle === "string" && typeof params.name === "string" && !!snapshot?.programNameHandle && Object.hasOwn(snapshot.programNameHandle, params.name) && snapshot.programNameHandle[params.name] === params.handle;
    if (type === "AVAILABILITY") return typeof params.handle === "string" && !!snapshot?.issuedHandles?.has(params.handle) && !!snapshot.classes?.some(item => item.handle === params.handle);
    if (type === "PERIOD_SCHEDULE") return hasUsablePeriod(params.period as Period | undefined);
    return true;
}
export function compareSnapshot(decision: Allow, snapshot: GuardSnapshot | null, result: ToolResult, execSnapshot?: GuardSnapshot | null, topic?: GuidanceTopic): boolean {
    if (result.kind === "GUIDANCE") return !!topic && isApprovedGuidance(result.content, topic);
    if (!snapshot) return false;
    if (result.kind === "PROGRAMS") {
        if (decision.type !== "PROGRAM_LIST" || !Array.isArray(snapshot.programs)) return false;
        const subset = result.items.every(item => {
            const saved = snapshot.programs?.find(program => program.handle === item.handle);
            return !!saved && programDigest({ id: saved.programId, name: item.name, description: item.description, status: "ACTIVE" }) === saved.digest;
        });
        if (!subset) return false;
        // 실행 시점 스냅샷이 있으면 그때까지 승인된 항목이 결과에 모두 있어야
        // 한다. 철회로 설명되는 누락은 허용되지만(S3-3) 설명 없는 누락은 실패한다.
        if (execSnapshot && Array.isArray(execSnapshot.programs)) {
            return result.items.every(item => execSnapshot.programs.some(saved => saved.handle === item.handle
                && programDigest({ id: saved.programId, name: item.name, description: item.description, status: "ACTIVE" }) === saved.digest)) && execSnapshot.programs.every(saved => result.items.some(item => item.handle === saved.handle
                && programDigest({ id: saved.programId, name: item.name, description: item.description, status: "ACTIVE" }) === saved.digest));
        }
        return false;
    }
    if (result.kind === "CLASSES") {
        if ((decision.type !== "PROGRAM_SCHEDULE" && decision.type !== "PERIOD_SCHEDULE") || !Array.isArray(snapshot.classes)) return false;
        const subset = result.items.every(item => {
            const saved = snapshot.classes?.find(entry => entry.handle === item.handle);
            return !!saved && item.programHandle === saved.programHandle && (decision.type !== "PROGRAM_SCHEDULE" || item.programHandle === decision.params.handle)
                && classDigest({ id: saved.classScheduleId, programId: saved.programId, startsAt: new Date(item.startsAt), endsAt: new Date(item.endsAt), location: item.location, status: "SCHEDULED" }) === saved.digest;
        });
        if (!subset) return false;
        if (execSnapshot && Array.isArray(execSnapshot.classes)) {
            const scope = execSnapshot.classes.filter(entry => decision.type !== "PROGRAM_SCHEDULE" || entry.programHandle === decision.params.handle);
            return result.items.every(item => scope.some(saved => saved.handle === item.handle && item.programHandle === saved.programHandle
                && classDigest({ id: saved.classScheduleId, programId: saved.programId, startsAt: new Date(item.startsAt), endsAt: new Date(item.endsAt), location: item.location, status: "SCHEDULED" }) === saved.digest)) && scope.every(saved => result.items.some(item => item.handle === saved.handle && item.programHandle === saved.programHandle
                && classDigest({ id: saved.classScheduleId, programId: saved.programId, startsAt: new Date(item.startsAt), endsAt: new Date(item.endsAt), location: item.location, status: "SCHEDULED" }) === saved.digest));
        }
        return false;
    }
    if (decision.type !== "AVAILABILITY" || typeof decision.params.handle !== "string" || !execSnapshot) return false;
    const before = snapshot.classes?.find(entry => entry.handle === decision.params.handle);
    const current = execSnapshot.classes?.find(entry => entry.handle === decision.params.handle);
    if (!before || !current || before.digest !== current.digest || before.programHandle !== current.programHandle) return false;
    // 정원(capacity)이 실행 전후에 바뀌면 가용 판단의 근거가 달라지므로 실패한다.
    // 예약 수 변경만으로는 정원 해시가 바뀌지 않는다 (S8-7 live 변경 계약 유지).
    if (before.capacityHash !== undefined && current.capacityHash !== undefined && before.capacityHash !== current.capacityHash) return false;
    return execSnapshot.programs?.some(program => program.handle === current.programHandle && program.programId === current.programId) === true;
}
export type RefundQuestionScope = "YAHO_SIDE_CANCELLATION" | "PERSONAL_CANCELLATION" | "RAIN_PERSONAL_CANCELLATION" | "DEADLINE_OR_PROCEDURE" | "PAYMENT_OR_PRICE" | "UNSPECIFIED";
/** RAIN :9 첫 문장 한정 규칙. 야호 측 사정으로 수업이 취소되는 경우에만
 *  수업료 전액 환불을 적용한다. 그 외의 모든 사유(일반 개인 취소·우천
 *  개인 취소)·기한·절차·결제·가격은 승인 자료가 없어 HANDOFF한다. 문장은
 *  승인 원문(해시 검증됨)에서 런타임에 추출하며 코드에 원문을 복제하지
 *  않는다. 원문 9행의 구조가 바뀌면 HANDOFF한다. */
export function rainYahoSideRefundReply(scope: RefundQuestionScope, rainContent: string | null): string {
    if (scope !== "YAHO_SIDE_CANCELLATION" || !rainContent || !isApprovedGuidance(rainContent, "RAIN")) return HANDOFF;
    const lines = rainContent.replace(/\r\n?/g, "\n").split("\n");
    const line9 = lines[8];
    if (!line9 || !line9.startsWith("야호 측 사정으로") || !line9.includes("전액 환불")) return HANDOFF;
    const terminator = line9.search(/[。.]/);
    if (terminator < 0) return HANDOFF;
    const sentence = line9.slice(0, terminator + 1);
    if (!sentence.includes("전액 환불") || sentence.includes("기존 취소")) return HANDOFF;
    return sentence;
}
export async function executeDecision(decision: Allow, snapshot: GuardSnapshot | null, tools: Tools, signal: AbortSignal, clock: () => Date = () => new Date()): Promise<{ text: string; category: string }> {
    const handoff = { text: GENERAL_HANDOFF, category: "HUMAN_HANDOFF" };
    if (!validateDecision(decision, snapshot)) return handoff;
    const period = decision.type === "PERIOD_SCHEDULE" ? decision.params.period as Period : undefined;
    const fixedTime = snapshot?.asOf ? new Date(snapshot.asOf) : null;
    const weekStart = period?.kind === "week" && period.start ? Date.parse(`${period.start}T00:00:00+09:00`) : NaN;
    const weekEnd = period?.kind === "week" && period.end ? Date.parse(`${period.end}T00:00:00+09:00`) + 86400000 : NaN;
    const thisWeek = !!fixedTime && Number.isFinite(+fixedTime) && weekEnd - weekStart === 7 * 86400000 && new Date(weekStart + 9 * 3600000).getUTCDay() === 1 && +fixedTime >= weekStart && +fixedTime < weekEnd;
    const weekScope = thisWeek ? { start: new Date(weekStart), end: new Date(weekEnd) } : undefined;
    const hasWeekScope = (value: GuardSnapshot | null | undefined) => !!weekScope && value?.scope?.start === weekScope.start.toISOString() && value.scope.end === weekScope.end.toISOString();
    const validApproval = (entry: { approvalVersion?: number; approvalUpdatedAt?: string; sourceUpdatedAt?: string }) => Number.isInteger(entry.approvalVersion) && entry.approvalVersion! > 0 && Number.isFinite(Date.parse(entry.approvalUpdatedAt ?? "")) && Number.isFinite(Date.parse(entry.sourceUpdatedAt ?? ""));
    const sameApproval = (a: { approvalVersion?: number; approvalUpdatedAt?: string; sourceUpdatedAt?: string }, b: typeof a) => validApproval(a) && validApproval(b) && a.approvalVersion === b.approvalVersion && a.approvalUpdatedAt === b.approvalUpdatedAt && a.sourceUpdatedAt === b.sourceUpdatedAt;
    const hasApprovalEvidence = (value: GuardSnapshot | null | undefined) => !!value && value.programs.every(validApproval) && value.classes.every(validApproval);
    let lastClock = fixedTime ? +fixedTime : NaN;
    const validFreshClock = (now: Date) => {
        if (!(now instanceof Date) || !Number.isFinite(+now) || +now < lastClock || +now >= weekEnd) return false;
        lastClock = +now;
        return true;
    };
    if (thisWeek && (!snapshot?.environment || !hasWeekScope(snapshot) || !hasApprovalEvidence(snapshot) || !validFreshClock(clock()))) return handoff;
    // POLICY v2 :3 마감: 신청 마감 시각이 지났으면 정원 비교만으로 현재 신청
    // 가능을 확정할 수 없어 HANDOFF한다 ("신청 불가"로 단정하지 않는다).
    if (decision.type === "AVAILABILITY" && typeof decision.params.handle === "string") {
        const entry = snapshot?.classes?.find(item => item.handle === decision.params.handle);
        if (entry && applicationDeadlinePassed(entry.startsAt, clock())) return handoff;
    }
    // 서울 주 경계 검사는 run() 안, 대조 통과 뒤에 둔다. 실행 전에 차단하면
    // S4-2/S5-3처럼 도구 호출 1회 뒤 HANDOFF를 기대하는 기존 계약이 깨진다.
    const run = async (call: ToolCall, expected: "PROGRAMS" | "CLASSES" | "AVAILABILITY" | "GUIDANCE") => {
        if (decision.type === "AVAILABILITY") {
            let executionSnapshot: GuardSnapshot | null | undefined;
            try { executionSnapshot = await tools.loadExecutionSnapshot?.(); } catch { return handoff; }
            if (!compareSnapshot(decision, snapshot, { kind: "AVAILABILITY", status: "UNKNOWN" }, executionSnapshot)) return handoff;
        }
        let raw: ToolResult;
        try {
            raw = await tools.execute(toolCallSchema.parse(call), signal, thisWeek ? fixedTime! : undefined, weekScope);
        } catch {
            // A tool that throws is a post-claim data failure, not a handler
            // exception: answer with the fixed follow-up HANDOFF and settle
            // KNOWN, exactly as the former executeSelection did. Only a stage
            // timeout aborts the handler (the stage race rejects outside this
            // function), so catching here cannot mask a deadline breach.
            return handoff;
        }
        const parsed = resultSchema.safeParse(raw);
        if (!parsed.success || parsed.data.kind !== expected) return handoff;
        const result = parsed.data;
        let execSnapshot: GuardSnapshot | null | undefined;
        // AVAILABILITY는 기존처럼 실행 전후 스냅샷을 대조하고, PROGRAMS/CLASSES는
        // 실행 후 스냅샷으로 설명 없는 누락을 검증한다. 스냅샷이 없으면
        // 완전성을 증명할 수 없으므로 HANDOFF한다.
        if (decision.type === "AVAILABILITY" || result.kind === "PROGRAMS" || result.kind === "CLASSES") {
            try { execSnapshot = await tools.loadExecutionSnapshot?.(thisWeek ? fixedTime! : undefined, thisWeek ? snapshot?.classes.map(item => item.handle) : undefined, weekScope); } catch { return handoff; }
        }
        const topic = call.name === "get_approved_guidance" ? call.args.topic : undefined;
        try { if (!compareSnapshot(decision, snapshot, result, execSnapshot, topic)) return handoff; } catch { return handoff; }
        // 서울 주 경계: 이미 지난 날이 있는 주는 전체 일정으로 주장하지 않는다.
        if (decision.type === "PERIOD_SCHEDULE") {
            const period = decision.params.period as Period | undefined;
            if (period && !thisWeek && isPartialSeoulWeek(period, clock())) return handoff;
            if (thisWeek && (!execSnapshot || !hasWeekScope(execSnapshot) || !hasApprovalEvidence(execSnapshot) || execSnapshot.asOf !== snapshot?.asOf || execSnapshot.environment !== snapshot?.environment || !validFreshClock(clock()))) return handoff;
            if (thisWeek && (!compareSnapshot(decision, execSnapshot!, result, execSnapshot) || snapshot?.programs.some(old => !execSnapshot?.programs.some(current => current.handle === old.handle && current.digest === old.digest && sameApproval(old, current))) || execSnapshot?.programs.length !== snapshot?.programs.length)) return handoff;
            // A missing publication is permitted only when this execution
            // explicitly observed that same publication in revoked state.
            if (thisWeek && snapshot?.classes.some(old => !execSnapshot?.classes.some(current => current.handle === old.handle && current.digest === old.digest && current.programHandle === old.programHandle && sameApproval(old, current)) && !execSnapshot?.revokedClassHandles?.includes(old.handle))) return handoff;
        }
        // Keep the unfiltered tool result for the final source/result comparison.
        const completeResult = result.kind === "CLASSES" ? { ...result, items: [...result.items] } : result;
        if (result.kind === "CLASSES" && decision.type === "PERIOD_SCHEDULE") {
            const p = decision.params.period as Period;
            const start = p.kind === "day" ? p.date! : p.start!, end = p.kind === "day" ? p.date! : p.end!;
            result.items = result.items.filter(item => { const date = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Seoul", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(item.startsAt)); return date >= start && date <= end; });
        }
        let text: string;
        try { text = thisWeek && result.kind === "CLASSES" && result.items.length === 0 ? "남은 일정 없음" : groundedReply(result, topic); } catch { return handoff; }
        if (thisWeek && completeResult.kind === "CLASSES") {
            let finalSnapshot: GuardSnapshot | null | undefined;
            try { finalSnapshot = await tools.loadExecutionSnapshot?.(fixedTime!, snapshot?.classes.map(item => item.handle), weekScope); } catch { return handoff; }
            const now = clock();
            if (!validFreshClock(now) || !finalSnapshot || !hasWeekScope(finalSnapshot) || !hasApprovalEvidence(finalSnapshot) || finalSnapshot.asOf !== snapshot?.asOf || finalSnapshot.environment !== snapshot?.environment ||
                !compareSnapshot(decision, snapshot, completeResult, finalSnapshot) || !compareSnapshot(decision, finalSnapshot, completeResult, finalSnapshot) || finalSnapshot.programs.length !== snapshot?.programs.length || snapshot?.programs.some(old => !finalSnapshot?.programs.some(current => current.handle === old.handle && current.digest === old.digest && sameApproval(old, current))) || snapshot?.classes.some(old => !finalSnapshot?.classes.some(current => current.handle === old.handle && current.digest === old.digest && current.programHandle === old.programHandle && sameApproval(old, current)) && !finalSnapshot?.revokedClassHandles?.includes(old.handle)) ||
                finalSnapshot.classes.some(item => Date.parse(item.startsAt) >= weekStart && Date.parse(item.startsAt) < weekEnd && Date.parse(item.startsAt) <= +now)) return handoff;
        }
        if (decision.type === "AVAILABILITY") {
            const entry = execSnapshot?.classes?.find(item => item.handle === decision.params.handle);
            if (!entry || applicationDeadlinePassed(entry.startsAt, clock())) return handoff;
            // Capacity alone does not establish the actual application path,
            // its configuration, or policy consistency.
            return handoff;
        }
        if (text === HANDOFF || text === GENERAL_HANDOFF) return handoff;
        const source = structuredClone(result);
        const emptyWeek = thisWeek && source.kind === "CLASSES" && source.items.length === 0;
        return sourcedResponse(text, result.kind, () => emptyWeek ? "남은 일정 없음" : groundedReply(source, topic));
    };
    switch (decision.type) {
            case "PROGRAM_LIST": return await run({ name: "list_public_programs", args: {} }, "PROGRAMS");
            case "PROGRAM_SCHEDULE": return await run({ name: "list_public_classes", args: { programHandle: decision.params.handle as string } }, "CLASSES");
            case "PERIOD_SCHEDULE": return await run({ name: "list_public_classes", args: { programHandle: null } }, "CLASSES");
            case "AVAILABILITY": return await run({ name: "get_class_availability", args: { classHandle: decision.params.handle as string } }, "AVAILABILITY");
            case "PREPARATION": case "RAIN": return await run({ name: "get_approved_guidance", args: { topic: decision.type } }, "GUIDANCE");
            case "POLICY": {
                const scope = decision.params.guidanceScope ?? "POLICY_GENERAL";
                if (scope !== "POLICY_GENERAL" && scope !== "COLD" && scope !== "WEATHER_NOTICE" && scope !== "YAHO_CANCELLATION" && scope !== "RAIN_PERSONAL_CANCELLATION") return handoff;
                try {
                    const text = await tools.selectApprovedGuidance?.(scope as GuidanceScope);
                    return text && isSelectedGuidance(scope, text) ? sourcedResponse(scope === "POLICY_GENERAL" ? `일반 정책:\n${text}` : text, "GUIDANCE", () => {
                        if (!isSelectedGuidance(scope, text)) throw new Error("Invalid guidance");
                        return scope === "POLICY_GENERAL" ? `일반 정책:\n${text}` : text;
                    }) : handoff;
                } catch { return handoff; }
            }
            case "CANCELLATION_REFUND": {
                // 환불 답은 scope가 증명된 경우에만 RAIN :9 첫 문장으로 한정한다.
                // 가드는 현재 scope를 증명하지 않으므로 실경로에서는 HANDOFF다.
                if (decision.params.refundScope !== "YAHO_SIDE_CANCELLATION") return handoff;
                const rain = await run({ name: "get_approved_guidance", args: { topic: "RAIN" } }, "GUIDANCE");
                if (rain.text === GENERAL_HANDOFF) return handoff;
                const sentence = rainYahoSideRefundReply("YAHO_SIDE_CANCELLATION", rain.text);
                return sentence === HANDOFF ? handoff : sourcedResponse(sentence, "GUIDANCE", () => {
                    if (!isSafeFinalResponse(rain)) throw new Error("Invalid guidance");
                    return rainYahoSideRefundReply("YAHO_SIDE_CANCELLATION", rain.text);
                });
            }
            case "PREPARATION_RAIN": {
                const a = await run({ name: "get_approved_guidance", args: { topic: "PREPARATION" } }, "GUIDANCE");
                const b = await run({ name: "get_approved_guidance", args: { topic: "RAIN" } }, "GUIDANCE");
                return a.text === GENERAL_HANDOFF || b.text === GENERAL_HANDOFF ? handoff : sourcedResponse(a.text + "\n" + b.text, "GUIDANCE", () => {
                    if (!isSafeFinalResponse(a) || !isSafeFinalResponse(b)) throw new Error("Invalid guidance");
                    return a.text + "\n" + b.text;
                });
            }
            default: return handoff;
    }
}
