import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import ts from "../apps/desktop/node_modules/typescript/lib/typescript.js";

// HTML is a string to tsc. Give it the literal names from the views as a virtual
// module, so neither side of the contract is a second, hand-maintained inventory.
const source = resolve(import.meta.dirname, "../apps/desktop/src");
const contract = resolve(source, "page-action-contract.ts");
const files = readdirSync(source).filter(file => file.endsWith(".ts"));
const pages = { review: new Set(), panel: new Set() };

function collect(file, page) {
  const text = readFileSync(resolve(source, file), "utf8");
  const tree = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const names = pages[page];
  function literal(node) {
    if (!node || node.getText() === "undefined") return;
    if (ts.isConditionalExpression(node)) {
      literal(node.whenTrue);
      literal(node.whenFalse);
    } else if (ts.isStringLiteralLike(node)) names.add(node.text);
    else throw new Error(`${file}: expected literal action names in ${node.getText()}`);
  }
  function visit(node) {
    // Review can only reach the lock screen, not the panel's recovery settings.
    if (file === "protection-view.ts" && page === "review" && ts.isFunctionDeclaration(node)
        && !["renderKeyEntry", "renderLocked", "renderGate", "renderPreparing"].includes(node.name?.text)) return;
    if (ts.isTemplateLiteralToken(node) || ts.isStringLiteral(node)) {
      for (const match of node.text.matchAll(/(?<!\[)\bdata-action\s*=\s*["']([^"']+)["']/g)) names.add(match[1]);
    }
    if (ts.isTemplateExpression(node)) {
      let before = node.head.text;
      for (const span of node.templateSpans) {
        if (/(?<!\[)\bdata-action\s*=\s*["']$/.test(before)) {
          const value = span.expression;
          // These values are collected at the call or object that supplies them.
          if (!/^(?:action|backAction|nextAction|(?:failed\.)?next\.action|escapeHtml\(ui\.toast\.(?:second\.)?actionId\))$/.test(value.getText())) literal(value);
        }
        before = span.literal.text;
      }
    }
    if (ts.isCallExpression(node)) {
      const fn = node.expression.getText();
      if (fn === "appRow" || fn === "button") literal(node.arguments[0]);
      if (fn === "renderSheetHead") literal(node.arguments[1]);
    }
    if (ts.isPropertyAssignment(node) && ["actionId", "action"].includes(node.name.getText())) literal(node.initializer);
    if (ts.isVariableDeclaration(node) && node.name.getText() === "nextAction") literal(node.initializer);
    if (ts.isVariableDeclaration(node) && node.name.getText() === "[action, label]" && ts.isConditionalExpression(node.initializer)) {
      for (const choice of [node.initializer.whenTrue, node.initializer.whenFalse]) literal(choice.elements[0]);
    }
    ts.forEachChild(node, visit);
  }
  visit(tree);
}

let check = "";
for (const page of Object.keys(pages)) {
  for (const file of files) {
    if (file.startsWith(`${page}-`) || file === `${page}.ts` || ["practice.ts", "protection-view.ts"].includes(file)
        || (page === "review" && ["study-view.ts", "theme-table-view.ts", "ask-ai.ts"].includes(file))) collect(file, page);
  }
  const rows = Array.from(pages[page], key => `  ${JSON.stringify(key)}: true,`).join("\n");
  check += `const ${page}: Record<keyof typeof import("./${page}-actions").handlers, true> = {\n${rows}\n};\n`;
}
const options = { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler, types: [] };
const host = ts.createCompilerHost(options);
const read = host.readFile;
host.readFile = file => resolve(file) === contract ? check : read(file);
const program = ts.createProgram([contract], options, host);
const errors = program.getSemanticDiagnostics(program.getSourceFile(contract));
if (errors.length) {
  console.error(ts.formatDiagnostics(errors, host));
  process.exitCode = 2;
}
