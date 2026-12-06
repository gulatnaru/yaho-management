import { expect, it } from "vitest";
import { claim, markDispatched, recoverInTransaction, settle } from "@/server/ai-service/ledger";
import { ServiceDenied } from "@/server/ai-service/contracts";
import { transaction } from "@/server/ai-service/repository";
import { claimAuth } from "./auth-fixture";
import { fakeDb, now, seedConfig } from "./fake-db";

const hash = (value: string) => `v1:${value.repeat(64)}`;
const input = (id: string, date: Date) => ({
    authContext: claimAuth(),
    environment: "PREVIEW" as const,
    hmacPins: [{ version: "v1", fingerprint: "1".repeat(64) }],
    now: date,
    requestHashes: [hash(id)],
    payloadHashes: [hash("b")],
    subjectHashes: [hash("c")],
});

it("rejects late settlement without side effects after committed undispatched recovery", async () => {
    const fake = fakeDb();
    seedConfig(fake);
    const original = await claim(fake.db, input("a", now));
    if (original.kind !== "CLAIMED") throw new Error("Expected a claimed request");
    const later = new Date(+now + 4000);
    fake.setServerNow(later);
    const next = await claim(fake.db, input("d", later));
    if (next.kind !== "CLAIMED") throw new Error("Expected recovery and admission to commit");
    expect(fake.state.aiServiceRequest[0].status).toBe("FAILED");
    expect(fake.state.aiServiceBudgetMonth[0]).toMatchObject({ reservedKrw: 2, unknownCount: 0 });
    const before = structuredClone({
        requests: fake.state.aiServiceRequest,
        budgets: fake.state.aiServiceBudgetMonth,
        metrics: fake.state.aiServiceDailyMetric,
    });
    const result = await settle(fake.db, "PREVIEW", original.row.id, original.row.attempt, {
        kind: "KNOWN", inputTokens: 100, outputTokens: 20, category: "GUIDANCE", modelCalled: true,
        rawCiphertext: "synthetic-ciphertext", encryptionVersion: "synthetic",
    }, later);
    expect({ result, state: {
        requests: fake.state.aiServiceRequest,
        budgets: fake.state.aiServiceBudgetMonth,
        metrics: fake.state.aiServiceDailyMetric,
    } }).toEqual({ result: false, state: before });
});

it("rejects late settlement without side effects after committed dispatched recovery", async () => {
    const fake = fakeDb();
    seedConfig(fake);
    const original = await claim(fake.db, input("a", now));
    if (original.kind !== "CLAIMED") throw new Error("Expected a claimed request");
    await markDispatched(fake.db, "PREVIEW", original.row.id, original.row.attempt, now);
    const later = new Date(+now + 4000);
    fake.setServerNow(later);
    await transaction(fake.db, "PREVIEW", tx => recoverInTransaction(tx, "PREVIEW", later));
    expect(fake.state.aiServiceRequest[0].status).toBe("UNKNOWN");
    expect(fake.state.aiServiceBudgetMonth[0]).toMatchObject({ reservedKrw: 2, unknownCount: 1 });
    const before = structuredClone({
        requests: fake.state.aiServiceRequest,
        budgets: fake.state.aiServiceBudgetMonth,
        metrics: fake.state.aiServiceDailyMetric,
    });
    const result = await settle(fake.db, "PREVIEW", original.row.id, original.row.attempt, {
        kind: "KNOWN", inputTokens: 100, outputTokens: 20, category: "GUIDANCE", modelCalled: true,
        rawCiphertext: "synthetic-ciphertext", encryptionVersion: "synthetic",
    }, later);
    expect({ result, state: {
        requests: fake.state.aiServiceRequest,
        budgets: fake.state.aiServiceBudgetMonth,
        metrics: fake.state.aiServiceDailyMetric,
    } }).toEqual({ result: false, state: before });
});

it("rejects a new claim while an unknown hold stands after committed dispatched recovery", async () => {
    const fake = fakeDb();
    seedConfig(fake);
    const original = await claim(fake.db, input("a", now));
    if (original.kind !== "CLAIMED") throw new Error("Expected a claimed request");
    await markDispatched(fake.db, "PREVIEW", original.row.id, original.row.attempt, now);
    const later = new Date(+now + 4000);
    fake.setServerNow(later);
    await transaction(fake.db, "PREVIEW", tx => recoverInTransaction(tx, "PREVIEW", later));
    expect(fake.state.aiServiceRequest[0].status).toBe("UNKNOWN");
    expect(fake.state.aiServiceBudgetMonth[0]).toMatchObject({ reservedKrw: 2, unknownCount: 1 });
    await expect(claim(fake.db, input("d", later))).rejects.toThrow(ServiceDenied);
    expect(fake.state.aiServiceRequest[0].status).toBe("UNKNOWN");
    expect(fake.state.aiServiceBudgetMonth[0]).toMatchObject({ reservedKrw: 2, unknownCount: 1 });
});
