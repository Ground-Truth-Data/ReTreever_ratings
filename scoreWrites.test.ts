import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { pgliteDb, type TestDb } from "$parent/tests/pglite/pgliteDb";
import { scoreOneOrg } from "./orgScore";
import { BONUSABLE, fieldPoints, type FieldScore, insertScoreRows, OFFERED, RECORD_KEY, scoreOneProject, WORD_CAPS } from "./projectScore";
import { withRetry } from "./scoreRun";

// The scorers' writes against Postgres with ReTreever's real schema: what a
// trace reads back is what these leave behind.

let t: TestDb;
beforeAll(async () => {
	t = await pgliteDb();
});
afterAll(() => t.close());
beforeEach(async () => {
	await t.reset();
	await t.prisma.stakeholderCategoryTable.createMany({ data: [{ stakeholderCategoryId: "developer_ish", stakeholderCategoryName: "Developer" }] });
});

const points = fieldPoints(new Map([["geometry", 20]]), 1);

async function seedProject(projectKey: string, records = true) {
	const db = t.prisma;
	await db.projectTable.create({ data: { projectKey, projectName: `Project ${projectKey}`, scoreProjectFlag: true } });
	if (!records) return;
	await db.organizationTable.create({ data: { organizationKey: `o-${projectKey}`, organizationName: "Org" } });
	await db.landTable.create({ data: { landKey: `${projectKey}-l1`, landName: "Plot", projectKey, hectares: 3 } });
	await db.landTable.create({ data: { landKey: `${projectKey}-l2`, landName: "Gone", projectKey, deletedAt: new Date() } });
	await db.polygonTable.create({ data: { polygonKey: `${projectKey}-g1`, landKey: `${projectKey}-l1`, geometry: { type: "Polygon", coordinates: [[[0, 0], [1, 0], [1, 1], [0, 0]]] } } });
	await db.plantingTable.create({ data: { plantingKey: `${projectKey}-t1`, projectKey, parentKey: `${projectKey}-l1`, parentTable: "landTable", plantedQty: 40 } });
	await db.cropTable.create({ data: { cropKey: `${projectKey}-c1`, cropName: "Rhizophora", projectKey } });
	await db.miscTable.create({ data: { polyKey: `${projectKey}-m1`, projectKey, parentKey: projectKey, parentTable: "projectTable" } });
	await db.surveyTable.create({ data: { plotKey: `${projectKey}-v1`, projectKey } });
	await db.stakeholderTable.create({
		data: { stakeholderKey: `${projectKey}-s1`, organizationKey: `o-${projectKey}`, projectKey, parentKey: projectKey, parentTable: "projectTable" },
	});
	for (const [k, urlType] of [["a", "webpage"], ["b", "image"]] as const)
		await db.sourceTable.create({
			data: { sourceKey: `${projectKey}-src-${k}`, projectKey, url: `https://x/${k}`, urlType, sourceDesc: k === "a" ? "Page" : null },
		});
}

const rowsOf = (projectKey: string) =>
	t.prisma.projectScoreByFieldTable.findMany({
		where: { projectKey },
		select: { fieldName: true, recordTable: true, recordKey: true, isAwarded: true },
		orderBy: [{ fieldName: "asc" }, { recordKey: "asc" }],
	});

describe("scoreOneProject: each point names its record", () => {
	it("every by-field row carries its record's table and primary key, live records only", async () => {
		await seedProject("a-1");
		await scoreOneProject(t.prisma, "a-1", points, "run-1");
		const rows = await rowsOf("a-1");

		for (const r of rows) expect(r.fieldName.split(".")[0], r.fieldName).toBe(r.recordTable);
		const records = [...new Set(rows.map((r) => `${r.recordTable}:${r.recordKey}`))].sort();
		expect(records).toEqual([
			"ClaimTable:null", // the org has made no claim: one record's worth, naming none
			"CropTable:a-1-c1",
			"LandTable:a-1-l1",
			"MiscTable:a-1-m1",
			"OrganizationTable:o-a-1",
			"PlantingTable:a-1-t1",
			"PolygonTable:a-1-g1",
			"ProjectTable:a-1",
			"SourceTable:a-1-src-a",
			"SourceTable:a-1-src-b",
			"SpeciesTable:null", // the crop is linked to no species
			"StakeholderTable:a-1-s1",
			"SurveyTable:a-1-v1",
		]);
	});

	it("names the baseline source by its best-filled record, and a bonus row by its own", async () => {
		await seedProject("a-1");
		await scoreOneProject(t.prisma, "a-1", points, "run-1");
		const sources = (await rowsOf("a-1")).filter((r) => r.recordTable === "SourceTable");
		// a (url, urlType, sourceDesc) is the baseline: all six fields; b adds only what it fills.
		expect(sources.filter((r) => r.recordKey === "a-1-src-a")).toHaveLength(6);
		expect(sources.filter((r) => r.recordKey === "a-1-src-b").map((r) => r.fieldName)).toEqual([
			"SourceTable.url",
			"SourceTable.urlType",
		]);
	});

	it("a project with no records: every table's rows name the table and no record", async () => {
		await seedProject("e-1", false);
		await scoreOneProject(t.prisma, "e-1", points, "run-1");
		const rows = await rowsOf("e-1");
		const empty = rows.filter((r) => r.recordKey === null);
		expect(empty.every((r) => !r.isAwarded)).toBe(true);
		expect([...new Set(empty.map((r) => r.recordTable))].sort()).toEqual(
			[...Object.keys(OFFERED), ...Object.keys(BONUSABLE)].filter((table) => table !== "ProjectTable").sort(),
		);
		expect(empty.filter((r) => r.recordTable === "SourceTable")).toEqual(
			["disclosureType", "sourceCredit", "sourceDesc", "stakeholderCategoryId", "url", "urlType"].map((f) => ({
				fieldName: `SourceTable.${f}`,
				recordTable: "SourceTable",
				recordKey: null,
				isAwarded: false,
			})),
		);
		expect(rows.filter((r) => r.recordKey !== null).every((r) => r.recordTable === "ProjectTable" && r.recordKey === "e-1")).toBe(true);
	});

	// A new column must be offered or refused on purpose: the schema's columns are read here, not copied.
	it("offers every column of a standard table the weights score, and no other", () => {
		const fields = (delegate: string) => Object.keys((t.prisma as unknown as Record<string, { fields: object }>)[delegate].fields);
		const weighs = fieldPoints(new Map(), 1);
		for (const table of ["ProjectTable", "LandTable", "PolygonTable", "CropTable", "PlantingTable", "MiscTable", "StakeholderTable", "SurveyTable"]) {
			const scored = fields(table[0].toLowerCase() + table.slice(1)).filter((f) => weighs(f) > 0);
			// The crop's species comes through the join, not a column.
			const offered = OFFERED[table].filter((f) => !(table === "CropTable" && f === "speciesName"));
			expect([...offered].sort(), table).toEqual(scored.sort());
		}
		// The three listed tables offer only columns the schema has.
		for (const table of ["SpeciesTable", "OrganizationTable", "ClaimTable"])
			expect(fields(table[0].toLowerCase() + table.slice(1)), table).toEqual(expect.arrayContaining([...OFFERED[table]]));
	});

	it("a rescore replaces the project's rows rather than adding to them", async () => {
		await seedProject("a-1");
		await scoreOneProject(t.prisma, "a-1", points, "run-1");
		const first = await rowsOf("a-1");
		await scoreOneProject(t.prisma, "a-1", points, "run-1");
		expect(await rowsOf("a-1")).toEqual(first);
	});

	it("writes every row of an 18,000-row project as given, one id each, a null record key kept", async () => {
		await t.prisma.projectTable.create({ data: { projectKey: "big-1", projectName: "Big" } });
		const scores: FieldScore[] = Array.from({ length: 18_000 }, (_, i) => ({
			granularProjectScoreId: "",
			projectKey: "big-1",
			recordTable: i % 600 === 0 ? "LandTable" : "StakeholderTable",
			recordKey: i % 600 === 0 ? null : `s-${Math.floor(i / 30)}`,
			fieldName: `Table.field${i % 30}`,
			pointsAvailable: 1 + (i % 4),
			isAwarded: i % 3 === 0,
			pointsAwarded: i % 3 === 0 ? 1 : 0,
		}));
		await insertScoreRows(t.prisma, "big-1", "run-9", scores);

		const rows = await t.prisma.projectScoreByFieldTable.findMany({ where: { projectKey: "big-1" } });
		expect(rows).toHaveLength(18_000);
		expect(new Set(rows.map((r) => r.granularProjectScoreId)).size).toBe(18_000);
		const shape = (r: { recordTable: string; recordKey: string | null; fieldName: string; pointsAvailable: number; isAwarded: boolean; pointsAwarded: number }) =>
			[r.recordTable, r.recordKey, r.fieldName, r.pointsAvailable, r.isAwarded, r.pointsAwarded].join("|");
		expect(rows.map(shape).sort()).toEqual(scores.map(shape).sort());
		expect(rows.every((r) => r.scoreRunId === "run-9")).toBe(true);
	});

	it("a graded row earns between 0 and what it offers, and the project's totals are its rows' sums", async () => {
		await seedProject("a-1");
		const half = Array.from({ length: WORD_CAPS["ProjectTable.projectDesc"] / 2 }, (_, i) => `w${i}`).join(" ");
		await t.prisma.projectTable.update({ where: { projectKey: "a-1" }, data: { projectDesc: half } });
		await scoreOneProject(t.prisma, "a-1", fieldPoints(new Map(), 10), "run-1");
		const rows = await t.prisma.projectScoreByFieldTable.findMany({
			where: { projectKey: "a-1" },
			select: { fieldName: true, isAwarded: true, pointsAwarded: true, pointsAvailable: true },
		});
		expect(rows.find((r) => r.fieldName === "ProjectTable.projectDesc")).toMatchObject({ isAwarded: true, pointsAwarded: 5, pointsAvailable: 10 });
		for (const r of rows) {
			expect(r.pointsAwarded, r.fieldName).toBeGreaterThanOrEqual(0);
			expect(r.pointsAwarded, r.fieldName).toBeLessThanOrEqual(r.pointsAvailable);
		}
		const project = await t.prisma.projectTable.findUniqueOrThrow({ where: { projectKey: "a-1" }, select: { scorePointsScored: true, scorePointsAvailable: true } });
		expect(project).toEqual({
			scorePointsScored: rows.reduce((n, r) => n + r.pointsAwarded, 0),
			scorePointsAvailable: rows.reduce((n, r) => n + r.pointsAvailable, 0),
		});
	});

	it("RECORD_KEY names each scored table's primary key as Postgres has it", async () => {
		const pks = await t.prisma.$queryRaw<{ table: string; column: string }[]>`
			SELECT tc.table_name AS "table", kcu.column_name AS "column"
			FROM information_schema.table_constraints tc
			JOIN information_schema.key_column_usage kcu ON kcu.constraint_name = tc.constraint_name AND kcu.table_name = tc.table_name
			WHERE tc.constraint_type = 'PRIMARY KEY' AND tc.table_name = ANY(${Object.keys(RECORD_KEY)}::text[])`;
		expect(Object.fromEntries(pks.map((p) => [p.table, p.column]))).toEqual(RECORD_KEY);
	});
});

// Postgres's own 40P01 on the project's first org update, raised once: the
// sequence counts outside the transaction a deadlock rolls back.
async function deadlockOnce() {
	await t.pglite.exec(`
		CREATE SEQUENCE deadlocks;
		CREATE FUNCTION deadlock_once() RETURNS trigger LANGUAGE plpgsql AS $$
		BEGIN
			IF nextval('deadlocks') = 1 THEN RAISE EXCEPTION 'deadlock detected' USING ERRCODE = '40P01'; END IF;
			RETURN NEW;
		END $$;
		CREATE TRIGGER deadlock_once BEFORE UPDATE ON "OrganizationTable" FOR EACH ROW EXECUTE FUNCTION deadlock_once();`);
}

describe("scoreOneProject under a deadlock", () => {
	afterEach(async () => {
		vi.restoreAllMocks();
		await t.pglite.exec(`DROP TRIGGER IF EXISTS deadlock_once ON "OrganizationTable"; DROP FUNCTION IF EXISTS deadlock_once; DROP SEQUENCE IF EXISTS deadlocks;`);
	});

	// Scored once, then a record lost and the org scored since (its flag clear),
	// so the rescore writes different rows and marks the org again.
	async function scoredThenChanged() {
		await seedProject("a-1");
		await scoreOneProject(t.prisma, "a-1", points, "run-1");
		await t.prisma.cropTable.update({ where: { cropKey: "a-1-c1" }, data: { deletedAt: new Date() } });
		await t.prisma.organizationTable.update({ where: { organizationKey: "o-a-1" }, data: { scoreOrgFlag: false } });
	}
	const aggregateOf = async (projectKey: string) => {
		const p = await t.prisma.projectTable.findUniqueOrThrow({ where: { projectKey } });
		return { scorePointsScored: p.scorePointsScored, scorePointsAvailable: p.scorePointsAvailable };
	};
	const tallyOf = async (projectKey: string) => {
		const rows = await t.prisma.projectScoreByFieldTable.findMany({ where: { projectKey } });
		return {
			scorePointsScored: rows.reduce((n, r) => n + r.pointsAwarded, 0),
			scorePointsAvailable: rows.reduce((n, r) => n + r.pointsAvailable, 0),
		};
	};

	it("a failed score leaves the project's rows, its aggregate and its org as they were", async () => {
		await scoredThenChanged();
		const before = { rows: await rowsOf("a-1"), aggregate: await aggregateOf("a-1") };
		await deadlockOnce();

		await expect(scoreOneProject(t.prisma, "a-1", points, "run-1")).rejects.toThrow(/deadlock detected/);

		expect(await rowsOf("a-1")).toEqual(before.rows);
		expect(await aggregateOf("a-1")).toEqual(before.aggregate);
		expect(await tallyOf("a-1")).toEqual(before.aggregate);
		expect((await t.prisma.organizationTable.findUniqueOrThrow({ where: { organizationKey: "o-a-1" } })).scoreOrgFlag).toBe(false);
	});

	it("a deadlock is retried, and the retry writes the whole score", async () => {
		vi.spyOn(console, "warn").mockImplementation(() => {});
		await scoredThenChanged();
		const before = await rowsOf("a-1");
		await deadlockOnce();

		await withRetry(() => scoreOneProject(t.prisma, "a-1", points, "run-1"), "score a-1");

		const after = await rowsOf("a-1");
		expect(after.some((r) => r.recordTable === "CropTable" && r.recordKey !== null)).toBe(false);
		expect(after).not.toEqual(before);
		expect(await tallyOf("a-1")).toEqual(await aggregateOf("a-1"));
		expect((await t.prisma.organizationTable.findUniqueOrThrow({ where: { organizationKey: "o-a-1" } })).scoreOrgFlag).toBe(true);
	});
});

async function seedOrgs() {
	const db = t.prisma;
	await db.organizationTable.create({ data: { organizationKey: "p-eden", organizationName: "Eden", scoreOrgFlag: true } });
	for (const k of ["a-eden", "c-eden"])
		await db.organizationTable.create({ data: { organizationKey: k, organizationName: k, organizationParentKey: "p-eden", scoreOrgFlag: true } });
	const project = (projectKey: string, scoreProject: number | null, scorePointsScored: number | null, scorePointsAvailable: number | null) =>
		db.projectTable.create({ data: { projectKey, projectName: projectKey, scoreProject, scorePointsScored, scorePointsAvailable } });
	await project("a-1", 0.5, 5, 10);
	await project("c-2", 0.75, 3, 4);
	await project("c-3", null, null, null);
	const link = (stakeholderKey: string, organizationKey: string, projectKey: string) =>
		db.stakeholderTable.create({ data: { stakeholderKey, organizationKey, projectKey, parentKey: projectKey, parentTable: "projectTable", stakeholderCategory: "developer_ish" } });
	await link("s1", "a-eden", "a-1");
	await link("s2", "c-eden", "c-2");
	await link("s3", "c-eden", "c-3");
	await link("s4", "a-eden", "c-2");
	await db.plantingTable.create({ data: { plantingKey: "t1", projectKey: "c-2", parentKey: "c-2", parentTable: "projectTable", plantedQty: 40 } });
	await db.plantingTable.create({ data: { plantingKey: "t2", projectKey: "c-3", parentKey: "c-3", parentTable: "projectTable", plantedQty: 2 } });
}

const inputsOf = (organizationKey: string) =>
	t.prisma.orgScoreInputTable.findMany({ where: { organizationKey }, orderBy: { projectKey: "asc" } });

describe("scoreOneOrg: each org keeps what it averaged", () => {
	it("writes one input per linked project, as averaged, stamped with the org's own scoring time", async () => {
		await seedOrgs();
		await scoreOneOrg(t.prisma, "p-eden", "run-1");
		const org = await t.prisma.organizationTable.findUniqueOrThrow({ where: { organizationKey: "p-eden" } });
		const inputs = await inputsOf("p-eden");

		expect(inputs.map((i) => ({ ...i, scoreProject: i.scoreProject === null ? null : Number(i.scoreProject) }))).toEqual([
			{ organizationKey: "p-eden", projectKey: "a-1", viaOrganizationKeys: ["a-eden"], scoreProject: 0.5, scorePointsScored: 5, scorePointsAvailable: 10, plantedQty: 0, scoredAt: org.scoreLastUpdatedAt, scoreRunId: "run-1" },
			{ organizationKey: "p-eden", projectKey: "c-2", viaOrganizationKeys: ["a-eden", "c-eden"], scoreProject: 0.75, scorePointsScored: 3, scorePointsAvailable: 4, plantedQty: 40, scoredAt: org.scoreLastUpdatedAt, scoreRunId: "run-1" },
			{ organizationKey: "p-eden", projectKey: "c-3", viaOrganizationKeys: ["c-eden"], scoreProject: null, scorePointsScored: null, scorePointsAvailable: null, plantedQty: 2, scoredAt: org.scoreLastUpdatedAt, scoreRunId: "run-1" },
		]);
		// The stored numbers are the inputs' own: the mean of the scored weighted by points available, the planted sum of all.
		expect(Number(org.scoreOrgPreClaim)).toBeCloseTo((0.5 * 10 + 0.75 * 4) / 14, 12);
		expect(org.scoreSumPlantedQty).toBe(42);
		expect(org.scorePointsScored).toBe(8);
	});

	it("a rescore replaces the inputs whole: a project unlinked since is gone, not kept", async () => {
		await seedOrgs();
		await scoreOneOrg(t.prisma, "p-eden", "run-1");
		await t.prisma.stakeholderTable.updateMany({ where: { projectKey: "c-3" }, data: { deletedAt: new Date() } });
		await scoreOneOrg(t.prisma, "p-eden", "run-1");
		expect((await inputsOf("p-eden")).map((i) => i.projectKey)).toEqual(["a-1", "c-2"]);
	});

	it("a child writes no inputs, and drops any it held as a top-level org", async () => {
		await seedOrgs();
		await t.prisma.orgScoreInputTable.create({
			data: { organizationKey: "a-eden", projectKey: "a-1", viaOrganizationKeys: ["a-eden"], scoredAt: new Date("2026-10-01") },
		});
		await scoreOneOrg(t.prisma, "a-eden", "run-1");
		expect(await inputsOf("a-eden")).toEqual([]);
	});

	it("an org with no linked project writes none and scores null, not 0", async () => {
		await t.prisma.organizationTable.create({ data: { organizationKey: "a-lone", organizationName: "Lone" } });
		await scoreOneOrg(t.prisma, "a-lone", "run-1");
		expect(await inputsOf("a-lone")).toEqual([]);
		expect(await t.prisma.organizationTable.findUniqueOrThrow({ where: { organizationKey: "a-lone" }, select: { scoreOrgPreClaim: true, scoreOrgFinal: true, scoreCohort: true } })).toEqual({
			scoreOrgPreClaim: null,
			scoreOrgFinal: null,
			scoreCohort: null,
		});
	});
});
