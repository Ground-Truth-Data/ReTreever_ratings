import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { pgliteDb, type TestDb } from "$parent/tests/pglite/pgliteDb";
import { GOLDEN_ORGS, runGolden, seedGolden } from "./golden.fixture";
import { openScoreRun, useScoreDb } from "./scoreDb";
import { matrixPoints } from "./scoreMatrix";
import { servedOrgWhere } from "$parent/src/lib/core/servedOrgs";
import { ALL_GROUP, clearUnserved, MIN_CATEGORY_GROUP, NO_SCORE, rankOrgs } from "./orgScore";
import { rankOnlyOrgs, scoreAndRankOrgs } from "./score_orgs";
import { rank_projects, score_projects } from "./score_projects";
import { snapshotRun, SNAPSHOT_CLIENT_TIMEOUT_MS, SNAPSHOT_STATEMENT_TIMEOUT_MS, type BreakdownLine, type SnapshotDb } from "./scoreSnapshot";

// A full run, as `npm run score -- --full` makes it, against ReTreever's real
// schema: what it freezes into ScoreSnapshotTable, and when the run may be
// published.

let t: TestDb;
beforeAll(async () => {
	t = await pgliteDb();
	useScoreDb(t.prisma);
	vi.spyOn(console, "log").mockImplementation(() => {});
});
afterAll(() => t.close());
beforeEach(async () => {
	await t.reset();
	await t.prisma.stakeholderCategoryTable.createMany({ data: [{ stakeholderCategoryId: "developer_ish", stakeholderCategoryName: "Developer" }, { stakeholderCategoryId: "producer_ish", stakeholderCategoryName: "Producer" }] });
});

async function seed() {
	const db = t.prisma;
	await db.organizationTable.create({ data: { organizationKey: "o-1", organizationName: "One", isParent: true, scoreOrgFlag: true } });
	await db.organizationTable.create({ data: { organizationKey: "o-2", organizationName: "Two (no projects)", scoreOrgFlag: true } });
	for (const [projectKey, trees] of [["a-1", 40], ["a-2", 0], ["a-3", 7]] as const) {
		await db.projectTable.create({ data: { projectKey, projectName: projectKey, scoreProjectFlag: true } });
		await db.landTable.create({ data: { landKey: `${projectKey}-l`, landName: "Plot", projectKey, hectares: 2 } });
		if (trees) await db.plantingTable.create({ data: { plantingKey: `${projectKey}-t`, projectKey, parentKey: `${projectKey}-l`, parentTable: "landTable", plantedQty: trees } });
		await db.stakeholderTable.create({
			data: { stakeholderKey: `${projectKey}-s`, organizationKey: "o-1", projectKey, parentKey: projectKey, parentTable: "projectTable", stakeholderCategory: "developer_ish" },
		});
	}
	await db.projectTable.create({ data: { projectKey: "a-gone", projectName: "Gone", deletedAt: new Date() } });
}

/** `npm run score -- --full`: every project, ranked, then every org, ranked and snapshotted. */
async function fullRun(): Promise<string> {
	const keys = (await t.prisma.projectTable.findMany({ where: { deletedAt: null }, select: { projectKey: true }, orderBy: { projectKey: "asc" } })).map((p) => p.projectKey);
	await score_projects(keys);
	await rank_projects();
	expect(await scoreAndRankOrgs(true)).toEqual([]);
	const run = await t.prisma.scoreRunTable.findFirstOrThrow({ where: { completedAt: { not: null } }, orderBy: { completedAt: "desc" } });
	return run.scoreRunId;
}

const snapshotOf = async (scoreRunId: string) =>
	(
		await t.prisma.scoreSnapshotTable.findMany({ where: { scoreRunId }, orderBy: [{ entityTable: "asc" }, { entityKey: "asc" }] })
	).map(({ scoreRunId: _, ...row }) => row);

function expectFieldsAddUp(lines: BreakdownLine[]) {
	expect(lines.length).toBeGreaterThan(0);
	for (const l of lines) {
		expect(l.fields.length).toBeGreaterThan(0);
		expect(l.fields.reduce((s, f) => s + f.awarded, 0)).toBe(l.awarded);
		expect(l.fields.reduce((s, f) => s + f.available, 0)).toBe(l.available);
		expect(l.fields.map((f) => f.fieldName)).toEqual(l.fields.map((f) => f.fieldName).sort());
	}
}

describe("a snapshot line's fields", () => {
	it("add up to their line on every project and org, and a table with no record still lists the points it was offered", async () => {
		await seed();
		const runId = await fullRun();
		const rows = (await snapshotOf(runId)).filter((r) => r.breakdown);
		expect(rows.map((r) => r.entityKey)).toEqual(["o-1", "project:a-1", "project:a-2", "project:a-3"].map((k) => k.replace("project:", "")));
		for (const r of rows) expectFieldsAddUp(r.breakdown as BreakdownLine[]);
		expect(rows.every((r) => r.reconciled)).toBe(true);

		const a2 = rows.find((r) => r.entityKey === "a-2")!.breakdown as BreakdownLine[];
		const planting = a2.find((l) => l.recordTable === "PlantingTable")!;
		expect(planting.awarded).toBe(0);
		expect(planting.available).toBeGreaterThan(0);
		expect(planting.fields.reduce((s, f) => s + f.available, 0)).toBe(planting.available);

		const stored = await t.prisma.projectScoreByFieldTable.findMany({ where: { projectKey: "a-1", recordTable: "PlantingTable" } });
		const a1 = rows.find((r) => r.entityKey === "a-1")!.breakdown as BreakdownLine[];
		const fields = a1.find((l) => l.recordTable === "PlantingTable")!.fields;
		expect(fields.map((f) => f.fieldName)).toEqual([...new Set(stored.map((x) => x.fieldName))].sort());
	});

	it("an unscored org has no breakdown", async () => {
		await seed();
		const rows = await snapshotOf(await fullRun());
		expect(rows.find((r) => r.entityKey === "o-2")!.breakdown).toBeNull();
	});

	it("a fold whose mean does not divide evenly shares its whole points among the fields by largest remainder, and the line does not move", async () => {
		await seed();
		await t.prisma.projectTable.create({ data: { projectKey: "a-4", projectName: "Fourth", scoreProjectFlag: true } });
		await t.prisma.stakeholderTable.create({
			data: { stakeholderKey: "a-4-s", organizationKey: "o-1", projectKey: "a-4", parentKey: "a-4", parentTable: "projectTable", stakeholderCategory: "developer_ish" },
		});
		for (const [keyA, keyB] of [["a-1", "a-2"], ["a-2", "a-4"]])
			await t.prisma.linkCandidateTable.create({ data: { table: "ProjectTable", keyA, keyB, method: "name-place", confidence: 0.9, foundBy: "test", resolution: "sameAs", resolvedAt: new Date() } });
		const runId = await fullRun();
		const org = (await snapshotOf(runId)).find((r) => r.entityKey === "o-1")!;
		const lines = org.breakdown as BreakdownLine[];
		expectFieldsAddUp(lines);
		const by = await t.prisma.projectScoreByFieldTable.findMany({ where: { projectKey: { in: ["a-1", "a-2", "a-3", "a-4"] } } });
		const folded = ["a-1", "a-2", "a-4"];
		const sum = (tableName: string, k: "pointsAwarded" | "pointsAvailable") => by.filter((b) => folded.includes(b.projectKey) && b.recordTable === tableName).reduce((s, b) => s + b[k], 0);
		const odd = lines.filter((l) => (sum(l.recordTable, "pointsAwarded") % 3 !== 0 || sum(l.recordTable, "pointsAvailable") % 3 !== 0));
		expect(odd.length).toBeGreaterThan(0);
		for (const l of lines) for (const f of l.fields) {
			const of = by.filter((b) => b.recordTable === l.recordTable && b.fieldName === f.fieldName);
			const exact = of.filter((b) => folded.includes(b.projectKey)).reduce((s, b) => s + b.pointsAwarded, 0) / 3 + of.filter((b) => b.projectKey === "a-3").reduce((s, b) => s + b.pointsAwarded, 0);
			expect(Math.abs(f.awarded - exact)).toBeLessThan(1);
		}
		expect(org.reconciled).toBe(true);
	});
});

describe("a project's stored percentile is rounded down", () => {
	it("gives 100 only to the top score, never to the runner-up of a large field", async () => {
		const scores = [...Array.from({ length: 300 }, (_, i) => 10 + i), 400];
		for (const [i, s] of scores.entries()) await t.prisma.projectTable.create({ data: { projectKey: `p-${i}`, projectName: `p-${i}`, scoreProject: s } });
		await rank_projects();
		const rows = await t.prisma.projectTable.findMany({ select: { scoreProject: true, scoreProjectRank: true }, orderBy: { scoreProject: "desc" } });
		expect(rows.slice(0, 2).map((r) => r.scoreProjectRank)).toEqual([100, 99]);
		expect(rows.at(-1)!.scoreProjectRank).toBe(0);
	});
});

describe("a full run's snapshot", () => {
	it("freezes every live org and project, reconciles each, and completes the run the project scorer opened", async () => {
		await seed();
		const runId = await fullRun();
		const rows = await snapshotOf(runId);
		expect(rows.map((r) => `${r.entityTable}:${r.entityKey}`)).toEqual(["org:o-1", "org:o-2", "project:a-1", "project:a-2", "project:a-3"]);
		expect(rows.every((r) => r.reconciled)).toBe(true);

		const project = await t.prisma.projectTable.findUniqueOrThrow({ where: { projectKey: "a-1" } });
		expect(rows[2]).toMatchObject({ score: project.scoreProject, pointsScored: project.scorePointsScored });
		expect(Number(rows[2].percentile)).toBe((project.scoreProjectRank ?? 0) / 100);
		const ranks = rows.filter((r) => r.entityTable === "project").sort((a, b) => Number(b.score) - Number(a.score)).map((r) => r.rank);
		expect(ranks[0]).toBe(1);
		expect(ranks).toEqual([...ranks].sort((a, b) => (a ?? 0) - (b ?? 0)));
		// One definition with orgs: the share scoring at or below, so the best is 100.
		const pct = (await t.prisma.projectTable.findMany({ where: { scoreProjectRank: { not: null } }, orderBy: { scoreProject: "asc" } })).map((p) => p.scoreProjectRank);
		expect([pct[0]! > 0, pct.at(-1)]).toEqual([true, 100]);
		const lines = rows[2].breakdown as { recordTable: string; awarded: number }[];
		expect(lines.reduce((s, l) => s + l.awarded, 0)).toBe(project.scorePointsScored);

		const org = await t.prisma.organizationTable.findUniqueOrThrow({ where: { organizationKey: "o-1" } });
		expect(rows[0]).toMatchObject({ score: org.scoreOrgFinal, preClaim: org.scoreOrgPreClaim, projectsScored: 3, sumPlantedQty: 47 });

		const run = await t.prisma.scoreRunTable.findUniqueOrThrow({ where: { scoreRunId: runId } });
		expect(run.completedAt).not.toBeNull();
		expect(run.reconciled).toBe(true);
		expect(run.publishedAt).toBeNull();
		// The org run joined the project run that came first: one row, and it is the completed one.
		expect(await t.prisma.scoreRunTable.count()).toBe(1);
	});

	it("is the same, byte for byte, when the same data is scored again", async () => {
		await seed();
		const first = await fullRun();
		await t.prisma.projectTable.updateMany({ data: { scoreProjectFlag: true } });
		const second = await fullRun();
		expect(second).not.toBe(first);
		expect(JSON.stringify(await snapshotOf(second))).toBe(JSON.stringify(await snapshotOf(first)));
	});

	it("names a row whose breakdown does not reach its stored points, and the run does not reconcile", async () => {
		await seed();
		await fullRun();
		const [row] = await t.prisma.projectScoreByFieldTable.findMany({ where: { projectKey: "a-3", isAwarded: true }, take: 1 });
		await t.prisma.projectScoreByFieldTable.update({ where: { granularProjectScoreId: row.granularProjectScoreId }, data: { pointsAwarded: row.pointsAwarded + 1 } });

		const runId = await openScoreRun(t.prisma);
		expect(await snapshotRun(t.prisma, runId)).toEqual(["org:o-1", "project:a-3"]);
		expect((await t.prisma.scoreRunTable.findUniqueOrThrow({ where: { scoreRunId: runId } })).reconciled).toBe(false);
	});

	it("counts only scored projects in an org's mean of N", async () => {
		await seed();
		await fullRun();
		await t.prisma.orgScoreInputTable.create({
			data: { organizationKey: "o-1", projectKey: "a-gone", viaOrganizationKeys: ["o-1"], scoreProject: null, plantedQty: 0, scoredAt: new Date() },
		});
		const runId = await openScoreRun(t.prisma);
		expect(await snapshotRun(t.prisma, runId)).toEqual([]);
		expect(await t.prisma.scoreSnapshotTable.findUniqueOrThrow({ where: { scoreRunId_entityTable_entityKey: { scoreRunId: runId, entityTable: "org", entityKey: "o-1" } } })).toMatchObject({ projectsScored: 3, reconciled: true });
	});

	it("refuses a run whose pairs were answered after its stamp, so no row folds with pairs the stamp does not name", async () => {
		await seed();
		await fullRun();
		const runId = await openScoreRun(t.prisma);
		await t.prisma.linkCandidateTable.create({
			data: { table: "ProjectTable", keyA: "a-1", keyB: "a-2", method: "name-place", confidence: 0.9, foundBy: "test", resolution: "sameAs", resolvedAt: new Date() },
		});
		await expect(snapshotRun(t.prisma, runId)).rejects.toThrow(/answered/);
	});

	it("a folded pair's breakdown is its members' mean, so the org reconciles; an unfolded org's is its projects' lines", async () => {
		await seed();
		await t.prisma.organizationTable.create({ data: { organizationKey: "o-3", organizationName: "Three", isParent: true, scoreOrgFlag: true } });
		await t.prisma.stakeholderTable.create({
			data: { stakeholderKey: "a-3-s3", organizationKey: "o-3", projectKey: "a-3", parentKey: "a-3", parentTable: "projectTable", stakeholderCategory: "developer_ish" },
		});
		await t.prisma.linkCandidateTable.create({
			data: { table: "ProjectTable", keyA: "a-1", keyB: "a-2", method: "name-place", confidence: 0.9, foundBy: "test", resolution: "sameAs", resolvedAt: new Date() },
		});
		const runId = await fullRun();

		const linesOf = async (projectKey: string) => {
			const rows = await t.prisma.projectScoreByFieldTable.groupBy({ by: ["recordTable"], where: { projectKey }, _sum: { pointsAwarded: true, pointsAvailable: true } });
			return new Map(rows.map((r) => [r.recordTable, { awarded: r._sum.pointsAwarded ?? 0, available: r._sum.pointsAvailable ?? 0 }]));
		};
		const [a1, a2, a3] = await Promise.all(["a-1", "a-2", "a-3"].map(linesOf));
		const total = (m: Map<string, { awarded: number }>) => [...m.values()].reduce((s, l) => s + l.awarded, 0);
		// The pair's by-field points differ, so its first key's lines alone would not reach the stored points.
		expect(total(a1)).not.toBe(total(a2));

		const row = async (entityKey: string) =>
			t.prisma.scoreSnapshotTable.findUniqueOrThrow({ where: { scoreRunId_entityTable_entityKey: { scoreRunId: runId, entityTable: "org", entityKey } } });
		const folded = await row("o-1");
		const org = await t.prisma.organizationTable.findUniqueOrThrow({ where: { organizationKey: "o-1" } });
		expect((await t.prisma.orgScoreInputTable.findMany({ where: { organizationKey: "o-1" }, orderBy: { projectKey: "asc" } })).map((i) => i.projectKey)).toEqual(["a-1", "a-3"]);
		expect(folded).toMatchObject({ reconciled: true, projectsScored: 2 });
		const lines = folded.breakdown as { recordTable: string; awarded: number; available: number }[];
		expect(lines.reduce((s, l) => s + l.awarded, 0)).toBe(org.scorePointsScored);
		expect(lines.reduce((s, l) => s + l.available, 0)).toBe(org.scorePointsAvailable);
		for (const l of lines) {
			const mean = ((a1.get(l.recordTable)?.awarded ?? 0) + (a2.get(l.recordTable)?.awarded ?? 0)) / 2;
			expect(Math.abs(l.awarded - (a3.get(l.recordTable)?.awarded ?? 0) - mean)).toBeLessThanOrEqual(0.5);
		}

		const unfolded = await row("o-3");
		expect(unfolded.reconciled).toBe(true);
		expect((unfolded.breakdown as BreakdownLine[]).map(({ fields: _, ...l }) => l)).toEqual([...a3].sort(([x], [y]) => (x < y ? -1 : 1)).map(([recordTable, l]) => ({ recordTable, ...l })));
		expectFieldsAddUp(folded.breakdown as BreakdownLine[]);
		expectFieldsAddUp(unfolded.breakdown as BreakdownLine[]);
		expect((await t.prisma.scoreRunTable.findUniqueOrThrow({ where: { scoreRunId: runId } })).reconciled).toBe(true);
	});

	it("a fold cut down to one surviving member reads that member's lines, not the input row's own project's", async () => {
		await seed();
		await t.prisma.linkCandidateTable.create({
			data: { table: "ProjectTable", keyA: "a-1", keyB: "a-2", method: "name-place", confidence: 0.9, foundBy: "test", resolution: "sameAs", resolvedAt: new Date() },
		});
		const runId = await fullRun();
		await t.prisma.scoreSnapshotTable.deleteMany({ where: { scoreRunId: runId } });
		await t.prisma.projectTable.update({ where: { projectKey: "a-1" }, data: { deletedAt: new Date() } });
		await snapshotRun(t.prisma, runId);

		const sums = async (keys: string[]) => {
			const rows = await t.prisma.projectScoreByFieldTable.groupBy({ by: ["recordTable"], where: { projectKey: { in: keys } }, _sum: { pointsAwarded: true } });
			return new Map(rows.map((r) => [r.recordTable, r._sum.pointsAwarded ?? 0]));
		};
		const expected = await sums(["a-2", "a-3"]);
		const row = await t.prisma.scoreSnapshotTable.findUniqueOrThrow({ where: { scoreRunId_entityTable_entityKey: { scoreRunId: runId, entityTable: "org", entityKey: "o-1" } } });
		const lines = row.breakdown as BreakdownLine[];
		expect([...expected.values()].some((v) => v > 0)).toBe(true);
		for (const l of lines) expect(l.awarded).toBe(expected.get(l.recordTable) ?? 0);
		expectFieldsAddUp(lines);
	});

	it("limits its own statements inside its transaction and leaves the session's limit alone", async () => {
		await seed();
		await fullRun();
		const runId = await openScoreRun(t.prisma);
		const before = (await t.prisma.$queryRawUnsafe<{ v: string }[]>(`SHOW statement_timeout`))[0].v;
		const sent: string[] = [];
		const real = t.prisma.$executeRawUnsafe.bind(t.prisma);
		const spy = vi.spyOn(t.prisma, "$executeRawUnsafe").mockImplementation(((sql: string, ...v: unknown[]) => (sent.push(sql), real(sql, ...v))) as typeof t.prisma.$executeRawUnsafe);
		const txs = vi.spyOn(t.prisma, "$transaction");
		await snapshotRun(t.prisma, runId);
		spy.mockRestore();
		expect(txs).toHaveBeenCalledTimes(1);
		txs.mockRestore();
		expect(sent[0]).toBe(`SET LOCAL statement_timeout = ${SNAPSHOT_STATEMENT_TIMEOUT_MS}`);
		expect(sent.slice(1).every((q) => q.includes("INSERT INTO"))).toBe(true);
		expect((await t.prisma.$queryRawUnsafe<{ v: string }[]>(`SHOW statement_timeout`))[0].v).toBe(before);
	});

	it("keeps the client's query timeout past the snapshot's statement limit", () => {
		expect(SNAPSHOT_CLIENT_TIMEOUT_MS).toBeGreaterThan(SNAPSHOT_STATEMENT_TIMEOUT_MS);
	});

	it("a statement timeout ends in a plain message naming the run, the saved scores and the command that finishes it", async () => {
		await seed();
		const runId = await fullRun();
		const timedOut = Object.assign(new Error("Raw query failed. Code: `57014`. Message: `canceling statement due to statement timeout`"), { code: "P2010", meta: { code: "57014" } });
		const db = {
			$queryRaw: (...a: Parameters<typeof t.prisma.$queryRaw>) => t.prisma.$queryRaw(...a),
			scoreRunTable: t.prisma.scoreRunTable,
			$executeRawUnsafe: async () => 0,
			$executeRaw: async () => 0,
			$transaction: async () => {
				throw timedOut;
			},
		} as unknown as SnapshotDb;
		const message = await snapshotRun(db, runId).then(() => "", (e: Error) => e.message);
		expect(message).toContain(runId);
		expect(message).toContain("scores and ranks are saved");
		expect(message).toContain("gitEr/CLI.sh score orgs --rank-only");
		await expect(snapshotRun({ ...db, $transaction: async () => { throw new Error("boom"); } } as unknown as SnapshotDb, runId)).rejects.toThrow("boom");
	});

	it("writes all of a snapshot or none of it", async () => {
		await seed();
		const runId = await fullRun();
		const before = await t.prisma.scoreSnapshotTable.count();
		await expect(snapshotRun(t.prisma, runId)).rejects.toThrow();
		expect(await t.prisma.scoreSnapshotTable.count()).toBe(before);
	});

	it("the golden suite, run end to end twice, freezes the same snapshot byte for byte, and every row reconciles", async () => {
		await seedGolden(t.prisma);
		await runGolden(t.prisma, matrixPoints(), "golden-1");
		expect(await snapshotRun(t.prisma, "golden-1")).toEqual([]);
		await runGolden(t.prisma, matrixPoints(), "golden-2");
		expect(await snapshotRun(t.prisma, "golden-2")).toEqual([]);

		const first = await snapshotOf("golden-1");
		expect(first.filter((r) => r.entityTable === "org").map((r) => r.entityKey)).toEqual(GOLDEN_ORGS.map((o) => `g-${o}`).sort());
		expect(JSON.stringify(await snapshotOf("golden-2"))).toBe(JSON.stringify(first));
	});
});

/**
 * Served orgs already scored, as a scoring run leaves them: six developers (five unreviewed, r-1 reviewed: a group
 * over the minimum), four producers and one with no category (both under it). The cohort is no partition.
 * All eleven by score: p-1 .95, d-1 .9, d-2 .8, p-2 .7, n-1 .6, d-3 .5, d-4 .5, p-3 .3, p-4 .2, d-5 .1, r-1 .05.
 */
async function seedScored() {
	const org = (organizationKey: string, scoreOrgFinal: number, primaryStakeholderCategory: string | null, scoreCohort = "unreviewed") =>
		({ organizationKey, organizationName: organizationKey, isParent: true, scoreOrgFinal, scorePointsScored: 0, scoreCohort, primaryStakeholderCategory, scoreOrgFlag: false });
	await t.prisma.organizationTable.createMany({
		data: [
			org("d-1", 0.9, "developer_ish"),
			org("d-2", 0.8, "developer_ish"),
			org("d-3", 0.5, "developer_ish"),
			org("d-4", 0.5, "developer_ish"),
			org("d-5", 0.1, "developer_ish"),
			org("p-1", 0.95, "producer_ish"),
			org("p-2", 0.7, "producer_ish"),
			org("p-3", 0.3, "producer_ish"),
			org("p-4", 0.2, "producer_ish"),
			org("n-1", 0.6, null),
			org("r-1", 0.05, "developer_ish", "reviewed"),
			{ organizationKey: "c-1", organizationName: "c-1", isParent: false, organizationParentKey: "d-1", scoreOrgFlag: false },
		],
	});
}

// The stored percentile is numeric, so 5/6 comes back to 15 places.
const six = (v: number) => Math.round(v * 1e6) / 1e6;
const share = (atOrBelow: number, of: number) => six(atOrBelow / of);

const ranksOf = async () =>
	Object.fromEntries(
		(await t.prisma.organizationTable.findMany({ where: { scoreOrgFinal: { not: null } }, select: { organizationKey: true, scoreRank: true, scorePercentile: true } })).map((o) => [
			o.organizationKey,
			[o.scoreRank, six(Number(o.scorePercentile))],
		]),
	);

describe("an org is ranked among its category, reviewed and unreviewed together, or among all when its category is small", () => {
	it("a group of six ranks within itself; a group of four and a group of one rank among all eleven", async () => {
		await seedScored();
		await rankOrgs(t.prisma, servedOrgWhere());
		expect(MIN_CATEGORY_GROUP).toBe(5);
		expect(await ranksOf()).toEqual({
			// Six developers among themselves; CUME_DIST is the share of the six at or below.
			"d-1": [1, share(6, 6)],
			"d-2": [2, share(5, 6)],
			"d-3": [3, share(4, 6)],
			"d-4": [3, share(4, 6)],
			"d-5": [5, share(2, 6)],
			// Reviewed, and scored below every unreviewed developer: last of the six, not 1st of 1.
			"r-1": [6, share(1, 6)],
			// Four producers and one with no category: their places among all eleven.
			"p-1": [1, share(11, 11)],
			"p-2": [4, share(8, 11)],
			"p-3": [8, share(4, 11)],
			"p-4": [9, share(3, 11)],
			"n-1": [5, share(7, 11)],
		});
	});

	it("--rank-only re-ranks and freezes today's scores as a completed run, each org's group beside its rank (\"all\" for a fallback), scoring nothing", async () => {
		await seedScored();
		const before = await t.prisma.organizationTable.findMany({ select: { organizationKey: true, scoreOrgFinal: true, scoreLastUpdatedAt: true }, orderBy: { organizationKey: "asc" } });
		const runId = await rankOnlyOrgs();

		const run = await t.prisma.scoreRunTable.findUniqueOrThrow({ where: { scoreRunId: runId } });
		expect(run.completedAt).not.toBeNull();
		expect(run.reconciled).toBe(true);
		expect(await t.prisma.organizationTable.findMany({ select: { organizationKey: true, scoreOrgFinal: true, scoreLastUpdatedAt: true }, orderBy: { organizationKey: "asc" } })).toEqual(before);
		expect(await t.prisma.orgScoreInputTable.count()).toBe(0);

		const frozen = await t.prisma.scoreSnapshotTable.findMany({ where: { scoreRunId: runId, entityTable: "org" }, select: { entityKey: true, rank: true, category: true, cohort: true }, orderBy: { entityKey: "asc" } });
		expect(frozen).toEqual([
			{ entityKey: "c-1", rank: null, category: null, cohort: null },
			{ entityKey: "d-1", rank: 1, category: "developer_ish", cohort: "unreviewed" },
			{ entityKey: "d-2", rank: 2, category: "developer_ish", cohort: "unreviewed" },
			{ entityKey: "d-3", rank: 3, category: "developer_ish", cohort: "unreviewed" },
			{ entityKey: "d-4", rank: 3, category: "developer_ish", cohort: "unreviewed" },
			{ entityKey: "d-5", rank: 5, category: "developer_ish", cohort: "unreviewed" },
			{ entityKey: "n-1", rank: 5, category: ALL_GROUP, cohort: "unreviewed" },
			{ entityKey: "p-1", rank: 1, category: ALL_GROUP, cohort: "unreviewed" },
			{ entityKey: "p-2", rank: 4, category: ALL_GROUP, cohort: "unreviewed" },
			{ entityKey: "p-3", rank: 8, category: ALL_GROUP, cohort: "unreviewed" },
			{ entityKey: "p-4", rank: 9, category: ALL_GROUP, cohort: "unreviewed" },
			{ entityKey: "r-1", rank: 6, category: "developer_ish", cohort: "reviewed" },
		]);
	});

	it("--rank-only refuses while a served org is dirty, or a child dirties one, and opens no run", async () => {
		await seedScored();
		await t.prisma.organizationTable.update({ where: { organizationKey: "p-1" }, data: { scoreOrgFlag: true } });
		await expect(rankOnlyOrgs()).rejects.toThrow(/--rank-only refused: 1 served organization/);

		await t.prisma.organizationTable.update({ where: { organizationKey: "p-1" }, data: { scoreOrgFlag: false } });
		await t.prisma.organizationTable.update({ where: { organizationKey: "c-1" }, data: { scoreOrgFlag: true } });
		await expect(rankOnlyOrgs()).rejects.toThrow(/--rank-only refused: 1 served organization/);
		expect(await t.prisma.scoreRunTable.count()).toBe(0);
	});

	it("a project's snapshot row carries no category", async () => {
		await seed();
		const runId = await fullRun();
		expect(await t.prisma.scoreSnapshotTable.findMany({ where: { scoreRunId: runId, entityTable: "project" }, select: { category: true } })).toEqual([{ category: null }, { category: null }, { category: null }]);
		// o-1's projects name it developer, but it is the only ranked org: it ranks among all of them, frozen as "all".
		expect(await t.prisma.scoreSnapshotTable.findUniqueOrThrow({ where: { scoreRunId_entityTable_entityKey: { scoreRunId: runId, entityTable: "org", entityKey: "o-1" } }, select: { category: true, rank: true } })).toEqual({ category: ALL_GROUP, rank: 1 });
	});
});

/** A served parent with a project, a listing the site does not serve still carrying a stale score, its inputs and a dirty flag, a child, and a soft-deleted org. */
async function seedScopes() {
	await seed();
	const stale = { scoreOrgFinal: 0.4, scoreOrgPreClaim: 0.4, scorePointsScored: 3, scorePointsAvailable: 9, scorePercentile: 0.5, scoreRank: 2, scoreCohort: "unreviewed", primaryStakeholderCategory: "producer_ish" };
	await t.prisma.organizationTable.createMany({
		data: [
			{ organizationKey: "l-1", organizationName: "Listing", scoreOrgFlag: true, ...stale },
			{ organizationKey: "c-1", organizationName: "Child", organizationParentKey: "o-1", scoreOrgFlag: true },
			{ organizationKey: "d-1", organizationName: "Deleted", deletedAt: new Date("2026-09-01"), ...stale },
		],
	});
	await t.prisma.stakeholderTable.create({
		data: { stakeholderKey: "l-1-s", organizationKey: "l-1", projectKey: "a-1", parentKey: "a-1", parentTable: "projectTable", stakeholderCategory: "producer_ish" },
	});
	await t.prisma.orgScoreInputTable.createMany({
		data: ["l-1", "d-1"].map((organizationKey) => ({ organizationKey, projectKey: "a-1", viaOrganizationKeys: [organizationKey], scoreProject: 0.4, plantedQty: 0, scoredAt: new Date() })),
	});
}

const orgRow = (organizationKey: string) => t.prisma.organizationTable.findUniqueOrThrow({ where: { organizationKey } });
const inputsOf = (organizationKey: string) => t.prisma.orgScoreInputTable.count({ where: { organizationKey } });

describe("a run scores only the orgs the site serves", () => {
	afterEach(() => vi.unstubAllEnvs());

	for (const full of [false, true]) {
		it(`a ${full ? "full" : "dirty"} run clears an org the site does not serve, a deleted one included, and scores the served one`, async () => {
			await seedScopes();
			const keys = (await t.prisma.projectTable.findMany({ where: { deletedAt: null }, select: { projectKey: true } })).map((p) => p.projectKey);
			await score_projects(keys);
			await rank_projects();
			expect(await scoreAndRankOrgs(full)).toEqual([]);

			expect(await orgRow("l-1")).toMatchObject({ ...NO_SCORE, scoreOrgFlag: false });
			expect(await inputsOf("l-1")).toBe(0);
			expect(await orgRow("c-1")).toMatchObject({ ...NO_SCORE, scoreOrgFlag: false });
			expect(await orgRow("o-1")).toMatchObject({ scoreOrgFlag: false, scoreRank: 1, primaryStakeholderCategory: "developer_ish" });
			expect((await orgRow("o-1")).scoreOrgFinal).not.toBeNull();
			// A deleted org is never served, so a run clears the score it kept (Salam, 18 Nov 2026).
			expect(await orgRow("d-1")).toMatchObject({ ...NO_SCORE, scoreOrgFlag: false });
			expect(await inputsOf("d-1")).toBe(0);
		});
	}

	it("the scope is the site's: WHO_ORG_SCOPE=all serves the listing, so the run scores it instead of clearing it", async () => {
		vi.stubEnv("WHO_ORG_SCOPE", "all");
		await seedScopes();
		const keys = (await t.prisma.projectTable.findMany({ where: { deletedAt: null }, select: { projectKey: true } })).map((p) => p.projectKey);
		await score_projects(keys);
		await rank_projects();
		expect(await scoreAndRankOrgs(false)).toEqual([]);

		const listing = await orgRow("l-1");
		expect(listing.scoreOrgFlag).toBe(false);
		expect(listing.scoreOrgFinal).not.toBeNull();
		expect(listing.scoreRank).toBe(1);
		expect(await inputsOf("l-1")).toBe(1);
	});

	it("a second run clears nothing more", async () => {
		await seedScopes();
		const served = servedOrgWhere();
		expect(await clearUnserved(t.prisma, served)).toBe(4);
		expect(await clearUnserved(t.prisma, served)).toBe(0);
	});
});

describe("a crop's species", () => {
	it("is the live species the join links it to, scored as speciesName", async () => {
		const { recordsOf } = await import("./projectScore");
		const db = t.prisma;
		await db.projectTable.create({ data: { projectKey: "p-sp", projectName: "Species" } });
		await db.speciesTable.create({ data: { speciesName: "Rhizophora mucronata", commonName: "Red mangrove" } });
		await db.cropTable.create({ data: { cropKey: "c-linked", cropName: "rhizophora mucronata", projectKey: "p-sp", SpeciesTable: { connect: { speciesName: "Rhizophora mucronata" } } } });
		await db.cropTable.create({ data: { cropKey: "c-unlinked", cropName: "Mystery tree", projectKey: "p-sp" } });
		const crops = (await recordsOf(db, ["p-sp"])).CropTable.map((c) => { const crop = c as { cropKey: string; speciesName: string | null }; return [crop.cropKey, crop.speciesName]; });
		expect(crops.sort()).toEqual([["c-linked", "Rhizophora mucronata"], ["c-unlinked", null]]);
	});
});
