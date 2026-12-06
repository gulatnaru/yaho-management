import { describe, expect, it } from "vitest";
import { claim } from "@/server/ai-service/ledger";
import { hashes, hmacPins } from "@/server/ai-service/crypto";
import { claimAuth } from "./auth-fixture";
import { fakeDb, now } from "./fake-db";

const keys = { encryption: { v1: Buffer.alloc(32, 1) }, hmac: { v1: Buffer.alloc(32, 2) }, activeEncryption: "v1", activeHmac: "v1" };
const request = (callerNow: Date) => ({ environment: "PREVIEW" as const, now: callerNow, authContext: claimAuth(), hmacPins: hmacPins(keys, "PREVIEW"),
    requestHashes: hashes(keys, "request", "PREVIEW", "clock-request"), payloadHashes: hashes(keys, "payload", "PREVIEW", "clock-payload"), subjectHashes: hashes(keys, "subject", "PREVIEW", "clock-subject") });

describe("claim recovery clock", () => {
    it.each([
        [new Date(now.getTime() - 60_000), new Date(now.getTime() + 1), "PROCESSING", 10],
        [new Date(now.getTime() + 60_000), new Date(now.getTime() - 1), "PROCESSING", 10],
    ] as const)("rolls back recovery when a later claim check rejects", async (callerNow, serverNow, status, reservedKrw) => {
        const f = fakeDb();
        f.setServerNow(serverNow);
        f.seed("aiServiceRequest", { id: "stale", environment: "PREVIEW", status: "PROCESSING", attempt: 1, dispatched: false, attemptDeadline: now, month: "2026-10", reservedKrw: 10 });
        f.seed("aiServiceBudgetMonth", { id: "budget", environment: "PREVIEW", month: "2026-10", reservedKrw: 10, version: 1 });
        await expect(claim(f.db, request(callerNow))).rejects.toThrow();
        expect(f.state.aiServiceRequest[0].status).toBe(status);
        expect(f.state.aiServiceBudgetMonth[0].reservedKrw).toBe(reservedKrw);
    });
});
