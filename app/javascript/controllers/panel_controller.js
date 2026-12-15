import { Controller } from "@hotwired/stimulus"
import { panelToRenderData, pointsToAttr, pointsToPathD, pointsToSmoothPathD, panelPathD, clipPathId } from "kapow/panel_render"
import { generateId } from "kapow/panel_shapes"
import {
  boundingBox,
  translatePoints,
  scaleFromCornerDrag,
  cornerScaleFactors,
  scalePointsFromAnchor,
  updateVertex,
  insertMidpointVertex,
  removeVertex
} from "kapow/panel_geometry"
import { INK_TOOLS, INK_SIZES, INK_COLORS, pressureOrDefault, strokeWidth, eraseStrokes, hexToRgb } from "kapow/ink"
import { bucketFillRegion, filledBounds } from "kapow/flood_fill"
import {
  defaultPhoto,
  photoUrl,
  photoRenderBox,
  photoFilterCss,
  clampScalePct,
  clampRotateDeg,
  clampAdjust,
  clampHueDeg,
  handleLocalPositions,
  toLocalPoint,
  toWorldPoint,
  scalePctFromHandleDrag
} from "kapow/photo"
import { DirectUpload } from "@rails/activestorage"

const SVG_NS = "http://www.w3.org/2000/svg"
const HANDLE_SIZE = 24 // page units, not screen pixels
const VERTEX_HANDLE_RADIUS = 12
const MIDPOINT_HANDLE_SIZE = 16
const CORNERS = [ "nw", "ne", "se", "sw" ]

const BAR_BUTTON_SIZE = 44
const BAR_BUTTON_GAP = 8
const BAR_MARGIN_ABOVE = 12
const DUPLICATE_OFFSET = 24

// Paint bucket (see startBucketFill) — raster pixels per page unit used
// only for that click's own one-off flood-fill computation, never stored.
// High enough that a typical ink stroke width (4-14 units, see INK_SIZES)
// rasterizes as a solid multi-pixel-thick wall the fill can't leak
// through; not so high that flood-filling a full-bleed panel is slow.
const BUCKET_FILL_SCALE = 2

// How much margin (as a fraction of the focused panel's own width/height)
// stays visible around it when zoomed in — just enough to see past its
// edge into the dimmed context, not a large buffer that eats into how big
// the panel itself renders.
const FOCUS_MARGIN_RATIO = 0.04

// The eraser's hit-test radius (page units) is a multiple of the current
// brush size's base width — bigger than the equivalent pen/marker stroke
// so it's actually usable as an eraser rather than requiring pixel-precise
// passes over thin ink lines.
const ERASER_RADIUS_MULTIPLIER = 1.5

// How far (screen pixels, not page units — this is about perceiving a
// deliberate drag vs. a stationary tap, which is inherently a physical/
// screen-space judgment regardless of the current zoom level) a pointer
// has to move during a photo-pan gesture before it counts as an actual
// pan rather than a tap toggling the resize handles (see startPhotoPan).
const PHOTO_TAP_THRESHOLD_PX = 6

// The photo's resize handles are sized in *screen* pixels, not page units
// (see photoHandleRadius) — Draw mode's focused view zooms a panel in far
// enough to fill most of the canvas (see updateFocusViewBox), so a
// page-unit radius that looks right for Layout mode's own (unzoomed)
// corner handles would render enormous here.
const PHOTO_HANDLE_SCREEN_RADIUS_PX = 9

// Renders panels as SVG shapes with matching clip-paths (see
// kapow/panel_render.js), and handles selecting, dragging (move),
// corner-handle scaling, the floating bar (shape/duplicate/delete), and
// per-vertex shape editing. Live-drags update the DOM directly for
// immediate feedback and only commit through the document store — the
// single mutation path (see kapow/document_store.js) — once, on release
// (or immediately, for one-shot actions like duplicate/delete/insert/
// remove vertex). That avoids tearing down and rebuilding the dragged
// element on every pointermove, which would otherwise fight the drag
// gesture itself.
export default class extends Controller {
  static targets = ["canvas"]

  connect() {
    if (!this.documentStoreController) {
      console.error("panel_controller: no document-store controller found on this element")
      return
    }

    this.selectedPanelId = null
    this.shapeMode = false
    this.focusedPanelId = null
    this.photoSelected = false
    this.originalViewBox = this.canvasTarget.getAttribute("viewBox")
    this.boundHandleKeydown = this.handleKeydown.bind(this)
    document.addEventListener("keydown", this.boundHandleKeydown)
    this.renderAll(this.currentPanels)
  }

  disconnect() {
    document.removeEventListener("keydown", this.boundHandleKeydown)
  }

  refresh(event) {
    this.renderAll(event.detail.state.panels)
  }

  deselectOnBackgroundPointerDown(event) {
    if (event.target !== this.canvasTarget) return

    if (this.focusedPanelId) {
      this.exitFocus()
    } else {
      this.deselect()
    }
  }

  handleKeydown(event) {
    if (!this.selectedPanelId) return
    if (event.key !== "Delete" && event.key !== "Backspace") return
    if (this.isEditableTarget(event.target)) return

    event.preventDefault()
    this.deleteSelected()
  }

  isEditableTarget(target) {
    return target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable
  }

  renderAll(panels) {
    this.clear()
    // Sibling panels are left out entirely while focused, not just dimmed —
    // their strokes would otherwise show through the (translucent) focus
    // overlay, made worse by stroke-width scaling up along with the zoom.
    const panelsToRender = this.focusedPanelId
      ? panels.filter((panel) => panel.id === this.focusedPanelId)
      : panels
    for (const panel of panelsToRender) this.renderPanel(panel)
    this.renderSelectionUI(panels)
    this.renderPhotoHandles(panels)
    this.renderFocusOverlay(panels)
  }

  clear() {
    this.canvasTarget.querySelectorAll(":scope > .panel-outline, :scope > .panel-background, :scope > .panel-handle, :scope > .photo-handle, :scope > .panel-floating-bar, :scope > .panel-focus-dim, :scope > .panel-photo, :scope > .panel-fills, :scope > .panel-ink, :scope > defs").forEach((el) => el.remove())
    this._defs = null
    this._floatingBar = null
  }

  renderPanel(panel) {
    const { clipPathId: clipId } = panelToRenderData(panel)

    const clipPath = document.createElementNS(SVG_NS, "clipPath")
    clipPath.setAttribute("id", clipId)
    clipPath.appendChild(this.buildPanelShape(panel))
    this.defs.appendChild(clipPath)

    // An opaque backing shape, painted before anything else this panel
    // owns, so an overlapping panel earlier in the array (rendered
    // earlier, and therefore visually beneath this one — see
    // bringToFront/sendToBack) has its ink and outline actually hidden by
    // this one rather than showing through a transparent panel interior.
    // Its own fill defaults to white via CSS (see .panel-background) but
    // an inline style (set below) wins over that once the paint bucket
    // has set panel.bg to something else — a plain SVG presentation
    // attribute couldn't do this, since any CSS class rule always beats
    // one regardless of selector specificity; only an inline style does.
    const background = this.buildPanelShape(panel)
    background.setAttribute("class", "panel-background")
    background.dataset.panelId = panel.id
    if (panel.bg) background.style.fill = panel.bg
    this.canvasTarget.appendChild(background)

    // Photo sits between the opaque background and the ink layer — under
    // the background it'd never be visible; under the ink, drawing "on
    // top of" an inserted photo (the doc's own framing for the two Draw
    // layers) wouldn't be possible.
    const photoGroup = document.createElementNS(SVG_NS, "g")
    photoGroup.setAttribute("class", "panel-photo")
    photoGroup.setAttribute("clip-path", `url(#${clipId})`)
    photoGroup.dataset.panelId = panel.id
    this.canvasTarget.appendChild(photoGroup)
    this.renderPhotoGroup(panel.id, panel)

    // Paint-bucket fills (see startBucketFill) sit above the photo but
    // below the ink strokes that enclosed them — so drawing a boundary
    // loop, then filling inside it, always leaves that boundary crisply
    // visible on top of the fill color, the same way real inking/coloring
    // order works regardless of which was actually drawn first.
    const fillsGroup = document.createElementNS(SVG_NS, "g")
    fillsGroup.setAttribute("class", "panel-fills")
    fillsGroup.setAttribute("clip-path", `url(#${clipId})`)
    fillsGroup.dataset.panelId = panel.id
    this.canvasTarget.appendChild(fillsGroup)
    // panel.fills may be missing entirely on a panel saved before this
    // feature existed — treated as "no fills yet", the same as any other
    // page-JSON field a schema addition might introduce (see Page#data's
    // own schema_version comment).
    this.renderFillsGroup(panel.id, panel.fills || [])

    // Ink is appended (and clipped to the panel's own shape) before the
    // outline shape below, so the panel's border always renders crisp on
    // top of any ink that reaches its edge, rather than being painted over.
    const inkGroup = document.createElementNS(SVG_NS, "g")
    inkGroup.setAttribute("class", "panel-ink")
    inkGroup.setAttribute("clip-path", `url(#${clipId})`)
    inkGroup.dataset.panelId = panel.id
    this.canvasTarget.appendChild(inkGroup)
    this.renderInkGroup(panel.id, panel.strokes)

    const outline = this.buildPanelShape(panel)
    outline.setAttribute("class", panel.id === this.selectedPanelId ? "panel-outline panel-outline--selected" : "panel-outline")
    outline.setAttribute("clip-path", `url(#${clipId})`)
    outline.dataset.panelId = panel.id
    outline.addEventListener("pointerdown", (event) => this.handlePanelPointerDown(event, panel.id))
    this.canvasTarget.appendChild(outline)
  }

  // updatePanelDom redraws mid-drag from bare pts, with no panel object, so
  // the element's tag is the only record of whether the panel is curved.
  buildPanelShape(panel) {
    const shape = document.createElementNS(SVG_NS, panel.curved ? "path" : "polygon")
    this.setPanelShapePoints(shape, panel.pts)
    return shape
  }

  setPanelShapePoints(shape, pts) {
    if (shape.tagName === "path") shape.setAttribute("d", pointsToSmoothPathD(pts))
    else shape.setAttribute("points", pointsToAttr(pts))
  }

  // Rebuilds one panel's ink strokes as <polyline> elements — used both for
  // the initial render and for the eraser's live preview (see
  // startErasing), where the number of surviving segments changes on every
  // move as strokes get split/removed, so patching individual elements in
  // place isn't an option the way a plain pen stroke's live redraw is.
  renderInkGroup(panelId, strokes) {
    const group = this.canvasTarget.querySelector(`.panel-ink[data-panel-id="${panelId}"]`)
    if (!group) return

    group.replaceChildren(...strokes.map((stroke) => this.buildInkPolyline(stroke)))
  }

  buildInkPolyline(stroke) {
    const polyline = document.createElementNS(SVG_NS, "polyline")
    polyline.setAttribute("points", pointsToAttr(stroke.pts))
    polyline.setAttribute("fill", "none")
    polyline.setAttribute("stroke", stroke.color)
    polyline.setAttribute("stroke-width", stroke.w)
    polyline.setAttribute("stroke-opacity", stroke.op)
    polyline.setAttribute("stroke-linecap", "round")
    polyline.setAttribute("stroke-linejoin", "round")
    return polyline
  }

  // The photo's actual render box (center/width/height) for a given pts +
  // photo pair — shared by rendering the <image> itself, positioning its
  // scale handles, and both gestures' live previews, so all four stay
  // derived from the exact same math.
  computePhotoRender(pts, photo) {
    if (!photo) return null
    const box = boundingBox(pts)
    const boxCenter = { x: (box.minX + box.maxX) / 2, y: (box.minY + box.maxY) / 2 }
    return photoRenderBox(photo, boxCenter, box.maxX - box.minX, box.maxY - box.minY)
  }

  // Rebuilds one panel's photo (if any) as a single clipped <image> — used
  // for the initial render and for the pan/scale gestures' live previews
  // (see startPhotoPan/startPhotoScale), which re-render with a locally-
  // modified photo object on every move and only commit the final values
  // through the document store on release.
  renderPhotoGroup(panelId, panel) {
    const group = this.canvasTarget.querySelector(`.panel-photo[data-panel-id="${panelId}"]`)
    if (!group) return
    group.replaceChildren()
    if (!panel.photo) return

    const render = this.computePhotoRender(panel.pts, panel.photo)

    const inner = document.createElementNS(SVG_NS, "g")
    inner.setAttribute(
      "transform",
      `translate(${render.centerX} ${render.centerY}) rotate(${panel.photo.rot}) scale(${panel.photo.flip ? -1 : 1} 1)`
    )

    const image = document.createElementNS(SVG_NS, "image")
    image.setAttribute("href", photoUrl(panel.photo))
    image.setAttribute("x", -render.width / 2)
    image.setAttribute("y", -render.height / 2)
    image.setAttribute("width", render.width)
    image.setAttribute("height", render.height)
    image.setAttribute("preserveAspectRatio", "none")
    image.style.filter = photoFilterCss(panel.photo)

    inner.appendChild(image)
    group.appendChild(inner)
  }

  // Rebuilds one panel's paint-bucket fills as plain positioned <image>
  // elements (each one's own already-colored, already-cropped PNG — see
  // startBucketFill) — no per-fill transform needed the way photo has
  // (rotate/flip/pan), since a fill is never anything but "exactly this
  // rectangle of exactly these pixels".
  renderFillsGroup(panelId, fills) {
    const group = this.canvasTarget.querySelector(`.panel-fills[data-panel-id="${panelId}"]`)
    if (!group) return
    group.replaceChildren(...fills.map((fill) => {
      const image = document.createElementNS(SVG_NS, "image")
      image.setAttribute("href", fill.dataUrl)
      image.setAttribute("x", fill.x)
      image.setAttribute("y", fill.y)
      image.setAttribute("width", fill.w)
      image.setAttribute("height", fill.h)
      image.setAttribute("preserveAspectRatio", "none")
      return image
    }))
  }

  // 8 drag handles (4 corners + 4 edge midpoints) for directly resizing
  // the focused panel's photo — shown only once the photo itself has been
  // tapped (see startPhotoPan's tap/drag distinction), not by default,
  // the same "select, then see handles" flow Layout mode's own panel
  // selection already uses.
  renderPhotoHandles(panels) {
    if (!this.focusedPanelId || !this.photoSelected || this.currentDrawLayer !== "photo") return

    const panel = panels.find((p) => p.id === this.focusedPanelId)
    if (!panel?.photo) return

    const render = this.computePhotoRender(panel.pts, panel.photo)
    const center = { x: render.centerX, y: render.centerY }
    const positions = handleLocalPositions(render.width, render.height)

    Object.entries(positions).forEach(([ name, [ lx, ly ] ]) => {
      const world = toWorldPoint({ x: lx, y: ly }, center, panel.photo.rot, panel.photo.flip)

      const handle = document.createElementNS(SVG_NS, "circle")
      handle.setAttribute("class", "photo-handle")
      handle.dataset.photoHandle = name
      handle.setAttribute("cx", world.x)
      handle.setAttribute("cy", world.y)
      handle.setAttribute("r", this.photoHandleRadius)
      handle.addEventListener("pointerdown", (event) => this.startPhotoScale(event, panel.id, name))
      this.canvasTarget.appendChild(handle)
    })
  }

  // Converts the desired on-screen handle size (see
  // PHOTO_HANDLE_SCREEN_RADIUS_PX) into page units at the *current* zoom
  // level, so the dots stay a constant, sensible size regardless of how
  // far a given panel happens to be zoomed in.
  get photoHandleRadius() {
    const rect = this.canvasTarget.getBoundingClientRect()
    const viewBoxWidth = this.canvasTarget.viewBox.baseVal.width
    if (!rect.width || !viewBoxWidth) return PHOTO_HANDLE_SCREEN_RADIUS_PX

    const scale = rect.width / viewBoxWidth
    return PHOTO_HANDLE_SCREEN_RADIUS_PX / scale
  }

  // Live-repositions the 8 handle dots during a scale drag (see
  // startPhotoScale) without rebuilding them, matching every other live-
  // drag preview in this controller.
  updatePhotoHandlePositions(pts, photo) {
    const render = this.computePhotoRender(pts, photo)
    if (!render) return
    const center = { x: render.centerX, y: render.centerY }
    const positions = handleLocalPositions(render.width, render.height)

    this.canvasTarget.querySelectorAll(".photo-handle").forEach((handle) => {
      const localPos = positions[handle.dataset.photoHandle]
      if (!localPos) return
      const world = toWorldPoint({ x: localPos[0], y: localPos[1] }, center, photo.rot, photo.flip)
      handle.setAttribute("cx", world.x)
      handle.setAttribute("cy", world.y)
    })
  }

  // Draw mode's zoomed-in focus view: a dark overlay covering the whole
  // (already-zoomed, see updateFocusViewBox) visible area with the
  // focused panel's own shape cut out of it via fill-rule: evenodd —
  // "dimming the rest of the page" without needing a second element per
  // panel or a <mask>.
  renderFocusOverlay(panels) {
    if (!this.focusedPanelId) return
    const panel = panels.find((p) => p.id === this.focusedPanelId)
    if (!panel) return

    const viewBox = this.canvasTarget.viewBox.baseVal
    const outerPts = [
      [ viewBox.x, viewBox.y ],
      [ viewBox.x + viewBox.width, viewBox.y ],
      [ viewBox.x + viewBox.width, viewBox.y + viewBox.height ],
      [ viewBox.x, viewBox.y + viewBox.height ]
    ]

    const overlay = document.createElementNS(SVG_NS, "path")
    overlay.setAttribute("class", "panel-focus-dim")
    overlay.setAttribute("fill-rule", "evenodd")
    overlay.setAttribute("d", `${pointsToPathD(outerPts)} ${panelPathD(panel)}`)
    overlay.addEventListener("pointerdown", (event) => {
      event.stopPropagation()
      this.exitFocus()
    })
    this.canvasTarget.appendChild(overlay)
  }

  renderSelectionUI(panels) {
    if (!this.selectedPanelId) return
    const panel = panels.find((p) => p.id === this.selectedPanelId)
    if (!panel) return

    if (this.shapeMode) {
      this.renderVertexHandles(panel.pts)
    } else {
      this.renderCornerHandles(panel.pts)
    }
    this.renderFloatingBar(panel.pts)
  }

  renderCornerHandles(pts) {
    const box = boundingBox(pts)
    for (const corner of CORNERS) {
      const [ cx, cy ] = this.cornerPosition(box, corner)
      const handle = document.createElementNS(SVG_NS, "rect")
      handle.setAttribute("class", "panel-handle")
      handle.dataset.corner = corner
      handle.setAttribute("x", cx - HANDLE_SIZE / 2)
      handle.setAttribute("y", cy - HANDLE_SIZE / 2)
      handle.setAttribute("width", HANDLE_SIZE)
      handle.setAttribute("height", HANDLE_SIZE)
      handle.addEventListener("pointerdown", (event) => this.startScale(event, this.selectedPanelId, corner))
      this.canvasTarget.appendChild(handle)
    }
  }

  // ✎ shape mode: a draggable circle at every vertex, plus a smaller ◆
  // (diamond) at every edge midpoint to insert a new vertex there.
  // Double-tapping a vertex removes it (minimum 3 kept, see removeVertex).
  renderVertexHandles(pts) {
    pts.forEach((point, index) => {
      const [ x, y ] = point
      const handle = document.createElementNS(SVG_NS, "circle")
      handle.setAttribute("class", "panel-handle panel-handle--vertex")
      handle.dataset.vertexIndex = index
      handle.setAttribute("cx", x)
      handle.setAttribute("cy", y)
      handle.setAttribute("r", VERTEX_HANDLE_RADIUS)
      handle.addEventListener("pointerdown", (event) => this.startVertexDrag(event, this.selectedPanelId, index))
      handle.addEventListener("dblclick", (event) => this.removeVertexAt(event, this.selectedPanelId, index))
      this.canvasTarget.appendChild(handle)
    })

    pts.forEach((point, index) => {
      const [ mx, my ] = this.midpoint(pts, index)
      const handle = document.createElementNS(SVG_NS, "rect")
      handle.setAttribute("class", "panel-handle panel-handle--midpoint")
      handle.dataset.edgeIndex = index
      handle.setAttribute("width", MIDPOINT_HANDLE_SIZE)
      handle.setAttribute("height", MIDPOINT_HANDLE_SIZE)
      handle.setAttribute("x", mx - MIDPOINT_HANDLE_SIZE / 2)
      handle.setAttribute("y", my - MIDPOINT_HANDLE_SIZE / 2)
      handle.setAttribute("transform", `rotate(45 ${mx} ${my})`)
      handle.addEventListener("pointerdown", (event) => this.insertVertexAt(event, this.selectedPanelId, index))
      this.canvasTarget.appendChild(handle)
    })
  }

  midpoint(pts, index) {
    const [ ax, ay ] = pts[index]
    const [ bx, by ] = pts[(index + 1) % pts.length]
    return [ (ax + bx) / 2, (ay + by) / 2 ]
  }

  cornerPosition(box, corner) {
    const x = corner === "nw" || corner === "sw" ? box.minX : box.maxX
    const y = corner === "nw" || corner === "ne" ? box.minY : box.maxY
    return [ x, y ]
  }

  // The floating bar (✎ shape / ⧉ duplicate / 🗑 delete) is drawn once as a
  // <g> and repositioned via its transform during drags, rather than
  // rebuilt — see updateFloatingBarPosition.
  renderFloatingBar(pts) {
    const bar = document.createElementNS(SVG_NS, "g")
    bar.setAttribute("class", "panel-floating-bar")

    this.floatingBarButtons.forEach((button, index) => {
      const group = document.createElementNS(SVG_NS, "g")
      group.setAttribute("class", `floating-bar-button${button.active ? " floating-bar-button--active" : ""}`)
      group.setAttribute("transform", `translate(${index * (BAR_BUTTON_SIZE + BAR_BUTTON_GAP)}, 0)`)
      group.dataset.barAction = button.action

      const rect = document.createElementNS(SVG_NS, "rect")
      rect.setAttribute("width", BAR_BUTTON_SIZE)
      rect.setAttribute("height", BAR_BUTTON_SIZE)
      rect.setAttribute("rx", 8)
      group.appendChild(rect)

      const label = document.createElementNS(SVG_NS, "text")
      label.setAttribute("x", BAR_BUTTON_SIZE / 2)
      label.setAttribute("y", BAR_BUTTON_SIZE / 2)
      label.textContent = button.label
      group.appendChild(label)

      group.addEventListener("pointerdown", (event) => event.stopPropagation())
      group.addEventListener("click", (event) => {
        event.stopPropagation()
        this.handleFloatingBarAction(button.action)
      })

      bar.appendChild(group)
    })

    this.canvasTarget.appendChild(bar)
    this._floatingBar = bar
    this.positionFloatingBar(bar, pts)
  }

  // One button whose meaning flips with the selected panel's own stacking
  // position: raised to "send to back" once it's already the topmost
  // panel, "bring to front" otherwise — rather than two separate buttons
  // for a state that's only ever relevant in one direction at a time.
  get floatingBarButtons() {
    const isFrontmost = this.isPanelFrontmost(this.selectedPanelId)
    return [
      { action: "shape", label: "✎", active: this.shapeMode },
      { action: "layer", label: isFrontmost ? "⬇" : "⬆" },
      { action: "duplicate", label: "⧉" },
      { action: "delete", label: "🗑" }
    ]
  }

  positionFloatingBar(bar, pts) {
    const box = boundingBox(pts)
    const count = this.floatingBarButtons.length
    const totalWidth = count * BAR_BUTTON_SIZE + (count - 1) * BAR_BUTTON_GAP
    const barX = (box.minX + box.maxX) / 2 - totalWidth / 2
    const barY = Math.max(box.minY - BAR_MARGIN_ABOVE - BAR_BUTTON_SIZE, BAR_MARGIN_ABOVE)
    bar.setAttribute("transform", `translate(${barX}, ${barY})`)
  }

  handleFloatingBarAction(action) {
    if (action === "shape") this.toggleShapeMode()
    else if (action === "layer") this.toggleLayerPosition()
    else if (action === "duplicate") this.duplicateSelected()
    else if (action === "delete") this.deleteSelected()
  }

  // Stacking order is just the panels array's own order — later elements
  // paint later, and therefore sit visually on top (see renderAll/
  // renderPanel) — so there's no separate z-index field to maintain; a
  // newly added panel already lands on top for free, since every add
  // (addPanel/applyPreset/duplicateSelected) appends to the end of the
  // array. "Send to back"/"bring to front" just move the selected panel to
  // the other end of that same array.
  toggleLayerPosition() {
    if (!this.selectedPanelId) return

    if (this.isPanelFrontmost(this.selectedPanelId)) {
      this.sendToBack(this.selectedPanelId)
    } else {
      this.bringToFront(this.selectedPanelId)
    }
  }

  isPanelFrontmost(panelId) {
    const panels = this.currentPanels
    return panels.length > 0 && panels[panels.length - 1].id === panelId
  }

  bringToFront(panelId) {
    this.documentStoreController.store.mutate((state) => {
      const index = state.panels.findIndex((p) => p.id === panelId)
      if (index === -1) return
      const [ panel ] = state.panels.splice(index, 1)
      state.panels.push(panel)
    })
  }

  sendToBack(panelId) {
    this.documentStoreController.store.mutate((state) => {
      const index = state.panels.findIndex((p) => p.id === panelId)
      if (index === -1) return
      const [ panel ] = state.panels.splice(index, 1)
      state.panels.unshift(panel)
    })
  }

  toggleShapeMode() {
    if (!this.selectedPanelId) return
    this.shapeMode = !this.shapeMode
    this.renderAll(this.currentPanels)
  }

  duplicateSelected() {
    if (!this.selectedPanelId) return
    const store = this.documentStoreController.store
    const panel = store.getState().panels.find((p) => p.id === this.selectedPanelId)
    if (!panel) return

    const duplicate = {
      id: generateId(),
      pts: translatePoints(panel.pts, DUPLICATE_OFFSET, DUPLICATE_OFFSET),
      curved: panel.curved ?? false,
      strokes: panel.strokes.map((stroke) => ({ ...stroke, pts: stroke.pts.map(([ x, y ]) => [ x, y ]) })),
      photo: panel.photo ? { ...panel.photo } : null,
      bg: panel.bg ?? null,
      fills: (panel.fills || []).map((fill) => ({ ...fill }))
    }

    store.mutate((state) => {
      state.panels.push(duplicate)
    })

    this.select(duplicate.id)
  }

  deleteSelected() {
    if (!this.selectedPanelId) return
    const panelId = this.selectedPanelId

    // Clear selection state before mutating: the store's onChange callback
    // fires refresh() synchronously (see document_store_controller.js), so
    // this must already be up to date by the time that render happens.
    this.selectedPanelId = null
    this.shapeMode = false

    this.documentStoreController.store.mutate((state) => {
      state.panels = state.panels.filter((p) => p.id !== panelId)
    })
  }

  insertVertexAt(event, panelId, edgeIndex) {
    event.stopPropagation()
    event.preventDefault()

    this.documentStoreController.store.mutate((state) => {
      const panel = state.panels.find((p) => p.id === panelId)
      if (panel) panel.pts = insertMidpointVertex(panel.pts, edgeIndex)
    })
  }

  removeVertexAt(event, panelId, index) {
    event.stopPropagation()
    event.preventDefault()

    const store = this.documentStoreController.store
    const panel = store.getState().panels.find((p) => p.id === panelId)
    if (!panel || panel.pts.length <= 3) return

    store.mutate((state) => {
      const target = state.panels.find((p) => p.id === panelId)
      target.pts = removeVertex(target.pts, index)
    })
  }

  select(panelId) {
    if (this.selectedPanelId === panelId) return
    this.selectedPanelId = panelId
    this.shapeMode = false
    this.renderAll(this.currentPanels)
  }

  deselect() {
    if (!this.selectedPanelId) return
    this.selectedPanelId = null
    this.shapeMode = false
    this.renderAll(this.currentPanels)
  }

  // Layout mode taps a panel to select/drag it; Draw mode's first tap on a
  // panel zooms into it (see focusPanel), and — since focusPanel is then a
  // no-op for the already-focused panel — a subsequent tap/drag on that
  // same (now zoomed-in) panel draws or erases instead. Letter mode
  // doesn't act on a panel tap at all (text elements are their own future
  // layer).
  handlePanelPointerDown(event, panelId) {
    event.stopPropagation()
    event.preventDefault()

    if (this.currentMode === "draw") {
      if (this.focusedPanelId === panelId) {
        if (this.currentDrawLayer === "photo") {
          this.startPhotoPan(event, panelId)
        } else {
          this.startInkGesture(event, panelId)
        }
      } else {
        this.focusPanel(panelId)
      }
      return
    }
    if (this.currentMode !== "layout") return

    // A bubbling Stimulus event rather than relying on the native
    // pointerdown/click bubbling up to the page: this pointerdown already
    // calls stopPropagation (and Chrome drops the compatibility "click"
    // entirely once pointerdown's preventDefault is called), so an
    // ancestor listening for either would never see this interaction.
    this.dispatch("selected", { bubbles: true })
    this.select(panelId)

    const startPoint = this.svgPoint(event)
    // Ink (and, later, photo) moves with the panel — see the doc: "drag to
    // move (strokes and photo move with it)" — so the same translation
    // applied to the panel's pts is applied to every stroke's pts too.
    // Paint-bucket fills (see startBucketFill) get the same treatment —
    // each one is anchored to a specific rectangle of page units, which
    // would otherwise visibly detach from the ink loop that bounds it the
    // moment the panel moves.
    this.beginDrag(
      panelId,
      (originalPts, current) => translatePoints(originalPts, current.x - startPoint.x, current.y - startPoint.y),
      (originalStrokes, current) => originalStrokes.map((stroke) => ({
        ...stroke,
        pts: translatePoints(stroke.pts, current.x - startPoint.x, current.y - startPoint.y)
      })),
      (originalPhoto) => originalPhoto,
      (originalFills, current) => originalFills.map((fill) => ({
        ...fill,
        x: fill.x + (current.x - startPoint.x),
        y: fill.y + (current.y - startPoint.y)
      }))
    )
  }

  // Draw mode's actual drawing gesture, captured once a panel is already
  // zoomed into — Pen/Marker append a new stroke; Eraser instead
  // splits/removes segments of existing strokes it passes over (see
  // startErasing / kapow/ink.js#eraseStrokes); Bucket is a one-shot click,
  // not a drag gesture at all (see startBucketFill).
  startInkGesture(event, panelId) {
    if (this.currentDrawTool === "eraser") {
      this.startErasing(event, panelId)
    } else if (this.currentDrawTool === "bucket") {
      this.startBucketFill(event, panelId)
    } else {
      this.startStroke(event, panelId)
    }
  }

  startStroke(event, panelId) {
    const store = this.documentStoreController.store
    const tool = this.currentDrawTool
    const color = this.currentDrawColor
    const size = this.currentDrawSize

    const startPoint = this.svgPoint(event)
    const pts = [ [ startPoint.x, startPoint.y ] ]
    const pressures = [ pressureOrDefault(event.pressure) ]

    const group = this.canvasTarget.querySelector(`.panel-ink[data-panel-id="${panelId}"]`)
    const polyline = this.buildInkPolyline({ color, w: strokeWidth(size, tool), op: INK_TOOLS[tool]?.opacity ?? 1, pts })
    group?.appendChild(polyline)

    const onMove = (moveEvent) => {
      const point = this.svgPoint(moveEvent)
      pts.push([ point.x, point.y ])
      pressures.push(pressureOrDefault(moveEvent.pressure))
      polyline.setAttribute("points", pointsToAttr(pts))
    }

    const onUp = () => {
      window.removeEventListener("pointermove", onMove)
      window.removeEventListener("pointerup", onUp)

      // A tap with no drag never became a real line — drop the preview
      // rather than persisting a zero-length stroke.
      if (pts.length < 2) {
        polyline.remove()
        return
      }

      const avgPressure = pressures.reduce((sum, p) => sum + p, 0) / pressures.length
      const stroke = { tool, color, w: strokeWidth(size, tool, avgPressure), op: INK_TOOLS[tool]?.opacity ?? 1, pts }

      store.mutate((state) => {
        const panel = state.panels.find((p) => p.id === panelId)
        if (panel) panel.strokes.push(stroke)
      })
    }

    window.addEventListener("pointermove", onMove)
    window.addEventListener("pointerup", onUp)
  }

  startErasing(event, panelId) {
    const store = this.documentStoreController.store
    const panel = store.getState().panels.find((p) => p.id === panelId)
    if (!panel) return

    const originalStrokes = panel.strokes.map((stroke) => ({ ...stroke, pts: stroke.pts.map(([ x, y ]) => [ x, y ]) }))
    const radius = (INK_SIZES[this.currentDrawSize] ?? INK_SIZES.m) * ERASER_RADIUS_MULTIPLIER
    const eraserPts = []
    let currentStrokes = originalStrokes

    const applyErase = (point) => {
      eraserPts.push([ point.x, point.y ])
      currentStrokes = eraseStrokes(originalStrokes, eraserPts, radius)
      this.renderInkGroup(panelId, currentStrokes)
    }

    applyErase(this.svgPoint(event))
    const onMove = (moveEvent) => applyErase(this.svgPoint(moveEvent))

    const onUp = () => {
      window.removeEventListener("pointermove", onMove)
      window.removeEventListener("pointerup", onUp)

      store.mutate((state) => {
        const target = state.panels.find((p) => p.id === panelId)
        if (target) target.strokes = currentStrokes
      })
    }

    window.addEventListener("pointermove", onMove)
    window.addEventListener("pointerup", onUp)
  }

  // Paint bucket: a single click, not a drag. Rasterizes the focused
  // panel's own shape and ink strokes into a label grid (see
  // buildBucketFillLabels), then hands it to kapow/flood_fill.js's
  // bucketFillRegion (the pure, unit-tested part of this) to decide
  // between the tool's two behaviors: sets the panel's whole background
  // color when ink doesn't cut this region off from any part of the
  // panel's own edge (the ordinary "open desk" case, however much of the
  // edge it does or doesn't happen to touch), or adds one new small
  // filled-region image when it does (a region ink genuinely bounds,
  // whether that's a fully-closed loop or a shape that's open on one or
  // more of the panel's own sides). A click that lands exactly on ink, or
  // outside the panel, does nothing.
  startBucketFill(event, panelId) {
    const store = this.documentStoreController.store
    const panel = store.getState().panels.find((p) => p.id === panelId)
    if (!panel) return

    const click = this.svgPoint(event)
    const grid = this.buildBucketFillLabels(panel)
    const startX = Math.round((click.x - grid.originX) * grid.scale) + 1
    const startY = Math.round((click.y - grid.originY) * grid.scale) + 1

    const result = bucketFillRegion(grid.labels, grid.width, grid.height, startX, startY)
    if (!result) return

    const color = this.currentDrawColor

    if (result.isBackground) {
      store.mutate((state) => {
        const target = state.panels.find((p) => p.id === panelId)
        if (target) target.bg = color
      })
      return
    }

    const fill = this.rasterizeBucketFillImage(result.filled, grid, color)
    if (!fill) return
    store.mutate((state) => {
      const target = state.panels.find((p) => p.id === panelId)
      if (!target) return
      if (!target.fills) target.fills = []
      target.fills.push(fill)
    })
  }

  // Two solid-color offscreen renders read back as plain alpha masks —
  // simpler and far more robust than trying to compute "is this point
  // inside the polygon, and near which stroke" analytically for arbitrary
  // freehand paths; the browser's own canvas fill/stroke rules (the same
  // nonzero-winding polygon fill and round-joined stroking already used
  // elsewhere in this app) do all the actual geometry work. A 1-cell
  // padding border around the whole grid is pre-labeled "boundary" too, so
  // a plain rectangular (Box) panel's own true edge is treated exactly
  // the same as a curved/pointed (Round/Burst) panel's real outline,
  // rather than needing separate logic for "reached the grid edge" vs
  // "stepped outside the polygon".
  buildBucketFillLabels(panel) {
    const scale = BUCKET_FILL_SCALE
    const { minX, minY, maxX, maxY } = boundingBox(panel.pts)
    const innerWidth = Math.max(1, Math.round((maxX - minX) * scale))
    const innerHeight = Math.max(1, Math.round((maxY - minY) * scale))
    const width = innerWidth + 2
    const height = innerHeight + 2
    const toRasterX = (x) => (x - minX) * scale + 1
    const toRasterY = (y) => (y - minY) * scale + 1

    const panelCanvas = document.createElement("canvas")
    panelCanvas.width = width
    panelCanvas.height = height
    const panelCtx = panelCanvas.getContext("2d")
    panelCtx.fillStyle = "#fff"
    // must stay equivalent to toRasterX/toRasterY, which place the ink below
    panelCtx.setTransform(scale, 0, 0, scale, 1 - minX * scale, 1 - minY * scale)
    panelCtx.fill(new Path2D(panelPathD(panel)))
    panelCtx.setTransform(1, 0, 0, 1, 0, 0)
    const insidePanelAlpha = panelCtx.getImageData(0, 0, width, height).data

    const inkCanvas = document.createElement("canvas")
    inkCanvas.width = width
    inkCanvas.height = height
    const inkCtx = inkCanvas.getContext("2d")
    inkCtx.lineCap = "round"
    inkCtx.lineJoin = "round"
    inkCtx.strokeStyle = "#fff"
    for (const stroke of panel.strokes) {
      if (stroke.pts.length < 2) continue
      inkCtx.lineWidth = Math.max(1, stroke.w * scale)
      inkCtx.beginPath()
      stroke.pts.forEach(([ x, y ], i) => {
        const rx = toRasterX(x)
        const ry = toRasterY(y)
        if (i === 0) inkCtx.moveTo(rx, ry)
        else inkCtx.lineTo(rx, ry)
      })
      inkCtx.stroke()
    }
    const inkAlpha = inkCtx.getImageData(0, 0, width, height).data

    const labels = new Uint8Array(width * height)
    for (let i = 0; i < width * height; i++) {
      const insidePanel = insidePanelAlpha[i * 4 + 3] > 0
      const isInk = inkAlpha[i * 4 + 3] > 0
      labels[i] = !insidePanel ? 2 : isInk ? 1 : 0
    }

    return { labels, width, height, originX: minX, originY: minY, scale }
  }

  // Crops the flood fill's own filled mask down to its tight bounding box
  // (see kapow/flood_fill.js#filledBounds) and paints just that region as
  // an opaque PNG, positioned/sized in page units for renderFillsGroup —
  // storing one small image per fill rather than a full panel-sized one.
  rasterizeBucketFillImage(filled, grid, color) {
    const bounds = filledBounds(filled, grid.width, grid.height)
    if (!bounds) return null

    const cropWidth = bounds.maxX - bounds.minX + 1
    const cropHeight = bounds.maxY - bounds.minY + 1
    const canvas = document.createElement("canvas")
    canvas.width = cropWidth
    canvas.height = cropHeight
    const ctx = canvas.getContext("2d")
    const imageData = ctx.createImageData(cropWidth, cropHeight)
    const [ r, g, b ] = hexToRgb(color)
    for (let y = 0; y < cropHeight; y++) {
      for (let x = 0; x < cropWidth; x++) {
        const srcIndex = (y + bounds.minY) * grid.width + (x + bounds.minX)
        if (!filled[srcIndex]) continue
        const destIndex = (y * cropWidth + x) * 4
        imageData.data[destIndex] = r
        imageData.data[destIndex + 1] = g
        imageData.data[destIndex + 2] = b
        imageData.data[destIndex + 3] = 255
      }
    }
    ctx.putImageData(imageData, 0, 0)

    return {
      id: generateId(),
      x: grid.originX + (bounds.minX - 1) / grid.scale,
      y: grid.originY + (bounds.minY - 1) / grid.scale,
      w: cropWidth / grid.scale,
      h: cropHeight / grid.scale,
      dataUrl: canvas.toDataURL("image/png")
    }
  }

  // Draw tray's tool/color/size buttons live in editor_controller.js (they
  // apply to whichever panel is drawn on next, not to any one page), so —
  // like currentMode — these read the current value straight off the
  // editor element's own data attributes rather than needing their own
  // event wiring.
  get currentDrawTool() {
    return this.editorElement?.dataset.editorDrawToolValue || "pen"
  }

  get currentDrawColor() {
    return this.editorElement?.dataset.editorDrawColorValue || INK_COLORS[0]
  }

  get currentDrawSize() {
    return this.editorElement?.dataset.editorDrawSizeValue || "m"
  }

  // "ink" or "photo" — which of Draw mode's two layers the tray is
  // currently showing tools for (see editor_controller.js's drawLayer
  // value/tabs), read the same way currentDrawTool/Color/Size are.
  get currentDrawLayer() {
    return this.editorElement?.dataset.editorDrawLayerValue || "ink"
  }

  get directUploadUrl() {
    return this.editorElement?.dataset.editorDirectUploadUrlValue
  }

  // The focused panel's current photo, if any — editor_controller.js
  // reads this to keep the Fit tab's sliders/toggles in sync with
  // whichever panel is actually focused (see its syncPhotoControls).
  get focusedPanelPhoto() {
    return this.currentPanels.find((p) => p.id === this.focusedPanelId)?.photo ?? null
  }

  // Reads the file's own pixel dimensions client-side (nw/nh) before
  // kicking off the direct upload — Active Storage's own async analysis
  // job isn't needed for this, and waiting on it would mean the photo
  // couldn't render at its correct aspect ratio until some later reload.
  insertPhotoFile(file) {
    if (!this.focusedPanelId || !file) return
    const panelId = this.focusedPanelId

    const objectUrl = URL.createObjectURL(file)
    const image = new Image()
    image.onload = () => {
      const nw = image.naturalWidth
      const nh = image.naturalHeight
      URL.revokeObjectURL(objectUrl)
      this.uploadPhotoFile(panelId, file, nw, nh)
    }
    image.src = objectUrl
  }

  uploadPhotoFile(panelId, file, nw, nh) {
    const upload = new DirectUpload(file, this.directUploadUrl)
    upload.create((error, blob) => {
      if (error) {
        console.error("Kapow: photo upload failed", error)
        return
      }

      this.documentStoreController.store.mutate((state) => {
        const panel = state.panels.find((p) => p.id === panelId)
        if (panel) panel.photo = defaultPhoto(blob.signed_id, blob.filename, nw, nh)
      })
    })
  }

  // Scale/Rotate/Bright/Contrast/Hue/Sat are all driven by a <input
  // type="range">, whose `input` event fires on every tick of a drag, not
  // once per gesture like every other mutation in the app (see
  // updateFocusedPhoto's coalesceKey) — so each passes one, scoped to
  // this specific panel+field, letting a whole slider drag collapse into
  // a single undo step instead of one per tick.
  setPhotoScale(pct) {
    this.updateFocusedPhoto((photo) => ({ ...photo, pct: clampScalePct(pct) }), "scale")
  }

  setPhotoRotate(deg) {
    this.updateFocusedPhoto((photo) => ({ ...photo, rot: clampRotateDeg(deg) }), "rotate")
  }

  flipPhoto() {
    this.updateFocusedPhoto((photo) => ({ ...photo, flip: !photo.flip }))
  }

  togglePhotoCover() {
    this.updateFocusedPhoto((photo) => ({ ...photo, cover: !photo.cover }))
  }

  // Adjust tab: brightness/contrast/hue/saturation sliders and the
  // one-tap look buttons — all non-destructive (see kapow/photo.js's
  // photoFilterCss), so these just update the stored numbers/enum and
  // let renderPhotoGroup re-derive the CSS filter from them.
  setPhotoBright(val) {
    this.updateFocusedPhoto((photo) => ({ ...photo, bright: clampAdjust(val) }), "bright")
  }

  setPhotoContrast(val) {
    this.updateFocusedPhoto((photo) => ({ ...photo, contrast: clampAdjust(val) }), "contrast")
  }

  setPhotoHue(deg) {
    this.updateFocusedPhoto((photo) => ({ ...photo, hue: clampHueDeg(deg) }), "hue")
  }

  setPhotoSat(val) {
    this.updateFocusedPhoto((photo) => ({ ...photo, sat: clampAdjust(val) }), "sat")
  }

  setPhotoLook(look) {
    this.updateFocusedPhoto((photo) => ({ ...photo, look }))
  }

  removePhoto() {
    this.updateFocusedPhoto(() => null)
  }

  updateFocusedPhoto(computeNewPhoto, coalesceField) {
    if (!this.focusedPanelId) return
    const panelId = this.focusedPanelId
    const coalesceKey = coalesceField ? `photo-adjust:${panelId}:${coalesceField}` : undefined

    this.documentStoreController.store.mutate((state) => {
      const panel = state.panels.find((p) => p.id === panelId)
      if (panel?.photo) panel.photo = computeNewPhoto(panel.photo)
    }, { coalesceKey })
  }

  // Photo mode's pan gesture: dragging anywhere on the (already-focused)
  // panel — same entry point as an ink stroke, just a different current
  // layer — offsets the photo from the panel's own bounding-box center.
  // Live-previews locally without touching the store, the same
  // build-then-commit pattern ink/eraser use, so a full clear/rebuild of
  // every panel isn't needed on every pointermove.
  //
  // A tap (no real movement) doesn't commit a no-op pan — it toggles the
  // 8 corner/edge resize handles instead (see renderPhotoHandles), the
  // same "tap to select, then see handles" flow Layout mode's own panel
  // selection uses, just without a separate click listener: the same
  // pointerdown that would start a pan is the only way to reach the
  // photo at all, since panning and tapping-to-select both start with a
  // press on the same (photo-sized) area.
  startPhotoPan(event, panelId) {
    const panel = this.currentPanels.find((p) => p.id === panelId)
    if (!panel?.photo) return

    // Hide the resize handles (if shown) for the duration of the drag
    // rather than repositioning all 8 alongside the image on every
    // pointermove — live-updating them turned out to visibly glitch (a
    // trailing/duplicate-looking dot) in real interactive use, even
    // though the underlying math checked out. They reappear correctly
    // positioned once the gesture ends and the store's mutation (or the
    // tap branch's own renderAll below) triggers a full re-render anyway.
    this.canvasTarget.querySelectorAll(".photo-handle").forEach((handle) => {
      handle.style.display = "none"
    })

    const startPoint = this.svgPoint(event)
    const startClientX = event.clientX
    const startClientY = event.clientY
    const originalX = panel.photo.x
    const originalY = panel.photo.y
    let lastX = originalX
    let lastY = originalY
    let moved = false

    const onMove = (moveEvent) => {
      if (Math.hypot(moveEvent.clientX - startClientX, moveEvent.clientY - startClientY) > PHOTO_TAP_THRESHOLD_PX) {
        moved = true
      }

      const current = this.svgPoint(moveEvent)
      lastX = originalX + (current.x - startPoint.x)
      lastY = originalY + (current.y - startPoint.y)
      this.renderPhotoGroup(panelId, { ...panel, photo: { ...panel.photo, x: lastX, y: lastY } })
    }

    const onUp = () => {
      window.removeEventListener("pointermove", onMove)
      window.removeEventListener("pointerup", onUp)

      if (moved) {
        this.documentStoreController.store.mutate((state) => {
          const target = state.panels.find((p) => p.id === panelId)
          if (target?.photo) {
            target.photo.x = lastX
            target.photo.y = lastY
          }
        })
      } else {
        this.photoSelected = !this.photoSelected
        this.renderAll(this.currentPanels)
      }
    }

    window.addEventListener("pointermove", onMove)
    window.addEventListener("pointerup", onUp)
  }

  // The 8 handles' own drag gesture: scales the whole photo uniformly
  // around its own center (see kapow/photo.js#scalePctFromHandleDrag),
  // driven by how far the pointer moves relative to that one handle's own
  // original distance from center — in the photo's own local (unrotated,
  // unflipped) space, so this works the same regardless of the photo's
  // current rotation/flip.
  startPhotoScale(event, panelId, handleName) {
    event.stopPropagation()
    event.preventDefault()

    const panel = this.currentPanels.find((p) => p.id === panelId)
    if (!panel?.photo) return

    const originalPhoto = { ...panel.photo }
    const originalRender = this.computePhotoRender(panel.pts, originalPhoto)
    const center = { x: originalRender.centerX, y: originalRender.centerY }
    const handleLocalPos = handleLocalPositions(originalRender.width, originalRender.height)[handleName]
    let lastPct = originalPhoto.pct

    const onMove = (moveEvent) => {
      const pointerWorld = this.svgPoint(moveEvent)
      const pointerLocal = toLocalPoint(pointerWorld, center, originalPhoto.rot, originalPhoto.flip)
      lastPct = scalePctFromHandleDrag(originalPhoto.pct, handleLocalPos, pointerLocal)

      const previewPhoto = { ...originalPhoto, pct: lastPct }
      this.renderPhotoGroup(panelId, { ...panel, photo: previewPhoto })
      this.updatePhotoHandlePositions(panel.pts, previewPhoto)
    }

    const onUp = () => {
      window.removeEventListener("pointermove", onMove)
      window.removeEventListener("pointerup", onUp)

      this.documentStoreController.store.mutate((state) => {
        const target = state.panels.find((p) => p.id === panelId)
        if (target?.photo) target.photo.pct = lastPct
      })
    }

    window.addEventListener("pointermove", onMove)
    window.addEventListener("pointerup", onUp)
  }

  focusPanel(panelId) {
    if (this.focusedPanelId === panelId) return
    this.focusedPanelId = panelId
    // .page--focused (see editor.css) is what actually makes the panel
    // grow to fill the canvas area — the viewBox change alone only
    // re-crops the SVG's own internal camera, it doesn't touch the
    // fixed-size box that SVG sits in. The scroll-canvas is locked
    // alongside it so the (now-hidden) page list can't be scrolled out
    // from under the user while they're focused on a panel.
    this.element.classList.add("page--focused")
    this.editorCanvasElement?.classList.add("editor-canvas--locked")
    // Only the overlay's own position/size depends on the viewport (the
    // viewBox margin is purely a function of the panel's own bounding
    // box — see updateFocusViewBox), so a resize only needs to re-measure
    // .editor-canvas, not recompute the viewBox.
    this.boundPositionFocusOverlay ||= () => this.positionFocusOverlay()
    window.addEventListener("resize", this.boundPositionFocusOverlay)
    this.positionFocusOverlay()
    // Removing the container's own padding (see .page--focused in
    // editor.css) means the panel can grow right up to the container's
    // edges on whichever axis its own aspect ratio allows — but the other
    // axis still letterboxes onto the container's own background, outside
    // the SVG entirely. Exiting on a tap there needs its own listener; the
    // dim overlay's tap-to-exit (see renderFocusOverlay) only covers the
    // margin *inside* the SVG's viewBox.
    this.boundExitFocusOnBackgroundClick ||= (event) => {
      if (event.target === this.element) this.exitFocus()
    }
    this.element.addEventListener("pointerdown", this.boundExitFocusOnBackgroundClick)
    this.updateFocusViewBox()
    this.renderAll(this.currentPanels)
    // Lets editor_controller.js show/hide the header's exit button (see
    // updateFocusIndicator) without polling every page's panel controller
    // itself — panels now zoom in close enough to the edges (a minimal
    // margin, by design) that a corner button floating over the canvas
    // risks covering part of the panel, so the exit affordance lives in
    // the header instead, safely outside the canvas entirely.
    this.dispatch("focused", { bubbles: true })
  }

  exitFocus() {
    if (!this.focusedPanelId) return
    this.focusedPanelId = null
    this.photoSelected = false
    this.element.classList.remove("page--focused")
    this.editorCanvasElement?.classList.remove("editor-canvas--locked")
    if (this.boundPositionFocusOverlay) window.removeEventListener("resize", this.boundPositionFocusOverlay)
    if (this.boundExitFocusOnBackgroundClick) this.element.removeEventListener("pointerdown", this.boundExitFocusOnBackgroundClick)
    this.element.style.removeProperty("top")
    this.element.style.removeProperty("left")
    this.element.style.removeProperty("width")
    this.element.style.removeProperty("height")
    this.canvasTarget.setAttribute("viewBox", this.originalViewBox)
    this.renderAll(this.currentPanels)
    this.dispatch("unfocused", { bubbles: true })
  }

  // .page--focused is `position: fixed` so it's immune to .editor-canvas's
  // own scrolling (see the class's comment in editor.css), but that means
  // plain `inset: 0` would center it on the *whole* viewport rather than
  // just the visible gap between header and footer — and since those
  // aren't the same height, "centered in the viewport" isn't the same
  // point as "centered in the gap" (it wrongly favors whichever of the
  // two is shorter). Measuring .editor-canvas's own rect and pinning the
  // overlay to exactly that gets both: scroll-immune, and actually
  // centered where the page list would otherwise be.
  positionFocusOverlay() {
    const canvasRect = this.editorCanvasElement?.getBoundingClientRect()
    if (!canvasRect) return

    this.element.style.top = `${canvasRect.top}px`
    this.element.style.left = `${canvasRect.left}px`
    this.element.style.width = `${canvasRect.width}px`
    this.element.style.height = `${canvasRect.height}px`
  }

  updateFocusViewBox() {
    const panel = this.currentPanels.find((p) => p.id === this.focusedPanelId)
    if (!panel) return

    const box = boundingBox(panel.pts)
    const width = box.maxX - box.minX
    const height = box.maxY - box.minY
    const marginX = Math.max(width, 1) * FOCUS_MARGIN_RATIO
    const marginY = Math.max(height, 1) * FOCUS_MARGIN_RATIO

    // Deliberately not stretched to match the container's own aspect
    // ratio: doing that (an earlier version of this method did) grows
    // whichever axis is needed to eliminate letterboxing entirely, but
    // "however much the aspect ratio needs" has no relation to "a small,
    // consistent margin" — for a square panel in a wide window it ballooned
    // the side margins far past a thin sliver of context. A plain margin
    // on the panel's own bounding box keeps that margin minimal and
    // predictable; the tradeoff is that .page-canvas's max-width/
    // max-height (editor.css) may still letterbox onto .page--focused's
    // own (plain, undimmed) background when the panel's aspect ratio
    // doesn't happen to match the container's.
    const viewBox = [
      box.minX - marginX,
      box.minY - marginY,
      width + marginX * 2,
      height + marginY * 2
    ].join(" ")
    this.canvasTarget.setAttribute("viewBox", viewBox)
  }

  get currentMode() {
    return this.editorElement?.dataset.editorModeValue || "layout"
  }

  get editorElement() {
    if (!this._editorElement) {
      this._editorElement = this.element.closest('[data-controller~="editor"]')
    }
    return this._editorElement
  }

  get editorCanvasElement() {
    if (!this._editorCanvasElement) {
      this._editorCanvasElement = this.element.closest(".editor-canvas")
    }
    return this._editorCanvasElement
  }

  startScale(event, panelId, corner) {
    event.stopPropagation()
    event.preventDefault()

    // Corner handles "proportionally scale ink" (per the doc) alongside
    // the panel itself — the same anchor/scale factors the panel's own
    // pts use (see cornerScaleFactors) are applied to every stroke's pts,
    // and to each stroke's width, so ink drawn near an edge shrinks/grows
    // with the panel rather than staying a fixed page-unit thickness.
    this.beginDrag(
      panelId,
      (originalPts, current) => scaleFromCornerDrag(originalPts, corner, current.x, current.y),
      (originalStrokes, current, originalPts) => {
        const { anchorX, anchorY, scaleX, scaleY } = cornerScaleFactors(originalPts, corner, current.x, current.y)
        const widthScale = (Math.abs(scaleX) + Math.abs(scaleY)) / 2
        return originalStrokes.map((stroke) => ({
          ...stroke,
          pts: scalePointsFromAnchor(stroke.pts, anchorX, anchorY, scaleX, scaleY),
          w: Math.max(stroke.w * widthScale, 0.5)
        }))
      },
      // A photo's own rendered size already tracks the panel's bounding
      // box for free (see photoRenderBox's contain/cover fit), so only its
      // pan offset needs to scale here — as a vector (a difference from
      // the box center), not a point, it scales by scaleX/scaleY directly
      // regardless of the anchor's own position.
      (originalPhoto, current, originalPts) => {
        if (!originalPhoto) return originalPhoto
        const { scaleX, scaleY } = cornerScaleFactors(originalPts, corner, current.x, current.y)
        return { ...originalPhoto, x: originalPhoto.x * scaleX, y: originalPhoto.y * scaleY }
      },
      // Each fill is a plain axis-aligned rectangle (see startBucketFill)
      // — its own top-left corner scales as a point from the same anchor
      // as everything else here, and its width/height scale by the same
      // (always-positive, see cornerScaleFactors) per-axis factors.
      (originalFills, current, originalPts) => {
        const { anchorX, anchorY, scaleX, scaleY } = cornerScaleFactors(originalPts, corner, current.x, current.y)
        return originalFills.map((fill) => {
          const [ [ x, y ] ] = scalePointsFromAnchor([ [ fill.x, fill.y ] ], anchorX, anchorY, scaleX, scaleY)
          return { ...fill, x, y, w: fill.w * scaleX, h: fill.h * scaleY }
        })
      }
    )
  }

  startVertexDrag(event, panelId, index) {
    event.stopPropagation()
    event.preventDefault()

    this.beginDrag(panelId, (originalPts, current) => updateVertex(originalPts, index, current.x, current.y))
  }

  // Shared drag machinery for move/scale/vertex-drag: tracks pointermove
  // against the panel's original (pre-drag) points, updates the DOM live,
  // and commits the final result through the document store on release.
  // `computeNewStrokes` defaults to leaving strokes untouched (vertex/shape
  // editing reshapes only the panel's own border — the doc doesn't call
  // for ink to follow a non-uniform per-vertex edit the way it does a
  // plain move or corner-scale).
  // `computeNewPhoto` defaults to leaving the photo untouched — correct
  // for both a plain move (its pan offset is relative to the box center,
  // so it's already translation-invariant) and vertex/shape editing (which
  // only reshapes the panel's own border, same reasoning as strokes above).
  // `computeNewFills` defaults the same way, for the same reason (see
  // startBucketFill) — paint-bucket fills.
  beginDrag(
    panelId,
    computeNewPts,
    computeNewStrokes = (strokes) => strokes,
    computeNewPhoto = (photo) => photo,
    computeNewFills = (fills) => fills
  ) {
    const store = this.documentStoreController.store
    const panel = store.getState().panels.find((p) => p.id === panelId)
    if (!panel) return

    const originalPts = panel.pts.map(([ x, y ]) => [ x, y ])
    const originalStrokes = panel.strokes.map((stroke) => ({ ...stroke, pts: stroke.pts.map(([ x, y ]) => [ x, y ]) }))
    const originalPhoto = panel.photo ? { ...panel.photo } : null
    const originalFills = (panel.fills || []).map((fill) => ({ ...fill }))
    let lastPts = null
    let lastStrokes = null
    let lastPhoto = originalPhoto
    let lastFills = null

    const onMove = (moveEvent) => {
      const current = this.svgPoint(moveEvent)
      lastPts = computeNewPts(originalPts, current)
      lastStrokes = computeNewStrokes(originalStrokes, current, originalPts)
      lastPhoto = computeNewPhoto(originalPhoto, current, originalPts)
      lastFills = computeNewFills(originalFills, current, originalPts)
      this.updatePanelDom(panelId, lastPts, lastStrokes, lastPhoto, lastFills)
    }

    const onUp = () => {
      window.removeEventListener("pointermove", onMove)
      window.removeEventListener("pointerup", onUp)

      if (lastPts) {
        store.mutate((state) => {
          const target = state.panels.find((p) => p.id === panelId)
          if (!target) return
          target.pts = lastPts
          if (lastStrokes) target.strokes = lastStrokes
          if (target.photo) target.photo = lastPhoto
          if (lastFills) target.fills = lastFills
        })
      }
    }

    window.addEventListener("pointermove", onMove)
    window.addEventListener("pointerup", onUp)
  }

  // Updates the live DOM during a drag without a full clear/rebuild, so
  // the dragged element itself is never torn down mid-gesture.
  updatePanelDom(panelId, pts, strokes = null, photo = undefined, fills = null) {
    const outline = this.canvasTarget.querySelector(`.panel-outline[data-panel-id="${panelId}"]`)
    if (outline) this.setPanelShapePoints(outline, pts)

    const background = this.canvasTarget.querySelector(`.panel-background[data-panel-id="${panelId}"]`)
    if (background) this.setPanelShapePoints(background, pts)

    const clipShape = this.canvasTarget.querySelector(`#${clipPathId(panelId)} > *`)
    if (clipShape) this.setPanelShapePoints(clipShape, pts)

    if (photo !== undefined) this.renderPhotoGroup(panelId, { pts, photo })

    if (strokes) this.updateInkDom(panelId, strokes)

    if (fills) this.renderFillsGroup(panelId, fills)

    if (this.selectedPanelId === panelId) {
      if (this.shapeMode) {
        this.updateVertexHandlePositions(pts)
      } else {
        this.updateCornerHandlePositions(pts)
      }
      if (this._floatingBar) this.positionFloatingBar(this._floatingBar, pts)
    }
  }

  // Patches each ink polyline's own points/width in place, matched to
  // `strokes` by index — cheaper than renderInkGroup's full rebuild, and
  // safe here since a move/scale drag only transforms existing strokes in
  // place, never changes how many there are (contrast the eraser, which
  // does change the segment count and uses renderInkGroup instead).
  updateInkDom(panelId, strokes) {
    const group = this.canvasTarget.querySelector(`.panel-ink[data-panel-id="${panelId}"]`)
    if (!group) return

    const polylines = group.children
    strokes.forEach((stroke, index) => {
      const polyline = polylines[index]
      if (!polyline) return
      polyline.setAttribute("points", pointsToAttr(stroke.pts))
      polyline.setAttribute("stroke-width", stroke.w)
    })
  }

  updateCornerHandlePositions(pts) {
    const box = boundingBox(pts)
    this.canvasTarget.querySelectorAll(".panel-handle[data-corner]").forEach((handle) => {
      const [ cx, cy ] = this.cornerPosition(box, handle.dataset.corner)
      handle.setAttribute("x", cx - HANDLE_SIZE / 2)
      handle.setAttribute("y", cy - HANDLE_SIZE / 2)
    })
  }

  updateVertexHandlePositions(pts) {
    this.canvasTarget.querySelectorAll(".panel-handle--vertex").forEach((handle) => {
      const [ x, y ] = pts[Number(handle.dataset.vertexIndex)]
      handle.setAttribute("cx", x)
      handle.setAttribute("cy", y)
    })

    this.canvasTarget.querySelectorAll(".panel-handle--midpoint").forEach((handle) => {
      const [ mx, my ] = this.midpoint(pts, Number(handle.dataset.edgeIndex))
      handle.setAttribute("x", mx - MIDPOINT_HANDLE_SIZE / 2)
      handle.setAttribute("y", my - MIDPOINT_HANDLE_SIZE / 2)
      handle.setAttribute("transform", `rotate(45 ${mx} ${my})`)
    })
  }

  svgPoint(event) {
    const point = this.canvasTarget.createSVGPoint()
    point.x = event.clientX
    point.y = event.clientY
    return point.matrixTransform(this.canvasTarget.getScreenCTM().inverse())
  }

  get currentPanels() {
    return this.documentStoreController.store.getState().panels
  }

  get documentStoreController() {
    return this.application.getControllerForElementAndIdentifier(this.element, "document-store")
  }

  get defs() {
    if (!this._defs) {
      this._defs = document.createElementNS(SVG_NS, "defs")
      this.canvasTarget.prepend(this._defs)
    }
    return this._defs
  }
}
