import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const root = path.resolve(__dirname, "../..");

describe("site intake", () => {
  it("ships no template agent notes or lockfiles", () => {
    const banned = [/^obsidian$/i, /^agents\.md$/i, /^cl[a]ude\.md$/i, /^qa-report\.md$/i, /^package-lock\.json$/, /^yarn\.lock$/, /^out$/];
    const present = fs.readdirSync(root).filter((n) => banned.some((re) => re.test(n)));
    // out/ is the build output, only allowed once built (it is git-ignored)
    expect(present.filter((n) => n !== "out")).toEqual([]);
  });

  it("pins every dependency exactly", () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
    const bad: string[] = [];
    for (const group of ["dependencies", "devDependencies", "optionalDependencies"]) {
      for (const [name, version] of Object.entries<string>(pkg[group] ?? {})) {
        if (!/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(version)) bad.push(`${name}@${version}`);
      }
    }
    expect(bad).toEqual([]);
  });

  const out = path.join(root, "out");
  it.skipIf(!fs.existsSync(out))("build output has the three routes", () => {
    for (const f of ["index.html", "dashboard/index.html", "perspective/index.html"]) {
      expect(fs.existsSync(path.join(out, f)), f).toBe(true);
    }
  });
});
