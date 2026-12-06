import { createHash, randomBytes } from "node:crypto";
import { ServiceDenied } from "./contracts";

export type NonceBinding = {
    menuId: string;
    expectedBlock: string;
    expectedMessage: string;
    payloadHash: string;
};

export function createNonce(): string {
    return randomBytes(32).toString("hex");
}

export function hashNonce(nonce: string): string {
    if (!/^[a-f0-9]{64}$/.test(nonce)) throw new ServiceDenied();
    return createHash("sha256").update(nonce, "utf8").digest("hex");
}

type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };

export function canonicalStringify(value: JsonValue): string {
    if (Array.isArray(value)) return `[${value.map(canonicalStringify).join(",")}]`;
    if (value !== null && typeof value === "object") {
        return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonicalStringify(value[key])}`).join(",")}}`;
    }
    return JSON.stringify(value);
}

export function programListPayloadHash(block: string): string {
    const payload = canonicalStringify({ block, menuId: "PROGRAM_LIST", params: {} });
    return createHash("sha256").update(payload, "utf8").digest("hex");
}

export function bindingsMatch(a: NonceBinding, b: NonceBinding): boolean {
    return (["menuId", "expectedBlock", "expectedMessage", "payloadHash"] as const)
        .every(field => Buffer.from(a[field], "utf8").equals(Buffer.from(b[field], "utf8")));
}
