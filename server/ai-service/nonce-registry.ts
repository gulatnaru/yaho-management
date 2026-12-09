import "server-only";
import type { Environment } from "./contracts";

export type ApprovedProgramList = Readonly<{ expectedBlock: string; expectedMessage: string }>;
const approved: Readonly<Record<Environment, Readonly<Record<string, ApprovedProgramList>>>> = Object.freeze({
    PREVIEW: Object.freeze({ PROGRAM_LIST: Object.freeze({ expectedBlock: "6b17edae842df9476709504e", expectedMessage: "프로그램 전체를 알려 주세요" }) }),
    PRODUCTION: Object.freeze({}),
});

export function approvedProgramList(environment: Environment, menuId: string): ApprovedProgramList | undefined {
    if (!Object.hasOwn(approved, environment)) return undefined;
    const entries = approved[environment];
    return Object.hasOwn(entries, menuId) ? entries[menuId] : undefined;
}
