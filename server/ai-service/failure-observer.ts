import { Prisma } from "@prisma/client";
import { ServiceDenied } from "./contracts";

export type TransactionFailureStage = "policy" | "pool" | "lock" | "statement" | "transaction" | "other" | "unknown";

// Fixed, non-identifying process counters. No exception contents are retained.
const counts: Record<TransactionFailureStage, number> = {
    policy: 0, pool: 0, lock: 0, statement: 0, transaction: 0, other: 0, unknown: 0,
};

// Classify only fixed codes and callback entry; do not retain exception details.
export function classifyTransactionFailure(error: unknown, callbackEntered: boolean): TransactionFailureStage {
    try {
        if (error instanceof ServiceDenied) return "policy";
        if (error instanceof Prisma.PrismaClientKnownRequestError) {
            if (error.code === "P2010") {
                if (!callbackEntered) return "unknown";
                const meta = error.meta;
                const code = meta && typeof meta.code === "string" ? meta.code : undefined;
                if (code === "55P03") return "lock";
                if (code === "57014") return "statement";
                return "other";
            }
            if (error.code === "P2028") return callbackEntered ? "transaction" : "pool";
            // Not observed in P-1 (which produced P2028); defensive mapping for Prisma’s documented connection timeout.
            if (error.code === "P2024") return callbackEntered ? "unknown" : "pool";
            return "other";
        }
        if (error instanceof Prisma.PrismaClientUnknownRequestError ||
            error instanceof Prisma.PrismaClientRustPanicError ||
            error instanceof Prisma.PrismaClientValidationError ||
            error instanceof Prisma.PrismaClientInitializationError) return "other";
        if (error instanceof Error) {
            // Inspect only membership in the fixed stage-code set: lookalikes cannot be trusted as Prisma errors.
            // Other ordinary errors still use callback entry as a coarse acquisition-stage fallback.
            const code = (error as Error & { code?: unknown }).code;
            if (typeof code === "string" && ["P2024", "P2028", "P2010"].includes(code)) return "unknown";
            return callbackEntered ? "other" : "pool";
        }
        return "unknown";
    } catch { return "unknown"; }
}

export function recordTransactionFailure(error: unknown, observation: { callbackEntered: boolean }): void {
    counts[classifyTransactionFailure(error, observation.callbackEntered)]++;
}
export function transactionFailureCounts(): Record<TransactionFailureStage, number> { return { ...counts }; }
export function resetTransactionFailureCountsForTests(): void {
    for (const stage of Object.keys(counts) as TransactionFailureStage[]) counts[stage] = 0;
}
