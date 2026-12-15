// Run with: node test/javascript/panel_render.test.mjs

import test from "node:test"
import assert from "node:assert/strict"
import { panelToRenderData, clipPathId, pointsToAttr, pointsToPathD, pointsToSmoothPathD, panelPathD } from "../../app/javascript/kapow/panel_render.js"

function ellipsePoints(cx, cy, rx, ry, count = 14) {
  return Array.from({ length: count }, (_, i) => {
    const angle = (2 * Math.PI * i) / count
    return [ cx + rx * Math.cos(angle), cy + ry * Math.sin(angle) ]
  })
}

function starPoints(cx, cy, outerR, innerR, points = 10) {
  const count = points * 2
  return Array.from({ length: count }, (_, i) => {
    const angle = (Math.PI * i) / points
    const r = i % 2 === 0 ? outerR : innerR
    return [ cx + r * Math.sin(angle), cy - r * Math.cos(angle) ]
  })
}

test("pointsToAttr renders a plain SVG points string", () => {
  assert.equal(pointsToAttr([ [ 0, 0 ], [ 100, 0 ], [ 100, 100 ] ]), "0,0 100,0 100,100")
})

test("clipPathId is namespaced and stable per panel id", () => {
  assert.equal(clipPathId("p1"), "panel-clip-p1")
  assert.equal(clipPathId("p1"), clipPathId("p1"))
  assert.notEqual(clipPathId("p1"), clipPathId("p2"))
})

test("throws for a panel with fewer than 3 points", () => {
  assert.throws(() => panelToRenderData({ id: "bad", pts: [ [ 0, 0 ], [ 1, 1 ] ] }), /at least 3 points/)
})

test("throws for a panel with no pts at all", () => {
  assert.throws(() => panelToRenderData({ id: "bad" }), /at least 3 points/)
})

test("renders a Box (4-point rectangle)", () => {
  const panel = { id: "box1", pts: [ [ 0, 0 ], [ 100, 0 ], [ 100, 100 ], [ 0, 100 ] ] }
  const data = panelToRenderData(panel)

  assert.equal(data.id, "box1")
  assert.equal(data.clipPathId, "panel-clip-box1")
  assert.equal(data.pointsAttr, "0,0 100,0 100,100 0,100")
})

test("renders a Slant (4-point parallelogram)", () => {
  const panel = { id: "slant1", pts: [ [ 20, 0 ], [ 120, 0 ], [ 100, 100 ], [ 0, 100 ] ] }
  const data = panelToRenderData(panel)

  assert.equal(data.pointsAttr, "20,0 120,0 100,100 0,100")
})

test("renders a Round panel (14-point ellipse)", () => {
  const pts = ellipsePoints(310, 400, 120, 150, 14)
  const panel = { id: "round1", pts }
  const data = panelToRenderData(panel)

  assert.equal(pts.length, 14)
  assert.equal(data.pointsAttr.split(" ").length, 14)
})

test("renders a Burst panel (20-point star)", () => {
  const pts = starPoints(310, 400, 120, 60, 10)
  const panel = { id: "burst1", pts }
  const data = panelToRenderData(panel)

  assert.equal(pts.length, 20)
  assert.equal(data.pointsAttr.split(" ").length, 20)
})

test("pointsToPathD renders a closed path with M/L/Z", () => {
  assert.equal(pointsToPathD([ [ 0, 0 ], [ 100, 0 ], [ 100, 100 ] ]), "M 0,0 L 100,0 L 100,100 Z")
})

// parses only the "M x,y (C ...)* Z" shape pointsToSmoothPathD emits
function sampleSmoothPath(d, steps = 8) {
  const nums = d.match(/-?[\d.]+(?:e-?\d+)?/g).map(Number)
  let [ px, py ] = nums.slice(0, 2)
  const samples = []
  for (let i = 2; i < nums.length; i += 6) {
    const [ c1x, c1y, c2x, c2y, x, y ] = nums.slice(i, i + 6)
    for (let s = 0; s <= steps; s++) {
      const t = s / steps
      const u = 1 - t
      samples.push([
        u * u * u * px + 3 * u * u * t * c1x + 3 * u * t * t * c2x + t * t * t * x,
        u * u * u * py + 3 * u * u * t * c1y + 3 * u * t * t * c2y + t * t * t * y
      ])
    }
    px = x
    py = y
  }
  return samples
}

test("pointsToSmoothPathD through evenly spaced circle points draws a true circle", () => {
  for (const count of [ 4, 14 ]) {
    const d = pointsToSmoothPathD(ellipsePoints(0, 0, 100, 100, count))
    assert.match(d, /^M .* Z$/)
    assert.equal((d.match(/C /g) || []).length, count)
    for (const [ x, y ] of sampleSmoothPath(d)) {
      assert.ok(Math.abs(Math.hypot(x, y) - 100) < 0.1, `radius off at ${x},${y} (${count} points)`)
    }
  }
})

test("pointsToSmoothPathD through evenly spaced ellipse points draws a true ellipse", () => {
  const d = pointsToSmoothPathD(ellipsePoints(310, 400, 120, 150, 14))
  for (const [ x, y ] of sampleSmoothPath(d)) {
    const r = Math.hypot((x - 310) / 120, (y - 400) / 150)
    assert.ok(Math.abs(r - 1) < 0.001, `off the ellipse at ${x},${y}`)
  }
})

test("panelPathD is smooth only for curved panels", () => {
  const pts = ellipsePoints(0, 0, 100, 100, 14)
  assert.equal(panelPathD({ id: "p", pts }), pointsToPathD(pts))
  assert.equal(panelPathD({ id: "p", pts, curved: true }), pointsToSmoothPathD(pts))
  assert.equal(panelToRenderData({ id: "p", pts, curved: true }).curved, true)
  assert.equal(panelToRenderData({ id: "p", pts }).curved, false)
})
