import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

const dedent = (lines: string[]): string => {
  const indent = Math.min(
    ...lines.filter((l) => l.trim() !== "").map((l) => /^ */.exec(l)?.[0].length ?? 0),
  );
  return lines
    .map((l) => l.slice(indent))
    .join("\n")
    .trim();
};

it("the README's TCP code blocks are the code test/integration/readme.test.ts runs", () => {
  const readme = readFileSync("README.md", "utf8");
  const section = readme.slice(readme.indexOf("## Connect over TCP"));
  const fromReadme = [...section.matchAll(/```ts\n([\s\S]*?)```/g)].map((m) =>
    // The README defines `url` for copy-paste; the test uses the injected server URL instead.
    dedent((m[1] ?? "").split("\n").filter((l) => !/^(import |const url = )/.test(l))),
  );

  const fromTest: string[] = [];
  let current: string[] | undefined;
  for (const line of readFileSync("test/integration/readme.test.ts", "utf8").split("\n")) {
    if (line.trim() === "// <readme>") current = [];
    else if (line.trim() === "// </readme>" && current) {
      fromTest.push(dedent(current));
      current = undefined;
    } else current?.push(line);
  }

  expect(fromReadme.length).toBeGreaterThan(0);
  expect(fromTest).toEqual(fromReadme);
});
