import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join, relative } from "node:path";
import { Prisma } from "@prisma/client";
import { CAPACITY_BOUNDARY_IDS, type CapacityBoundaryId } from "@/server/ai-service/capacity-evidence";
import { parse, RETENTION_MS } from "@/server/ai-service/contracts";
import { decrypt, encrypt } from "@/server/ai-service/crypto";
import { executeDecision, isSafeFinalResponse, validateDecision } from "@/server/ai-service/decision-executor";
import { classifyTransactionFailure, recordTransactionFailure, resetTransactionFailureCountsForTests, transactionFailureCounts } from "@/server/ai-service/failure-observer";
import { decide, GENERAL_HANDOFF, type GuardContext } from "@/server/ai-service/guard-v2";
import { capacityHash, loadGuardSnapshot, type GuardSnapshot } from "@/server/ai-service/guard-snapshot";
import { claim, markDispatched, reconcileMonth, settle } from "@/server/ai-service/ledger";
import { openAiResponsesTransport } from "@/server/ai-service/openai-transport";
import { classDigest, programDigest } from "@/server/ai-service/publication-digest";
import { transaction } from "@/server/ai-service/repository";
import { purgeOldAudits } from "@/server/ai-service/retention";
import { emitSkillDiag, SkillDiagCode } from "@/server/ai-service/skill-diag";
import { createTools, groundedReply, resultSchema } from "@/server/ai-service/tools";
import { claimAuth } from "./auth-fixture";
import { fakeDb, now, seedConfig } from "./fake-db";
import { listSourceFiles, type BoundaryDriveResult, type PoisonSentinel } from "./capacity-poison-harness";

export type BoundaryInjection = "injected" | "passthrough" | "hash-form" | "absent" | "covered";

export type BoundaryEntry = {
    id: CapacityBoundaryId;
    observers: readonly string[];
    applicability: "observed" | "absent";
    injection: BoundaryInjection;
    reason: string;
    drive: (sentinel: PoisonSentinel) => Promise<BoundaryDriveResult>;
};

const testKeys = { encryption: { v1: Buffer.alloc(32, 1) }, hmac: { v1: Buffer.alloc(32, 2) }, activeEncryption: "v1", activeHmac: "v1" };
const hash = (value: string) => `v1:${value.repeat(64)}`;
const claimInput = (id: string) => ({ authContext: claimAuth(), environment: "PREVIEW" as const, hmacPins: [{ version: "v1", fingerprint: "1".repeat(64) }], now, requestHashes: [hash(id)], payloadHashes: [hash("b")], subjectHashes: [hash("c")] });
const policyDraft = () => readFileSync(new URL("../../fixtures/approved-guidance-v1/policy-v2-draft.txt", import.meta.url), "utf8");
const adminActor = { userId: "synthetic-admin", role: "ADMIN", active: true };

async function driveDto(sentinel: PoisonSentinel): Promise<BoundaryDriveResult> {
    const fake = fakeDb();
    seedConfig(fake);
    const tools = createTools(fake.db, "PREVIEW");
    const result = await tools.execute({ name: "get_class_availability", args: { classHandle: sentinel.text } }, new AbortController().signal);
    const text = groundedReply(result);
    const rejected = resultSchema.safeParse({ kind: "AVAILABILITY", status: "UNKNOWN", reservedCount: sentinel.numeric });
    let thrown = "";
    try {
        parse(resultSchema, { kind: "AVAILABILITY", status: "UNKNOWN", reservedCount: sentinel.numeric });
    } catch (error) {
        thrown = error instanceof Error ? error.message : String(error);
    }
    return { artifacts: [result, text, rejected, thrown], observations: 4 };
}

async function driveTransport(sentinel: PoisonSentinel): Promise<BoundaryDriveResult> {
    const captured: Array<{ url: unknown; init: unknown }> = [];
    const fetcher = (async (url: unknown, init: unknown) => {
        captured.push({ url, init });
        return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json" } });
    }) as unknown as typeof fetch;
    const transport = openAiResponsesTransport("a".repeat(20), fetcher);
    const body = { model: "gpt-6-luna", input: sentinel.text };
    const output = await transport(body, new AbortController().signal);
    const sent = captured[0]?.init as { body?: unknown } | undefined;
    if (typeof sent?.body !== "string" || !sent.body.includes(sentinel.text)) throw new Error("POISON_TRANSPORT_DELIVERY_NOT_OBSERVED");
    return { artifacts: [{ delivered: true }, output], observations: 2 };
}

async function driveFailure(sentinel: PoisonSentinel): Promise<BoundaryDriveResult> {
    resetTransactionFailureCountsForTests();
    const error = new Prisma.PrismaClientKnownRequestError(`synthetic failure ${sentinel.text}`, { code: "P2028", clientVersion: "6.0.0" });
    const stage = classifyTransactionFailure(error, true);
    recordTransactionFailure(error, { callbackEntered: true });
    const counts = transactionFailureCounts();
    const fake = fakeDb();
    seedConfig(fake);
    let thrown = "";
    try {
        await transaction(fake.db, "PREVIEW", async () => { throw error; });
    } catch (caught) {
        thrown = caught instanceof Error ? caught.message : String(caught);
    }
    return { artifacts: [stage, counts, thrown], observations: 3 };
}

async function driveLog(sentinel: PoisonSentinel): Promise<BoundaryDriveResult> {
    const previousEnv = process.env.VERCEL_ENV;
    process.env.VERCEL_ENV = "preview";
    const inserted: unknown[] = [];
    const lines: string[] = [];
    const originalError = console.error;
    console.error = (...args: unknown[]) => { lines.push(args.map(arg => String(arg)).join(" ")); };
    try {
        const correlationId = `synthetic-${sentinel.text}`;
        const db = { aiServiceSkillDiag: { create: async ({ data }: { data: unknown }) => { inserted.push(data); return { ...(data as Record<string, unknown>), id: "poison-diag-1" }; } } };
        await emitSkillDiag({ code: SkillDiagCode.S3_MISMATCH, correlationId }, { db: db as never });
        const failing = { aiServiceSkillDiag: { create: async () => { throw new Error("synthetic-diag-failure"); } } };
        await emitSkillDiag({ code: SkillDiagCode.S3_MISMATCH, correlationId: `${correlationId}-console` }, { db: failing as never });
        const recorded = inserted.map(row => (row as { correlationId?: unknown }).correlationId);
        if (recorded.length !== 1 || recorded[0] !== correlationId) throw new Error("POISON_LOG_CORRELATION_NOT_RECORDED");
        if (!lines.some(line => line.includes(`${correlationId}-console`))) throw new Error("POISON_LOG_CONSOLE_CORRELATION_NOT_OBSERVED");
        const redactedInserted = inserted.map(row => ({ ...(row as Record<string, unknown>), correlationId: "RECORDED" }));
        const redactedLines = lines.map(line => line.replace(`${correlationId}-console`, "RECORDED").replace(correlationId, "RECORDED"));
        const fake = fakeDb();
        seedConfig(fake);
        fake.seed("aiServiceDeletionAudit", { id: "poison-audit-old", environment: "PREVIEW", kind: "NONCE_PURGE", requestId: "nonce-purge:poison-old", actorId: "system:nonce-retention", reasonCode: "ADMIN_REVIEW", scope: "BULK", createdAt: new Date(+now - 400 * 86400000) });
        fake.seed("aiServiceDeletionAudit", { id: "poison-audit-new", environment: "PREVIEW", kind: "NONCE_PURGE", requestId: "nonce-purge:poison-new", actorId: "system:nonce-retention", reasonCode: "ADMIN_REVIEW", scope: "BULK", createdAt: now });
        const purged = await purgeOldAudits(fake.db, "PREVIEW", now);
        return { artifacts: [redactedInserted, redactedLines, fake.state.aiServiceDeletionAudit, purged], observations: 4 };
    } finally {
        console.error = originalError;
        if (previousEnv === undefined) delete process.env.VERCEL_ENV;
        else process.env.VERCEL_ENV = previousEnv;
    }
}

async function driveLedger(sentinel: PoisonSentinel): Promise<BoundaryDriveResult> {
    const fake = fakeDb();
    seedConfig(fake);
    const claimed = await claim(fake.db, claimInput("a"));
    if (claimed.kind !== "CLAIMED") throw new Error("POISON_LEDGER_CLAIM_FAILED");
    await markDispatched(fake.db, "PREVIEW", claimed.row.id, 1, now);
    const binding = { id: claimed.row.id, environment: "PREVIEW" as const, createdAt: claimed.row.createdAt, expiresAt: claimed.row.expiresAt };
    const utterance = `synthetic-public-question-${sentinel.text}`;
    const reply = `synthetic-public-reply-${sentinel.text}`;
    const encrypted = encrypt(testKeys, binding, { utterance, reply });
    await settle(fake.db, "PREVIEW", claimed.row.id, 1, { kind: "KNOWN", inputTokens: 10, outputTokens: 5, category: "GUIDANCE", modelCalled: false, ...encrypted }, now);
    const requestRow = fake.state.aiServiceRequest[0];
    const budgetRow = fake.state.aiServiceBudgetMonth[0];
    const metricRow = fake.state.aiServiceDailyMetric[0];
    const plaintext = decrypt(testKeys, binding, String(requestRow.rawCiphertext), () => now);
    if (plaintext.utterance !== utterance || plaintext.reply !== reply) throw new Error("POISON_LEDGER_PLAINTEXT_MISMATCH");
    const billedKrw = Number(budgetRow.usedKrw);
    const generation = Number(budgetRow.dispatchGeneration ?? 0);
    const recon = await reconcileMonth(fake.db, "PREVIEW", adminActor, { month: "2026-10", expectedVersion: Number(budgetRow.version), billedKrw, heldActualKrw: 0, resolveAllHeld: false, coveredThroughGeneration: generation, coverageConfirmed: true, reference: "invoice-poison123" }, now);
    const reconRow = fake.state.aiServiceReconciliation[0];
    return { artifacts: [requestRow, budgetRow, metricRow, recon, reconRow], hashInputs: ["PREVIEW", "2026-10", billedKrw, 0, false, generation, true], observations: 6 };
}

async function driveReplay(sentinel: PoisonSentinel): Promise<BoundaryDriveResult> {
    void sentinel;
    const fake = fakeDb();
    seedConfig(fake);
    const first = await claim(fake.db, claimInput("a"));
    if (first.kind !== "CLAIMED") throw new Error("POISON_REPLAY_CLAIM_FAILED");
    const second = await claim(fake.db, claimInput("a"));
    await markDispatched(fake.db, "PREVIEW", first.row.id, 1, now);
    const binding = { id: first.row.id, environment: "PREVIEW" as const, createdAt: first.row.createdAt, expiresAt: first.row.expiresAt };
    const encrypted = encrypt(testKeys, binding, { utterance: "synthetic-public-question", reply: "synthetic-public-reply" });
    await settle(fake.db, "PREVIEW", first.row.id, 1, { kind: "KNOWN", inputTokens: 10, outputTokens: 5, category: "GUIDANCE", modelCalled: false, ...encrypted }, now);
    const budgetRow = fake.state.aiServiceBudgetMonth[0];
    const reconcileInput = { month: "2026-10", expectedVersion: Number(budgetRow.version), billedKrw: Number(budgetRow.usedKrw), heldActualKrw: 0, resolveAllHeld: false, coveredThroughGeneration: Number(budgetRow.dispatchGeneration ?? 0), coverageConfirmed: true as const, reference: "invoice-replay123" };
    const applied = await reconcileMonth(fake.db, "PREVIEW", adminActor, reconcileInput, now);
    const replayed = await reconcileMonth(fake.db, "PREVIEW", adminActor, reconcileInput, now);
    return { artifacts: [second, applied, replayed, fake.state.aiServiceRequest, fake.state.aiServiceBudgetMonth], observations: 5 };
}

export type CacheHitClassification = "absent" | "response-cache";

export function classifyCacheHit(text: string): CacheHitClassification {
    if (/no-store/i.test(text)) return "absent";
    if (/cached_?input_?tokens|cache_?write_?tokens|cache writes|cached_tokens|cache_write_tokens/i.test(text)) return "absent";
    if (/\b(cache|memoize)\s*\.\s*(set|get|has|delete|clear)\b/i.test(text)) return "response-cache";
    if (/\bnew\s+Cache\b|\bcaches\s*\./i.test(text)) return "response-cache";
    if (/\bmemoize\s*\(/i.test(text)) return "response-cache";
    if (/\bresponseCache\b/i.test(text)) return "response-cache";
    return "absent";
}

export type CacheAbsenceAudit = {
    responseCacheCandidates: Array<{ file: string; line: number; text: string }>;
    noStoreFiles: string[];
    plantedSnippetDetected: boolean;
};

export function auditCacheAbsence(): CacheAbsenceAudit {
    const root = fileURLToPath(new URL("../../..", import.meta.url));
    const candidates: CacheAbsenceAudit["responseCacheCandidates"] = [];
    for (const scope of ["server/ai-service", "app/api/kakao", "app/api/ai-service", "server/ai-consultations"]) {
        for (const file of listSourceFiles(join(root, scope))) {
            readFileSync(file, "utf8").split("\n").forEach((lineText, index) => {
                if (/cache|memoize/i.test(lineText) && classifyCacheHit(lineText) === "response-cache") {
                    candidates.push({ file: relative(root, file), line: index + 1, text: lineText.trim() });
                }
            });
        }
    }
    const noStoreChecks = [
        { file: "server/ai-service/openai-transport.ts", marker: 'cache: "no-store"' },
        { file: "app/api/kakao/skill/route.ts", marker: '"cache-control": "no-store"' },
        { file: "app/api/ai-service/v1/skill/route.ts", marker: '"Cache-Control": "no-store"' },
    ];
    const noStoreFiles = noStoreChecks.filter(check => readFileSync(join(root, check.file), "utf8").includes(check.marker)).map(check => check.file);
    const plantedSnippetDetected = classifyCacheHit("const cache = new Map(); cache.set(key, response);") === "response-cache";
    return { responseCacheCandidates: candidates, noStoreFiles, plantedSnippetDetected };
}

async function driveCache(sentinel: PoisonSentinel): Promise<BoundaryDriveResult> {
    void sentinel;
    const audit = auditCacheAbsence();
    return { artifacts: [audit.responseCacheCandidates, audit.noStoreFiles, audit.plantedSnippetDetected], observations: 3 };
}

async function driveSnapshot(sentinel: PoisonSentinel): Promise<BoundaryDriveResult> {
    void sentinel;
    const fake = fakeDb();
    seedConfig(fake);
    const updatedAt = new Date("2026-10-01T00:00:00Z");
    const programRow = { id: "poison-snapshot-program", name: "합성 정원 검증 프로그램", description: null, status: "ACTIVE", updatedAt };
    const classRow = { id: "poison-snapshot-class", programId: programRow.id, startsAt: new Date("2026-10-20T01:00:00Z"), endsAt: new Date("2026-10-20T02:00:00Z"), location: "합성 숲 입구", status: "SCHEDULED", updatedAt, capacity: 8 };
    fake.seed("program", programRow);
    fake.seed("aiServiceProgramPublication", { id: "poison-snapshot-program-publication", environment: "PREVIEW", programId: programRow.id, sourceUpdatedAt: updatedAt, sourceDigest: programDigest(programRow), enabled: true, version: 2, updatedById: "synthetic-poison", updatedAt });
    fake.seed("classSchedule", classRow);
    fake.seed("aiServiceClassPublication", { id: "poison-snapshot-class-publication", environment: "PREVIEW", classScheduleId: classRow.id, sourceUpdatedAt: updatedAt, sourceDigest: classDigest(classRow), enabled: true, version: 2, updatedById: "synthetic-poison", updatedAt });
    const snapshot = await loadGuardSnapshot(fake.db, "PREVIEW", () => now);
    const serialized = JSON.stringify(snapshot);
    const hash = capacityHash(8);
    const snapshotClass = snapshot?.classes[0];
    if (!snapshotClass || snapshotClass.capacityHash !== hash) throw new Error("POISON_SNAPSHOT_HASH_FORM_MISSING");
    return { artifacts: [snapshot, serialized, hash], observations: 3 };
}

async function driveResponse(sentinel: PoisonSentinel): Promise<BoundaryDriveResult> {
    const fake = fakeDb();
    seedConfig(fake);
    fake.seed("aiServiceKnowledgeEntry", { id: "poison-response-knowledge", environment: "PREVIEW", topic: "POLICY", content: `${policyDraft()}${sentinel.text}`, approved: true, version: 1, updatedById: "synthetic-poison" });
    const tools = createTools(fake.db, "PREVIEW");
    const decision = decide("정원 몇 명인가요", {});
    if (decision.verdict !== "ALLOW") throw new Error("POISON_RESPONSE_DECISION_FAILED");
    const response = await executeDecision(decision, null, tools, new AbortController().signal);
    if (response.text !== GENERAL_HANDOFF) throw new Error("POISON_RESPONSE_TAMPERED_KNOWLEDGE_NOT_HANDOFF");
    const safe = isSafeFinalResponse(response);
    const binding = { id: "poison-response-row", environment: "PREVIEW" as const, createdAt: now, expiresAt: new Date(+now + RETENTION_MS) };
    const encrypted = encrypt(testKeys, binding, { utterance: "정원 몇 명인가요", reply: response.text });
    const plaintext = decrypt(testKeys, binding, encrypted.rawCiphertext, () => now);
    return { artifacts: [response.text, response.category, safe, plaintext], observations: 4 };
}

async function driveContext(sentinel: PoisonSentinel): Promise<BoundaryDriveResult> {
    void sentinel;
    const updatedAt = "2026-10-01T00:00:00.000Z";
    const programRow = { id: "poison-context-program", name: "합성 정원 검증 프로그램", description: null, status: "ACTIVE" };
    const classRow = { id: "poison-context-class", programId: programRow.id, startsAt: new Date("2026-10-20T01:00:00Z"), endsAt: new Date("2026-10-20T02:00:00Z"), location: "합성 숲 입구", status: "SCHEDULED" };
    const snapshot: GuardSnapshot = {
        programNameCounts: { "합성 정원 검증 프로그램": 1 },
        programNameHandle: { "합성 정원 검증 프로그램": "poison-context-program-publication" },
        issuedHandles: new Set(["poison-context-class-publication"]),
        programs: [{ handle: "poison-context-program-publication", programId: programRow.id, name: programRow.name, description: null, digest: programDigest(programRow), approvalVersion: 2, approvalUpdatedAt: updatedAt, sourceUpdatedAt: updatedAt }],
        classes: [{ handle: "poison-context-class-publication", classScheduleId: classRow.id, programHandle: "poison-context-program-publication", programId: classRow.programId, startsAt: classRow.startsAt.toISOString(), endsAt: classRow.endsAt.toISOString(), location: classRow.location, digest: classDigest(classRow), capacityHash: capacityHash(8), approvalVersion: 2, approvalUpdatedAt: updatedAt, sourceUpdatedAt: updatedAt }],
        asOf: now.toISOString(),
        environment: "PREVIEW",
    };
    const context: GuardContext = { refDate: "2026-10-15", ...snapshot };
    const decision = decide("정원 몇 명인가요", context);
    const valid = validateDecision(decision, snapshot);
    if (context.classes?.[0]?.capacityHash !== capacityHash(8)) throw new Error("POISON_CONTEXT_HASH_FORM_MISSING");
    return { artifacts: [context, decision, valid], observations: 3 };
}

export const CAPACITY_BOUNDARY_REGISTRY: Record<CapacityBoundaryId, BoundaryEntry> = {
    dto: { id: "dto", observers: ["observeToolResult", "observeSchemaRejection"], applicability: "observed", injection: "injected", reason: "the classHandle input carries the sentinel text and the tool result plus grounded reply are observed for it; the strict result schema still rejects a smuggled count field", drive: driveDto },
    transport: { id: "transport", observers: ["observeModelInput", "observeModelOutput", "observeTransportError"], applicability: "observed", injection: "passthrough", reason: "pass-through pipe by design: an injected sentinel is delivered verbatim to the model input, so absence cannot be asserted here; the drive verifies injection-to-delivery and the provider call-site test verifies the assembled body adds no private value", drive: driveTransport },
    failure: { id: "failure", observers: ["observeError", "observeFailureCounters"], applicability: "observed", injection: "injected", reason: "failure observation keeps fixed stage codes and numeric counters only; exception contents are never retained", drive: driveFailure },
    log: { id: "log", observers: ["observeConsole", "observeSkillDiag", "observeRetentionAudit"], applicability: "observed", injection: "injected", reason: "the diagnostic row stores the caller-supplied correlationId verbatim by design, so the sentinel is planted as the correlationId and its exact carry-through is verified in-drive; the harness checks the remaining fixed fields only, and correlationId safety depends on the caller contract (fresh random UUID at the skill route)", drive: driveLog },
    ledger: { id: "ledger", observers: ["observeSettlementWrites", "observeReconcileWrites"], applicability: "observed", injection: "injected", reason: "settlement and reconciliation rows plus the ciphertext are observed; the injected plaintext is verified only by a separate in-drive decryption round-trip, never as a harness artifact", drive: driveLedger },
    replay: { id: "replay", observers: ["observeDuplicateOutcome", "observeReconcileReplay"], applicability: "observed", injection: "covered", reason: "shares the ledger boundary stored rows, so there is no separate injection; fixed duplicate and replay outcomes only, covered by the ledger injection", drive: driveReplay },
    cache: { id: "cache", observers: ["observeCacheWrites", "observeCacheReads"], applicability: "absent", injection: "absent", reason: "no response cache exists in the scanned scope (server/ai-service, app/api/kakao, app/api/ai-service, server/ai-consultations); the server/ai-consultations CACHED path (ledger.ts:154, handler.ts:82) returns a stored ciphertext-decrypted reply in a separate mock subsystem and is explicitly out of scope; the claim is response-cache absence within the scanned scope only", drive: driveCache },
    snapshot: { id: "snapshot", observers: ["observeSnapshot", "observeSnapshotSerialization"], applicability: "observed", injection: "hash-form", reason: "the snapshot carries the capacity only as capacityHash, an unsalted reversible encoding of a 1..99 value; hash-form capacity included, not absence; HMAC replacement is a pre-publication precondition", drive: driveSnapshot },
    response: { id: "response", observers: ["observeDecisionResponse", "observeHandlerResponse", "observeStoredPlaintext"], applicability: "observed", injection: "injected", reason: "the sentinel is planted in the knowledge content and the decision response plus decrypted stored plaintext are observed; tampered knowledge fails closed to HANDOFF", drive: driveResponse },
    context: { id: "context", observers: ["observeGuardContext", "observeDecision"], applicability: "observed", injection: "hash-form", reason: "the guard context carries the capacity only as capacityHash, an unsalted reversible encoding of a 1..99 value; hash-form capacity included, not absence; HMAC replacement is a pre-publication precondition", drive: driveContext },
};

export function capacityBoundaryIds(): CapacityBoundaryId[] {
    return [...CAPACITY_BOUNDARY_IDS];
}
