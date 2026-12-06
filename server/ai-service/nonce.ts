import "server-only";
import { ServiceDenied, type Environment } from "./contracts";
import { transaction, type Database, type Tx } from "./repository";
import { bindingsMatch, createNonce, hashNonce, programListPayloadHash, type NonceBinding } from "./nonce-binding";
import { approvedProgramList } from "./nonce-registry";
import { issuanceClock } from "./nonce-clock";
import { judgmentClock } from "./judgment-clock";

// Initial values, subject to operational verification.
export const NONCE_TTL_MS = 30 * 60_000;
export const NONCE_RECOVERY_MS = 30_000;
export const NONCE_MENUS = ["PROGRAM_LIST", "PERIOD_SCHEDULE", "AVAILABILITY", "PRICE", "PAYMENT", "PREPARATION", "CANCELLATION_REFUND"] as const;

// SPEC §4 fixes the semantic inputs, but not their canonical wire names or
// representations. Null entries remain disabled until that contract is fixed.
export const NONCE_MENU_PARAMS = {
    PROGRAM_LIST: [],
    PERIOD_SCHEDULE: null, // validated period
    AVAILABILITY: null, // server-issued schedule handle
    PRICE: null, // approved price target; optional program/schedule handle
    PAYMENT: null, // approved document ID
    PREPARATION: null, // approved topic; optional program handle
    CANCELLATION_REFUND: null, // approved policy document ID
} as const;

export type NonceSubmission = { nonce: string; binding: NonceBinding };

function checkBinding(binding: NonceBinding) {
    if (!binding || Object.keys(binding).sort().join(",") !== "expectedBlock,expectedMessage,menuId,payloadHash" ||
        !NONCE_MENUS.includes(binding.menuId as typeof NONCE_MENUS[number]) ||
        binding.menuId !== "PROGRAM_LIST" || !binding.expectedBlock || !binding.expectedMessage ||
        binding.payloadHash !== programListPayloadHash(binding.expectedBlock)) throw new ServiceDenied();
}

async function storeIssuedNonce(db: Database, environment: Environment, binding: NonceBinding, now: Date) {
    checkBinding(binding);
    const approved = approvedProgramList(environment, binding.menuId);
    if (!approved || Object.keys(approved).sort().join(",") !== "expectedBlock,expectedMessage" ||
        binding.expectedBlock !== approved.expectedBlock || binding.expectedMessage !== approved.expectedMessage ||
        (environment !== "PREVIEW" && environment !== "PRODUCTION") ||
        !(now instanceof Date) || !Number.isFinite(now.getTime())) throw new ServiceDenied();
    const nonce = createNonce();
    await transaction(db, environment, tx => tx.aiServiceNonce.create({ data: {
        environment, nonceHash: hashNonce(nonce), state: "ISSUED",
        menuId: binding.menuId, expectedBlock: binding.expectedBlock, expectedMessage: binding.expectedMessage, payloadHash: binding.payloadHash,
        issuedAt: now, expiresAt: new Date(now.getTime() + NONCE_TTL_MS),
    } }));
    return nonce;
}

export async function issueNonce(db: Database, environment: Environment, menuId: string) {
    if (arguments.length !== 3 || menuId !== "PROGRAM_LIST") throw new ServiceDenied();
    const approved = approvedProgramList(environment, menuId);
    if (!approved || Object.keys(approved).sort().join(",") !== "expectedBlock,expectedMessage" ||
        typeof approved.expectedBlock !== "string" || typeof approved.expectedMessage !== "string") throw new ServiceDenied();
    const binding = { menuId, expectedBlock: approved.expectedBlock, expectedMessage: approved.expectedMessage,
        payloadHash: programListPayloadHash(approved.expectedBlock) };
    return storeIssuedNonce(db, environment, binding, issuanceClock());
}

export async function readNonce(db: Database, environment: Environment, nonce: string) {
    return transaction(db, environment, tx => tx.aiServiceNonce.findUnique({
        where: { environment_nonceHash: { environment, nonceHash: hashNonce(nonce) } },
    }));
}

// Called only inside transaction(), after its environment advisory lock.
async function lockNonceAndReadClock(tx: Tx, environment: Environment, nonce: string): Promise<Date | null> {
    const rows = await tx.$queryRaw<Array<{ id: string }>>`SELECT id FROM "AiServiceNonce" WHERE environment::text = ${environment} AND "nonceHash" = ${hashNonce(nonce)} FOR UPDATE`;
    if (rows.length === 0) return null;
    if (rows.length !== 1) throw new ServiceDenied();
    const now = await judgmentClock(tx);
    if (!(now instanceof Date) || !Number.isFinite(now.getTime())) throw new ServiceDenied();
    return now;
}

export async function verifyNonce(db: Database, environment: Environment, submission: NonceSubmission, _now: Date) {
    void _now;
    checkBinding(submission.binding);
    return transaction(db, environment, async tx => {
        const now = await lockNonceAndReadClock(tx, environment, submission.nonce);
        if (!now) return false;
        const row = await tx.aiServiceNonce.findUnique({ where: { environment_nonceHash: { environment, nonceHash: hashNonce(submission.nonce) } } });
        return !!row && row.state === "ISSUED" && row.expiresAt > now && bindingsMatch(row, submission.binding);
    });
}

export async function consumeIssuedNonce(tx: Tx, environment: Environment, submission: NonceSubmission, _now: Date) {
    void _now;
    checkBinding(submission.binding);
    const now = await lockNonceAndReadClock(tx, environment, submission.nonce);
    if (!now) throw new ServiceDenied();
    const result = await tx.aiServiceNonce.updateMany({ where: {
        environment, nonceHash: hashNonce(submission.nonce), state: "ISSUED", expiresAt: { gt: now }, ...submission.binding,
    }, data: { state: "CONSUMED", consumedAt: now, version: { increment: 1 } } });
    if (result.count !== 1) throw new ServiceDenied();
}

// Recovery is disabled in this scope; future reintroduction requires a new design.
export async function consumeRecoverableNonce(_tx: Tx, _environment: Environment, _submission: NonceSubmission, _now: Date): Promise<never> {
    void _tx; void _environment; void _submission; void _now;
    throw new ServiceDenied();
}

export async function enterNonceRecovery(_db: Database, _environment: Environment, _submission: NonceSubmission, _now: Date): Promise<boolean> {
    void _db; void _environment; void _submission; void _now;
    return false;
}

export async function terminalNonceRecovery(_db: Database, _environment: Environment, _submission: NonceSubmission): Promise<boolean> {
    void _db; void _environment; void _submission;
    return false;
}

export async function expireNonces(db: Database, environment: Environment, _now: Date) {
    void _now;
    return transaction(db, environment, async tx => {
        const now = await judgmentClock(tx);
        if (!(now instanceof Date) || !Number.isFinite(now.getTime())) throw new ServiceDenied();
        const expired = await tx.aiServiceNonce.updateMany({ where: { environment, state: "ISSUED", expiresAt: { lte: now } }, data: { state: "EXPIRED", version: { increment: 1 } } });
        const recoveryNow = await judgmentClock(tx);
        if (!(recoveryNow instanceof Date) || !Number.isFinite(recoveryNow.getTime())) throw new ServiceDenied();
        const recovery = await tx.aiServiceNonce.updateMany({ where: { environment, state: "RECOVERABLE", recoverExpiresAt: { lte: recoveryNow } }, data: { state: "EXPIRED", version: { increment: 1 } } });
        return expired.count + recovery.count;
    });
}
