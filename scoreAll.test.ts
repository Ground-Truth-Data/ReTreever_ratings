import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { pgliteDb, type TestDb } from "$parent/tests/pglite/pgliteDb";
import { useScoreDb } from "./scoreDb";

vi.mock("./projectScore", async (importOriginal) => {
	const real = await importOriginal<typeof import("./projectScore")>();
	return {
		...real,
		scoreOneProject: (db: never, key: string, ...rest: never[]) => {
			if (key === "a-bad") throw new Error("boom");
			return (real.scoreOneProject as (...a: unknown[]) => unknown)(db, key, ...rest);
		},
	};
});
const { scoreAll } = await import("./score_projects");

let t: TestDb;
beforeAll(async () => {
	t = await pgliteDb();
	useScoreDb(t.prisma);
	vi.spyOn(console, "log").mockImplementation(() => {});
	vi.spyOn(console, "warn").mockImplementation(() => {});
	vi.spyOn(console, "error").mockImplementation(() => {});
});
afterAll(() => t.close());
beforeEach(async () => {
	await t.reset();
	await t.prisma.projectTable.createMany({
		data: [
			{ projectKey: "a-ok", projectName: "Ok", scoreProjectFlag: false },
			{ projectKey: "a-bad", projectName: "Bad", scoreProjectFlag: false },
			{ projectKey: "a-gone", projectName: "Gone", scoreProjectFlag: true, deletedAt: new Date() },
		],
	});
});

const flags = async () =>
	Object.fromEntries((await t.prisma.projectTable.findMany()).map((p) => [p.projectKey, p.scoreProjectFlag]));

describe("scoreAll flags", () => {
	it("a full run flags the project it failed on and leaves a scored one clean", async () => {
		await scoreAll(true, 10);
		expect(await flags()).toMatchObject({ "a-bad": true, "a-ok": false });
	});

	it("a deleted project ends unflagged, in either mode", async () => {
		await scoreAll(false, 10);
		expect((await flags())["a-gone"]).toBe(false);
		await t.prisma.projectTable.update({ where: { projectKey: "a-gone" }, data: { scoreProjectFlag: true } });
		await scoreAll(true, 10);
		expect((await flags())["a-gone"]).toBe(false);
	});
});
