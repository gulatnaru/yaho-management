import { describe, expect, it, vi } from "vitest";
import { ServiceDenied } from "@/server/ai-service/contracts";
import { transaction, type Database, type Tx } from "@/server/ai-service/repository";
import { recordTransactionFailure } from "@/server/ai-service/failure-observer";

vi.mock("@/server/ai-service/failure-observer", () => ({ recordTransactionFailure: vi.fn(() => { throw new Error("observation failure"); }) }));

describe("transaction observation failure", () => {
    it("still denies access when the counter cannot record an internal failure", async () => {
        const failure = new Error("database failure");
        const tx = { $executeRaw: vi.fn().mockResolvedValue(0) } as unknown as Tx;
        const db = { $transaction: (callback: (tx: Tx) => Promise<unknown>) => callback(tx) } as unknown as Database;
        await expect(transaction(db, "PREVIEW", async () => { throw failure; })).rejects.toBeInstanceOf(ServiceDenied);
        expect(recordTransactionFailure).toHaveBeenCalledWith(failure, { callbackEntered: true });
    });
});
