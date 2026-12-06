import "server-only";
import type { Environment } from "./contracts";

// Each environment has an independent, immutable list; no pairs are approved yet.
export type ApprovedProgramList = Readonly<{ expectedBlock: string; expectedMessage: string }>;
const approved: Readonly<Record<Environment, Readonly<Record<string, ApprovedProgramList>>>> = Object.freeze({
    PREVIEW: Object.freeze({}),
    PRODUCTION: Object.freeze({}),
});

export function approvedProgramList(environment: Environment, menuId: string): ApprovedProgramList | undefined {
    if (!Object.hasOwn(approved, environment)) return undefined;
    const entries = approved[environment];
    return Object.hasOwn(entries, menuId) ? entries[menuId] : undefined;
}
