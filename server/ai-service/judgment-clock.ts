import "server-only";
import type { Tx } from "./repository";

// Module mocking is reserved for tests; callers cannot supply a time.
export async function judgmentClock(tx: Tx): Promise<Date | undefined> {
    const clock = await tx.$queryRaw<Array<{ now: Date }>>`SELECT clock_timestamp() AS now`;
    return clock[0]?.now;
}
