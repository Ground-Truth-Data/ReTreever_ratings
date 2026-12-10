/** What the claim rule reads of a claim. */
export type ClaimFacts = { claimKey: string; claimQty: number | null; claimCategory: string | null; claimScope: string | null };

/** The words the claims hunter writes for an organisation's own running total. A place, programme or partner is named before them, a year or span instead of them. */
const RUNNING_TOTAL = /^total (to date|since \d{4})$/;

/** A scope covers the whole organisation when none is named (a claim added by hand) or it is exactly a running total. */
export const isWholeOrgScope = (scope: string | null): boolean => scope === null || RUNNING_TOTAL.test(scope);

/** A claim states trees when it carries a count and is filed as trees, or as nothing: the claims desk's form takes only a tree count. */
export const isTreeClaim = (c: Pick<ClaimFacts, "claimQty" | "claimCategory">): boolean => c.claimQty !== null && (c.claimCategory === null || c.claimCategory === "trees");

/**
 * The one claim an organisation's score counts: the biggest tree count among claims whose scope is the
 * organisation as a whole, a tie to the lower key. Nothing is added, whichever organisation of the subtree
 * made the claim. `claims` are the current claims on a validated source; null when none qualifies.
 */
export function countedClaim<T extends ClaimFacts>(claims: T[]): T | null {
	let best: T | null = null;
	for (const c of claims) {
		if (!isTreeClaim(c) || !isWholeOrgScope(c.claimScope)) continue;
		if (best === null || Number(c.claimQty) > Number(best.claimQty) || (Number(c.claimQty) === Number(best.claimQty) && c.claimKey < best.claimKey)) best = c;
	}
	return best;
}
