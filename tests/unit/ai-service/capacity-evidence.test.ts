import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it, vi } from "vitest";
import { POST } from "@/app/api/ai-service/v1/skill/route";
import { isPublicCapacity, toPublicCapacity, verifyCapacityEvidence, type VerifiedCapacity } from "@/server/ai-service/capacity-evidence";
import { emitSkillDiag, SkillDiagCode } from "@/server/ai-service/skill-diag";
import { listSourceFiles, makePoisonSentinel, PoisonLeakError, runPoisonBoundary } from "./capacity-poison-harness";

const routeDiagMocks = vi.hoisted(() => ({ create: vi.fn() }));
vi.mock("@/lib/db/prisma", () => ({ prisma: { aiServiceSkillDiag: { create: routeDiagMocks.create } } }));
vi.mock("@/server/ai-service/skill", () => ({ handleKakaoSkill: vi.fn() }));
vi.mock("@/server/ai-service/factory", () => ({ createLiveDependencies: vi.fn() }));

const asOf = "2026-12-03T00:00:00.000Z";
const now = new Date(asOf);
const digest = createHash("sha256").update("capacity-evidence-fixture").digest("hex");
const otherDigest = createHash("sha256").update("capacity-evidence-other").digest("hex");
const approval = { approver: "synthetic-approver", issuedAt: "2026-01-01T00:00:00.000Z", validFrom: "2026-01-01T00:00:00.000Z", validUntil: "2027-12-31T23:59:59.000Z", revoked: false };

function evidenceInput(overrides: Record<string, unknown> = {}) {
    return { origin: "approved", environment: "PREVIEW", classId: "class-1", programId: "program-1", capacity: 8, sourceVersion: 2, sourceDigest: digest, approval: { ...approval }, ...overrides };
}

function currentState(overrides: Record<string, unknown> = {}) {
    return { environment: "PREVIEW", classId: "class-1", programId: "program-1", capacity: 8, sourceVersion: 2, sourceDigest: digest, revoked: false, programEnabled: true, asOf, ...overrides };
}

afterEach(() => { vi.unstubAllEnvs(); vi.clearAllMocks(); });

function setupRouteDiag() {
    vi.stubEnv("VERCEL_ENV", "preview"); vi.stubEnv("AI_SERVICE_SYNTHETIC_ENABLED", "true");
    vi.stubEnv("AI_SERVICE_SKILL_SECRET", "p".repeat(32)); vi.stubEnv("AI_SERVICE_SKILL_TEST_SECRET", "t".repeat(32));
    vi.stubEnv("AI_SERVICE_SYNTHETIC_RUN_ID", "test-run-123"); vi.stubEnv("AI_SERVICE_SYNTHETIC_EXPIRES_AT", "2999-01-01T00:00:00Z");
    vi.stubEnv("AI_SERVICE_BOT_ID", "synthetic-bot");
    routeDiagMocks.create.mockResolvedValue({});
}

const routeDiagRequest = (key = "t".repeat(32), body = "{") => new Request("http://localhost/api/ai-service/v1/skill", { method: "POST", headers: { "x-yaho-skill-key": key }, body });

it("skill route diagnostic row carries a fresh UUID correlationId", async () => {
    setupRouteDiag();
    const first = await POST(routeDiagRequest());
    expect(first.status).toBe(503);
    const second = await POST(routeDiagRequest());
    expect(second.status).toBe(503);
    expect(routeDiagMocks.create).toHaveBeenCalledTimes(2);
    const ids = routeDiagMocks.create.mock.calls.map(call => (call[0] as { data: { correlationId: string } }).data.correlationId);
    for (const id of ids) expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
    expect(ids[0]).not.toBe(ids[1]);
});

it("redaction-off control: an unredacted diagnostic row carrying a sentinel correlationId is caught by the detector", async () => {
    vi.stubEnv("VERCEL_ENV", "preview");
    const sentinel = makePoisonSentinel("log");
    const inserted: unknown[] = [];
    const db = { aiServiceSkillDiag: { create: async ({ data }: { data: unknown }) => { inserted.push(data); return { ...(data as Record<string, unknown>), id: "poison-diag-redaction-off" }; } } };
    await emitSkillDiag({ code: SkillDiagCode.S3_MISMATCH, correlationId: `synthetic-${sentinel.text}` }, { db: db as never });
    expect(inserted).toHaveLength(1);
    await expect(runPoisonBoundary({ id: "log", sentinel, drive: async () => ({ artifacts: inserted, observations: 1 }) })).rejects.toThrow(PoisonLeakError);
});

it("verifies capacity 1", () => {
    expect(verifyCapacityEvidence(evidenceInput({ capacity: 1 }), currentState({ capacity: 1 }), now)).toMatchObject({ capacity: 1, origin: "approved", classId: "class-1" });
});

it("verifies capacity 99", () => {
    expect(verifyCapacityEvidence(evidenceInput({ capacity: 99 }), currentState({ capacity: 99 }), now)).toMatchObject({ capacity: 99, origin: "approved", classId: "class-1" });
});

it("rejects capacity 0", () => {
    expect(verifyCapacityEvidence(evidenceInput({ capacity: 0 }), currentState({ capacity: 0 }), now)).toBeNull();
});

it("rejects capacity 100", () => {
    expect(verifyCapacityEvidence(evidenceInput({ capacity: 100 }), currentState({ capacity: 100 }), now)).toBeNull();
});

it("rejects a non-integer capacity", () => {
    expect(verifyCapacityEvidence(evidenceInput({ capacity: 1.5 }), currentState({ capacity: 1.5 }), now)).toBeNull();
});

it("rejects a string capacity", () => {
    expect(verifyCapacityEvidence(evidenceInput({ capacity: "8" }), currentState({ capacity: "8" }), now)).toBeNull();
});

it("rejects a NaN capacity", () => {
    expect(verifyCapacityEvidence(evidenceInput({ capacity: Number.NaN }), currentState({ capacity: Number.NaN }), now)).toBeNull();
});

it("rejects an infinite capacity", () => {
    expect(verifyCapacityEvidence(evidenceInput({ capacity: Number.POSITIVE_INFINITY }), currentState({ capacity: Number.POSITIVE_INFINITY }), now)).toBeNull();
});

it("rejects a negative-zero capacity", () => {
    expect(verifyCapacityEvidence(evidenceInput({ capacity: -0 }), currentState({ capacity: -0 }), now)).toBeNull();
});

it("rejects a boolean capacity", () => {
    expect(verifyCapacityEvidence(evidenceInput({ capacity: true }), currentState({ capacity: true }), now)).toBeNull();
});

it("rejects a null input", () => {
    expect(verifyCapacityEvidence(null, currentState(), now)).toBeNull();
});

it("rejects an extra field", () => {
    expect(verifyCapacityEvidence(evidenceInput({ extra: "x" }), currentState(), now)).toBeNull();
});

it("rejects an extra field inside approval", () => {
    expect(verifyCapacityEvidence(evidenceInput({ approval: { ...approval, extra: "x" } }), currentState(), now)).toBeNull();
});

it("rejects an extra field inside current", () => {
    expect(verifyCapacityEvidence(evidenceInput(), currentState({ extra: "x" }), now)).toBeNull();
});

it("rejects a wrong class", () => {
    expect(verifyCapacityEvidence(evidenceInput({ classId: "class-2" }), currentState(), now)).toBeNull();
});

it("rejects a wrong program", () => {
    expect(verifyCapacityEvidence(evidenceInput({ programId: "program-2" }), currentState(), now)).toBeNull();
});

it("rejects another environment", () => {
    expect(verifyCapacityEvidence(evidenceInput({ environment: "PRODUCTION" }), currentState(), now)).toBeNull();
});

it("rejects a revoked approval", () => {
    expect(verifyCapacityEvidence(evidenceInput({ approval: { ...approval, revoked: true } }), currentState(), now)).toBeNull();
});

it("rejects a revoked current state", () => {
    expect(verifyCapacityEvidence(evidenceInput(), currentState({ revoked: true }), now)).toBeNull();
});

it("rejects a disabled program publication", () => {
    expect(verifyCapacityEvidence(evidenceInput(), currentState({ programEnabled: false }), now)).toBeNull();
});

it("rejects a version mismatch", () => {
    expect(verifyCapacityEvidence(evidenceInput({ sourceVersion: 3 }), currentState(), now)).toBeNull();
});

it("rejects source version zero", () => {
    expect(verifyCapacityEvidence(evidenceInput({ sourceVersion: 0 }), currentState({ sourceVersion: 0 }), now)).toBeNull();
});

it("rejects a digest mismatch", () => {
    expect(verifyCapacityEvidence(evidenceInput({ sourceDigest: otherDigest }), currentState(), now)).toBeNull();
});

it("rejects an uppercase hex digest", () => {
    expect(verifyCapacityEvidence(evidenceInput({ sourceDigest: digest.toUpperCase() }), currentState({ sourceDigest: digest.toUpperCase() }), now)).toBeNull();
});

it("rejects a changed source generation", () => {
    expect(verifyCapacityEvidence(evidenceInput({ sourceVersion: 3, sourceDigest: otherDigest }), currentState(), now)).toBeNull();
});

it("rejects a missing approval", () => {
    const withoutApproval: Record<string, unknown> = { ...evidenceInput() };
    delete withoutApproval.approval;
    expect(verifyCapacityEvidence(withoutApproval, currentState(), now)).toBeNull();
});

it("rejects a current state without a capacity field", () => {
    const withoutCapacity: Record<string, unknown> = { ...currentState() };
    delete withoutCapacity.capacity;
    expect(verifyCapacityEvidence(evidenceInput(), withoutCapacity, now)).toBeNull();
});

it("rejects an array current state", () => {
    expect(verifyCapacityEvidence(evidenceInput(), [currentState(), currentState()], now)).toBeNull();
});

it("rejects an expired validity window through verify", () => {
    expect(verifyCapacityEvidence(evidenceInput(), currentState(), new Date("2028-01-01T00:00:00.000Z"))).toBeNull();
});

it("rejects a not-yet-effective validity window through verify", () => {
    const earlyApproval = { ...approval, issuedAt: "2025-01-01T00:00:00.000Z", validFrom: "2026-06-01T00:00:00.000Z", validUntil: "2026-12-31T23:59:59.000Z" };
    expect(verifyCapacityEvidence(evidenceInput({ approval: earlyApproval }), currentState({ asOf: "2026-03-01T00:00:00.000Z" }), new Date("2026-03-01T00:00:00.000Z"))).toBeNull();
});

it("rejects an asOf after now", () => {
    expect(verifyCapacityEvidence(evidenceInput(), currentState(), new Date("2026-12-01T00:00:00.000Z"))).toBeNull();
});

it("rejects an asOf before issuedAt", () => {
    const lateIssuedApproval = { ...approval, issuedAt: "2026-06-01T00:00:00.000Z" };
    expect(verifyCapacityEvidence(evidenceInput({ approval: lateIssuedApproval }), currentState({ asOf: "2026-03-01T00:00:00.000Z" }), now)).toBeNull();
});

it("rejects an asOf before issuedAt at the public boundary", () => {
    const lateIssuedApproval = { ...approval, issuedAt: "2026-06-01T00:00:00.000Z" };
    const verified = verifyCapacityEvidence(evidenceInput({ approval: lateIssuedApproval }), currentState(), now);
    if (!verified) throw new Error("Expected verified capacity");
    expect(verified.issuedAt).toBe("2026-06-01T00:00:00.000Z");
    expect(toPublicCapacity(verified, currentState({ asOf: "2026-03-01T00:00:00.000Z" }), now)).toBeNull();
});

it("accepts now equal to validUntil through verify and toPublic", () => {
    const boundaryNow = new Date("2027-12-31T23:59:59.000Z");
    const verified = verifyCapacityEvidence(evidenceInput(), currentState(), boundaryNow);
    if (!verified) throw new Error("Expected verified capacity");
    expect(toPublicCapacity(verified, currentState(), boundaryNow)?.capacity).toBe(8);
});

it("accepts now equal to validFrom through verify and toPublic", () => {
    const boundaryNow = new Date("2026-01-01T00:00:00.000Z");
    const verified = verifyCapacityEvidence(evidenceInput(), currentState({ asOf: "2026-01-01T00:00:00.000Z" }), boundaryNow);
    if (!verified) throw new Error("Expected verified capacity");
    expect(toPublicCapacity(verified, currentState({ asOf: "2026-01-01T00:00:00.000Z" }), boundaryNow)?.capacity).toBe(8);
});

it("accepts asOf equal to validFrom through verify and toPublic", () => {
    const verified = verifyCapacityEvidence(evidenceInput(), currentState({ asOf: "2026-01-01T00:00:00.000Z" }), now);
    if (!verified) throw new Error("Expected verified capacity");
    expect(toPublicCapacity(verified, currentState({ asOf: "2026-01-01T00:00:00.000Z" }), now)?.capacity).toBe(8);
});

it("accepts asOf equal to validUntil through verify and toPublic", () => {
    const boundaryNow = new Date("2027-12-31T23:59:59.000Z");
    const verified = verifyCapacityEvidence(evidenceInput(), currentState({ asOf: "2027-12-31T23:59:59.000Z" }), boundaryNow);
    if (!verified) throw new Error("Expected verified capacity");
    expect(toPublicCapacity(verified, currentState({ asOf: "2027-12-31T23:59:59.000Z" }), boundaryNow)?.capacity).toBe(8);
});

it("accepts asOf equal to issuedAt through verify and toPublic", () => {
    const issuedApproval = { ...approval, issuedAt: "2026-06-01T00:00:00.000Z" };
    const verified = verifyCapacityEvidence(evidenceInput({ approval: issuedApproval }), currentState({ asOf: "2026-06-01T00:00:00.000Z" }), now);
    if (!verified) throw new Error("Expected verified capacity");
    expect(toPublicCapacity(verified, currentState({ asOf: "2026-06-01T00:00:00.000Z" }), now)?.capacity).toBe(8);
});

it("creates a public capacity from verified evidence", () => {
    const verified = verifyCapacityEvidence(evidenceInput(), currentState(), now);
    if (!verified) throw new Error("Expected verified capacity");
    expect(toPublicCapacity(verified, currentState(), now)?.capacity).toBe(8);
});

it("rejects a raw number as public capacity", () => {
    expect(toPublicCapacity(8 as unknown as VerifiedCapacity, currentState(), now)).toBeNull();
});

it("rejects a foreign object as public capacity", () => {
    const foreign = { capacity: 8, origin: "approved", environment: "PREVIEW", classId: "class-1", programId: "program-1", sourceVersion: 2, sourceDigest: digest, approver: "synthetic-approver", validFrom: "2026-01-01T00:00:00.000Z", validUntil: "2027-12-31T23:59:59.000Z", availability: { environment: "PREVIEW", classId: "class-1", programId: "program-1", sourceVersion: 2, sourceDigest: digest, asOf, revoked: false } } as unknown as VerifiedCapacity;
    expect(toPublicCapacity(foreign, currentState(), now)).toBeNull();
});

it("rejects a disabled program publication at the public boundary", () => {
    const verified = verifyCapacityEvidence(evidenceInput(), currentState(), now);
    if (!verified) throw new Error("Expected verified capacity");
    expect(toPublicCapacity(verified, currentState({ programEnabled: false }), now)).toBeNull();
});

it("rejects a current state outside the validity window", () => {
    const verified = verifyCapacityEvidence(evidenceInput(), currentState(), now);
    if (!verified) throw new Error("Expected verified capacity");
    expect(toPublicCapacity(verified, currentState({ asOf: "2028-01-01T00:00:00.000Z" }), now)).toBeNull();
});

it("accepts a public capacity created by toPublicCapacity", () => {
    const verified = verifyCapacityEvidence(evidenceInput(), currentState(), now);
    if (!verified) throw new Error("Expected verified capacity");
    expect(isPublicCapacity(toPublicCapacity(verified, currentState(), now))).toBe(true);
});

it("rejects a raw number through isPublicCapacity", () => {
    expect(isPublicCapacity(8)).toBe(false);
});

it("rejects a foreign object through isPublicCapacity", () => {
    const foreign = { capacity: 8, origin: "approved", environment: "PREVIEW", classId: "class-1", programId: "program-1", sourceVersion: 2, sourceDigest: digest, approver: "synthetic-approver", validFrom: "2026-01-01T00:00:00.000Z", validUntil: "2027-12-31T23:59:59.000Z", availability: { environment: "PREVIEW", classId: "class-1", programId: "program-1", sourceVersion: 2, sourceDigest: digest, asOf, revoked: false } };
    expect(isPublicCapacity(foreign)).toBe(false);
});

it("rejects capacity types outside the evidence module", () => {
    const root = fileURLToPath(new URL("../../..", import.meta.url));
    const patterns = [/as PublicCapacity/, /as VerifiedCapacity/, /as AvailabilityEvidence/, /as unknown as PublicCapacity/, /as unknown as VerifiedCapacity/, /as unknown as AvailabilityEvidence/, /\bVerifiedCapacity\b/, /\bPublicCapacity\b/, /\bAvailabilityEvidence\b/, /capacity-evidence/];
    const hits: string[] = [];
    for (const file of [...listSourceFiles(join(root, "server")), ...listSourceFiles(join(root, "app")), ...listSourceFiles(join(root, "lib"))]) {
        if (file.endsWith("server/ai-service/capacity-evidence.ts")) continue;
        const text = readFileSync(file, "utf8");
        for (const pattern of patterns) if (pattern.test(text)) hits.push(`${relative(root, file)}:${pattern}`);
    }
    expect(hits).toEqual([]);
});
