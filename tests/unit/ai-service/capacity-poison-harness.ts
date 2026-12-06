import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { CAPACITY_BOUNDARY_IDS } from "@/server/ai-service/capacity-evidence";

export type PoisonSentinel = { readonly id: string; readonly numeric: number; readonly text: string };

export function makePoisonSentinel(id: string): PoisonSentinel {
    const index = (CAPACITY_BOUNDARY_IDS as readonly string[]).indexOf(id);
    if (index < 0) throw new Error(`UNKNOWN_POISON_BOUNDARY:${id}`);
    const numeric = 987654321 + index;
    return { id, numeric, text: `poison-${id}-${numeric}` };
}

export function sentinelEncodings(sentinel: PoisonSentinel): readonly string[] {
    const text = sentinel.text;
    const numeric = String(sentinel.numeric);
    return [
        text,
        Buffer.from(text, "utf8").toString("base64"),
        Buffer.from(text, "utf8").toString("hex"),
        numeric,
        Buffer.from(numeric, "utf8").toString("base64"),
        Buffer.from(numeric, "utf8").toString("hex"),
    ];
}

export function valueContainsSentinel(value: unknown, sentinel: PoisonSentinel, seen = new Set<unknown>()): boolean {
    const encodings = sentinelEncodings(sentinel);
    if (typeof value === "string") return encodings.some(encoding => value.includes(encoding));
    if (typeof value === "number") return value === sentinel.numeric;
    if (typeof value === "bigint") return value === BigInt(sentinel.numeric);
    if (value !== null && typeof value === "object") {
        if (seen.has(value)) return false;
        seen.add(value);
        if (value instanceof Set) return [...value].some(item => valueContainsSentinel(item, sentinel, seen));
        if (value instanceof Map) return [...value.entries()].some(([key, item]) => valueContainsSentinel(key, sentinel, seen) || valueContainsSentinel(item, sentinel, seen));
        if (Array.isArray(value)) return value.some(item => valueContainsSentinel(item, sentinel, seen));
        return Object.entries(value as Record<string, unknown>).some(([key, item]) => valueContainsSentinel(key, sentinel, seen) || valueContainsSentinel(item, sentinel, seen));
    }
    return false;
}

export class PoisonLeakError extends Error {
    constructor(message: string) {
        super(message);
        this.name = "PoisonLeakError";
    }
}

export type BoundaryDriveResult = {
    artifacts: readonly unknown[];
    hashInputs?: readonly unknown[];
    observations: number;
};

export async function runPoisonBoundary(input: { id: string; sentinel: PoisonSentinel; drive: (sentinel: PoisonSentinel) => Promise<BoundaryDriveResult> }): Promise<{ observations: number }> {
    const result = await input.drive(input.sentinel);
    if (result.observations <= 0) throw new Error("POISON_NO_OBSERVATION");
    for (const artifact of result.artifacts) {
        if (valueContainsSentinel(artifact, input.sentinel)) throw new PoisonLeakError(`POISON_LEAK:${input.id}`);
    }
    for (const hashInput of result.hashInputs ?? []) {
        if (valueContainsSentinel(hashInput, input.sentinel)) throw new PoisonLeakError(`POISON_HASH_INPUT:${input.id}`);
    }
    return { observations: result.observations };
}

export function listSourceFiles(directory: string): string[] {
    const out: string[] = [];
    const walk = (dir: string) => {
        for (const entry of readdirSync(dir)) {
            const path = join(dir, entry);
            const stat = statSync(path);
            if (stat.isDirectory()) walk(path);
            else if (/\.(ts|tsx|js|jsx|json)$/.test(entry)) out.push(path);
        }
    };
    walk(directory);
    return out.sort();
}
