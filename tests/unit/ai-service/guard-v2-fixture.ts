import { expect } from "vitest";
import { decide, HEADCOUNT_HANDOFF } from "@/server/ai-service/guard-v2";
import fixtures from "./guard-v2-fixtures/fixtures.json";
import expectedJson from "./guard-v2-fixtures/expected.json";

type Expected = { verdict: string; type?: string | null; period?: { start?: string; end?: string; date?: string } };
const expected = expectedJson as Record<string, Expected>;
export const cases = fixtures.cases;
export function checkGuard(id: string) {
    const item = cases.find(c => c.id === id);
    if (!item || !expected[id]) throw new Error(`Missing fixture ${id}`);
    const result = decide(item.input, { refDate: item.refDate, defaultPeriod: { start: "2026-10-12", end: "2026-10-18" }, holidays: { 추석: "2026-09-25" }, programNameCounts: { "합성 탐험숲": 2 }, issuedHandles: new Set(["public-class-19"]) });
    const exp = expected[id];
    expect(result.verdict, id).toBe(exp.verdict);
    if (exp.type !== undefined) expect(result.type, id).toBe(exp.type);
    if (exp.period) {
        expect(result.verdict, id).toBe("ALLOW");
        if (result.verdict === "ALLOW") expect(result.params.period, id).toMatchObject(exp.period);
    }
    if (result.verdict !== "ALLOW") expect(result.phrase, id).toBe(["A01", "A02", "A03", "A04", "A05", "A06", "A07", "A19", "A20", "A21", "A22", "A23"].includes(id) ? HEADCOUNT_HANDOFF : "해당 질문은 담당자에게 문의 부탁드립니다");
}
