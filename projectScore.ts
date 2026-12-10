import crypto from "node:crypto";
import type { PrismaClient } from "$parent/prisma/generated/prisma-postgres/client.js";
import { currentClaims } from "./orgScore.js";

export type ScoreDb = Pick<
	PrismaClient,
	| "projectTable"
	| "landTable"
	| "cropTable"
	| "plantingTable"
	| "miscTable"
	| "stakeholderTable"
	| "organizationTable"
	| "claimTable"
	| "surveyTable"
	| "sourceTable"
	| "projectScoreByFieldTable"
	| "$transaction"
	| "$queryRaw"
	| "$executeRaw"
>;

/** Points a field is worth; 0 means it is not scored at all. */
export type FieldPoints = (fieldName: string) => number;

/** Keys, stamps, authorship, pipeline bookkeeping, the row's own `score*`
 * columns and its serving flags: not transparency signals. A score column
 * counted as a field makes a rescore depend on whether the row was scored
 * before. */
export function isSystemField(fieldName: string): boolean {
	return (
		fieldName.endsWith("Key") ||
		fieldName.endsWith("At") ||
		fieldName.endsWith("By") ||
		fieldName.startsWith("score") ||
		fieldName === "isPublic" ||
		fieldName === "isParent" ||
		fieldName === "platformId" ||
		fieldName === "runId" ||
		fieldName === "linkStatus" ||
		fieldName === "randomJson" ||
		// Where the map read each value, not a value the platform disclosed.
		fieldName === "provenance" ||
		fieldName === "errored" ||
		fieldName === "created" ||
		fieldName === "updated" ||
		fieldName === "duplicated" ||
		fieldName === "errorMessage" ||
		fieldName === "parentTable" ||
		fieldName === "parentKey"
	);
}

/** The matrix's weight, `defaultPoints` for any other field, 0 for a system field. */
export function fieldPoints(
	matrix: Map<string, number>,
	defaultPoints: number,
): FieldPoints {
	return (fieldName) =>
		isSystemField(fieldName) ? 0 : (matrix.get(fieldName) ?? defaultPoints);
}

export type FieldScore = {
	granularProjectScoreId: string;
	projectKey: string;
	recordTable: string;
	/** Null when the project has no record in the table: the points one record would have offered. */
	recordKey: string | null;
	pointsAwarded: number;
	fieldName: string;
	isAwarded: boolean;
	pointsAvailable: number;
};

/** Each scored table's primary key: what a by-field row names its record by. */
export const RECORD_KEY: Record<string, string> = {
	ProjectTable: "projectKey",
	LandTable: "landKey",
	PolygonTable: "polygonKey",
	CropTable: "cropKey",
	SpeciesTable: "speciesName",
	PlantingTable: "plantingKey",
	MiscTable: "polyKey",
	StakeholderTable: "stakeholderKey",
	OrganizationTable: "organizationKey",
	ClaimTable: "claimKey",
	SurveyTable: "plotKey",
	SourceTable: "sourceKey",
};

/**
 * What one record of each scored table offers: the columns a platform or the
 * organization itself can fill. A column ReTreever fills is never listed: a
 * geocoded organization coordinate, a category it assigns, a key, a stamp.
 * A table with no record still offers these once, unscored, so missing data
 * costs points. `SourceTable` is not here: it is scored by `BONUSABLE`.
 */
export const OFFERED: Record<string, readonly string[]> = {
	ProjectTable: ["projectName", "projectDesc", "projectSlug", "projectEndDt", "projectStartDt"],
	LandTable: ["landName", "hectares", "latitude", "longitude", "landDesc", "preparation"],
	PolygonTable: ["landName", "geometry", "polygonNotes", "type", "hectaresCalc", "centroid"],
	// speciesName is the species the join links the crop to; recordsOf sets it on the crop.
	CropTable: ["cropName", "speciesName", "seedInfo", "cropStock", "cropDesc", "speciesSource"],
	// Not speciesName: it is the crop's 5 points already.
	SpeciesTable: ["commonName", "scientificName", "type", "family", "reference"],
	PlantingTable: ["plantedQty", "allocatedQty", "units", "unitType", "pricePerUnit", "currency", "pricePerUnitUSD", "plantingDt"],
	// The four `…Id` fields are ReTreever's reading of the `…Source` beside each; they stay offered on purpose.
	MiscTable: [
		"survivalRatePct", "ratePerTree", "restorationTypeId", "employmentQty", "employmentQtyDesc", "reviews",
		"liabilityCauseId", "liabilityCauseSource", "motivationId", "motivationSource", "restorationTypeSource",
		"treatmentTypeId", "treatmentTypeSource", "liabilityDt",
	],
	StakeholderTable: ["stakeholderCategory"],
	OrganizationTable: [
		"organizationName", "organizationSlug", "contactName", "contactEmail", "contactPhone", "address", "website",
		"organizationDesc", "treeCapAnnualQty",
	],
	// What the claim states. Its category and scope are labels the claims desk assigns.
	ClaimTable: ["claimQty", "claimHectares", "claimSites", "claimDt"],
	SurveyTable: ["plotCenter", "qualityPct", "radius", "isQualityPass"],
};

/**
 * The free-text fields that earn by how much they say: a text earns its share
 * of the cap in words, rounded up, and the cap earns all. Each cap is dev's
 * 90th percentile of the field's filled values, all platforms, 26 Nov 2026.
 * Any other field is whole or nothing.
 */
export const WORD_CAPS: Readonly<Record<string, number>> = {
	"ProjectTable.projectDesc": 310,
	"LandTable.landDesc": 170,
	"OrganizationTable.organizationDesc": 250,
	"CropTable.cropDesc": 100,
	"SourceTable.sourceDesc": 30,
};

function recordKeyOf(tableName: string, record: object): string {
	const column = RECORD_KEY[tableName];
	const key = column ? (record as Record<string, unknown>)[column] : undefined;
	if (typeof key !== "string" || key === "")
		throw new Error(`${tableName}: a scored record without its ${column ?? "primary key"}`);
	return key;
}

export type Records = Record<string, object[]>;

/** Words a platform fills a required box with when it has nothing to say.
 * Text with no letter or digit at all ("-", "...", "[]") is caught apart. */
export const PLACEHOLDER_TEXT: ReadonlySet<string> = new Set([
	"n/a", "na", "null", "none", "unknown", "undefined", "nan", "nil",
	"tbd", "tba", "not available", "not specified", "not provided",
]);

/** Text with its tags and `&nbsp;` read as spaces, so markup alone says nothing; no other entity is decoded. */
export const unmarked = (text: string): string => text.replace(/<[^>]+>|&nbsp;/g, " ");

/** A coordinate of exactly 0 is Null Island: the default, not a place. */
const COORDINATE_FIELDS = new Set(["latitude", "longitude"]);
/** A size of 0 or less measures nothing. Not `hectaresCalc`: it is derived
 * from the geometry, rounded to 0.1, so a real sliver reads 0.0. */
const SIZE_FIELDS = new Set(["hectares", "radius"]);

type Ring = number[][];

/** Planar shoelace area in square degrees: only its sign of > 0 is read. */
function ringArea(ring: Ring): number {
	let sum = 0;
	for (let i = 0; i < ring.length; i++) {
		const [x1, y1] = ring[i].map(Number);
		const [x2, y2] = ring[(i + 1) % ring.length].map(Number);
		sum += x1 * y2 - x2 * y1;
	}
	return Number.isFinite(sum) ? Math.abs(sum) / 2 : 0;
}

const outerRings = (g: Record<string, unknown>): Ring[] => {
	const coords = g.coordinates;
	if (!Array.isArray(coords)) return [];
	if (g.type === "Polygon") return coords.slice(0, 1) as Ring[];
	if (g.type === "MultiPolygon") return (coords as Ring[][]).map((p) => p?.[0]).filter(Array.isArray);
	return [];
};

/** A Polygon or MultiPolygon (bare, or in a Feature, FeatureCollection or
 * GeometryCollection) whose outer ring encloses area: anything else, `{}`
 * and a point included, proves no site. */
export function isRealPolygon(value: unknown): boolean {
	let g = value;
	if (typeof g === "string") {
		try {
			g = JSON.parse(g);
		} catch {
			return false;
		}
	}
	if (!g || typeof g !== "object") return false;
	const o = g as Record<string, unknown>;
	if (o.type === "Feature") return isRealPolygon(o.geometry);
	if (o.type === "FeatureCollection") return Array.isArray(o.features) && o.features.some(isRealPolygon);
	if (o.type === "GeometryCollection") return Array.isArray(o.geometries) && o.geometries.some(isRealPolygon);
	return outerRings(o).some((r) => Array.isArray(r) && r.length >= 3 && ringArea(r) > 0);
}

const asNumber = (value: unknown): number | null =>
	typeof value === "number"
		? value
		: value && typeof value === "object" && "toNumber" in value && typeof value.toNumber === "function"
			? Number(value.toNumber())
			: null;

/**
 * Whether a field holds a value, by its type: null, blank, markup-only or placeholder
 * text (measured on dev 12 Nov: "[]", "...", "-", "n/a"), an empty object or list, an invalid date, a non-finite number, a
 * coordinate of 0 or a size of 0 or less is not one, and `geometry` is one
 * only as a real polygon. Booleans always are.
 */
export function populated(fieldName: string, value: unknown): boolean {
	if (value === null || value === undefined) return false;
	if (fieldName === "geometry") return isRealPolygon(value);
	if (typeof value === "string") {
		const text = unmarked(value).trim().toLowerCase();
		return /[\p{L}\p{N}]/u.test(text) && !PLACEHOLDER_TEXT.has(text);
	}
	if (value instanceof Date) return !Number.isNaN(value.getTime());
	const n = asNumber(value);
	if (n !== null) {
		if (!Number.isFinite(n)) return false;
		if (COORDINATE_FIELDS.has(fieldName)) return n !== 0;
		if (SIZE_FIELDS.has(fieldName)) return n > 0;
		return true;
	}
	if (Array.isArray(value)) return value.length > 0;
	if (typeof value === "object") return Object.keys(value).length > 0;
	return true;
}

const wordsIn = (text: string): number => unmarked(text).split(/\s+/).filter((w) => /[\p{L}\p{N}]/u.test(w)).length;

/** What a field of `recordTable` earns of its `points`: 0 unless `populated`, a capped text its share in words. */
export function earned(recordTable: string, fieldName: string, value: unknown, points: number): number {
	if (!populated(fieldName, value)) return 0;
	const cap = WORD_CAPS[`${recordTable}.${fieldName}`];
	if (cap === undefined || typeof value !== "string") return points;
	return Math.ceil((points * Math.min(wordsIn(value), cap)) / cap);
}

function fieldScore(
	projectKey: string,
	recordTable: string,
	recordKey: string | null,
	field: string,
	pointsAwarded: number,
	pointsAvailable: number,
): FieldScore {
	const isAwarded = pointsAwarded > 0;
	const fieldName = `${recordTable}.${field}`;
	return {
		granularProjectScoreId: crypto.randomUUID(),
		projectKey,
		recordTable,
		recordKey,
		pointsAwarded,
		fieldName,
		isAwarded,
		pointsAvailable,
	};
}

/** Tier 1 over every table: one row per offered field per record, named
 * `Table.field` and naming its record; it earns what `earned` gives. A table with
 * no record offers one record's worth, unscored, under a null key. Pure. */
export function fieldScores(
	projectKey: string,
	tables: Records,
	points: FieldPoints,
): FieldScore[] {
	const out: FieldScore[] = [];
	for (const [tableName, records] of Object.entries(tables)) {
		const offered = OFFERED[tableName];
		if (!offered) throw new Error(`${tableName}: not a scored table`);
		const fields = offered.filter((f) => points(f) > 0);
		for (const record of records.length > 0 ? (records as Record<string, unknown>[]) : [null]) {
			const recordKey = record ? recordKeyOf(tableName, record) : null;
			for (const f of fields)
				out.push(fieldScore(projectKey, tableName, recordKey, f, earned(tableName, f, record?.[f], points(f)), points(f)));
		}
	}
	return out;
}

/** A table scored on a few baseline fields, where a further record can only
 * add. Its `RECORD_KEY` breaks ties; `capBy` lets one record per distinct value count. */
export type Bonusable = {
	baseline: readonly string[];
	capBy?: string;
};

/** Each table listed here moves every project's rank when it joins: switch
 * one on with a full rescore, never in passing. */
export const BONUSABLE: Record<string, Bonusable> = {
	SourceTable: {
		baseline: [
			"url",
			"urlType",
			"disclosureType",
			"sourceDesc",
			"sourceCredit",
			"stakeholderCategoryId",
		],
		// A gallery scrape is a hundred photos of one kind; counted each, volume
		// would buy the score.
		capBy: "urlType",
	},
};

/**
 * Tier 1 for a bonusable table. The baseline record counts every baseline
 * field, filled or not — with no record, every one is available and unscored,
 * and its row names the table and no key. Each further record adds only what
 * its baseline fields earn, to awarded and available alike. No other column of
 * the table is ever a field. Pure.
 *
 * The baseline is the record that earns the most points: SourceTable has no
 * creation order, so "first" has to mean something, and the fullest record is
 * the one a project is fairly judged by.
 */
export function bonusableScores(
	projectKey: string,
	tableName: string,
	records: object[],
	rule: Bonusable,
	points: FieldPoints,
): FieldScore[] {
	const fields = rule.baseline.filter((f) => points(f) > 0);
	const ranked = (records as Record<string, unknown>[])
		.map((record) => ({
			record,
			filled: fields.reduce((sum, f) => sum + earned(tableName, f, record[f], points(f)), 0),
			key: recordKeyOf(tableName, record),
		}))
		.sort((a, b) => b.filled - a.filled || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
		.map(({ record }) => record);

	const seen = new Set<string>();
	const counted = rule.capBy
		? ranked.filter((record) => {
				const group = String(record[rule.capBy as string] ?? "");
				if (seen.has(group)) return false;
				seen.add(group);
				return true;
			})
		: ranked;

	const [baseline, ...bonus] = counted;
	const baselineKey = baseline ? recordKeyOf(tableName, baseline) : null;
	const out = fields.map((f) =>
		fieldScore(projectKey, tableName, baselineKey, f, earned(tableName, f, baseline?.[f], points(f)), points(f)),
	);
	for (const record of bonus) {
		const recordKey = recordKeyOf(tableName, record);
		for (const f of fields) {
			// Offered only what it earns, so a short caption on a further source can never lower the score.
			const e = earned(tableName, f, record[f], points(f));
			if (e > 0) out.push(fieldScore(projectKey, tableName, recordKey, f, e, e));
		}
	}
	return out;
}

/** Tier 1 for one project: a bonusable table by its rule, every other table
 * by every offered field of every record. Pure. */
export function projectFieldScores(
	projectKey: string,
	tables: Records,
	points: FieldPoints,
): FieldScore[] {
	return Object.entries(tables).flatMap(([tableName, records]) => {
		const rule = BONUSABLE[tableName];
		return rule
			? bonusableScores(projectKey, tableName, records, rule, points)
			: fieldScores(projectKey, { [tableName]: records }, points);
	});
}

/**
 * The live records of `keys`, by table; a table with none is an empty list. A
 * soft-deleted record, or a soft-deleted polygon under a live land, is not a
 * record. Sources are read by `SourceTable.projectKey`: ProjectTable's
 * many-to-many relation to them is empty. An organization is one a live
 * stakeholder names, once however many name it; a claim is one of those
 * organizations' current claims, the same ones their disclosure ratio reads;
 * a species is one a crop is linked to.
 */
export async function recordsOf(db: ScoreDb, keys: string[]): Promise<Records> {
	const of = { projectKey: { in: keys }, deletedAt: null };
	const [lands, crops, plantings, misc, stakeholders, surveys, sources] =
		await Promise.all([
			db.landTable.findMany({
				where: of,
				include: { PolygonTable: { where: { deletedAt: null } } },
			}),
			db.cropTable.findMany({ where: of, include: { SpeciesTable: { where: { deletedAt: null } } } }),
			db.plantingTable.findMany({ where: of }),
			db.miscTable.findMany({ where: of }),
			db.stakeholderTable.findMany({ where: of }),
			db.surveyTable.findMany({ where: of }),
			db.sourceTable.findMany({ where: of }),
		]);
	const organizations = await db.organizationTable.findMany({
		where: { organizationKey: { in: [...new Set(stakeholders.map((s) => s.organizationKey))].sort() }, deletedAt: null },
	});
	const current = organizations.length > 0 ? await currentClaims(db, organizations.map((o) => o.organizationKey)) : [];
	const claims = current.length > 0 ? await db.claimTable.findMany({ where: { claimKey: { in: current.map((c) => c.claimKey) } } }) : [];
	const species = new Map(crops.flatMap((c) => c.SpeciesTable).map((s) => [s.speciesName, s]));
	return {
		LandTable: lands.map(({ PolygonTable: _, ...land }) => land),
		PolygonTable: lands.flatMap((l) => l.PolygonTable),
		CropTable: crops.map(({ SpeciesTable: linked, ...crop }) => ({ ...crop, speciesName: linked[0]?.speciesName ?? null })),
		SpeciesTable: [...species.values()],
		PlantingTable: plantings,
		MiscTable: misc,
		StakeholderTable: stakeholders,
		OrganizationTable: organizations,
		ClaimTable: claims,
		SurveyTable: surveys,
		SourceTable: sources,
	};
}

/**
 * Writes a project's by-field rows in one statement of column arrays. A row
 * names its record and field by index into two short lists, and the ids are
 * made by Postgres: 18,000 rows cross the wire as about a tenth of what
 * `createMany` sends, which is what a thin uplink spends its transaction on.
 */
export async function insertScoreRows(
	tx: Pick<ScoreDb, "$executeRaw">,
	projectKey: string,
	scoreRunId: string,
	scores: FieldScore[],
): Promise<void> {
	if (scores.length === 0) return;
	const index = <T>(of: (s: FieldScore) => T, key: (v: T) => string) => {
		const at = new Map<string, number>();
		const values: T[] = [];
		const rows = scores.map((s) => {
			const v = of(s);
			const k = key(v);
			if (!at.has(k)) at.set(k, values.push(v) - 1);
			return at.get(k) as number;
		});
		return { values, rows };
	};
	const records = index(
		(s) => ({ table: s.recordTable, key: s.recordKey }),
		(r) => JSON.stringify([r.table, r.key]),
	);
	const fields = index((s) => s.fieldName, (f) => f);
	await tx.$executeRaw`
		INSERT INTO "ProjectScoreByFieldTable"
			("granularProjectScoreId", "projectKey", "recordTable", "recordKey", "fieldName",
			 "pointsAvailable", "isAwarded", "pointsAwarded", "scoreRunId")
		SELECT gen_random_uuid()::text, ${projectKey}, rec."table", rec."key", fld."name",
			r."available", r."awarded", r."points", ${scoreRunId}
		FROM unnest(${records.rows}::int[], ${fields.rows}::int[], ${scores.map((s) => s.pointsAvailable)}::int[],
			${scores.map((s) => s.isAwarded)}::boolean[], ${scores.map((s) => s.pointsAwarded)}::int[])
			AS r("rec", "fld", "available", "awarded", "points")
		JOIN unnest(${records.values.map((r) => r.table)}::text[], ${records.values.map((r) => r.key)}::text[])
			WITH ORDINALITY AS rec("table", "key", "at") ON rec."at" = r."rec" + 1
		JOIN unnest(${fields.values}::text[]) WITH ORDINALITY AS fld("name", "at") ON fld."at" = r."fld" + 1`;
}

/**
 * Tier 2 for one project: its own row plus its own records, one by-field row
 * per field per record, each stamped with the run that wrote it. A project
 * is 1:1 with the platform's record, so there is nothing above or below it
 * to score over.
 */
export async function scoreOneProject(
	db: ScoreDb,
	projectKey: string,
	points: FieldPoints,
	scoreRunId: string,
): Promise<void> {
	const project = await db.projectTable.findUnique({ where: { projectKey } });
	if (!project) return;

	const scores = projectFieldScores(
		projectKey,
		{ ProjectTable: [project], ...(await recordsOf(db, [projectKey])) },
		points,
	);

	const scorePointsAvailable = scores.reduce((sum, s) => sum + s.pointsAvailable, 0);
	const scorePointsScored = scores.reduce((sum, s) => sum + s.pointsAwarded, 0);
	// One transaction: a deadlock on an org another worker shares must not leave
	// the field rows new and the project's own score old. The waits are for a
	// pool its workers' parallel reads keep busy, past Prisma's 2 s default.
	await db.$transaction(
		async (tx) => {
			await tx.projectScoreByFieldTable.deleteMany({ where: { projectKey } });
			await insertScoreRows(tx, projectKey, scoreRunId, scores);
			// An org scores the mean of its projects, so every org on this one is
			// stale now. Skipping rows already flagged keeps a --full run from
			// rewriting a busy org once per project.
			await tx.organizationTable.updateMany({
				where: {
					deletedAt: null,
					OR: [{ scoreOrgFlag: false }, { scoreOrgFlag: null }],
					stakeholderTables: { some: { projectKey, deletedAt: null } },
				},
				data: { scoreOrgFlag: true },
			});
			await tx.projectTable.update({
				where: { projectKey },
				data: {
					scoreProject:
						scorePointsAvailable > 0 ? scorePointsScored / scorePointsAvailable : 0,
					scorePointsAvailable,
					scorePointsScored,
					scoreLastUpdatedAt: new Date(),
					scoreProjectFlag: false,
				},
			});
		},
		{ maxWait: 30_000, timeout: 30_000 },
	);
}
