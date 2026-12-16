import type { PrismaClient } from "$parent/prisma/generated/prisma-postgres/client.js";
import { ALL_GROUP, MIN_CATEGORY_GROUP } from "./orgScore.js";
import { clustersOf, runPairs } from "./projectClusters.js";

export type SnapshotDb = Pick<PrismaClient, "$transaction" | "$executeRaw" | "$executeRawUnsafe" | "$queryRaw" | "scoreSnapshotTable" | "scoreRunTable">;

/**
 * How long one statement of the snapshot may run. Dev cancels any statement at 2 minutes for the scorer's role; on
 * 16 Dec 2026, at 22,382 projects, the org insert took 125-130 s (the project insert 29-33 s) and the run died
 * there. The org insert grows with projects x fields and already spills its aggregates to disk, so 30 minutes
 * leaves room for 150,000 projects (about 14 minutes at the rate measured, if it grows in step).
 */
export const SNAPSHOT_STATEMENT_TIMEOUT_MS = 30 * 60_000;

/** The client's own per-query limit, which must outlast the database's or it cuts the snapshot off first. */
export const SNAPSHOT_CLIENT_TIMEOUT_MS = SNAPSHOT_STATEMENT_TIMEOUT_MS + 60_000;

const ranOutOfTime = (e: unknown) => /57014|statement timeout|query read timeout/i.test(`${(e as Error)?.message ?? ""} ${JSON.stringify((e as { meta?: unknown })?.meta ?? "")}`);

/** One attribute's points on a line; a line's fields add up to it exactly. */
export type BreakdownField = { fieldName: string; awarded: number; available: number };

/** One recordTable's by-field points summed, as the public tally groups them, with the attributes that make it up. */
export type BreakdownLine = { recordTable: string; awarded: number; available: number; fields: BreakdownField[] };

// Each source yields one row per (key, recordTable, fieldName): the field's
// points, and the points its recordTable's line stands for, worked out apart
// from the fields so breakdownOf can check the two add up.
// A project's by-field rows grouped by recordTable and field; an org's over the
// projects it averaged that carry a score, which is the N its "mean of N" names.
const PROJECT_LINES = `
	SELECT "projectKey" AS key, "recordTable", "fieldName",
		SUM("pointsAwarded")::int AS awarded, SUM("pointsAvailable")::int AS available,
		SUM(SUM("pointsAwarded")) OVER (PARTITION BY "projectKey", "recordTable")::int AS "lineAwarded",
		SUM(SUM("pointsAvailable")) OVER (PARTITION BY "projectKey", "recordTable")::int AS "lineAvailable"
	FROM "ProjectScoreByFieldTable"
	GROUP BY "projectKey", "recordTable", "fieldName"`;

// A folded input row stands for the scored live members of its fold component
// ($4 keys, $5 their roots) that the org links, as foldClusters averaged them:
// each table's line is their mean, in whole points shared out by largest
// remainder so the lines add up to Math.round of the mean total, the points
// the row stored. An unfolded row is its own project's lines. Inside a line the
// same largest-remainder rule shares the line's whole points among its fields,
// by their summed points, so the fields add up to the line and never move it.
// A row standing for one project (n = 1) shares out nothing: its lines are that
// member's own (`sole`: a fold cut down to one member may not be the row's project), so they are summed straight from `pf`, the by-field table
// grouped once. Only a row standing for several projects goes through the
// share windows; joining the raw by-field rows per org-project pair was the
// 14.7M-row step that spilled to disk.
const ORG_LINES = `
	WITH comp AS (SELECT * FROM unnest($4::text[], $5::text[]) AS c(key, root)),
	members AS (
		SELECT i."organizationKey", i."projectKey", m.key AS member
		FROM "OrgScoreInputTable" i
		JOIN comp k ON k.key = i."projectKey"
		JOIN comp m ON m.root = k.root
		WHERE i."scoreProject" IS NOT NULL
		  AND EXISTS (SELECT 1 FROM "ProjectTable" p WHERE p."projectKey" = m.key AND p."deletedAt" IS NULL AND p."scoreProject" IS NOT NULL)
		  -- Linked by the subtree: every subtree org that links a project is in some input row's via.
		  AND EXISTS (
			SELECT 1 FROM "StakeholderTable" st
			JOIN "OrgScoreInputTable" j ON j."organizationKey" = i."organizationKey" AND st."organizationKey" = ANY(j."viaOrganizationKeys")
			WHERE st."projectKey" = m.key AND st."deletedAt" IS NULL
		  )
		UNION ALL
		SELECT i."organizationKey", i."projectKey", i."projectKey"
		FROM "OrgScoreInputTable" i
		WHERE i."scoreProject" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM comp k WHERE k.key = i."projectKey")
	),
	sizes AS (SELECT "organizationKey", "projectKey", COUNT(*)::int AS n, MIN(member) AS sole FROM members GROUP BY 1, 2),
	pf AS (
		SELECT "projectKey", "recordTable", "fieldName", SUM("pointsAwarded")::int AS s, SUM("pointsAvailable")::int AS v
		FROM "ProjectScoreByFieldTable" GROUP BY 1, 2, 3
	),
	solox AS (
		SELECT z."organizationKey", f."recordTable", f."fieldName", SUM(f.s)::int AS s, SUM(f.v)::int AS v
		FROM sizes z
		JOIN pf f ON f."projectKey" = z.sole
		WHERE z.n = 1
		GROUP BY 1, 2, 3
	),
	fsums AS (
		SELECT m."organizationKey", m."projectKey", f."recordTable", f."fieldName", SUM(f.s)::int AS s, SUM(f.v)::int AS v
		FROM members m
		JOIN sizes z USING ("organizationKey", "projectKey")
		JOIN pf f ON f."projectKey" = m.member
		WHERE z.n > 1
		GROUP BY 1, 2, 3, 4
	),
	sums AS (
		SELECT "organizationKey", "projectKey", "recordTable", SUM(s)::int AS s, SUM(v)::int AS v
		FROM fsums GROUP BY 1, 2, 3
	),
	shares AS (
		SELECT u."organizationKey", u."projectKey", u."recordTable", z.n,
			u.s / z.n + (ROW_NUMBER() OVER (PARTITION BY u."organizationKey", u."projectKey" ORDER BY u.s % z.n DESC, u."recordTable")
				<= (2 * SUM(u.s) OVER w + z.n) / (2 * z.n) - SUM(u.s / z.n) OVER w)::int AS s_share,
			u.v / z.n + (ROW_NUMBER() OVER (PARTITION BY u."organizationKey", u."projectKey" ORDER BY u.v % z.n DESC, u."recordTable")
				<= (2 * SUM(u.v) OVER w + z.n) / (2 * z.n) - SUM(u.v / z.n) OVER w)::int AS v_share
		FROM sums u
		JOIN sizes z USING ("organizationKey", "projectKey")
		WINDOW w AS (PARTITION BY u."organizationKey", u."projectKey")
	),
	fshares AS (
		SELECT f."organizationKey", f."projectKey", f."recordTable", f."fieldName", h.s_share, h.v_share,
			f.s / h.n + (ROW_NUMBER() OVER (PARTITION BY f."organizationKey", f."projectKey", f."recordTable" ORDER BY f.s % h.n DESC, f."fieldName")
				<= h.s_share - SUM(f.s / h.n) OVER t)::int AS s_field,
			f.v / h.n + (ROW_NUMBER() OVER (PARTITION BY f."organizationKey", f."projectKey", f."recordTable" ORDER BY f.v % h.n DESC, f."fieldName")
				<= h.v_share - SUM(f.v / h.n) OVER t)::int AS v_field
		FROM fsums f
		JOIN shares h USING ("organizationKey", "projectKey", "recordTable")
		WINDOW t AS (PARTITION BY f."organizationKey", f."projectKey", f."recordTable")
	),
	lines AS (
		SELECT "organizationKey", "recordTable", SUM(s)::int AS awarded, SUM(v)::int AS available
		FROM (
			SELECT "organizationKey", "recordTable", s_share AS s, v_share AS v FROM shares
			UNION ALL
			SELECT "organizationKey", "recordTable", s, v FROM solox
		) u GROUP BY 1, 2
	)
	SELECT x."organizationKey" AS key, x."recordTable", x."fieldName", x.awarded, x.available, l.awarded AS "lineAwarded", l.available AS "lineAvailable"
	FROM (
		SELECT "organizationKey", "recordTable", "fieldName", SUM(s)::int AS awarded, SUM(v)::int AS available
		FROM (
			SELECT "organizationKey", "recordTable", "fieldName", s_field AS s, v_field AS v FROM fshares
			UNION ALL
			SELECT "organizationKey", "recordTable", "fieldName", s, v FROM solox
		) u GROUP BY 1, 2, 3
	) x
	JOIN lines l USING ("organizationKey", "recordTable")`;

// `exact` is false when any line's fields do not add up to the line.
const breakdownOf = (lines: string) => `
	SELECT key,
		jsonb_agg(jsonb_build_object('recordTable', "recordTable", 'awarded', "lineAwarded", 'available', "lineAvailable", 'fields', fields) ORDER BY "recordTable") AS breakdown,
		SUM("lineAwarded")::int AS awarded,
		bool_and(f_awarded = "lineAwarded" AND f_available = "lineAvailable") AS exact
	FROM (
		SELECT key, "recordTable", MIN("lineAwarded") AS "lineAwarded", MIN("lineAvailable") AS "lineAvailable",
			SUM(awarded)::int AS f_awarded, SUM(available)::int AS f_available,
			jsonb_agg(jsonb_build_object('fieldName', "fieldName", 'awarded', awarded, 'available', available) ORDER BY "fieldName") AS fields
		FROM (${lines}) l
		GROUP BY key, "recordTable"
	) t
	GROUP BY key`;

/**
 * Freezes what the run left on the entity rows into ScoreSnapshotTable, checks
 * each row's tally, and marks the run completed — one transaction, so a run is
 * either whole in the snapshot or absent from it. A row reconciles when its
 * breakdown sums to its stored points, each line's fields add up to it, and, for an org, its pre-claim score is
 * the points-weighted mean of the scored projects it averaged; a folded
 * cluster's lines are its members' mean, as the cluster was scored. Unscored rows
 * reconcile: they show no breakdown. A project's percentile is the CUME_DIST
 * rank_projects stored; its rank, 1 = best, is counted here. An org's
 * percentile and rank are rankOrgs', within the group frozen beside them as
 * `category`: its category, or `all` when that group was under the minimum and
 * it ranked among every ranked org. Returns the keys that did
 * not reconcile.
 */
export async function snapshotRun(db: SnapshotDb, scoreRunId: string): Promise<string[]> {
	const pairs = await runPairs(db, scoreRunId);
	const components = clustersOf(pairs.flatMap((p) => [p.keyA, p.keyB]), pairs);
	const compKeys = components.flat();
	const compRoots = components.flatMap((c) => c.map(() => c[0]));
	await db.$transaction([
		db.$executeRawUnsafe(`SET LOCAL statement_timeout = ${SNAPSHOT_STATEMENT_TIMEOUT_MS}`),
		db.$executeRawUnsafe(
			`INSERT INTO "ScoreSnapshotTable"
				("scoreRunId", "entityTable", "entityKey", "score", "percentile", "rank", "pointsScored", "pointsAvailable", "breakdown", "reconciled")
			SELECT $1, 'project', p."projectKey", p."scoreProject", p."scoreProjectRank" / 100.0,
				CASE WHEN p."scoreProject" IS NOT NULL THEN RANK() OVER (ORDER BY p."scoreProject" DESC NULLS LAST) END,
				p."scorePointsScored", p."scorePointsAvailable",
				b.breakdown,
				p."scoreProject" IS NULL OR (COALESCE(b.awarded, 0) IS NOT DISTINCT FROM p."scorePointsScored" AND COALESCE(b.exact, true))
			FROM "ProjectTable" p
			LEFT JOIN (${breakdownOf(PROJECT_LINES)}) b ON b.key = p."projectKey"
			WHERE p."deletedAt" IS NULL`,
			scoreRunId,
		),
		db.$executeRawUnsafe(
			`INSERT INTO "ScoreSnapshotTable"
				("scoreRunId", "entityTable", "entityKey", "score", "percentile", "rank", "cohort", "category", "ratioDisclosure", "pointsScored", "pointsAvailable",
				 "preClaim", "projectsScored", "sumClaimed", "sumPlantedQty", "sumUndisclosed", "breakdown", "reconciled")
			SELECT $1, 'org', o."organizationKey", o."scoreOrgFinal", o."scorePercentile", o."scoreRank", o."scoreCohort",
				CASE WHEN g.n < $2::int THEN $3::text ELSE o."primaryStakeholderCategory" END, o."scoreRatioDisclosure",
				o."scorePointsScored", o."scorePointsAvailable", o."scoreOrgPreClaim", COALESCE(n.scored, 0),
				o."scoreSumClaimed", o."scoreSumPlantedQty", o."scoreSumUndisclosed",
				b.breakdown,
				o."scoreOrgFinal" IS NULL OR (
					COALESCE(b.awarded, 0) IS NOT DISTINCT FROM o."scorePointsScored"
					AND COALESCE(b.exact, true)
					AND (n.mean IS NULL OR ABS(o."scoreOrgPreClaim" - n.mean) < 1e-9)
				)
			FROM "OrganizationTable" o
			LEFT JOIN (${breakdownOf(ORG_LINES)}) b ON b.key = o."organizationKey"
			LEFT JOIN (
				SELECT "organizationKey", COUNT(*)::int AS scored,
					SUM("scoreProject" * "scorePointsAvailable") / NULLIF(SUM("scorePointsAvailable") FILTER (WHERE "scorePointsAvailable" > 0), 0) AS mean
				FROM "OrgScoreInputTable" WHERE "scoreProject" IS NOT NULL GROUP BY 1
			) n ON n."organizationKey" = o."organizationKey"
			-- The group rankOrgs ranked it within: its category, or every ranked org when that group is small.
			LEFT JOIN (
				SELECT "organizationKey", COUNT(*) OVER (PARTITION BY COALESCE("primaryStakeholderCategory", '')) AS n
				FROM "OrganizationTable" WHERE "deletedAt" IS NULL AND "scoreRank" IS NOT NULL
			) g ON g."organizationKey" = o."organizationKey"
			WHERE o."deletedAt" IS NULL`,
			scoreRunId,
			MIN_CATEGORY_GROUP,
			ALL_GROUP,
			compKeys,
			compRoots,
		),
		db.$executeRaw`
			UPDATE "ScoreRunTable"
			SET "completedAt" = now(),
				"reconciled" = NOT EXISTS (
					SELECT 1 FROM "ScoreSnapshotTable" s WHERE s."scoreRunId" = ${scoreRunId} AND NOT s."reconciled"
				)
			WHERE "scoreRunId" = ${scoreRunId}`,
		],
		// Prisma's 5 s default sits far below a statement's limit; the transaction may spend both inserts' worth.
		{ timeout: 2 * SNAPSHOT_STATEMENT_TIMEOUT_MS + 60_000, maxWait: 60_000 },
	).catch((e: unknown) => {
		if (!ranOutOfTime(e)) throw e;
		throw new Error(
			`Run ${scoreRunId}: the snapshot ran out of time (limit ${SNAPSHOT_STATEMENT_TIMEOUT_MS / 60_000} min) and wrote nothing. Its scores and ranks are saved. Finish it with: gitEr/CLI.sh score orgs --rank-only`,
		);
	});
	const drifted = await db.scoreSnapshotTable.findMany({
		where: { scoreRunId, reconciled: false },
		select: { entityTable: true, entityKey: true },
		orderBy: [{ entityTable: "asc" }, { entityKey: "asc" }],
	});
	return drifted.map((d) => `${d.entityTable}:${d.entityKey}`);
}
