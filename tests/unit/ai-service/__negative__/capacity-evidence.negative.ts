import type { AvailabilityEvidence, PublicCapacity, VerifiedCapacity } from "@/server/ai-service/capacity-evidence";

// @ts-expect-error: number is not assignable to the branded PublicCapacity type
export const badCast = 8 as PublicCapacity;
// @ts-expect-error: object literal is missing the brand symbol of VerifiedCapacity
export const badLiteral: VerifiedCapacity = { capacity: 8, origin: "approved", environment: "PREVIEW", classId: "class-1", programId: "program-1", sourceVersion: 2, sourceDigest: "a".repeat(64), approver: "synthetic-approver", validFrom: "2026-01-01T00:00:00.000Z", validUntil: "2027-12-31T23:59:59.000Z", availability: undefined as unknown as AvailabilityEvidence };
