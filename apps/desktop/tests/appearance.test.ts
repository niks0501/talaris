import assert from "node:assert/strict";
import test from "node:test";
import { applyAppearance } from "../src/appearance.ts";

test("the app's word that there is no graphics acceleration wins over a WebGL probe that passes", () => {
  const classesFor = (solid: boolean) => {
    const classes: string[] = [];
    Object.assign(globalThis, {
      window: { __TALARIS_SOLID__: solid },
      document: {
        documentElement: { classList: { add: (name: string) => classes.push(name) } },
        createElement: () => ({ getContext: () => ({ getExtension: () => null }) }),
      },
    });
    try {
      applyAppearance();
    } finally {
      Object.assign(globalThis, { window: undefined, document: undefined });
    }
    return classes;
  };
  assert.deepEqual(classesFor(true), ["solid"]);
  assert.deepEqual(classesFor(false), []);
});
