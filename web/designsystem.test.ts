import { test } from "node:test";
import assert from "node:assert/strict";
import { groupTokens } from "./designsystem.ts";

test("every token lands in exactly one group", () => {
  const g = groupTokens();
  const names = Object.values(g).flat().map((r) => r.name);
  assert.equal(new Set(names).size, names.length);
  assert.ok(g.colors.some((r) => r.name === "ink"));
  assert.ok(g.type.some((r) => r.name === "fs-md"));
  assert.ok(g.layers.some((r) => r.name === "z-float"));
  assert.ok(g.radii.every((r) => r.name.startsWith("radius-")));
});

test("named phone differences show on their row", () => {
  const g = groupTokens({ theme: { ink: { light: "#000", dark: "#fff" } }, static: {}, mobile: { ink: { light: "#111", dark: "#eee", why: "x" } } });
  assert.equal(g.colors[0].phone, "#111 / #eee");
});

test("everything that opens over the app shares one layer above the app's own screens", () => {
  const z = Object.fromEntries(groupTokens().layers.map((r) => [r.name, Number(r.light)]));
  assert.ok(z["z-float"] > z["z-top"] && z["z-float"] < z["z-toast"]);
});
