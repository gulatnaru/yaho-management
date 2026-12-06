import type { SnapshotClass, SnapshotProgram } from "./guard-snapshot";
import { parsePublicNumericAtom } from "./public-numerals";
export const Q1_MENU = ["프로그램 안내", "이번 주 일정", "신청 가능 여부", "가격·결제", "준비물·복장", "취소·환불"] as const;
export const GENERAL_HANDOFF = "해당 질문은 담당자에게 문의 부탁드립니다";
export const HEADCOUNT_HANDOFF = "현재 인원은 확인이 어려워 담당자에게 문의해 주세요.";
export type Period = { kind?: "day" | "week" | "month"; date?: string; start?: string; end?: string };
export type GuardContext = { refDate?: string | Date; defaultPeriod?: Period; holidays?: Record<string, string>; programNameCounts?: Record<string, number>; programNameHandle?: Record<string, string>; issuedHandles?: ReadonlySet<string>; programs?: SnapshotProgram[]; classes?: SnapshotClass[] };
type QuestionType = "PROGRAM_LIST" | "PROGRAM_SCHEDULE" | "PERIOD_SCHEDULE" | "AVAILABILITY" | "PREPARATION" | "RAIN" | "PREPARATION_RAIN" | "POLICY" | "PRICE" | "PAYMENT" | "CANCELLATION_REFUND" | "REFUND_PRICE" | "HUMAN_HANDOFF";
export type Decision = { verdict: "ALLOW"; type: QuestionType; params: Record<string, unknown> } | { verdict: "HANDOFF" | "UNKNOWN"; type: null; phrase: string };
const counts = new Set(["지금 예약자가 몇 명인가요", "지금 몇 명 신청했어요", "몇 자리 남았어요", "현재 예약자 수 알려주세요", "현재 신청자 수 알려주세요", "남은 좌석 수 알려주세요", "야호 수업 지금 몇 명 신청했어요", "예약 인원 몇 명인가요", "잔여석이 몇 개예요", "몇 자리 남아 있나요", "현재 신청자 수 안내해주세요", "남은 좌석 수 확인해주세요"]);
const capacityQuestion = /^(?:야호 )?(?:(?:수업|클래스)(?:의)? )?정원(?:은|이)? (?:몇 ?명(?:인가요|이에요|까지인가요|까지예요)|얼마인가요|어떻게 되나요|알려 ?주세요|안내해 ?주세요|확인해 ?주세요)$/;
const pad = (n: number) => String(n).padStart(2, "0");
const format = (d: Date) => `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
function parseDate(s: string): Date | null {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return null;
    const d = new Date(`${s}T00:00:00Z`);
    return !Number.isNaN(d.getTime()) && format(d) === s ? d : null;
}
export function hasUsablePeriod(value: Period | undefined): boolean {
    if (!value || typeof value !== "object") return false;
    if (value.kind === "day") return typeof value.date === "string" && parseDate(value.date) !== null;
    if (value.kind !== undefined && value.kind !== "week" && value.kind !== "month") return false;
    return typeof value.start === "string" && typeof value.end === "string" && parseDate(value.start) !== null && parseDate(value.end) !== null && value.start <= value.end;
}
const add = (d: Date, n: number) => new Date(d.getTime() + n * 86400000);
const monday = (d: Date) => add(d, -((d.getUTCDay() + 6) % 7));
function period(token: string, ref: Date, holidays: Record<string, string>): Period | null {
    const day = format(ref), year = ref.getUTCFullYear(), weekdays = ["월요일", "화요일", "수요일", "목요일", "금요일", "토요일", "일요일"];
    if (token === "오늘" || token === "내일") return { kind: "day", date: format(add(ref, token === "오늘" ? 0 : 1)) };
    if (token === "이번 주" || token === "다음 주") {
        const start = add(monday(ref), token === "이번 주" ? 0 : 7);
        return { kind: "week", start: format(start), end: format(add(start, 6)) };
    }
    const index = weekdays.indexOf(token);
    if (index >= 0) {
        const candidates = [add(monday(ref), index), add(monday(ref), index + 7)].map(format).filter(d => d >= day);
        return candidates.length === 1 ? { kind: "day", date: candidates[0] } : null;
    }
    let m = /^(\d{4})년 (\d{1,2})월 (\d{1,2})일$/.exec(token);
    if (m) { const date = `${m[1]}-${pad(+m[2])}-${pad(+m[3])}`; return parseDate(date) && date >= day ? { kind: "day", date } : null; }
    if (/^\d{4}-\d{2}-\d{2}$/.test(token)) return parseDate(token) && token >= day ? { kind: "day", date: token } : null;
    m = /^(\d{1,2})월 (\d{1,2})일$/.exec(token);
    if (m) {
        const atom = parsePublicNumericAtom(token);
        if (!atom || atom.kind !== "DATE") return null;
        const date = `${year}-${pad(atom.month)}-${pad(atom.day)}`;
        return parseDate(date) && date >= day ? { kind: "day", date } : null;
    }
    m = /^(\d{1,2})월$/.exec(token);
    if (m && +m[1] >= 1 && +m[1] <= 12) {
        const start = `${year}-${pad(+m[1])}-01`, end = format(new Date(Date.UTC(year, +m[1], 0)));
        return end >= day ? { kind: "month", start: start < day ? day : start, end } : null;
    }
    if (Object.hasOwn(holidays, token)) { const date = holidays[token]; return parseDate(date) && date >= day ? { kind: "day", date } : null; }
    return null;
}
function isDeterminedForm(s: string, context: GuardContext): boolean {
    const ask = "(?: 알려 주세요| 알려주세요| 안내)?", y = "(?:야호 )?";
    if (counts.has(s) || capacityQuestion.test(s) || new RegExp(`^${y}프로그램 전체를 알려 주세요$`).test(s) || s === "이번 주 프로그램 일정 알려주세요" || new RegExp(`^${y}일정${ask}$`).test(s)) return true;
    const schedule = new RegExp(`^${y}(.+?) 일정${ask}$`).exec(s);
    if (schedule) {
        const value = context.refDate;
        let ref: Date | null = null;
        try { if (value !== undefined) ref = parseDate(typeof value === "string" ? value : new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Seoul", year: "numeric", month: "2-digit", day: "2-digit" }).format(value)); } catch { /* invalid reference */ }
        return Boolean((ref && period(schedule[1], ref, context.holidays ?? {})) || schedule[1].trim());
    }
    return new RegExp(`^${y}(.+?) 신청 가능한가요$`).test(s) || new RegExp(`^${y}준비물(?:을)?${ask}$`).test(s) || new RegExp(`^${y}준비물과 우천${ask}$`).test(s) || new RegExp(`^${y}운영정책${ask}$`).test(s) || new RegExp(`^${y}결제 방법${ask}$`).test(s) || ["야호 신발 알려주세요", "어떤 신발을 신나요", "운동화를 신어야 하나요", "비 오면 진행하나요", "비가 오는 날에도 수업하나요", "우천 시 수업하나요", "야호 비가 오면 운영하나요", "추우면 수업하나요", "추워도 수업 진행해요", "한파에도 숲체험 하나요", "야호 가격 알려주세요", "야호 환불 알려주세요", "야호 환불/가격", "담당자 연결"].includes(s);
}
export function decide(utterance: string, context: GuardContext = {}): Decision {
    const unknown: Decision = { verdict: "UNKNOWN", type: null, phrase: GENERAL_HANDOFF };
    const handoff: Decision = { verdict: "HANDOFF", type: null, phrase: GENERAL_HANDOFF };
    if (typeof utterance !== "string") return unknown;
    const s = utterance.trim().replace(/\s+/g, " ").replace(/(?<![?.])[?.]$/, "");
    if (s.includes("명단")) return handoff;
    const personal = /생년월일|알레르기|\b\d{2,3}-\d{3,4}-\d{4}\b|[\w.+-]+@[\w.-]+\.[a-z]{2,}/iu;
    if (personal.test(s)) {
        for (let i = 0; i < s.length; i++) {
            if (s[i] !== " ") continue;
            const left = s.slice(0, i), right = s.slice(i + 1);
            for (const [part, other] of [[left, right], [right, left]]) {
                if (!personal.test(part) && personal.test(other) && isDeterminedForm(part, context)) return handoff;
            }
        }
    }
    if (counts.has(s)) return { ...handoff, phrase: HEADCOUNT_HANDOFF };
    // Only complete count questions are classified here. Mixed or unfamiliar
    // requests continue through the conservative UNKNOWN path.
    if (/^(?:(?:야호 )?(?:수업|클래스)(?:의)? )?(?:현재 |지금 )?(?:신청|예약|참여)(?:자|한 사람| 인원| 인원수|자 수| 인원 수)(?:은|는|이|가)? (?:몇 명(?:인가요|이에요|이죠)|얼마나 되나요|알려 ?주세요|안내해 ?주세요)$/.test(s)) return { ...handoff, phrase: HEADCOUNT_HANDOFF };
    // 정원 질문에는 특정 클래스의 실제 정원이 아닌 일반 정책을 안내한다.
    if (capacityQuestion.test(s)) return { verdict: "ALLOW", type: "POLICY", params: { guidanceScope: "POLICY_GENERAL" } };
    const refValue = context.refDate ?? new Date();
    const refString = typeof refValue === "string" ? refValue : new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Seoul", year: "numeric", month: "2-digit", day: "2-digit" }).format(refValue);
    const ref = parseDate(refString);
    if (!ref) return unknown;
    const allow = (type: QuestionType, params: Record<string, unknown> = {}): Decision => ({ verdict: "ALLOW", type, params });
    const ask = "(?: 알려 주세요| 알려주세요| 안내)?", y = "(?:야호 )?";
    if (new RegExp(`^${y}프로그램 전체를 알려 주세요$`).test(s)) return allow("PROGRAM_LIST");
    if (s === "이번 주 프로그램 일정 알려주세요") return allow("PERIOD_SCHEDULE", { period: period("이번 주", ref, {}) });
    if (new RegExp(`^${y}일정${ask}$`).test(s)) return hasUsablePeriod(context.defaultPeriod) ? allow("PERIOD_SCHEDULE", { period: context.defaultPeriod }) : unknown;
    const m = new RegExp(`^${y}(.+?) 일정${ask}$`).exec(s);
    if (m) {
        const p = period(m[1], ref, context.holidays ?? {});
        if (p) return allow("PERIOD_SCHEDULE", { period: p });
        const name = Object.keys(context.programNameHandle ?? {}).find(key => key === m[1]);
        return s.endsWith(" 일정") && name !== undefined && Object.hasOwn(context.programNameCounts ?? {}, name) && context.programNameCounts?.[name] === 1 && typeof context.programNameHandle?.[name] === "string" ? allow("PROGRAM_SCHEDULE", { handle: context.programNameHandle[name], name }) : unknown;
    }
    const availability = new RegExp(`^${y}(.+?) 신청 가능한가요$`).exec(s);
    if (availability) return context.issuedHandles?.has(availability[1]) ? allow("AVAILABILITY", { handle: availability[1] }) : unknown;
    if (new RegExp(`^${y}준비물(?:을)?${ask}$`).test(s) || ["야호 신발 알려주세요", "어떤 신발을 신나요", "운동화를 신어야 하나요"].includes(s)) return allow("PREPARATION");
    if (["비 오면 진행하나요", "비가 오는 날에도 수업하나요", "우천 시 수업하나요", "야호 비가 오면 운영하나요"].includes(s)) return allow("RAIN");
    if (new RegExp(`^${y}준비물과 우천${ask}$`).test(s)) return allow("PREPARATION_RAIN");
    if (new RegExp(`^${y}운영정책${ask}$`).test(s)) return allow("POLICY");
    if (["추우면 수업하나요", "추워도 수업 진행해요", "한파에도 숲체험 하나요"].includes(s)) return allow("POLICY", { guidanceScope: "COLD" });
    if (["기상 판단과 통보 알려주세요", "날씨에 따른 수업 판단과 통보 알려주세요"].includes(s)) return allow("POLICY", { guidanceScope: "WEATHER_NOTICE" });
    if (s === "야호 측 취소 환불 알려주세요") return allow("POLICY", { guidanceScope: "YAHO_CANCELLATION" });
    if (s === "우천 개인 취소 규정 알려주세요") return allow("POLICY", { guidanceScope: "RAIN_PERSONAL_CANCELLATION" });
    if (s === "야호 가격 알려주세요") return allow("PRICE");
    if (new RegExp(`^${y}결제 방법${ask}$`).test(s)) return allow("PAYMENT");
    if (s === "야호 환불 알려주세요") return allow("CANCELLATION_REFUND");
    if (s === "야호 환불/가격") return allow("REFUND_PRICE");
    if (s === "담당자 연결") return allow("HUMAN_HANDOFF");
    return unknown;
}
