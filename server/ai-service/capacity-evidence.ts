const capacityBrand = Symbol("capacity-evidence.verified");
const availabilityBrand = Symbol("capacity-evidence.availability");
const publicBrand = Symbol("capacity-evidence.public");

export const CAPACITY_BOUNDARY_IDS = ["dto", "transport", "failure", "log", "ledger", "replay", "cache", "snapshot", "response", "context"] as const;
export type CapacityBoundaryId = (typeof CAPACITY_BOUNDARY_IDS)[number];

export type AvailabilityEvidence = {
    readonly [availabilityBrand]: typeof availabilityBrand;
    readonly environment: "PREVIEW" | "PRODUCTION";
    readonly classId: string;
    readonly programId: string;
    readonly sourceVersion: number;
    readonly sourceDigest: string;
    readonly asOf: string;
    readonly revoked: false;
};

export type VerifiedCapacity = {
    readonly [capacityBrand]: typeof capacityBrand;
    readonly origin: "approved";
    readonly capacity: number;
    readonly environment: "PREVIEW" | "PRODUCTION";
    readonly classId: string;
    readonly programId: string;
    readonly sourceVersion: number;
    readonly sourceDigest: string;
    readonly approver: string;
    readonly issuedAt: string;
    readonly validFrom: string;
    readonly validUntil: string;
    readonly availability: AvailabilityEvidence;
};

export type PublicCapacity = {
    readonly [publicBrand]: typeof publicBrand;
    readonly capacity: number;
};

const verifiedRegistry = new WeakSet<object>();
const publicRegistry = new WeakSet<object>();

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasExactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
    const actual = Object.keys(value);
    return actual.length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

function isNonEmptyString(value: unknown): value is string {
    return typeof value === "string" && value.length > 0;
}

function isSha256Hex(value: unknown): value is string {
    return typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
}

function isFiniteDate(value: unknown): value is string {
    return typeof value === "string" && Number.isFinite(Date.parse(value));
}

function isCapacity(value: unknown): value is number {
    return typeof value === "number" && Number.isSafeInteger(value) && value >= 1 && value <= 99;
}

function isSourceVersion(value: unknown): value is number {
    return typeof value === "number" && Number.isSafeInteger(value) && value >= 1;
}

function isEnvironment(value: unknown): value is "PREVIEW" | "PRODUCTION" {
    return value === "PREVIEW" || value === "PRODUCTION";
}

type ParsedApproval = {
    approver: string;
    issuedAt: string;
    validFrom: string;
    validUntil: string;
    revoked: boolean;
};

type ParsedEvidence = {
    origin: string;
    environment: "PREVIEW" | "PRODUCTION";
    classId: string;
    programId: string;
    capacity: number;
    sourceVersion: number;
    sourceDigest: string;
    approval: ParsedApproval;
};

type ParsedCurrent = {
    environment: "PREVIEW" | "PRODUCTION";
    classId: string;
    programId: string;
    capacity: number;
    sourceVersion: number;
    sourceDigest: string;
    revoked: boolean;
    programEnabled: boolean;
    asOf: string;
};

const EVIDENCE_KEYS = ["origin", "environment", "classId", "programId", "capacity", "sourceVersion", "sourceDigest", "approval"] as const;
const APPROVAL_KEYS = ["approver", "issuedAt", "validFrom", "validUntil", "revoked"] as const;
const CURRENT_KEYS = ["environment", "classId", "programId", "capacity", "sourceVersion", "sourceDigest", "revoked", "programEnabled", "asOf"] as const;

function parseEvidenceInput(value: unknown): ParsedEvidence | null {
    if (!isRecord(value) || !hasExactKeys(value, EVIDENCE_KEYS)) return null;
    if (!isNonEmptyString(value.origin) || !isEnvironment(value.environment) || !isNonEmptyString(value.classId) ||
        !isNonEmptyString(value.programId) || !isCapacity(value.capacity) || !isSourceVersion(value.sourceVersion) ||
        !isSha256Hex(value.sourceDigest)) return null;
    const approval = value.approval;
    if (!isRecord(approval) || !hasExactKeys(approval, APPROVAL_KEYS)) return null;
    if (!isNonEmptyString(approval.approver) || !isFiniteDate(approval.issuedAt) || !isFiniteDate(approval.validFrom) ||
        !isFiniteDate(approval.validUntil) || typeof approval.revoked !== "boolean") return null;
    if (!(Date.parse(approval.validFrom) <= Date.parse(approval.validUntil) && Date.parse(approval.issuedAt) <= Date.parse(approval.validUntil))) return null;
    return {
        origin: value.origin,
        environment: value.environment,
        classId: value.classId,
        programId: value.programId,
        capacity: value.capacity,
        sourceVersion: value.sourceVersion,
        sourceDigest: value.sourceDigest,
        approval: { approver: approval.approver, issuedAt: approval.issuedAt, validFrom: approval.validFrom, validUntil: approval.validUntil, revoked: approval.revoked },
    };
}

function parseCurrentState(value: unknown): ParsedCurrent | null {
    if (!isRecord(value) || !hasExactKeys(value, CURRENT_KEYS)) return null;
    if (!isEnvironment(value.environment) || !isNonEmptyString(value.classId) || !isNonEmptyString(value.programId) ||
        !isCapacity(value.capacity) || !isSourceVersion(value.sourceVersion) || !isSha256Hex(value.sourceDigest) ||
        typeof value.revoked !== "boolean" || typeof value.programEnabled !== "boolean" || !isFiniteDate(value.asOf)) return null;
    return {
        environment: value.environment,
        classId: value.classId,
        programId: value.programId,
        capacity: value.capacity,
        sourceVersion: value.sourceVersion,
        sourceDigest: value.sourceDigest,
        revoked: value.revoked,
        programEnabled: value.programEnabled,
        asOf: value.asOf,
    };
}

function withinValidity(validFrom: string, validUntil: string, asOf: string): boolean {
    return Date.parse(validFrom) <= Date.parse(asOf) && Date.parse(asOf) <= Date.parse(validUntil);
}

export function verifyCapacityEvidence(input: unknown, current: unknown, now: Date): VerifiedCapacity | null {
    const evidence = parseEvidenceInput(input);
    if (!evidence || evidence.origin !== "approved") return null;
    if (evidence.approval.revoked) return null;
    const state = parseCurrentState(current);
    if (!state || state.revoked) return null;
    if (!state.programEnabled) return null;
    if (evidence.environment !== state.environment || evidence.classId !== state.classId || evidence.programId !== state.programId ||
        evidence.capacity !== state.capacity || evidence.sourceVersion !== state.sourceVersion || evidence.sourceDigest !== state.sourceDigest) return null;
    if (!withinValidity(evidence.approval.validFrom, evidence.approval.validUntil, state.asOf)) return null;
    if (Date.parse(state.asOf) > +now) return null;
    if (!(Date.parse(evidence.approval.validFrom) <= +now && +now <= Date.parse(evidence.approval.validUntil))) return null;
    if (Date.parse(state.asOf) < Date.parse(evidence.approval.issuedAt)) return null;
    const availability: AvailabilityEvidence = {
        [availabilityBrand]: availabilityBrand,
        environment: state.environment,
        classId: state.classId,
        programId: state.programId,
        sourceVersion: state.sourceVersion,
        sourceDigest: state.sourceDigest,
        asOf: state.asOf,
        revoked: false,
    };
    const verified: VerifiedCapacity = {
        [capacityBrand]: capacityBrand,
        origin: "approved",
        capacity: evidence.capacity,
        environment: evidence.environment,
        classId: evidence.classId,
        programId: evidence.programId,
        sourceVersion: evidence.sourceVersion,
        sourceDigest: evidence.sourceDigest,
        approver: evidence.approval.approver,
        issuedAt: evidence.approval.issuedAt,
        validFrom: evidence.approval.validFrom,
        validUntil: evidence.approval.validUntil,
        availability,
    };
    verifiedRegistry.add(verified);
    return verified;
}

export function toPublicCapacity(verified: VerifiedCapacity, current: unknown, now: Date): PublicCapacity | null {
    if (typeof verified !== "object" || verified === null || !verifiedRegistry.has(verified)) return null;
    if (verified.origin !== "approved") return null;
    const state = parseCurrentState(current);
    if (!state || state.revoked) return null;
    if (!state.programEnabled) return null;
    if (verified.environment !== state.environment || verified.classId !== state.classId || verified.programId !== state.programId ||
        verified.capacity !== state.capacity || verified.sourceVersion !== state.sourceVersion || verified.sourceDigest !== state.sourceDigest) return null;
    if (!withinValidity(verified.validFrom, verified.validUntil, state.asOf)) return null;
    if (Date.parse(state.asOf) > +now) return null;
    if (!(Date.parse(verified.validFrom) <= +now && +now <= Date.parse(verified.validUntil))) return null;
    if (Date.parse(state.asOf) < Date.parse(verified.issuedAt)) return null;
    const pub: PublicCapacity = { [publicBrand]: publicBrand, capacity: verified.capacity };
    publicRegistry.add(pub);
    return pub;
}

export function isPublicCapacity(value: unknown): value is PublicCapacity {
    return typeof value === "object" && value !== null && publicRegistry.has(value);
}
