import { expect, it } from "vitest";
import { possibleCounts, type ApprovedObservationRules, type ObservableHistory } from "./possible-counts";

const rules: ApprovedObservationRules = { complete: true, initialMaximum: 4, initialMaximumProven: true, searchMaximum: 8, availability: "BELOW_CAPACITY" };
const history = (events: ObservableHistory["events"]): ObservableHistory => ({ complete: true, events });
const known = (...values: number[]) => ({ kind: "KNOWN", values: new Set(values) });

it("keeps multiple candidates for available capacity", () => {
    expect(possibleCounts(history([{ kind: "capacity", value: 3 }, { kind: "status", value: "AVAILABLE" }]), rules)).toEqual(known(0, 1, 2));
});
it("detects a singleton at capacity one", () => {
    expect(possibleCounts(history([{ kind: "capacity", value: 1 }, { kind: "status", value: "AVAILABLE" }]), rules)).toEqual(known(0));
});
it("reports incomplete when observations conflict", () => {
    expect(possibleCounts(history([{ kind: "capacity", value: 1 }, { kind: "status", value: "AVAILABLE" }, { kind: "status", value: "UNAVAILABLE" }]), rules)).toEqual({ kind: "INCOMPLETE" });
});
it("rejects incomplete histories", () => {
    expect(possibleCounts({ complete: false, events: [] }, rules)).toEqual({ kind: "INCOMPLETE" });
});
it("applies a cancellation transition", () => {
    expect(possibleCounts(history([{ kind: "capacity", value: 4 }, { kind: "status", value: "UNAVAILABLE" }, { kind: "transition", minimum: -1, maximum: -1 }]), rules)).toEqual(known(3));
});
it("does not cap candidates at capacity when overbooking is allowed", () => {
    expect(possibleCounts(history([{ kind: "capacity", value: 2 }, { kind: "status", value: "UNAVAILABLE" }]), rules)).toEqual(known(2, 3, 4));
});
it("respects a creation-only transition", () => {
    expect(possibleCounts(history([{ kind: "capacity", value: 1 }, { kind: "status", value: "AVAILABLE" }, { kind: "transition", minimum: 0, maximum: 2 }]), rules)).toEqual(known(0, 1, 2));
});
it("does not truncate candidates beyond the search boundary", () => {
    expect(possibleCounts(history([{ kind: "transition", minimum: 0, maximum: 5 }]), rules)).toEqual({ kind: "INCOMPLETE" });
});
it("preserves observation order", () => {
    expect(possibleCounts(history([{ kind: "status", value: "AVAILABLE" }, { kind: "capacity", value: 2 }]), rules)).toEqual({ kind: "INCOMPLETE" });
});
it("includes the actual count supplied only as a test oracle", () => {
    const actualCount = 3;
    const result = possibleCounts(history([{ kind: "capacity", value: 2 }, { kind: "status", value: "UNAVAILABLE" }]), rules);
    expect(result.kind === "KNOWN" && result.values.has(actualCount)).toBe(true);
});
