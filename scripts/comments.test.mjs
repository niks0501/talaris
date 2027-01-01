// Intent: the user asked for lint and CI rules that block suppressions, to-do hacks,
// commented-out code and ordinary comments without WHY:, each with a message that says how to fix it.
import assert from "node:assert/strict";
import { test } from "node:test";
import { comments } from "./comments.mjs";

const messages = {
  suppression: "This silences a check. Fix the code or API it points at, then delete it.",
  marker: "Do the work now or file a task, then delete the marker.",
  code: "Delete this code. Git keeps the old version.",
  banner: "Delete the banner. Split the file if it needs sections.",
  ordinary: "Delete this comment, or start it with WHY: if it states an outside constraint. For a warning, add a type, helper or test instead.",
  long: "Shorten this to the outside constraint alone.",
  doc: "Move this doc onto a declaration or delete it.",
};

function found(file, text, options) {
  return comments(file, text, options).map(({ line, problem }) => {
    const rule = Object.keys(messages).find(name => problem.endsWith(messages[name]));
    return `${line} ${rule ?? problem}`;
  });
}

const slash = text => `// ${text}`;
const star = text => `/* ${text} */`;
const angle = text => `<!-- ${text} -->`;
const pound = text => `# ${text}`;

const places = [
  { name: "Rust", file: "a.rs", wrap: slash, code: "let total = add(1);" },
  { name: "TypeScript", file: "a.ts", wrap: slash, code: "const total = add(1);" },
  { name: "JavaScript", file: "a.mjs", wrap: star, code: "return total;" },
  { name: "Astro frontmatter", file: "a.astro", wrap: slash, code: "const total = 1;", around: line => `---\n${line}\n---\n<p></p>`, at: 2 },
  { name: "Astro expression", file: "a.astro", wrap: star, code: "const total = 1;", around: line => `<p>é</p>\n<p>{${line} 1}</p>`, at: 2 },
  { name: "Astro markup", file: "a.astro", wrap: angle, code: "<p>Old</p>", around: line => `<p></p>\n${line}`, at: 2 },
  { name: "Astro script", file: "a.astro", wrap: slash, code: "play(sound);", around: line => `<p></p>\n<script>\n${line}\n</script>`, at: 3 },
  { name: "Astro style", file: "a.astro", wrap: star, code: "color: red;", around: line => `<p></p>\n<style>\n${line}\n</style>`, at: 3 },
  { name: "CSS", file: "a.css", wrap: star, code: "color: red;", around: line => `a {\n  ${line}\n}`, at: 2 },
  { name: "HTML", file: "a.html", wrap: angle, code: "<p>Old</p>" },
  { name: "HTML script", file: "a.html", wrap: slash, code: "play(sound);", around: line => `<script>\n${line}\n</script>`, at: 2 },
  { name: "XML", file: "a.xml", wrap: angle, code: '<Capability Name="internetClient" />' },
  { name: "YAML", file: "a.yml", wrap: pound, code: "- uses: actions/checkout@v7", around: line => `steps:\n  ${line}\n  - run: ls`, at: 2 },
  { name: "YAML run block", file: "a.yaml", wrap: pound, code: "$total = 1", around: line => `steps:\n  - run: |\n      ls\n      ${line}`, at: 4 },
  { name: "TOML", file: "a.toml", wrap: pound, code: 'edition = "2021"' },
  { name: "PowerShell", file: "a.ps1", wrap: pound, code: "$total = 1" },
  { name: "Python", file: "a.py", wrap: pound, code: "total = add(1)" },
];

for (const { name, file, wrap, code, around = line => line, at = 1 } of places) {
  test(`${name} comments are held to every rule`, () => {
    const plant = text => found(file, around(wrap(text)));
    assert.deepEqual(plant("eslint-disable-next-line"), [`${at} suppression`]);
    assert.deepEqual(plant("TODO tidy this"), [`${at} marker`]);
    assert.deepEqual(plant("WHY: FIXME later"), [`${at} marker`]);
    assert.deepEqual(plant(code), [`${at} code`]);
    assert.deepEqual(plant(`WHY: ${code}`), [`${at} code`]);
    assert.deepEqual(plant("---- Helpers ----"), [`${at} banner`]);
    assert.deepEqual(plant("Adds the two totals."), [`${at} ordinary`]);
    assert.deepEqual(plant("WHY: The browser rounds this down."), []);
    assert.deepEqual(plant("reason: The browser rounds this down."), []);
  });
}

test("a WHY: comment ends at three lines", () => {
  for (const [file, mark] of [["a.rs", "//"], ["a.ts", "//"], ["a.toml", "#"], ["a.ps1", "#"]]) {
    const lines = count => [`${mark} WHY: Windows holds the file.`, ...Array(count - 1).fill(`${mark} for a moment after close`)].join("\n");
    assert.deepEqual(found(file, lines(3)), [], file);
    assert.deepEqual(found(file, lines(4)), ["1 long"], file);
  }
  assert.deepEqual(found("a.css", "/* WHY: one\n   two\n   three\n   four */"), ["1 long"]);
});

test("a doc comment stays only on a declaration or file header", () => {
  assert.deepEqual(found("a.rs", "//! The vault.\n\n/// A key.\n#[derive(Debug)]\npub struct Key {\n    /// Its bytes.\n    bytes: Vec<u8>,\n}\n"), []);
  assert.deepEqual(found("a.rs", "fn open() {\n    /// Reads it.\n    let key = read();\n}\n"), ["2 doc"]);
  assert.deepEqual(found("a.rs", "fn open() {}\n/// Nothing follows.\n"), ["2 doc"]);
  assert.deepEqual(found("a.ts", "/** The file. */\nimport a from \"a\";\n/** A key. */\nexport const key = {\n  /** Its size. */\n  size: 1,\n};\n"), []);
  assert.deepEqual(found("a.ts", "export function open() {\n  /** Reads it. */\n  read();\n}\n"), ["2 doc"]);
  assert.deepEqual(found("a.ts", "open();\n/** Enter: the words match. */\n"), ["2 doc"]);
  assert.deepEqual(found("a.astro", "---\ninterface Props {\n  /** Shown first. */\n  title: string;\n}\n---\n<p></p>"), []);
  assert.deepEqual(found("a.ps1", "<#\n.SYNOPSIS\nBuilds.\n#>\nparam([string]$Out)\n"), []);
  assert.deepEqual(found("a.ps1", "Copy-Item a b\n<#\n.SYNOPSIS\nCopies.\n#>\nCopy-Item b c\n"), ["2 doc"]);
});

test("Rust attributes that switch a check off are blocked", () => {
  assert.deepEqual(found("a.rs", "#[rustfmt::skip]\nfn a() {}\n#[cfg_attr(not(windows), allow(unused))]\nfn b() {}\n"),
    ["1 suppression", "3 suppression"]);
  assert.deepEqual(found("a.rs", 'const HELP: &str = "#[rustfmt::skip]";\n// WHY: #[rustfmt::skip] moves the table.\n'), []);
});

test("each suppression spelling is blocked", () => {
  for (const [file, text] of [["a.py", "load()  # noqa: F401"], ["a.py", "load()  # type: ignore"], ["a.ts", "/* c8 ignore next */"],
    ["a.ts", "// v8 ignore next"], ["a.ts", "// @ts-ignore"], ["a.css", "/* stylelint-disable */"], ["a.ts", "/** @ts-nocheck */"]]) {
    assert.deepEqual(found(file, text), ["1 suppression"], text);
  }
});

test("text that only looks like a comment is left alone", () => {
  const samples = {
    "a.rs": 'const A: &str = "// TODO";\nconst B: &str = r#"say "hi" // TODO"#;\nfn c<\'a>(x: &\'a str) -> char { \'"\' }\nconst D: &str = "/*";\n',
    "a.ts": 'const a = "// TODO";\nconst b = `/* ${a} // TODO */`;\nconst c = /\\/\\/ TODO/;\n',
    "a.tsx": "export const a = <p>// TODO</p>;\n",
    "a.astro": '---\nconst a = "<!-- TODO -->";\n---\n<p title="<!-- TODO -->">{"<!-- TODO -->"} // TODO</p>',
    "a.css": 'a::after { content: "/* TODO */"; }\n',
    "a.html": '<p title="<!-- TODO -->">// TODO</p>\n<script>const a = "<!-- TODO";</script>\n',
    "a.xml": '<a b="<!-- TODO -->"><![CDATA[<!-- TODO -->]]></a>\n',
    "a.yml": 'a: "# TODO"\nb: |\n  # TODO\nc: d#TODO\n',
    "a.toml": 'a = "# TODO"\nb = \'# TODO\'\nc = """\n# TODO\n"""\n',
    "a.ps1": "$a = \"# TODO\"\n$b = @'\n# TODO\n'@\nWrite-Output C#TODO\n",
    "a.py": 'a = "# TODO"\nb = """\n# TODO\n"""\n',
  };
  for (const [file, text] of Object.entries(samples)) assert.deepEqual(found(file, text), [], file);
});

test("comments a tool reads keep their exact shape", () => {
  assert.deepEqual(found("a.ts", '/// <reference types="vite/client" />\n// @ts-expect-error A label takes no number.\nlabel(1);\nimport(/* @vite-ignore */ path);\n'), []);
  assert.deepEqual(found("a.ts", "// Icons from Lucide 1.95.0 (ISC, parts MIT); the licence ships beside them.\n"), []);
  assert.deepEqual(found("a.rs", "// SAFETY: The handle is open.\nunsafe { close(handle) }\n"), []);
  assert.deepEqual(found("a.yml", "- uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1\n"), []);
  assert.deepEqual(found("a.yml", "- run: ls # v7.0.1\n"), ["1 ordinary"]);
});

test("Intent: lines belong to tests only", () => {
  const line = "// Intent: a student keeps the quote.\n";
  assert.deepEqual(found("a.test.ts", line, { test: true }), []);
  assert.deepEqual(found("a.test.ts", "open();\n/** Intent: a student keeps the quote. */\nopen();\n", { test: true }), []);
  assert.deepEqual(found("a.ts", line), ["1 ordinary"]);
});

test("the message names what was found, and generated and fixture files are left out", () => {
  assert.deepEqual(comments("a.ts", "const a = 1;\n// TODO\n"),
    [{ line: 2, problem: "marker comment: Do the work now or file a task, then delete the marker." }]);
  assert.deepEqual(comments("apps/desktop/src/types.ts", "// Generated.\n"), []);
  assert.deepEqual(comments("crates/core/tests/fixtures/a.rs", "// TODO\n"), []);
});
