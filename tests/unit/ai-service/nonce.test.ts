import { afterEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import type { Tx } from "@/server/ai-service/repository";
import { consumeIssuedNonce, consumeRecoverableNonce, enterNonceRecovery, expireNonces, issueNonce, NONCE_TTL_MS, terminalNonceRecovery, verifyNonce } from "@/server/ai-service/nonce";
import { programListPayloadHash } from "@/server/ai-service/nonce-binding";
import * as nonceBinding from "@/server/ai-service/nonce-binding";
import * as registry from "@/server/ai-service/nonce-registry";
import * as clock from "@/server/ai-service/nonce-clock";

const now = new Date("2026-11-30T00:00:00Z");
const binding = { menuId: "PROGRAM_LIST", expectedBlock: "block", expectedMessage: "프로그램 안내", payloadHash: programListPayloadHash("block") };
const submission = { nonce: "a".repeat(64), binding };

function fakeDb(count = 1) {
    const updateMany = vi.fn().mockResolvedValue({ count });
    const queryRaw = vi.fn().mockResolvedValueOnce([{ id: "synthetic" }]).mockResolvedValueOnce([{ now }]);
    const create = vi.fn().mockResolvedValue({});
    const findUnique = vi.fn();
    const tx = { aiServiceNonce: { updateMany, create, findUnique }, $executeRaw: vi.fn(), $queryRaw: queryRaw };
    const db = { $transaction: async (fn: (client: typeof tx) => Promise<unknown>) => fn(tx) };
    return { updateMany, queryRaw, create, findUnique, tx: tx as unknown as Tx, db: db as never };
}

afterEach(() => vi.restoreAllMocks());
describe("server-owned issuance", () => {
    const pair = { expectedBlock: "synthetic-block", expectedMessage: "synthetic-message" };
    it("denies issuance with the empty production registry", async () => {
        const { db, create } = fakeDb();
        await expect(issueNonce(db, "PRODUCTION", "PROGRAM_LIST")).rejects.toThrow();
        expect(create).not.toHaveBeenCalled();
    });
    it("inserts precisely one binding constructed from a synthetic approved pair and server clock", async () => {
        const lookup = vi.spyOn(registry, "approvedProgramList").mockReturnValue(pair);
        vi.spyOn(clock, "issuanceClock").mockReturnValue(now);
        const { db, create } = fakeDb();
        const token = await issueNonce(db, "PREVIEW", "PROGRAM_LIST");
        expect(token).toMatch(/^[a-f0-9]{64}$/);
        expect(create).toHaveBeenCalledTimes(1);
        expect(lookup.mock.calls).toEqual([["PREVIEW", "PROGRAM_LIST"], ["PREVIEW", "PROGRAM_LIST"]]);
        expect(create).toHaveBeenCalledWith({ data: expect.objectContaining({ environment: "PREVIEW", menuId: "PROGRAM_LIST", ...pair,
            payloadHash: programListPayloadHash(pair.expectedBlock), issuedAt: now, expiresAt: new Date(now.getTime() + NONCE_TTL_MS) }) });
    });
    it("denies a pair approved only in another environment", async () => {
        vi.spyOn(registry, "approvedProgramList").mockImplementation(environment => environment === "PREVIEW" ? pair : undefined);
        const { db, create } = fakeDb();
        await expect(issueNonce(db, "PRODUCTION", "PROGRAM_LIST")).rejects.toThrow();
        expect(create).not.toHaveBeenCalled();
    });
    it.each([
        ["block", { ...pair, expectedBlock: "changed" }],
        ["message", { ...pair, expectedMessage: "changed" }],
        ["extra params", { ...pair, params: {} }],
        ["personal sentinel", { ...pair, expectedMessage: "PRIVATE_SENTINEL" }],
        ["request-derived value", { ...pair, expectedBlock: "request-input" }],
        ["unapproved", undefined],
    ])("denies %s if registry differs at the storage boundary", async (_name, altered) => {
        vi.spyOn(registry, "approvedProgramList").mockReturnValueOnce(pair).mockReturnValue(altered);
        const logs = [vi.spyOn(console, "log"), vi.spyOn(console, "error"), vi.spyOn(console, "warn")];
        const { db, create } = fakeDb();
        await expect(issueNonce(db, "PREVIEW", "PROGRAM_LIST")).rejects.toThrow();
        expect(create).not.toHaveBeenCalled();
        for (const log of logs) expect(log).not.toHaveBeenCalled();
    });
    it.each([
        ["arbitrary hash", "0".repeat(64)],
        ["hash with an extra environment field", createHash("sha256").update('{"block":"synthetic-block","environment":"PRODUCTION","menuId":"PROGRAM_LIST","params":{}}').digest("hex")],
        ["hash with extra parameters", createHash("sha256").update('{"block":"synthetic-block","menuId":"PROGRAM_LIST","params":{"extra":true}}').digest("hex")],
    ])("independently rejects %s before insertion or logging", async (_label, tamperedHash) => {
        vi.spyOn(registry, "approvedProgramList").mockReturnValue(pair);
        vi.spyOn(clock, "issuanceClock").mockReturnValue(now);
        const expectedHash = programListPayloadHash(pair.expectedBlock);
        vi.spyOn(nonceBinding, "programListPayloadHash").mockReturnValueOnce(tamperedHash).mockReturnValue(expectedHash);
        const logs = [vi.spyOn(console, "log"), vi.spyOn(console, "warn"), vi.spyOn(console, "error")];
        const { db, create } = fakeDb();
        await expect(issueNonce(db, "PREVIEW", "PROGRAM_LIST")).rejects.toThrow();
        expect(create).not.toHaveBeenCalled();
        for (const log of logs) expect(log).not.toHaveBeenCalled();
    });
    it("independently rejects a caller-supplied extra hash argument without insertion or logging", async () => {
        vi.spyOn(registry, "approvedProgramList").mockReturnValue(pair);
        const logs = [vi.spyOn(console, "log"), vi.spyOn(console, "warn"), vi.spyOn(console, "error")];
        const { db, create } = fakeDb();
        const unsafeIssue = issueNonce as unknown as (...args: unknown[]) => Promise<string>;
        await expect(unsafeIssue(db, "PREVIEW", "PROGRAM_LIST", { payloadHash: "f".repeat(64) })).rejects.toThrow();
        expect(create).not.toHaveBeenCalled();
        for (const log of logs) expect(log).not.toHaveBeenCalled();
    });
    it("rejects runtime extra request arguments, invalid environment and invalid server time", async () => {
        vi.spyOn(registry, "approvedProgramList").mockReturnValue(pair);
        const serverClock = vi.spyOn(clock, "issuanceClock").mockReturnValue(now);
        const { db, create } = fakeDb();
        const unsafeIssue = issueNonce as unknown as (...args: unknown[]) => Promise<string>;
        await expect(unsafeIssue(db, "PREVIEW", "PROGRAM_LIST", { ...pair, payloadHash: "spoof" })).rejects.toThrow();
        await expect(unsafeIssue(db, "INVALID", "PROGRAM_LIST")).rejects.toThrow();
        serverClock.mockReturnValue(new Date(NaN));
        await expect(issueNonce(db, "PREVIEW", "PROGRAM_LIST")).rejects.toThrow();
        expect(create).not.toHaveBeenCalled();
    });
});
describe("nonce transitions", () => {
    it.each(["PERIOD_SCHEDULE", "AVAILABILITY", "PRICE", "PAYMENT", "PREPARATION", "CANCELLATION_REFUND"])("rejects disabled menu %s before issuance or consumption", async menuId => {
        const { db, tx, updateMany } = fakeDb();
        const disabled = { ...binding, menuId };
        await expect(issueNonce(db, "PREVIEW", menuId)).rejects.toThrow();
        await expect(consumeIssuedNonce(tx, "PREVIEW", { ...submission, binding: disabled }, now)).rejects.toThrow();
        expect(updateMany).not.toHaveBeenCalled();
    });
    it("rejects extra binding keys without writing", async () => {
        const { db, tx, updateMany } = fakeDb();
        const extra = { ...binding, params: {} };
        await expect(issueNonce(db, "PREVIEW", extra as unknown as string)).rejects.toThrow();
        await expect(consumeIssuedNonce(tx, "PREVIEW", { ...submission, binding: extra }, now)).rejects.toThrow();
        expect(updateMany).not.toHaveBeenCalled();
    });
    it("returns false for a missing row without reading the clock; consumption still denies", async () => {
        const { db, tx, queryRaw, findUnique, updateMany } = fakeDb();
        queryRaw.mockReset().mockResolvedValue([]);
        expect(await verifyNonce(db, "PREVIEW", submission, now)).toBe(false);
        expect(queryRaw).toHaveBeenCalledTimes(1);
        expect(findUnique).not.toHaveBeenCalled();
        await expect(consumeIssuedNonce(tx, "PREVIEW", submission, now)).rejects.toThrow();
        expect(updateMany).not.toHaveBeenCalled();
    });
    it("verifies existing rows using the locked server clock", async () => {
        const { db, findUnique } = fakeDb();
        findUnique.mockResolvedValue({ ...binding, state: "ISSUED", expiresAt: new Date(now.getTime() + 1) });
        expect(await verifyNonce(db, "PREVIEW", submission, new Date(0))).toBe(true);
    });
    it("consumes only an unexpired ISSUED matching binding and denies zero rows", async () => {
        const { tx, updateMany } = fakeDb(0);
        await expect(consumeIssuedNonce(tx, "PREVIEW", submission, now)).rejects.toThrow();
        expect(updateMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ state: "ISSUED", expiresAt: { gt: now }, ...binding }) }));
    });
    it("uses the clock read after row locking, ignoring an older caller time", async () => {
        const { tx, queryRaw, updateMany } = fakeDb();
        await consumeIssuedNonce(tx, "PREVIEW", submission, new Date(0));
        expect(queryRaw).toHaveBeenCalledTimes(2);
        expect(updateMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ expiresAt: { gt: now } }) }));
    });
    it.each([new Date(NaN), null, "failure"])("fails closed when clock is invalid or unavailable", async clock => {
        const { tx, queryRaw, updateMany } = fakeDb();
        queryRaw.mockReset().mockResolvedValueOnce([{ id: "synthetic" }]);
        if (clock === "failure") queryRaw.mockRejectedValueOnce(new Error("clock unavailable"));
        else queryRaw.mockResolvedValueOnce([{ now: clock }]);
        await expect(consumeIssuedNonce(tx, "PREVIEW", submission, now)).rejects.toThrow();
        expect(updateMany).not.toHaveBeenCalled();
    });
    it("rejects recovery entry for CONSUMED", async () => {
        const { db, updateMany } = fakeDb();
        expect(await enterNonceRecovery(db, "PREVIEW", submission, now)).toBe(false);
        expect(updateMany).not.toHaveBeenCalled();
        expect(NONCE_TTL_MS).toBe(1_800_000);
    });
    it("rejects recovery consumption", async () => {
        const { tx, updateMany } = fakeDb(0);
        await expect(consumeRecoverableNonce(tx, "PREVIEW", submission, now)).rejects.toThrow();
        expect(updateMany).not.toHaveBeenCalled();
    });
    it.each([null, new Date(NaN), "failure"])("fails closed when an expiry clock is invalid or unavailable", async clock => {
        const { db, queryRaw, updateMany } = fakeDb(0);
        queryRaw.mockReset();
        if (clock === "failure") queryRaw.mockRejectedValue(new Error("clock unavailable"));
        else queryRaw.mockResolvedValue([{ now: clock }]);
        await expect(expireNonces(db, "PREVIEW", new Date(8640000000000000))).rejects.toThrow();
        expect(updateMany).not.toHaveBeenCalled();
    });
    it("ignores caller time and obtains a fresh clock for each expiry transition", async () => {
        const { db, queryRaw, updateMany } = fakeDb(0);
        const later = new Date(now.getTime() + 1);
        queryRaw.mockReset().mockResolvedValueOnce([{ now }]).mockResolvedValueOnce([{ now: later }]);
        await expireNonces(db, "PREVIEW", new Date(8640000000000000));
        expect(updateMany.mock.calls[0][0].where.expiresAt.lte).toEqual(now);
        expect(updateMany.mock.calls[1][0].where.recoverExpiresAt.lte).toEqual(later);
    });
    it("terminal recovery returns false without calling the database", async () => {
        const db = { $transaction: vi.fn() };
        expect(await terminalNonceRecovery(db as never, "PREVIEW", submission)).toBe(false);
        expect(db.$transaction).not.toHaveBeenCalled();
    });
    it("expires only eligible states and terminates recovery only if still recoverable", async () => {
        const { db, updateMany, queryRaw } = fakeDb(0);
        queryRaw.mockReset().mockResolvedValue([{ now }]);
        expect(await expireNonces(db, "PREVIEW", now)).toBe(0);
        expect(updateMany.mock.calls[0][0].where).toMatchObject({ state: "ISSUED", expiresAt: { lte: now } });
        expect(updateMany.mock.calls[1][0].where).toMatchObject({ state: "RECOVERABLE", recoverExpiresAt: { lte: now } });
        expect(await terminalNonceRecovery(db, "PREVIEW", submission)).toBe(false);
    });
});
