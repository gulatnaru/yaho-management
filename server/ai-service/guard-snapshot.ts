import { createHash } from "node:crypto";
import { type Environment } from "./contracts";
import { programDigest, classDigest } from "./publication-digest";
import { transaction, type Database } from "./repository";

type PublicationEvidence = { approvalVersion?: number; approvalUpdatedAt?: string; sourceUpdatedAt?: string };
export type SnapshotProgram = { handle: string; programId: string; name: string; description: string | null; digest: string } & PublicationEvidence;
/** capacityHash는 정원(capacity)만의 해시로, 예약 수(_count)는 포함하지
 *  않는다. 예약 수 변경은 가용 상태를 바꿀 수 있는 live 변경(S8-7)이고,
 *  정원 변경은 전후 가용 판단의 근거 자체를 바꾸는 불일치다. classDigest에
 *  정원을 넣으면 기존 간행물의 digest가 전부 어긋나므로 별도 필드로 둔다. */
export function capacityHash(capacity: number | null | undefined): string {
    return createHash("sha256").update(JSON.stringify([capacity ?? null])).digest("hex");
}
export type SnapshotClass = { handle: string; classScheduleId: string; programHandle: string; programId: string; startsAt: string; endsAt: string; location: string; digest: string; capacityHash?: string } & PublicationEvidence;
function evidence(row: { version: number; updatedAt: Date; sourceUpdatedAt: Date }): PublicationEvidence {
    return { approvalVersion: row.version, approvalUpdatedAt: row.updatedAt instanceof Date && Number.isFinite(+row.updatedAt) ? row.updatedAt.toISOString() : undefined,
        sourceUpdatedAt: row.sourceUpdatedAt instanceof Date && Number.isFinite(+row.sourceUpdatedAt) ? row.sourceUpdatedAt.toISOString() : undefined };
}
export type SnapshotScope = { start: Date; end: Date };
export type GuardSnapshot = { programNameCounts: Record<string, number>; programNameHandle: Record<string, string>; issuedHandles: ReadonlySet<string>; programs: SnapshotProgram[]; classes: SnapshotClass[]; asOf?: string; environment?: Environment; revokedClassHandles?: string[]; scope?: { start: string; end: string } };
export async function loadGuardSnapshot(db: Database, environment: Environment, clock: () => Date, expectedClassHandles: readonly string[] = [], scope?: SnapshotScope): Promise<GuardSnapshot | null> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
        return await Promise.race([
            transaction(db, environment, async tx => {
                const approvals = await tx.aiServiceProgramPublication.findMany({ where: { environment, enabled: true }, take: 21 });
                if (approvals.length > 20) return null;
                const sources = await tx.program.findMany({ where: { id: { in: approvals.map(p => p.programId) }, status: "ACTIVE" }, select: { id: true, name: true, description: true, status: true, updatedAt: true }, take: 21 });
                if (sources.length > 20) return null;
                const valid = approvals.map(p => ({ publication: p, source: sources.find(s => s.id === p.programId) })).filter(x => x.source && +x.source.updatedAt === +x.publication.sourceUpdatedAt && programDigest(x.source) === x.publication.sourceDigest);
                if (valid.length !== approvals.length) return null;
                const counts: Record<string, number> = Object.create(null), handles: Record<string, string> = Object.create(null);
                for (const { source } of valid) counts[source!.name] = (counts[source!.name] ?? 0) + 1;
                for (const { source, publication } of valid) if (counts[source!.name] === 1) handles[source!.name] = publication.id;
                const publications = await tx.aiServiceClassPublication.findMany({ where: { environment, enabled: true }, take: 21 });
                if (publications.length > 20) return null;
                if (expectedClassHandles.length > 20) return null;
                const revoked = expectedClassHandles.length ? await tx.aiServiceClassPublication.findMany({ where: { environment, enabled: false, id: { in: [...expectedClassHandles] } }, select: { id: true }, take: 21 }) : [];
                if (revoked.length > 20) return null;
                // Inspect every enabled publication before narrowing by time. A
                // filtered query cannot distinguish a missing source from a past one.
                const rows = await tx.classSchedule.findMany({ where: { id: { in: publications.map(p => p.classScheduleId) } }, select: { id: true, programId: true, startsAt: true, endsAt: true, location: true, status: true, updatedAt: true, capacity: true }, take: 21 });
                if (rows.length > 20 || rows.length !== publications.length) return null;
                const now = clock();
                if (!(now instanceof Date) || !Number.isFinite(+now)) return null;
                if (scope && (!Number.isFinite(+scope.start) || !Number.isFinite(+scope.end) || +scope.start >= +scope.end)) return null;
                const issued = new Set<string>();
                const classes: SnapshotClass[] = [];
                for (const row of rows) {
                    const pub = publications.find(p => p.classScheduleId === row.id)!;
                    if (row.status !== "SCHEDULED" || +row.updatedAt !== +pub.sourceUpdatedAt || classDigest(row) !== pub.sourceDigest) return null;
                    const program = valid.find(x => x.publication.programId === row.programId);
                    if (!program) return null;
                    if (+row.startsAt > +now && (!scope || (+row.startsAt >= +scope.start && +row.startsAt < +scope.end))) {
                        issued.add(pub.id);
                        classes.push({ handle: pub.id, classScheduleId: row.id, programHandle: program.publication.id, programId: row.programId, startsAt: row.startsAt.toISOString(), endsAt: row.endsAt.toISOString(), location: row.location, digest: classDigest(row), capacityHash: capacityHash(row.capacity), ...evidence(pub) });
                    }
                }
                const programs = valid.map(({ publication, source }) => ({ handle: publication.id, programId: source!.id, name: source!.name, description: source!.description, digest: programDigest(source!), ...evidence(publication) }));
                return { programNameCounts: counts, programNameHandle: handles, issuedHandles: issued, programs, classes, asOf: now.toISOString(), environment, revokedClassHandles: revoked.map(row => row.id), ...(scope ? { scope: { start: scope.start.toISOString(), end: scope.end.toISOString() } } : {}) };
            }, "RepeatableRead"),
            new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), 200); }),
        ]);
    } catch { return null; } finally { if (timer) clearTimeout(timer); }
}
