import { createHash } from "node:crypto";
import approvedRegistry from "./approved-guidance-v1.json";
import { safePublicFreeText, safePublicNumericAtom } from "./public-text";
export { safePublicText } from "./public-text";
import { programDigest, classDigest, type ClassSource } from "./publication-digest";
import { z } from "zod";
import { parse, ServiceDenied, toolCallSchema, type Environment, type ToolCall, HANDOFF } from "./contracts";
import { transaction, type Database } from "./repository";
import type { GuardSnapshot, SnapshotScope } from "./guard-snapshot";
export type GuidanceTopic = keyof typeof approvedRegistry.entries;
function sha256Hex(value: string) {
    return createHash("sha256").update(value, "utf8").digest("hex");
}
function approvedText(content: string, hashes: string[]) {
    const normalized = content.replace(/\r\n?/g, "\n");
    if (!hashes.includes(sha256Hex(normalized))) throw new ServiceDenied();
    return normalized;
}
export function isApprovedGuidance(content: string | null, topic: GuidanceTopic): boolean {
    return content !== null && sha256Hex(content.replace(/\r\n?/g, "\n")) === approvedRegistry.entries[topic].sha256;
}
/** 등록부 v1·고정 entry 버전·raw SHA-256을 함께 대조한다. 정규화된 문자열
 *  해시가 아니라 원본 바이트 그대로를 비교하므로, CRLF 정규화 이전의
 *  원바이트 동등성을 별도로 증명한다. entry 버전은 PLAN에 고정된
 *  값(PREPARATION 1·RAIN 1·POLICY 2)과 대조한다. 바이트 수는 검사하지
 *  않는다 — SHA-256이 바이트 동일성의 증명이며, forged-registry 심으로
 *  합성 문안을 등록하는 기존 테스트가 bytes 필드를 갱신하지 않기 때문이다. */
export const APPROVED_GUIDANCE_ENTRY_VERSIONS = { PREPARATION: 1, RAIN: 1, POLICY: 2 } as const;
export type ApprovedGuidanceRegistryLike = {
    registryVersion: string;
    entries: Record<string, { version: number; sha256: string; bytes: number }>;
};
export function verifyApprovedGuidanceRaw(topic: GuidanceTopic, bytes: Uint8Array, registry: ApprovedGuidanceRegistryLike = approvedRegistry): boolean {
    if (registry.registryVersion !== "v1") return false;
    const entry = registry.entries[topic];
    if (!entry || entry.version !== APPROVED_GUIDANCE_ENTRY_VERSIONS[topic]) return false;
    return createHash("sha256").update(bytes).digest("hex") === entry.sha256;
}
const program = z.object({ handle: z.string(), name: z.string().max(120), description: z.string().max(400).nullable() }).strict();
const schedule = z.object({ handle: z.string(), programHandle: z.string(), startsAt: z.string().datetime(), endsAt: z.string().datetime(), location: z.string().max(120) }).strict();
const SOURCE_CAPACITY = 20;
/** Read one overflow sentinel; never turn a bounded prefix into an approved catalog. */
function completeSources<T>(rows: T[]): T[] {
    if (rows.length > SOURCE_CAPACITY)
        throw new ServiceDenied();
    return rows;
}
export const resultSchema = z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("PROGRAMS"), items: z.array(program).max(SOURCE_CAPACITY) }).strict(),
    z.object({ kind: z.literal("CLASSES"), items: z.array(schedule).max(SOURCE_CAPACITY) }).strict(),
    z.object({ kind: z.literal("AVAILABILITY"), status: z.literal("UNKNOWN") }).strict(),
    z.object({ kind: z.literal("GUIDANCE"), content: z.string().max(1000).nullable() }).strict(),
]);
export type ToolResult = z.infer<typeof resultSchema>;
export type GuidanceScope = "POLICY_GENERAL" | "COLD" | "WEATHER_NOTICE" | "YAHO_CANCELLATION" | "RAIN_PERSONAL_CANCELLATION";
const selectedHashes: Record<GuidanceScope, string> = {
    POLICY_GENERAL: "3a184771b9f55ae2e020aac66a56d20c16343394aab034d6fd69480d8bcdb257",
    COLD: "b781abede9c8a5ffd6d5c81c09b42d6c57265dc9d85802b6ecb97b15d137d28f",
    WEATHER_NOTICE: "4725456ccef6b25307048340009801c5c08e7e5d226660b7ebb16cabdab0e6fb",
    YAHO_CANCELLATION: "8d96691233de4a1a9b2394eaf97b2ea17cb099c3e7b8587ebecd700a801e8bad",
    RAIN_PERSONAL_CANCELLATION: "d0f746a6f5c748fd2ad95b75af513280a6730abd149691a9a9820bba27b007d3",
};
export function isSelectedGuidance(scope: GuidanceScope, text: string): boolean {
    return sha256Hex(text) === selectedHashes[scope];
}
/** Only whole, hash-verified sentences leave this server-only selector. */
export function selectApprovedSentences(topic: "POLICY" | "RAIN", content: string, scope: GuidanceScope): string | null {
    if (!verifyApprovedGuidanceRaw(topic, Buffer.from(content, "utf8"))) return null;
    const lines = content.split("\n");
    const split = (line: string | undefined, count: number): string[] | null => {
        if (!line) return null;
        const parts = line.match(/[^.]+\./g)?.map(s => s.trim());
        return parts && parts.length === count && parts.join(" ") === line ? parts : null;
    };
    if (topic === "POLICY") {
        if (scope !== "POLICY_GENERAL" || lines.length !== 7 || lines[0] !== "1. 신청 마감 및 신청 방법" || lines[4] !== "2. 참여 연령 및 보호자 동반") return null;
        const a = split(lines[2], 2), b = split(lines[6], 2);
        if (!a || !b || !a[1].startsWith("신청 링크를 통해") || !b[0].startsWith("야호 숲체험은 만 4세부터")) return null;
        return [a[1], b[0], b[1]].join("\n");
    }
    if (lines.length !== 9 || lines[0] !== "**야호 숲체험 우천·혹한 안내**") return null;
    const a = split(lines[2], 1), b = split(lines[4], 1), c = split(lines[6], 2), d = split(lines[8], 2);
    if (!a || !b || !c || !d || !a[0].startsWith("야호 숲체험은 계절과") || !b[0].startsWith("다만 강한 비") || !c[0].startsWith("운영 여부는") || !d[0].startsWith("야호 측 사정으로")) return null;
    const chosen = scope === "COLD" ? [...a, ...b] : scope === "WEATHER_NOTICE" ? c : scope === "YAHO_CANCELLATION" ? [d[0]] : scope === "RAIN_PERSONAL_CANCELLATION" ? [d[1]] : null;
    return chosen?.join("\n") ?? null;
}
export interface Tools {
    execute(call: ToolCall, signal: AbortSignal, asOf?: Date, scope?: SnapshotScope): Promise<ToolResult>;
    loadExecutionSnapshot?: (asOf?: Date, expectedClassHandles?: readonly string[], scope?: SnapshotScope) => Promise<GuardSnapshot | null>;
    selectApprovedGuidance?: (scope: GuidanceScope) => Promise<string | null>;
}
export function createTools(db: Database, environment: Environment, clock: () => Date = () => new Date()): Tools {
    return { async selectApprovedGuidance(scope) {
            const topic = scope === "POLICY_GENERAL" ? "POLICY" : "RAIN";
            return transaction(db, environment, async tx => {
                const row = await tx.aiServiceKnowledgeEntry.findUnique({ where: { environment_topic: { environment, topic } } });
                // The DB row version is the registration revision counter;
                // the approved text version belongs to the registry entry.
                if (!row || !row.approved || row.topic !== topic || !Number.isInteger(row.version) || row.version < 1) return null;
                return selectApprovedSentences(topic, row.content, scope);
            });
        }, async execute(input, signal, asOf, scope) {
            const call = parse(toolCallSchema, input);
            if (signal.aborted)
                throw new ServiceDenied();
            return transaction(db, environment, async (tx) => {
                // Check all enabled approvals before freshness filtering or target narrowing.
                // Even stale enabled overflow fails closed; it is never silently skipped.
                const approvals = completeSources(await tx.aiServiceProgramPublication.findMany({ where: { environment, enabled: true }, take: SOURCE_CAPACITY + 1 }));
                const sources = completeSources(await tx.program.findMany({ where: { id: { in: approvals.map(p => p.programId) }, status: "ACTIVE" },
                    select: { id: true, name: true, description: true, status: true, updatedAt: true }, orderBy: { id: "asc" }, take: SOURCE_CAPACITY + 1 }));
                const programs = approvals.filter(p => sources.some(r => r.id === p.programId && +r.updatedAt === +p.sourceUpdatedAt && programDigest(r) === p.sourceDigest));
                const programIds = programs.map(p => p.programId), programHandle = (id: string) => programs.find(p => p.programId === id)?.id;
                const publications = completeSources(await tx.aiServiceClassPublication.findMany({ where: { environment, enabled: true }, take: SOURCE_CAPACITY + 1 }));
                const classesWhere = { id: { in: publications.map(p => p.classScheduleId) }, programId: { in: programIds },
                    status: "SCHEDULED" as const, startsAt: { gt: asOf ?? clock(), ...(scope ? { gte: scope.start, lt: scope.end } : {}) }, program: { status: "ACTIVE" as const, OR: sources.filter(r => programIds.includes(r.id)).map(r => ({ id: r.id, name: r.name, description: r.description, updatedAt: r.updatedAt })) } };
                const validClass = (r: ClassSource & {
                    updatedAt: Date;
                }) => publications.some(p => p.classScheduleId === r.id && +p.sourceUpdatedAt === +r.updatedAt && classDigest(r) === p.sourceDigest);
                let result: ToolResult;
                if (call.name === "list_public_programs") {
                    result = { kind: "PROGRAMS", items: sources.filter(r => programIds.includes(r.id)).map(r => ({ handle: programHandle(r.id)!,
                            name: safePublicFreeText(r.name, 120), description: r.description ? safePublicFreeText(r.description, 400) : null })) };
                }
                else if (call.name === "list_public_classes") {
                    const programId = call.args.programHandle ? programs.find(p => p.id === call.args.programHandle)?.programId : undefined;
                    if (call.args.programHandle && !programId)
                        throw new ServiceDenied();
                    const rows = completeSources(await tx.classSchedule.findMany({ where: { ...classesWhere, ...(programId ? { programId } : {}) },
                        select: { id: true, programId: true, startsAt: true, endsAt: true, location: true, status: true, updatedAt: true }, orderBy: { startsAt: "asc" }, take: SOURCE_CAPACITY + 1 }));
                    result = { kind: "CLASSES", items: rows.filter(validClass).map(r => ({ handle: publications.find(p => p.classScheduleId === r.id)!.id, programHandle: programHandle(r.programId)!,
                            startsAt: r.startsAt.toISOString(), endsAt: r.endsAt.toISOString(), location: safePublicFreeText(r.location, 120, "LOCATION") })) };
                }
                else if (call.name === "get_class_availability") {
                    // 신청 경로의 권위와 반복 질의에 대한 역산 안전이 증명되지
                    // 않았다. 예약 수를 조회하거나 파생 상태를 DTO에 내보내지 않는다.
                    result = { kind: "AVAILABILITY", status: "UNKNOWN" };
                }
                else {
                    const row = await tx.aiServiceKnowledgeEntry.findUnique({ where: { environment_topic: { environment, topic: call.args.topic } } });
                    const content = row?.approved ? approvedText(row.content, [approvedRegistry.entries[call.args.topic].sha256]) : null;
                    // POLICY 기본 정원은 일반 정책으로만, 승인된 전체 문장 선택기로 제공한다.
                    // 일반 도구를 통한 원문 전체 반환은 허용하지 않는다.
                    result = { kind: "GUIDANCE", content: call.args.topic === "POLICY" ? null : content };
                }
                if (signal.aborted)
                    throw new ServiceDenied();
                return parse(resultSchema, result);
            });
        } };
}
export function groundedReply(value: unknown, topic?: GuidanceTopic) {
    const result = parse(resultSchema, value);
    let text: string;
    if (result.kind === "PROGRAMS")
        text = result.items.map(p => safePublicFreeText(p.name, 120) + (p.description ? " — " + safePublicFreeText(p.description, 400) : "")).join("\n");
    else if (result.kind === "CLASSES")
        text = result.items.map(c => {
            const date = new Date(c.startsAt);
            const parts = new Intl.DateTimeFormat("en-US", { timeZone: "Asia/Seoul", month: "numeric", day: "numeric", hour: "numeric", minute: "2-digit", hourCycle: "h23" }).formatToParts(date);
            const part = (type: Intl.DateTimeFormatPartTypes) => parts.find(item => item.type === type)?.value;
            const hour = Number(part("hour"));
            const dateAtom = safePublicNumericAtom(`${part("month")}월 ${part("day")}일`);
            const timeAtom = safePublicNumericAtom(`${hour < 12 ? "오전" : "오후"} ${hour % 12 || 12}시 ${part("minute")}분`);
            if (dateAtom.kind !== "DATE" || timeAtom.kind !== "TIME") throw new ServiceDenied();
            return `${dateAtom.canonical} ${timeAtom.canonical} ${safePublicFreeText(c.location, 120, "LOCATION")}`;
        }).join("\n");
    else if (result.kind === "GUIDANCE")
        text = result.content && topic && topic !== "POLICY" ? approvedText(result.content, [approvedRegistry.entries[topic].sha256]) : HANDOFF;
    else
        text = HANDOFF;
    return text && text.length <= 1000 ? text : HANDOFF;
}
