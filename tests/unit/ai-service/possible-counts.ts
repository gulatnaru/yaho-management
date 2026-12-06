export type PossibleCounts =
    | { kind: "KNOWN"; values: ReadonlySet<number> }
    | { kind: "INCOMPLETE" };

export type Observation =
    | { kind: "capacity"; value: number }
    | { kind: "status"; value: "AVAILABLE" | "UNAVAILABLE" }
    | { kind: "transition"; minimum: number; maximum: number };

export type ObservableHistory = { complete: boolean; events: readonly Observation[] };
export type ApprovedObservationRules = {
    complete: boolean;
    initialMaximum: number;
    initialMaximumProven: boolean;
    searchMaximum: number;
    availability: "BELOW_CAPACITY";
};

export function possibleCounts(history: ObservableHistory, rules: ApprovedObservationRules): PossibleCounts {
    if (!history.complete || !rules.complete || !rules.initialMaximumProven ||
        !Number.isSafeInteger(rules.initialMaximum) || rules.initialMaximum < 0 ||
        !Number.isSafeInteger(rules.searchMaximum) || rules.searchMaximum < rules.initialMaximum ||
        rules.availability !== "BELOW_CAPACITY") return { kind: "INCOMPLETE" };
    let values = new Set(Array.from({ length: rules.initialMaximum + 1 }, (_, index) => index));
    let capacity: number | undefined;
    for (const event of history.events) {
        if (event.kind === "capacity") {
            if (!Number.isSafeInteger(event.value) || event.value < 1) return { kind: "INCOMPLETE" };
            capacity = event.value;
        } else if (event.kind === "status") {
            if (capacity === undefined) return { kind: "INCOMPLETE" };
            const currentCapacity = capacity;
            values = new Set([...values].filter(value => event.value === "AVAILABLE" ? value < currentCapacity : value >= currentCapacity));
        } else {
            if (!Number.isSafeInteger(event.minimum) || !Number.isSafeInteger(event.maximum) || event.minimum > event.maximum)
                return { kind: "INCOMPLETE" };
            const next = new Set<number>();
            for (const value of values) {
                if (value + event.maximum > rules.searchMaximum) return { kind: "INCOMPLETE" };
                for (let delta = event.minimum; delta <= event.maximum; delta++) {
                    if (value + delta >= 0) next.add(value + delta);
                }
            }
            values = next;
        }
    }
    if (values.size === 0) return { kind: "INCOMPLETE" };
    return { kind: "KNOWN", values };
}
