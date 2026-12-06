import type { Prisma, PrismaClient } from "@prisma/client";
import { ServiceDenied, type Environment } from "./contracts";
export type Database = Pick<PrismaClient, "$transaction">;
export type Tx = Prisma.TransactionClient;
import { recordTransactionFailure } from "./failure-observer";
export { transactionFailureCounts } from "./failure-observer";
/** One environment lock serializes all service writers; network calls never hold it. */
export async function transaction<T>(db: Database, environment: Environment, fn: (tx: Tx) => Promise<T>, isolationLevel: Prisma.TransactionIsolationLevel = "ReadCommitted"): Promise<T> {
    let callbackEntered = false;
    return db.$transaction(async (tx) => {
        callbackEntered = true;
        await tx.$executeRaw `SET LOCAL statement_timeout = '180ms'`;
        await tx.$executeRaw `SET LOCAL lock_timeout = '50ms'`;
        await tx.$executeRaw `SELECT pg_advisory_xact_lock(hashtextextended(${"ai-service:" + environment}, 21062))`;
        return fn(tx);
    }, { maxWait: 50, timeout: 250, isolationLevel }).catch((error: unknown) => {
        try { recordTransactionFailure(error, { callbackEntered }); } catch { /* observation must never grant access */ }
        throw new ServiceDenied();
    });
}
