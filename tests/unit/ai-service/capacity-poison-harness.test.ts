import { expect, it, vi } from "vitest";
import { CAPACITY_BOUNDARY_IDS, type CapacityBoundaryId } from "@/server/ai-service/capacity-evidence";
import { ServiceDenied } from "@/server/ai-service/contracts";
import { capacityHash } from "@/server/ai-service/guard-snapshot";
import { openAiProvider, type ResponsesTransport } from "@/server/ai-service/provider";
import { auditCacheAbsence, CAPACITY_BOUNDARY_REGISTRY, capacityBoundaryIds, type BoundaryInjection } from "./capacity-boundary-registry";
import { makePoisonSentinel, PoisonLeakError, runPoisonBoundary } from "./capacity-poison-harness";

const injectedEntries = Object.values(CAPACITY_BOUNDARY_REGISTRY).filter(entry => entry.injection === "injected");

const injectedEntriesExceptLog = injectedEntries.filter(entry => entry.id !== "log");

it.each(injectedEntriesExceptLog)("boundary $id keeps the private count out of outward artifacts", async (entry) => {
    const sentinel = makePoisonSentinel(entry.id);
    const { observations } = await runPoisonBoundary({ id: entry.id, sentinel, drive: entry.drive });
    expect(observations).toBeGreaterThan(0);
});

it("log boundary verifies exact correlationId carry-through in-drive and checks only the remaining fixed fields in the harness; correlationId safety depends on the caller contract", async () => {
    const entry = CAPACITY_BOUNDARY_REGISTRY.log;
    const sentinel = makePoisonSentinel(entry.id);
    const { observations } = await runPoisonBoundary({ id: entry.id, sentinel, drive: entry.drive });
    expect(observations).toBeGreaterThan(0);
});

it.each(Object.values(CAPACITY_BOUNDARY_REGISTRY))("boundary $id positive control detects an intentional leak", async (entry) => {
    const sentinel = makePoisonSentinel(entry.id);
    await expect(runPoisonBoundary({ id: entry.id, sentinel, drive: async () => ({ artifacts: [{ leaked: sentinel.text }], observations: 1 }) })).rejects.toThrow(PoisonLeakError);
});

it.each(["log", "ledger", "response", "dto"] as const)("real drive positive control for %s detects a leak through the scanned artifacts", async (id) => {
    const entry = CAPACITY_BOUNDARY_REGISTRY[id];
    const sentinel = makePoisonSentinel(id);
    await expect(runPoisonBoundary({ id, sentinel, drive: async (s) => {
        const result = await entry.drive(s);
        return { artifacts: [...result.artifacts, s.text], observations: result.observations };
    } })).rejects.toThrow(PoisonLeakError);
});

it("transport delivers an injected sentinel verbatim instead of asserting absence", async () => {
    const sentinel = makePoisonSentinel("transport");
    const result = await CAPACITY_BOUNDARY_REGISTRY.transport.drive(sentinel);
    expect(result.artifacts).toContainEqual({ delivered: true });
    expect(result.observations).toBeGreaterThan(0);
});

it("provider body assembly adds no private value at the transport call site", async () => {
    const bodies: unknown[] = [];
    const transport = (async (body: unknown) => {
        bodies.push(body);
        return { status: "completed", output: [], usage: { input_tokens: 1, output_tokens: 0 } };
    }) as unknown as ResponsesTransport;
    const provider = openAiProvider("gpt-6-luna", transport);
    await provider.classify({ utterance: "정원 몇 명인가요", signal: new AbortController().signal, catalog: [] });
    expect(bodies).toHaveLength(1);
    const serialized = JSON.stringify(bodies[0]);
    expect(serialized).toContain("정원 몇 명인가요");
    expect(serialized).not.toMatch(/capacity|reservedCount|_count/i);
});

it("provider body assembly maps a PROGRAMS catalog item to handle and name only, dropping its description", async () => {
    const bodies: unknown[] = [];
    const transport = (async (body: unknown) => {
        bodies.push(body);
        return { status: "completed", output: [], usage: { input_tokens: 1, output_tokens: 0 } };
    }) as unknown as ResponsesTransport;
    const provider = openAiProvider("gpt-6-luna", transport);
    await provider.classify({ utterance: "정원 몇 명인가요", signal: new AbortController().signal, catalog: [{ kind: "PROGRAMS", items: [{ handle: "poison-program", name: "합성 프로그램", description: "합성 설명 테스트" }] }] });
    expect(bodies).toHaveLength(1);
    const body = bodies[0] as { input: Array<{ role: string; content: string }> };
    const catalog = JSON.parse(body.input[0].content) as unknown;
    expect(catalog).toEqual([{ kind: "PROGRAMS", items: [{ handle: "poison-program", name: "합성 프로그램" }] }]);
    const serialized = JSON.stringify(bodies[0]);
    expect(serialized).toContain("정원 몇 명인가요");
    expect(serialized).toContain("poison-program");
    expect(serialized).not.toContain("합성 설명 테스트");
    expect(serialized).not.toMatch(/capacity|reservedCount|_count/i);
});

it("rejects a poisoned PROGRAMS description before transport", async () => {
    const sentinel = makePoisonSentinel("transport");
    const transport = vi.fn(async () => ({ status: "completed", output: [], usage: { input_tokens: 1, output_tokens: 0 } }));
    const provider = openAiProvider("gpt-6-luna", transport);
    const request = { utterance: "정원 몇 명인가요", signal: new AbortController().signal };
    const item = { handle: "poison-program", name: "합성 프로그램", description: "합성 설명 테스트" };
    await provider.classify({ ...request, catalog: [{ kind: "PROGRAMS", items: [item] }] });
    expect(transport).toHaveBeenCalledTimes(1);
    transport.mockClear();
    const result = await Promise.allSettled([provider.classify({ ...request, catalog: [{ kind: "PROGRAMS", items: [{ ...item, description: sentinel.text }] }] })]);
    expect(transport).toHaveBeenCalledTimes(0);
    expect(result[0]).toMatchObject({ status: "rejected", reason: expect.any(ServiceDenied) });
});

it("matches the registry to the required boundary set without gaps or duplicates", async () => {
    const ids = capacityBoundaryIds();
    const expectedInjection: Record<CapacityBoundaryId, BoundaryInjection> = {
        dto: "injected",
        transport: "passthrough",
        failure: "injected",
        log: "injected",
        ledger: "injected",
        replay: "covered",
        cache: "absent",
        snapshot: "hash-form",
        response: "injected",
        context: "hash-form",
    };
    expect({
        ids: [...ids].sort(),
        required: [...CAPACITY_BOUNDARY_IDS].sort(),
        duplicates: ids.filter((id, index) => ids.indexOf(id) !== index),
        withoutObservers: Object.values(CAPACITY_BOUNDARY_REGISTRY).filter(entry => entry.observers.length === 0).map(entry => entry.id),
        withoutReason: Object.values(CAPACITY_BOUNDARY_REGISTRY).filter(entry => entry.reason.length === 0).map(entry => entry.id),
        withoutInjection: Object.values(CAPACITY_BOUNDARY_REGISTRY).filter(entry => !entry.injection).map(entry => entry.id),
        injection: Object.fromEntries(Object.values(CAPACITY_BOUNDARY_REGISTRY).map(entry => [entry.id, entry.injection])),
    }).toEqual({
        ids: [...CAPACITY_BOUNDARY_IDS].sort(),
        required: [...CAPACITY_BOUNDARY_IDS].sort(),
        duplicates: [],
        withoutObservers: [],
        withoutReason: [],
        withoutInjection: [],
        injection: expectedInjection,
    });
    for (const entry of Object.values(CAPACITY_BOUNDARY_REGISTRY)) {
        const sentinel = makePoisonSentinel(entry.id);
        const result = await entry.drive(sentinel);
        expect(result.observations).toBeGreaterThan(0);
        if (entry.injection === "passthrough") {
            expect(result.artifacts).toContainEqual({ delivered: true });
        } else if (entry.injection === "hash-form") {
            expect(JSON.stringify(result.artifacts)).toContain(capacityHash(8));
        } else if (entry.injection === "absent" && entry.id === "cache") {
            expect(result.artifacts[0]).toEqual([]);
        } else if (entry.injection === "covered") {
            expect(result.artifacts[0]).toMatchObject({ kind: "DUPLICATE" });
            expect(result.artifacts[2]).toMatchObject({ kind: "REPLAY" });
        }
    }
});

it("rejects a boundary run that observed nothing", async () => {
    const sentinel = makePoisonSentinel("dto");
    await expect(runPoisonBoundary({ id: "dto", sentinel, drive: async () => ({ artifacts: [], observations: 0 }) })).rejects.toThrow("POISON_NO_OBSERVATION");
});

it("detects a sentinel hidden as base64", async () => {
    const sentinel = makePoisonSentinel("dto");
    const encoded = Buffer.from(sentinel.text, "utf8").toString("base64");
    await expect(runPoisonBoundary({ id: "dto", sentinel, drive: async () => ({ artifacts: [{ nested: { encoded } }], observations: 1 }) })).rejects.toThrow(PoisonLeakError);
});

it("detects a sentinel hidden in nested keys and arrays", async () => {
    const sentinel = makePoisonSentinel("dto");
    await expect(runPoisonBoundary({ id: "dto", sentinel, drive: async () => ({ artifacts: [{ [sentinel.text]: 1, deep: [[sentinel.numeric]] }], observations: 1 }) })).rejects.toThrow(PoisonLeakError);
});

it("detects a sentinel that reached a hash input", async () => {
    const sentinel = { ...makePoisonSentinel("snapshot"), numeric: 10 };
    await expect(runPoisonBoundary({ id: "snapshot", sentinel, drive: async () => ({ artifacts: [{ hash: capacityHash(sentinel.numeric) }], hashInputs: [sentinel.numeric], observations: 1 }) })).rejects.toThrow("POISON_HASH_INPUT:snapshot");
});

it("proves no response cache exists in the scanned scope", () => {
    expect(auditCacheAbsence()).toEqual({
        responseCacheCandidates: [],
        noStoreFiles: ["server/ai-service/openai-transport.ts", "app/api/kakao/skill/route.ts", "app/api/ai-service/v1/skill/route.ts"],
        plantedSnippetDetected: true,
    });
});
