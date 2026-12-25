import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { computeLineStarts, createScanner, SyntaxKind } from "typescript/unstable/ast";
import { describe, expect, it } from "vitest";

const storageDirectory = fileURLToPath(new URL(".", import.meta.url));
const queryMethods = new Set(["exec", "pragma", "prepare"]);

function dynamicQueryCalls(path: string) {
  const source = readFileSync(path, "utf8");
  const scanner = createScanner(true, undefined, source);
  const lineStarts = computeLineStarts(source);
  const findings: string[] = [];
  // Without this, the end of one interpolated template reads as the start of the next.
  const openTemplates: number[] = [];
  const nextToken = () => {
    let token = scanner.scan();
    if (token === SyntaxKind.OpenBraceToken && openTemplates.length) openTemplates[openTemplates.length - 1]! += 1;
    if (token === SyntaxKind.CloseBraceToken && openTemplates.length) {
      if (openTemplates.at(-1) === 0) {
        token = scanner.reScanTemplateToken(false);
        if (token === SyntaxKind.TemplateTail) openTemplates.pop();
      } else openTemplates[openTemplates.length - 1]! -= 1;
    }
    if (token === SyntaxKind.TemplateHead) openTemplates.push(0);
    return token;
  };
  let previous = SyntaxKind.Unknown;
  const report = () => {
    const offset = scanner.getTokenStart();
    const line = lineStarts.findLastIndex((start) => start <= offset);
    findings.push(`${path}:${line + 1}:${offset - lineStarts[line]! + 1}`);
  };
  for (let token = nextToken(); token !== SyntaxKind.EndOfFile; token = nextToken()) {
    if (previous === SyntaxKind.DotToken && token === SyntaxKind.Identifier && scanner.getTokenValue() === "sql") {
      while (token !== SyntaxKind.NoSubstitutionTemplateLiteral && token !== SyntaxKind.TemplateHead && token !== SyntaxKind.EndOfFile) token = nextToken();
      if (token !== SyntaxKind.NoSubstitutionTemplateLiteral) report();
      previous = token;
      continue;
    }
    if ((previous === SyntaxKind.DotToken || previous === SyntaxKind.QuestionDotToken)
      && token === SyntaxKind.Identifier
      && queryMethods.has(scanner.getTokenValue())) {
      let open = nextToken();
      if (open === SyntaxKind.QuestionDotToken) open = nextToken();
      if (open !== SyntaxKind.OpenParenToken) {
        previous = open;
        continue;
      }
      const query = nextToken();
      if (query !== SyntaxKind.StringLiteral && query !== SyntaxKind.NoSubstitutionTemplateLiteral) {
        // The one call the `sql` tag makes itself; its text is a template without values.
        if (source.startsWith("text[0])", scanner.getTokenStart()) && path.endsWith("/database.ts")) continue;
        report();
      }
      previous = query;
      continue;
    }
    previous = token;
  }
  return findings;
}

describe("SQLite query safety", () => {
  it("keeps production SQL text static so runtime values must use bound parameters", () => {
    const findings = readdirSync(storageDirectory, { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts"))
      .flatMap((entry) => dynamicQueryCalls(fileURLToPath(new URL(entry.name, import.meta.url))));

    expect(findings, "Dynamic SQL call arguments can permit injection; use placeholders and statement bindings").toEqual([]);
  });
});
