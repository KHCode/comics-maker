// Pure, framework-agnostic conversion of a panel (see the doc's schema:
// { id, pts:[[x,y]...], strokes:[...], photo:{...}|null }) into the data
// needed to render it as an SVG shape. No DOM dependency — this works the
// same for any point count/arrangement (a 4-point Box, a 4-point Slant, a
// 14-point Round ellipse, a 20-point Burst star all just become polygons)
// so it doesn't need to know which "kind" produced the points. The one
// exception is panel.curved (Round panels, see panel_shapes.js), drawn as a
// smooth curve through the same points. See
// app/javascript/controllers/panel_controller.js for the DOM glue that
// actually renders this into an <svg>.
export function panelToRenderData(panel) {
  if (!Array.isArray(panel.pts) || panel.pts.length < 3) {
    throw new Error(`Panel ${panel.id} needs at least 3 points to render`)
  }

  return {
    id: panel.id,
    clipPathId: clipPathId(panel.id),
    pointsAttr: pointsToAttr(panel.pts),
    curved: Boolean(panel.curved),
    pathD: panelPathD(panel)
  }
}

export function panelPathD(panel) {
  return panel.curved ? pointsToSmoothPathD(panel.pts) : pointsToPathD(panel.pts)
}

export function clipPathId(panelId) {
  return `panel-clip-${panelId}`
}

export function pointsToAttr(pts) {
  return pts.map(([ x, y ]) => `${x},${y}`).join(" ")
}

// A closed <path> "d" attribute for the same points — used where multiple
// subpaths need to combine (e.g. Draw mode's focus dimming, which unions
// an outer rect with an inner panel shape via fill-rule: evenodd to
// "punch a hole"), which a single <polygon> can't express.
export function pointsToPathD(pts) {
  return `M ${pts.map(([ x, y ]) => `${x},${y}`).join(" L ")} Z`
}

function round2(n) {
  return Math.round(n * 100) / 100
}

// Catmull-Rom-style cubics. k is chosen so n points evenly spaced on a circle
// get the standard Bézier circle handle, (4/3)·tan(θ/4)·r with θ = 2π/n:
// under 0.03% radial error even at n = 4. Béziers are affine-invariant, so a
// stretched Round panel stays a true ellipse.
export function pointsToSmoothPathD(pts) {
  const n = pts.length
  const k = ((4 / 3) * Math.tan(Math.PI / (2 * n))) / (2 * Math.sin((2 * Math.PI) / n))
  const at = (i) => pts[(i + n) % n]

  const segments = pts.map(([ x1, y1 ], i) => {
    const [ x0, y0 ] = at(i - 1)
    const [ x2, y2 ] = at(i + 1)
    const [ x3, y3 ] = at(i + 2)
    const c1 = [ round2(x1 + k * (x2 - x0)), round2(y1 + k * (y2 - y0)) ]
    const c2 = [ round2(x2 - k * (x3 - x1)), round2(y2 - k * (y3 - y1)) ]
    return `C ${c1.join(",")} ${c2.join(",")} ${x2},${y2}`
  })

  return `M ${pts[0][0]},${pts[0][1]} ${segments.join(" ")} Z`
}
