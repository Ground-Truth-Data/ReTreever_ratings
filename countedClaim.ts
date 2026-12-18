/** What the claim rule reads of a claim. */
export type ClaimFacts = { claimKey: string; claimQty: number | null; claimCategory: string | null; claimScope: string | null };

/** The words the claims hunter writes for an organisation's own running total. A place, programme or partner is named before them, a year or span instead of them. */
const RUNNING_TOTAL = /^total (to date|since \d{4})$/;

/** A scope covers the whole organisation when none is named (a claim added by hand) or it is exactly a running total. */
export const isWholeOrgScope = (scope: string | null): boolean => scope === null || RUNNING_TOTAL.test(scope);

/** A claim states trees when it carries a count and is filed as trees, or as nothing: the claims desk's form takes only a tree count. */
export const isTreeClaim = (c: Pick<ClaimFacts, "claimQty" | "claimCategory">): boolean => c.claimQty !== null && (c.claimCategory === null || c.claimCategory === "trees");

/** The years a claim covers when its scope is exactly "in <year>" or "in <year>-<year>", the hunter's words; null for any other scope. */
export function yearsOf(scope: string | null): { from: number; to: number } | null {
	const hit = scope === null ? null : /^in (\d{4})(?:-(\d{4}))?$/.exec(scope);
	if (!hit) return null;
	const from = Number(hit[1]);
	const to = hit[2] === undefined ? from : Number(hit[2]);
	return to >= from ? { from, to } : null;
}

/** The figure an organisation's score counts and the claims it rests on: one stated running total, or the whole-organisation years added up. */
export type Counted<T extends ClaimFacts = ClaimFacts> = { trees: number; basis: "stated" | "years"; claims: T[] };

const bigger = (a: ClaimFacts, b: ClaimFacts) => Number(b.claimQty) - Number(a.claimQty) || a.claimKey.localeCompare(b.claimKey);

/**
 * What an organisation's score counts: the bigger of its biggest stated running total and its yearly tree claims
 * added up, a tie to the running total. Years are added one figure per period; where periods overlap the claim
 * with more trees stays. Nothing is stored; `claims` are the current claims on a validated source, anywhere in
 * the subtree. Null when nothing qualifies.
 */
export function countedFigure<T extends ClaimFacts>(claims: T[]): Counted<T> | null {
	type Year = { claim: T; from: number; to: number };
	let total: T | null = null;
	const yearly: Year[] = [];
	for (const c of claims) {
		if (!isTreeClaim(c)) continue;
		if (isWholeOrgScope(c.claimScope)) {
			if (total === null || bigger(c, total) < 0) total = c;
			continue;
		}
		const span = yearsOf(c.claimScope);
		if (span && Number(c.claimQty) > 0) yearly.push({ claim: c, ...span });
	}
	const kept: Year[] = [];
	for (const y of yearly.toSorted((a, b) => bigger(a.claim, b.claim))) if (!kept.some((k) => y.from <= k.to && k.from <= y.to)) kept.push(y);
	const added = kept.reduce((sum, y) => sum + Number(y.claim.claimQty), 0);
	if (total !== null && Number(total.claimQty) >= added) return { trees: Number(total.claimQty), basis: "stated", claims: [total] };
	if (kept.length === 0) return null;
	return { trees: added, basis: "years", claims: kept.toSorted((a, b) => a.from - b.from || a.claim.claimKey.localeCompare(b.claim.claimKey)).map((y) => y.claim) };
}
