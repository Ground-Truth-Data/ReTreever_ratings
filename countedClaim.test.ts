import { describe, expect, it } from "vitest";
import { countedFigure, yearsOf } from "./countedClaim";

const c = (claimKey: string, claimQty: number | null, claimScope: string | null, claimCategory: string | null = "trees") => ({ claimKey, claimQty, claimCategory, claimScope });
const keys = (claims: ReturnType<typeof c>[]) => countedFigure(claims)?.claims.map((x) => x.claimKey);

describe("yearsOf", () => {
	it("reads exactly a year or a span, nothing named before it", () => {
		expect(yearsOf("in 2023")).toEqual({ from: 2023, to: 2023 });
		expect(yearsOf("in 2019-2023")).toEqual({ from: 2019, to: 2023 });
		expect(yearsOf("Kenya, in 2023")).toBeNull();
		expect(yearsOf("in 2023-2019")).toBeNull();
		expect(yearsOf("total to date")).toBeNull();
		expect(yearsOf(null)).toBeNull();
	});
});

describe("countedFigure", () => {
	it("counts the whole-organisation total when it is the bigger, not the years inside it", () => {
		const f = countedFigure([c("total", 1_000, "total to date"), c("y23", 400, "in 2023"), c("y24", 500, "in 2024"), c("kenya", 3_000, "Kenya, total to date")]);
		expect(f).toMatchObject({ trees: 1_000, basis: "stated" });
		expect(f?.claims.map((x) => x.claimKey)).toEqual(["total"]);
	});

	it("adds the years when there is no total", () => {
		const f = countedFigure([c("y24", 150, "in 2024"), c("y22", 100, "in 2022")]);
		expect(f).toMatchObject({ trees: 250, basis: "years" });
		expect(f?.claims.map((x) => x.claimKey)).toEqual(["y22", "y24"]);
	});

	it("takes the years when they outgrow the stated total, and the total on a tie", () => {
		expect(countedFigure([c("total", 200, "total to date"), c("a", 150, "in 2022"), c("b", 100, "in 2023")])).toMatchObject({ trees: 250, basis: "years" });
		expect(countedFigure([c("total", 250, "total to date"), c("a", 150, "in 2022"), c("b", 100, "in 2023")])).toMatchObject({ trees: 250, basis: "stated" });
	});

	it("counts one figure per year, the bigger", () => {
		expect(countedFigure([c("a", 100, "in 2022"), c("b", 130, "in 2022")])).toMatchObject({ trees: 130 });
		expect(keys([c("a", 100, "in 2022"), c("b", 130, "in 2022")])).toEqual(["b"]);
	});

	it("keeps a span only where it overlaps no other period; the one with more trees stays", () => {
		expect(keys([c("span", 500, "in 2019-2023"), c("y21", 100, "in 2021"), c("y25", 50, "in 2025")])).toEqual(["span", "y25"]);
		expect(keys([c("span", 100, "in 2019-2023"), c("y21", 400, "in 2021")])).toEqual(["y21"]);
	});

	it("ignores yearly figures that name a place or programme, and restoration claims", () => {
		expect(countedFigure([c("y", 400, "Acción Andina, in 2024"), c("k", 3_000, "Kenya, total since 2017"), c("land", 9, "in 2023", "restoration")])).toBeNull();
		expect(countedFigure([])).toBeNull();
	});

	it("reads a claim added by hand, with no scope or category, as a total; the biggest across the subtree, a tie to the lower key", () => {
		expect(keys([c("hand", 700, null, null), c("total", 600, "total since 2017")])).toEqual(["hand"]);
		expect(keys([c("parent", 1_000, "total to date"), c("child", 1_300, "total to date")])).toEqual(["child"]);
		expect(keys([c("b", 5, null), c("a", 5, null)])).toEqual(["a"]);
	});
});
