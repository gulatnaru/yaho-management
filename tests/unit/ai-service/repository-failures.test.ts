import { describe, expect, it, vi } from "vitest";
import { ServiceDenied } from "@/server/ai-service/contracts";
import { transaction, transactionFailureCounts, type Database, type Tx } from "@/server/ai-service/repository";

describe("transaction failure classification", () => {
    it.each([
        ["policy", new ServiceDenied()],
        ["other", new Error("synthetic failure")],
    ] as const)("counts %s failures while returning the same safe error", async (category, failure) => {
        const before = transactionFailureCounts();
        const tx = { $executeRaw: vi.fn().mockResolvedValue(0) } as unknown as Tx;
        const db = { $transaction: (callback: (tx: Tx) => Promise<unknown>) => callback(tx) } as unknown as Database;
        await expect(transaction(db, "PREVIEW", async () => { throw failure; })).rejects.toBeInstanceOf(ServiceDenied);
        const after = transactionFailureCounts();
        for (const key of Object.keys(before) as Array<keyof typeof before>) {
            expect(after[key]).toBe(before[key] + (key === category ? 1 : 0));
        }
    });
});
