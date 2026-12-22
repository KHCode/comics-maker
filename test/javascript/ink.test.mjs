// Run with: node test/javascript/ink.test.mjs

import test from "node:test"
import assert from "node:assert/strict"
import {
  INK_TOOLS,
  INK_SIZE_MIN,
  INK_SIZE_MAX,
  INK_SIZE_DEFAULT,
  normalizeInkSize,
  eraserRadius,
  toolTipDiameter,
  INK_COLORS,
  pressureOrDefault,
  strokeWidth,
  eraseStrokes,
  hexToRgb
} from "../../app/javascript/kapow/ink.js"

test("INK_COLORS exposes exactly 7 swatches", () => {
  assert.equal(INK_COLORS.length, 7)
})

test("hexToRgb parses a #rrggbb string into its 0-255 components", () => {
  assert.deepEqual(hexToRgb("#1c1a17"), [ 0x1c, 0x1a, 0x17 ])
  assert.deepEqual(hexToRgb("#ffffff"), [ 255, 255, 255 ])
  assert.deepEqual(hexToRgb("#000000"), [ 0, 0, 0 ])
})

test("hexToRgb round-trips every INK_COLORS swatch to valid byte values", () => {
  for (const hex of INK_COLORS) {
    const [ r, g, b ] = hexToRgb(hex)
    for (const channel of [ r, g, b ]) {
      assert.ok(Number.isInteger(channel) && channel >= 0 && channel <= 255)
    }
  }
})

test("pressureOrDefault passes through a real pressure reading", () => {
  assert.equal(pressureOrDefault(0.8), 0.8)
})

test("pressureOrDefault falls back to 0.5 for a zero/missing reading", () => {
  assert.equal(pressureOrDefault(0), 0.5)
  assert.equal(pressureOrDefault(undefined), 0.5)
})

test("strokeWidth at default pressure is just the base width for Pen", () => {
  assert.equal(strokeWidth(4, "pen"), 4)
  assert.equal(strokeWidth(8, "pen"), 8)
  assert.equal(strokeWidth(13, "pen"), 13)
})

test("strokeWidth applies Marker's 2.4x width multiplier", () => {
  assert.equal(strokeWidth(8, "marker"), 19.2)
})

test("strokeWidth scales with pressure relative to the 0.5 default", () => {
  assert.equal(strokeWidth(8, "pen", 1), 16)
  assert.equal(strokeWidth(8, "pen", 0.25), 4)
})

test("strokeWidth clamps an out-of-range base width and defaults a missing one", () => {
  assert.equal(strokeWidth(999, "pen"), INK_SIZE_MAX)
  assert.equal(strokeWidth(0, "pen"), INK_SIZE_MIN)
  assert.equal(strokeWidth(undefined, "pen"), INK_SIZE_DEFAULT)
})

test("normalizeInkSize parses slider strings", () => {
  assert.equal(normalizeInkSize("12"), 12)
  assert.equal(normalizeInkSize("nope"), INK_SIZE_DEFAULT)
})

test("eraserRadius is 1.5x the base width", () => {
  assert.equal(eraserRadius(8), 12)
})

test("toolTipDiameter matches each tool's actual mark", () => {
  assert.equal(toolTipDiameter(8, "pen"), 8)
  assert.equal(toolTipDiameter(8, "marker"), 19.2)
  assert.equal(toolTipDiameter(8, "eraser"), 24)
})

test("the largest tip still fits the 64px slider preview", () => {
  for (const tool of [ "pen", "marker", "eraser" ]) {
    assert.ok(toolTipDiameter(INK_SIZE_MAX, tool) <= 64)
  }
})

test("INK_TOOLS gives Marker a 45% opacity and Pen full opacity", () => {
  assert.equal(INK_TOOLS.marker.opacity, 0.45)
  assert.equal(INK_TOOLS.pen.opacity, 1)
})

test("eraseStrokes leaves strokes untouched when the eraser never gets close", () => {
  const strokes = [ { tool: "pen", color: "#000", w: 4, op: 1, pts: [ [ 0, 0 ], [ 100, 0 ] ] } ]
  const result = eraseStrokes(strokes, [ [ 500, 500 ] ], 10)
  assert.deepEqual(result, strokes)
})

test("eraseStrokes removes a stroke entirely when the eraser covers all of it", () => {
  const strokes = [ { tool: "pen", color: "#000", w: 4, op: 1, pts: [ [ 0, 0 ], [ 5, 0 ], [ 10, 0 ] ] } ]
  const result = eraseStrokes(strokes, [ [ 5, 0 ] ], 50)
  assert.deepEqual(result, [])
})

test("eraseStrokes splits a stroke into two segments when the eraser passes through its middle", () => {
  const strokes = [ { tool: "pen", color: "#000", w: 4, op: 1, pts: [ [ 0, 0 ], [ 10, 0 ], [ 20, 0 ], [ 30, 0 ], [ 40, 0 ] ] } ]
  const result = eraseStrokes(strokes, [ [ 20, 0 ] ], 5)

  assert.equal(result.length, 2)
  assert.deepEqual(result[0].pts, [ [ 0, 0 ], [ 10, 0 ] ])
  assert.deepEqual(result[1].pts, [ [ 30, 0 ], [ 40, 0 ] ])
})

test("eraseStrokes drops a surviving segment with fewer than 2 points", () => {
  const strokes = [ { tool: "pen", color: "#000", w: 4, op: 1, pts: [ [ 0, 0 ], [ 10, 0 ], [ 20, 0 ] ] } ]
  // erasing everything but the very first point leaves a 1-point remnant
  const result = eraseStrokes(strokes, [ [ 10, 0 ], [ 20, 0 ] ], 3)
  assert.deepEqual(result, [])
})

test("eraseStrokes preserves the other stroke fields (tool/color/w/op) on surviving segments", () => {
  const strokes = [ { tool: "marker", color: "#e0452d", w: 19.2, op: 0.45, pts: [ [ 0, 0 ], [ 10, 0 ], [ 20, 0 ] ] } ]
  const result = eraseStrokes(strokes, [ [ 100, 100 ] ], 5)
  assert.deepEqual(result, strokes)
})

test("eraseStrokes leaves other strokes on the same panel untouched", () => {
  const untouched = { tool: "pen", color: "#000", w: 4, op: 1, pts: [ [ 500, 500 ], [ 600, 500 ] ] }
  const erased = { tool: "pen", color: "#000", w: 4, op: 1, pts: [ [ 0, 0 ], [ 5, 0 ] ] }
  const result = eraseStrokes([ untouched, erased ], [ [ 2, 0 ] ], 10)
  assert.deepEqual(result, [ untouched ])
})
