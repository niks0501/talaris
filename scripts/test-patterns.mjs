import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, lstatSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";

const require = createRequire(import.meta.url);
const root = resolve(import.meta.dirname, "..");

const scriptExt = /\.[cm]?[jt]sx?$/i;
const testFileRe = /(?:^|\/)(?:tests?|__tests__)\/|(?:^|\/|\.)(?:tests?|spec)\.[^.]+$/i;
const siteSpecRe = /^apps\/site\/tests\/[^/]+\.spec\.[cm]?[jt]sx?$/i;
const desktopTestRe = /^apps\/desktop\/tests\/[^/]+\.[cm]?[jt]sx?$/i;
const prodFileRe = /^apps\/(?:desktop|site)\/src\/.*\.[cm]?[jt]sx?$/i;
const playwrightConfigRe = /(?:^|\/)playwright\.config\.[cm]?[jt]sx?$/i;

const testOnlyPkgs = new Set([
  "node:test",
  "@playwright/test",
  "playwright-core",
  "@axe-core/playwright",
]);

const runnerMemberNames = new Set(["test", "it", "describe"]);
const disabledModifiers = new Set(["skip", "todo"]);
const pwActionMethods = new Set([
  "click", "dblclick", "fill", "type", "press", "check", "uncheck",
  "selectOption", "hover", "focus", "blur", "goto", "reload", "goBack",
  "goForward", "setViewportSize", "setContent", "waitForURL", "waitForLoadState",
  "waitForResponse", "waitForRequest", "waitForEvent", "waitForFunction",
  "waitFor", "screenshot", "evaluate", "evaluateHandle", "tap", "dragTo",
]);
const pwForceActionMethods = new Set([
  "click", "dblclick", "fill", "check", "uncheck", "hover", "tap", "dragTo",
]);
const pwAsyncMatchers = new Set([
  "toBeAttached", "toBeChecked", "toBeDisabled", "toBeEditable", "toBeEmpty",
  "toBeEnabled", "toBeFocused", "toBeHidden", "toBeInViewport", "toBeVisible",
  "toContainText", "toHaveAccessibleDescription", "toHaveAccessibleName",
  "toHaveAttribute", "toHaveClass", "toHaveCount", "toHaveCSS", "toHaveId",
  "toHaveJSProperty", "toHaveRole", "toHaveScreenshot", "toHaveText",
  "toHaveTitle", "toHaveURL", "toHaveValue", "toHaveValues", "toPass", "toBeOK",
]);
const vacuousAssertMethods = new Set(["equal", "strictEqual", "deepEqual", "deepStrictEqual"]);
const vacuousTruthMethods = new Set(["ok"]);
const vacuousExpectMatchers = new Set(["toBe", "toEqual", "toStrictEqual"]);
const domAdapterRe = /^(?:HTML\w*Element|SVG\w*Element|Element|Document|Window|Node|Event|MouseEvent|KeyboardEvent|PointerEvent|FocusEvent|InputEvent|MediaQueryList|PerformanceEntry|PerformanceObserverEntryList|HTMLElement|ElementInternals|DOMRect)$/;
const domainTypeSuffixRe = /(?:Dto|State|Snapshot|Detail|View|Record|Config|Report|Result|Finding|Quote|Study|Payload|Response|Request)$/;

function loadTs() {
  const tsPath = join(root, "apps/desktop/node_modules/typescript");
  if (!existsSync(tsPath)) return null;
  return require(tsPath);
}

function git(cwd, ...args) {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: "pipe", maxBuffer: 32 << 20 });
}

function gitObjectExists(cwd, spec) {
  return spawnSync("git", ["cat-file", "-e", spec], { cwd, stdio: "ignore" }).status === 0;
}

function compact(text) {
  return text.replace(/\s+/g, " ").trim();
}

function isRelativeTestPath(spec) {
  return spec.startsWith(".") && (testFileRe.test(spec) || /\/tests?(?:\/|$)/i.test(spec));
}

function isApiModule(spec) {
  return /(?:^|\/)api(?:\.[cm]?[jt]s)?$/i.test(spec);
}

function isSiteFixtureModule(spec) {
  return /^\.\/test(?:\.[cm]?[jt]s)?$/i.test(spec);
}

function collectDeclaredNames(ts, node, names) {
  if (ts.isIdentifier(node)) {
    names.add(node.text);
  } else if (ts.isObjectBindingPattern(node) || ts.isArrayBindingPattern(node)) {
    for (const el of node.elements) {
      if (ts.isBindingElement(el)) collectDeclaredNames(ts, el.name, names);
    }
  }
}

function collectScopeBindings(ts, container, isRoot) {
  const names = new Set();
  if (isRoot) {
    for (const stmt of container.statements ?? []) {
      if (ts.isVariableStatement(stmt)) {
        for (const decl of stmt.declarationList.declarations) collectDeclaredNames(ts, decl.name, names);
      } else if (ts.isFunctionDeclaration(stmt) && stmt.name) {
        names.add(stmt.name.text);
      } else if (ts.isClassDeclaration(stmt) && stmt.name) {
        names.add(stmt.name.text);
      }
    }
    return names;
  }
  if (ts.isFunctionLike(container)) {
    for (const param of container.parameters ?? []) collectDeclaredNames(ts, param.name, names);
    if (container.name && ts.isIdentifier(container.name)) names.add(container.name.text);
  }
  if (ts.isCatchClause(container) && container.variableDeclaration) {
    collectDeclaredNames(ts, container.variableDeclaration.name, names);
  }
  const stmts = ts.isBlock(container) ? container.statements
    : ts.isSourceFile(container) ? container.statements
      : container.body && ts.isBlock(container.body) ? container.body.statements
        : null;
  if (stmts) {
    for (const stmt of stmts) {
      if (ts.isVariableStatement(stmt)) {
        for (const decl of stmt.declarationList.declarations) collectDeclaredNames(ts, decl.name, names);
      } else if (ts.isFunctionDeclaration(stmt) && stmt.name) {
        names.add(stmt.name.text);
      } else if (ts.isClassDeclaration(stmt) && stmt.name) {
        names.add(stmt.name.text);
      }
    }
  }
  if (ts.isForStatement(container) || ts.isForOfStatement(container) || ts.isForInStatement(container)) {
    if (container.initializer && ts.isVariableDeclarationList(container.initializer)) {
      for (const decl of container.initializer.declarations) collectDeclaredNames(ts, decl.name, names);
    }
  }
  return names;
}

function collectImports(ts, sf) {
  const imports = new Map();
  const domainTypes = new Set();
  const siteFixtureBypass = [];
  let hasPlaywrightCore = false;
  let hasSiteFixture = false;

  for (const stmt of sf.statements) {
    if (!ts.isImportDeclaration(stmt) || !ts.isStringLiteral(stmt.moduleSpecifier)) continue;
    const mod = stmt.moduleSpecifier.text;
    const clause = stmt.importClause;
    if (!clause) continue;
    const stmtTypeOnly = Boolean(clause.isTypeOnly);

    if (mod === "playwright-core" && !stmtTypeOnly) hasPlaywrightCore = true;
    if (isSiteFixtureModule(mod) && !stmtTypeOnly) hasSiteFixture = true;

    const recordDomainType = (name) => {
      if (mod.startsWith(".") && !testFileRe.test(mod)) domainTypes.add(name);
    };

    if (clause.name) {
      const local = clause.name.text;
      if (stmtTypeOnly) {
        recordDomainType(local);
      } else {
        imports.set(local, { module: mod, imported: "default", isTypeOnly: false });
        if (mod === "@playwright/test") siteFixtureBypass.push(stmt);
      }
    }
    const bindings = clause.namedBindings;
    if (!bindings) continue;
    if (ts.isNamespaceImport(bindings)) {
      const local = bindings.name.text;
      if (stmtTypeOnly) {
        recordDomainType(local);
      } else {
        imports.set(local, { module: mod, imported: "*", isTypeOnly: false });
        if (mod === "@playwright/test") siteFixtureBypass.push(stmt);
      }
    } else if (ts.isNamedImports(bindings)) {
      for (const el of bindings.elements) {
        const local = el.name.text;
        const imported = (el.propertyName ?? el.name).text;
        const elTypeOnly = stmtTypeOnly || Boolean(el.isTypeOnly);
        if (elTypeOnly) {
          recordDomainType(local);
        } else {
          imports.set(local, { module: mod, imported, isTypeOnly: false });
          if (mod === "@playwright/test" && (imported === "test" || imported === "expect")) {
            siteFixtureBypass.push(el);
          }
        }
      }
    }
  }
  return { imports, domainTypes, siteFixtureBypass, hasPlaywrightCore, hasSiteFixture };
}

function getMemberChain(ts, expr) {
  const parts = [];
  let cur = expr;
  while (cur) {
    if (ts.isParenthesizedExpression(cur)) {
      cur = cur.expression;
    } else if (ts.isPropertyAccessExpression(cur)) {
      parts.unshift(cur.name.text);
      cur = cur.expression;
    } else if (ts.isElementAccessExpression(cur) && ts.isStringLiteralLike(cur.argumentExpression)) {
      parts.unshift(cur.argumentExpression.text);
      cur = cur.expression;
    } else if (ts.isIdentifier(cur)) {
      parts.unshift(cur.text);
      return parts;
    } else {
      return null;
    }
  }
  return null;
}

function isStableExpr(ts, expr) {
  if (ts.isParenthesizedExpression(expr)) return isStableExpr(ts, expr.expression);
  if (ts.isNumericLiteral(expr) || ts.isStringLiteralLike(expr) || ts.isBigIntLiteral(expr)) return true;
  if (expr.kind === ts.SyntaxKind.TrueKeyword || expr.kind === ts.SyntaxKind.FalseKeyword
    || expr.kind === ts.SyntaxKind.NullKeyword || expr.kind === ts.SyntaxKind.UndefinedKeyword) {
    return true;
  }
  if (ts.isPrefixUnaryExpression(expr) && isStableExpr(ts, expr.operand)) return true;
  if (ts.isIdentifier(expr)) return true;
  if (ts.isPropertyAccessExpression(expr)) return isStableExpr(ts, expr.expression);
  if (ts.isElementAccessExpression(expr)) {
    return isStableExpr(ts, expr.expression) && isStableExpr(ts, expr.argumentExpression);
  }
  return false;
}

function isConstantTruthyLiteral(ts, expr) {
  if (ts.isParenthesizedExpression(expr)) return isConstantTruthyLiteral(ts, expr.expression);
  if (expr.kind === ts.SyntaxKind.TrueKeyword) return true;
  if (ts.isNumericLiteral(expr)) return Number(expr.text) !== 0;
  if (ts.isStringLiteralLike(expr)) return expr.text.length > 0;
  return false;
}

function unwrapAs(ts, node) {
  while (ts.isParenthesizedExpression(node)) node = node.expression;
  return node;
}

function isDomainTargetType(ts, typeNode, domainTypes, sourceText) {
  const raw = compact(typeNode.getText());
  if (ts.isTypeLiteralNode(typeNode)) return false;
  if (ts.isArrayTypeNode(typeNode) && ts.isTypeLiteralNode(typeNode.elementType)) return false;
  if (ts.isTypeReferenceNode(typeNode)) {
    const name = typeNode.typeName.getText();
    if (domAdapterRe.test(name)) return false;
    if (domainTypes.has(name)) return true;
    if (name === "Parameters" || name === "ReturnType" || name === "Partial" || name === "Required") return true;
    if (domainTypeSuffixRe.test(name)) return true;
  }
  if (ts.isIndexedAccessTypeNode(typeNode)) return true;
  if (sourceText && /^window\b/.test(sourceText)) return false;
  if (domainTypes.has(raw)) return true;
  return false;
}

function isObjectOptionTrue(ts, obj, propName) {
  if (!ts.isObjectLiteralExpression(obj)) return null;
  for (const prop of obj.properties) {
    if (!ts.isPropertyAssignment(prop)) continue;
    const key = ts.isIdentifier(prop.name) ? prop.name.text
      : ts.isStringLiteralLike(prop.name) ? prop.name.text : null;
    if (key !== propName) continue;
    const val = unwrapAs(ts, prop.initializer);
    if (val.kind === ts.SyntaxKind.TrueKeyword) return prop;
    if (ts.isStringLiteralLike(val) && val.text.length > 0) return prop;
  }
  return null;
}

function isObjectOptionPositiveNumber(ts, obj, propName) {
  if (!ts.isObjectLiteralExpression(obj)) return null;
  for (const prop of obj.properties) {
    if (!ts.isPropertyAssignment(prop)) continue;
    const key = ts.isIdentifier(prop.name) ? prop.name.text
      : ts.isStringLiteralLike(prop.name) ? prop.name.text : null;
    if (key !== propName) continue;
    const val = unwrapAs(ts, prop.initializer);
    if (ts.isNumericLiteral(val) && Number(val.text) > 0) return prop;
  }
  return null;
}

function isObjectOptionFalse(ts, obj, propName) {
  if (!ts.isObjectLiteralExpression(obj)) return null;
  for (const prop of obj.properties) {
    if (!ts.isPropertyAssignment(prop)) continue;
    const key = ts.isIdentifier(prop.name) ? prop.name.text
      : ts.isStringLiteralLike(prop.name) ? prop.name.text : null;
    if (key !== propName) continue;
    const val = unwrapAs(ts, prop.initializer);
    if (val.kind === ts.SyntaxKind.FalseKeyword) return prop;
  }
  return null;
}

export function scanTestPatterns(file, text, ts = loadTs()) {
  if (!ts || !scriptExt.test(file)) return [];
  const isProd = prodFileRe.test(file) && !testFileRe.test(file);
  const isTest = testFileRe.test(file);
  const isSiteSpec = siteSpecRe.test(file);
  const isPwConfig = playwrightConfigRe.test(file);
  if (!isProd && !isTest && !isPwConfig) return [];

  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const { imports, domainTypes, siteFixtureBypass, hasPlaywrightCore } = collectImports(ts, sf);
  const isPlaywrightFile = isSiteSpec || (desktopTestRe.test(file) && (hasPlaywrightCore || text.includes("rendered-page")));
  const findings = [];

  const add = (node, rule, message, replacement, keyOverride) => {
    const start = node.getStart(sf);
    const line = sf.getLineAndCharacterOfPosition(start).line + 1;
    const key = keyOverride ?? compact(node.getText(sf));
    findings.push({ file, line, rule, message, replacement, signature: `${rule}::${key}` });
  };

  if (isProd) {
    for (const stmt of sf.statements) {
      if (!ts.isImportDeclaration(stmt) || !ts.isStringLiteral(stmt.moduleSpecifier)) continue;
      if (stmt.importClause?.isTypeOnly) continue;
      const mod = stmt.moduleSpecifier.text;
      if (testOnlyPkgs.has(mod) || isRelativeTestPath(mod)) {
        add(stmt, "test-dep-in-prod",
          `production code imports test-only dependency '${mod}'.`,
          "Move the test helper under tests/ or extract shared production logic into src/.");
      }
    }
    return findings;
  }

  if (isSiteSpec) {
    for (const node of siteFixtureBypass) {
      add(node, "site-fixture-bypass",
        "website spec imports runtime helpers from '@playwright/test' instead of './test'.",
        'Import { expect, test } from "./test"; use `import type` for Playwright types.');
    }
  }

  if (isPwConfig) {
    const visitCfg = (node) => {
      if (ts.isObjectLiteralExpression(node)) {
        const forbid = isObjectOptionFalse(ts, node, "forbidOnly");
        if (forbid) {
          add(forbid, "test-retry-config",
            "Playwright config disables forbidOnly.",
            "Set `forbidOnly: true`.");
        }
        const retry = isObjectOptionPositiveNumber(ts, node, "retries");
        if (retry) {
          add(retry, "test-retry-config",
            "Playwright config enables blanket retries.",
            "Remove `retries` so first-attempt failures are visible.");
        }
      }
      ts.forEachChild(node, visitCfg);
    };
    visitCfg(sf);
    return findings;
  }

  const scopes = [collectScopeBindings(ts, sf, true)];
  const isShadowed = (name) => {
    for (let i = scopes.length - 1; i >= 0; i -= 1) {
      if (scopes[i].has(name)) return true;
    }
    return false;
  };
  const resolveImport = (name) => {
    if (isShadowed(name)) return null;
    return imports.get(name) ?? null;
  };
  const isRunnerBinding = (parts) => {
    if (!parts || parts.length === 0) return false;
    const binding = resolveImport(parts[0]);
    if (!binding) return false;
    if (binding.module === "node:test") {
      if (binding.imported === "*" || binding.imported === "default") {
        return parts.length >= 2 && runnerMemberNames.has(parts[1]);
      }
      return runnerMemberNames.has(binding.imported);
    }
    if (binding.module === "@playwright/test" || isSiteFixtureModule(binding.module)) {
      return binding.imported === "test" || binding.imported === "describe";
    }
    return false;
  };
  const isAssertBinding = (parts) => {
    if (!parts || parts.length === 0) return false;
    const binding = resolveImport(parts[0]);
    if (!binding) return false;
    return binding.module === "node:assert" || binding.module === "node:assert/strict";
  };
  const isExpectBinding = (name) => {
    const binding = resolveImport(name);
    if (!binding) return false;
    return binding.module === "@playwright/test" || isSiteFixtureModule(binding.module)
      ? binding.imported === "expect"
      : false;
  };
  const isApiBinding = (name) => {
    const binding = resolveImport(name);
    if (!binding) return false;
    return isApiModule(binding.module);
  };

  function isExpectAsyncCall(call) {
    if (!ts.isCallExpression(call) || !ts.isPropertyAccessExpression(call.expression)) return false;
    const matcher = call.expression.name.text;
    if (!pwAsyncMatchers.has(matcher)) return false;
    let base = call.expression.expression;
    if (ts.isPropertyAccessExpression(base) && base.name.text === "not") base = base.expression;
    if (ts.isPropertyAccessExpression(base) && (base.name.text === "soft" || base.name.text === "poll")) {
      base = base.expression;
    }
    return ts.isCallExpression(base) && ts.isIdentifier(base.expression) && isExpectBinding(base.expression.text);
  }

  function isPlaywrightActionCall(call) {
    if (!isPlaywrightFile || !ts.isCallExpression(call)) return false;
    if (!ts.isPropertyAccessExpression(call.expression)) return false;
    const method = call.expression.name.text;
    if (!pwActionMethods.has(method)) return false;
    const rootExpr = call.expression.expression;
    const parts = getMemberChain(ts, rootExpr);
    if (parts && (parts[0] === "page" || parts[0] === "frame" || parts[0] === "locator"
      || parts[parts.length - 1] === "page" || parts[parts.length - 1] === "frame")) {
      return true;
    }
    if (ts.isCallExpression(rootExpr) && ts.isPropertyAccessExpression(rootExpr.expression)) {
      const prev = rootExpr.expression.name.text;
      return ["locator", "getByRole", "getByText", "getByLabel", "getByPlaceholder", "getByTestId", "first", "last", "nth", "filter"].includes(prev);
    }
    return false;
  }

  function checkCall(node, inExpressionStmt) {
    const calleeParts = getMemberChain(ts, node.expression);

    if (calleeParts && calleeParts.length >= 2) {
      const tail = calleeParts[calleeParts.length - 1];
      const prefix = calleeParts.slice(0, -1);
      if (isRunnerBinding(prefix)) {
        if (tail === "only") {
          add(node, "test-focused",
            `focused test call '${calleeParts.join(".")}'.`,
            "Remove `.only` so every test runs.");
        } else if (disabledModifiers.has(tail)) {
          add(node, "test-disabled",
            `silently disabled test call '${calleeParts.join(".")}'.`,
            `Remove \`.${tail}\` or keep a reasoned platform guard.`);
        } else if (tail === "configure" && prefix[prefix.length - 1] === "describe" && node.arguments[0]) {
          const retry = isObjectOptionPositiveNumber(ts, node.arguments[0], "retries");
          if (retry) {
            add(retry, "test-retry-config",
              "test suite enables retries via describe.configure.",
              "Remove `retries` so first-attempt failures are visible.");
          }
        }
      }
    }
    if (calleeParts && isRunnerBinding(calleeParts)) {
      const optArg = node.arguments.find((a) => ts.isObjectLiteralExpression(a));
      if (optArg) {
        const onlyOpt = isObjectOptionTrue(ts, optArg, "only");
        if (onlyOpt) {
          add(onlyOpt, "test-focused",
            "focused test option `only: true`.",
            "Remove `only: true` so every test runs.");
        }
        const skipOpt = isObjectOptionTrue(ts, optArg, "skip");
        if (skipOpt) {
          add(skipOpt, "test-disabled",
            "silently disabled test option `skip`.",
            "Remove literal `skip` or add a reasoned platform guard.");
        }
        const todoOpt = isObjectOptionTrue(ts, optArg, "todo");
        if (todoOpt) {
          add(todoOpt, "test-disabled",
            "silently disabled test option `todo`.",
            "Remove literal `todo` or implement the test.");
        }
      }
    }

    if (ts.isPropertyAccessExpression(node.expression)) {
      const method = node.expression.name.text;
      if (isPlaywrightFile && method === "waitForTimeout") {
        add(node, "test-blind-wait",
          "hard browser sleep `waitForTimeout`.",
          "Wait for a visible locator or state change with `await expect(locator).toBeVisible()`.");
      } else if (isPlaywrightFile && method === "waitForSelector") {
        add(node, "test-blind-wait",
          "discouraged selector wait `waitForSelector`.",
          "Use `await page.locator(...).waitFor({ state: \"visible\" })` or `await expect(locator).toBeVisible()`.");
      }

      if (isPlaywrightFile && pwForceActionMethods.has(method)) {
        for (const arg of node.arguments) {
          const forced = isObjectOptionTrue(ts, arg, "force");
          if (forced && !["rmSync", "rm"].includes(method)) {
            add(forced, "test-forced-action",
              `forced Playwright action \`${method}(..., { force: true })\`.`,
              "Fix the overlapping or hidden state instead of skipping actionability.");
          }
        }
      }
    }

    if (calleeParts && calleeParts.length === 2 && calleeParts[0] === "Object"
      && (calleeParts[1] === "assign" || calleeParts[1] === "defineProperty")) {
      const target = node.arguments[0];
      if (target && ts.isIdentifier(target) && isApiBinding(target.text)) {
        add(node, "test-shared-api-write",
          `mutates imported shared API '${target.text}' via Object.${calleeParts[1]}.`,
          "Use `t.mock.method(api, ...)` so Node restores the method after each test.");
      }
    }

    if (inExpressionStmt) {
      if (calleeParts && isAssertBinding(calleeParts)
        && (calleeParts[calleeParts.length - 1] === "rejects" || calleeParts[calleeParts.length - 1] === "doesNotReject")) {
        add(node, "test-unobserved-async",
          `unawaited async assertion '${calleeParts.join(".")}'.`,
          `Add \`await\` or \`return\` before \`${calleeParts.join(".")}(...)\`.`);
      } else if (isExpectAsyncCall(node)) {
        add(node, "test-unobserved-async",
          "unawaited async Playwright assertion.",
          "Add `await` or `return` before `expect(...)`.");
      } else if (isPlaywrightActionCall(node)) {
        add(node, "test-unobserved-async",
          "unawaited Playwright action.",
          "Add `await` or `return` before the action call.");
      }
    }

    if (calleeParts && isAssertBinding(calleeParts)) {
      const method = calleeParts[calleeParts.length - 1];
      if (vacuousAssertMethods.has(method) && node.arguments.length >= 2) {
        const [a, b] = node.arguments;
        if (isStableExpr(ts, a) && isStableExpr(ts, b) && compact(a.getText(sf)) === compact(b.getText(sf))) {
          add(node, "test-vacuous-assertion",
            `vacuous assertion comparing '${compact(a.getText(sf))}' to itself.`,
            "Compare the computed result against an independent expected value.");
        }
      } else if ((vacuousTruthMethods.has(method) || calleeParts.length === 1) && node.arguments.length >= 1) {
        if (isConstantTruthyLiteral(ts, node.arguments[0])) {
          add(node, "test-vacuous-assertion",
            `vacuous truthiness assertion on constant '${compact(node.arguments[0].getText(sf))}'.`,
            "Assert a real outcome from the code under test.");
        }
      }
    }
    if (ts.isPropertyAccessExpression(node.expression)
      && vacuousExpectMatchers.has(node.expression.name.text)
      && node.arguments.length >= 1
      && ts.isCallExpression(node.expression.expression)
      && ts.isIdentifier(node.expression.expression.expression)
      && isExpectBinding(node.expression.expression.expression.text)
      && node.expression.expression.arguments.length >= 1) {
      const actual = node.expression.expression.arguments[0];
      const expected = node.arguments[0];
      if (isStableExpr(ts, actual) && isStableExpr(ts, expected)
        && compact(actual.getText(sf)) === compact(expected.getText(sf))) {
        add(node, "test-vacuous-assertion",
          `vacuous expectation comparing '${compact(actual.getText(sf))}' to itself.`,
          "Compare the computed result against an independent expected value.");
      }
    }
  }

  function visit(node, inExpressionStmt = false) {
    if (ts.isAsExpression(node)) {
      const inner = unwrapAs(ts, node.expression);
      if (ts.isAsExpression(inner) && inner.type.kind === ts.SyntaxKind.UnknownKeyword) {
        const innerText = compact(inner.expression.getText(sf));
        if (isDomainTargetType(ts, node.type, domainTypes, innerText)) {
          add(node, "test-domain-double-cast",
            `double cast into domain type '${compact(node.type.getText(sf))}'.`,
            "Use a typed factory with `satisfies` instead of `as unknown as`.");
        }
      }
    }

    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
      const parts = getMemberChain(ts, node.left);
      if (parts && parts.length >= 2 && isApiBinding(parts[0])) {
        add(node, "test-shared-api-write",
          `direct write to imported shared API '${parts.join(".")}'.`,
          "Use `t.mock.method(api, ...)` so Node restores the method after each test.");
      }
    }
    if (ts.isDeleteExpression(node)) {
      const parts = getMemberChain(ts, node.expression);
      if (parts && parts.length >= 2 && isApiBinding(parts[0])) {
        add(node, "test-shared-api-write",
          `deletes property on imported shared API '${parts.join(".")}'.`,
          "Use `t.mock.method(api, ...)` so Node restores the method after each test.");
      }
    }

    if (ts.isCallExpression(node)) {
      checkCall(node, inExpressionStmt);
    }

    const pushesScope = ts.isFunctionLike(node) || ts.isBlock(node) || ts.isCatchClause(node)
      || ts.isForStatement(node) || ts.isForOfStatement(node) || ts.isForInStatement(node);
    if (pushesScope) scopes.push(collectScopeBindings(ts, node, false));

    if (ts.isExpressionStatement(node)) {
      let expr = node.expression;
      while (ts.isParenthesizedExpression(expr)) expr = expr.expression;
      if (ts.isVoidExpression(expr)) {
        visit(expr.expression, true);
      } else {
        visit(expr, true);
      }
    } else {
      ts.forEachChild(node, (child) => visit(child, false));
    }

    if (pushesScope) scopes.pop();
  }

  visit(sf, false);
  return findings;
}

export function diffFindings(baseFindings, currentFindings) {
  const remaining = new Map();
  for (const item of baseFindings) {
    remaining.set(item.signature, (remaining.get(item.signature) ?? 0) + 1);
  }
  const added = [];
  for (const item of currentFindings) {
    const count = remaining.get(item.signature) ?? 0;
    if (count > 0) {
      remaining.set(item.signature, count - 1);
      continue;
    }
    added.push(item);
  }
  return added;
}

function formatFinding(item) {
  return `${item.file}:${item.line}: [${item.rule}] ${item.message} Replace with: ${item.replacement}`;
}

function scanRustSleeps(file, text) {
  const findings = [];
  const isIntegrationTest = /^crates\/core\/tests\/[^/]+\.rs$/i.test(file);
  const lines = text.split(/\r?\n/);
  let inCfgTest = isIntegrationTest;
  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i];
    const trimmed = raw.trim();
    if (/^#\[cfg\(test\)\]/.test(trimmed)) inCfgTest = true;
    if (!inCfgTest || trimmed.startsWith("//")) continue;
    if (/\b(?:std::)?thread::sleep\s*\(/.test(raw)) {
      findings.push({
        file,
        line: i + 1,
        rule: "rust-test-sleep",
        message: "sleep-based coordination in Rust test (advisory).",
        replacement: "Prefer a channel, Condvar, Notify or bounded handshake; keep deadlines only for failure.",
        signature: `rust-test-sleep::${compact(raw)}`,
      });
    }
  }
  return findings;
}

export function siteOwnerError(file, text, ts = loadTs()) {
  if (!ts) throw new Error("Install desktop TypeScript to guard the website Playwright config");
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const exported = sf.statements.find(stmt => ts.isExportAssignment(stmt) && !stmt.isExportEquals);
  const call = exported?.expression;
  const binding = call && ts.isCallExpression(call) && ts.isIdentifier(call.expression)
    ? collectImports(ts, sf).imports.get(call.expression.text) : null;
  let problem;
  function reject(node) {
    problem ??= node ?? sf;
  }
  function options(node) {
    const fields = new Map();
    if (!node || !ts.isObjectLiteralExpression(node)) {
      reject(node);
      return fields;
    }
    for (const prop of node.properties) {
      if (!ts.isPropertyAssignment(prop) || !(ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name))) {
        reject(prop);
        continue;
      }
      const key = prop.name.text;
      if (fields.has(key) || key === "webServer" || key === "reuseExistingServer") reject(prop);
      fields.set(key, prop.initializer);
    }
    return fields;
  }
  function endpoint(use, name) {
    const url = options(use).get("baseURL");
    if (!url || getMemberChain(ts, url)?.join(".") !== `process.env.${name}`) reject(url ?? use);
  }
  function checkAssignment(node) {
    if (ts.isBinaryExpression(node) && ts.isAssignmentOperator(node.operatorToken.kind)) {
      const target = getMemberChain(ts, node.left)?.join(".");
      if (["process.env", "process.env.TALARIS_PREVIEW", "process.env.TALARIS_UNAVAILABLE"].includes(target)) reject(node);
    }
    ts.forEachChild(node, checkAssignment);
  }
  checkAssignment(sf);
  if (collectScopeBindings(ts, sf, true).has("process")) reject(sf);
  if (binding?.module !== "@playwright/test" || binding.imported !== "defineConfig" || call.arguments.length !== 1) {
    reject(exported);
  } else {
    const config = options(call.arguments[0]);
    const setup = config.get("globalSetup");
    if (!setup || !ts.isStringLiteral(setup) || setup.text !== "./scripts/site-servers.ts") reject(setup ?? call);
    endpoint(config.get("use"), "TALARIS_PREVIEW");
    const projects = config.get("projects");
    const expected = new Set(["published", "unavailable"]);
    if (!projects || !ts.isArrayLiteralExpression(projects)) reject(projects ?? call);
    else for (const project of projects.elements) {
      const fields = options(project);
      const name = fields.get("name");
      if (!name || !ts.isStringLiteral(name) || !expected.delete(name.text)) reject(project);
      else if (name.text === "unavailable") endpoint(fields.get("use"), "TALARIS_UNAVAILABLE");
      else if (fields.has("use")) reject(project);
    }
    if (expected.size) reject(projects);
  }
  if (!problem) return null;
  const line = sf.getLineAndCharacterOfPosition(problem.getStart(sf)).line + 1;
  return `${file}:${line}: [site-server-owner] Use ./scripts/site-servers.ts as globalSetup and its preview and unavailable URLs without server overrides.`;
}

export function checkTestPatterns(cwd, base = "HEAD", delta = { touched: new Set(), staged: [] }) {
  const ts = loadTs();
  const errors = [];
  const advisories = [];
  const stagedSet = new Set(delta.staged);
  const candidates = [...new Set([...delta.touched, ...delta.staged])].sort();

  for (const file of candidates) {
    const isJsTs = scriptExt.test(file) && (prodFileRe.test(file) || testFileRe.test(file) || playwrightConfigRe.test(file));
    const isRust = /\.rs$/i.test(file);
    if (!isJsTs && !isRust) continue;

    const hasBase = gitObjectExists(cwd, `${base}:${file}`);
    const baseText = hasBase ? git(cwd, "show", `${base}:${file}`) : "";

    const versions = [];
    if (stagedSet.has(file) && gitObjectExists(cwd, `:${file}`)) {
      versions.push({ label: `${file} (staged)`, text: git(cwd, "show", `:${file}`) });
    }
    const fullPath = join(cwd, file);
    if (existsSync(fullPath) && lstatSync(fullPath).isFile()) {
      versions.push({ label: file, text: readFileSync(fullPath, "utf8") });
    }

    if (/^apps\/site\/playwright\.config\./i.test(file)) {
      if (hasBase && !gitObjectExists(cwd, `:${file}`)) versions.push({ label: `${file} (staged)`, text: "" });
      if (!versions.some(version => version.label === file)) versions.push({ label: file, text: "" });
      for (const version of versions) {
        const error = siteOwnerError(version.label, version.text, ts);
        if (error) errors.push(error);
      }
    }
    if (isJsTs && ts) {
      const baseFindings = hasBase ? scanTestPatterns(file, baseText, ts) : [];
      for (const version of versions) {
        if (hasBase && version.text === baseText) continue;
        const current = scanTestPatterns(file, version.text, ts);
        for (const item of diffFindings(baseFindings, current)) {
          errors.push(formatFinding({ ...item, file: version.label }));
        }
      }
    } else if (isRust) {
      const baseSleeps = hasBase ? scanRustSleeps(file, baseText) : [];
      for (const version of versions) {
        if (hasBase && version.text === baseText) continue;
        const currentSleeps = scanRustSleeps(file, version.text);
        for (const item of diffFindings(baseSleeps, currentSleeps)) {
          advisories.push(formatFinding({ ...item, file: version.label }));
        }
      }
    }
  }

  return { errors, advisories };
}
