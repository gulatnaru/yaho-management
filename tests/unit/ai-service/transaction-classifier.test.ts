import { Prisma } from "@prisma/client";
import { describe, expect, it } from "vitest";
import { ServiceDenied } from "@/server/ai-service/contracts";
import { classifyTransactionFailure, recordTransactionFailure, resetTransactionFailureCountsForTests, transactionFailureCounts } from "@/server/ai-service/failure-observer";

const known = (code: string, meta?: Record<string, unknown>) => new Prisma.PrismaClientKnownRequestError("synthetic", { code, clientVersion: "synthetic", meta });
const lookalike = Object.assign(new Error("synthetic"), { code: "P2028" });
// P-1 observed P2028 before entry; P2024 before entry remains a defensive, unobserved mapping.
const cases = [
    ["P2024", known("P2024"), "pool", "unknown"],
    ["P2028", known("P2028"), "pool", "transaction"],
    ["P2010 lock", known("P2010", { code: "55P03" }), "unknown", "lock"],
    ["P2010 statement", known("P2010", { code: "57014" }), "unknown", "statement"],
    ["P2010 other", known("P2010", { code: "other" }), "unknown", "other"],
    ["P2010 non-string", known("P2010", { code: 42 }), "unknown", "other"],
    ["P2034", known("P2034"), "other", "other"],
    ["policy", new ServiceDenied(), "policy", "policy"],
    ["Error", new Error("synthetic"), "pool", "other"],
    ["lookalike P2028", lookalike, "unknown", "unknown"],
    ["lookalike P2024", Object.assign(new Error(), { code: "P2024" }), "unknown", "unknown"],
    ["lookalike P2010", Object.assign(new Error(), { code: "P2010" }), "unknown", "unknown"],
    ["other code", Object.assign(new Error(), { code: "P2002" }), "pool", "other"],
    ["string", "x", "unknown", "unknown"],
    ["undefined", undefined, "unknown", "unknown"],
    ["null", null, "unknown", "unknown"],
] as const;

describe("transaction failure classification", () => {
    it.each(cases)("classifies %s before and after callback entry", (_label, error, before, after) => {
        expect(classifyTransactionFailure(error, false)).toBe(before);
        expect(classifyTransactionFailure(error, true)).toBe(after);
    });
    it("returns unknown when inspection throws", () => {
        const error = new Proxy(new Error(), { getPrototypeOf() { throw new Error("synthetic"); } });
        expect(classifyTransactionFailure(error, true)).toBe("unknown");
    });
    it("records exactly one bucket and resets every bucket", () => {
        const before = transactionFailureCounts();
        recordTransactionFailure(new ServiceDenied(), { callbackEntered: true });
        const after = transactionFailureCounts();
        for (const key of Object.keys(before) as Array<keyof typeof before>) expect(after[key]).toBe(before[key] + (key === "policy" ? 1 : 0));
        resetTransactionFailureCountsForTests();
        expect(transactionFailureCounts()).toEqual({ policy: 0, pool: 0, lock: 0, statement: 0, transaction: 0, other: 0, unknown: 0 });
    });
});
