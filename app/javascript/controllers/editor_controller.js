import { Controller } from "@hotwired/stimulus"
import { newPanel } from "kapow/panel_shapes"
import { generatePreset, GUTTER } from "kapow/panel_layouts"
import { boundingBox, translatePoints } from "kapow/panel_geometry"
import { INK_COLORS, INK_TOOLS, INK_SIZE_DEFAULT, normalizeInkSize, toolTipDiameter } from "kapow/ink"
import { defaultText } from "kapow/text"
import { exportFilename, exportPdfFilename } from "kapow/export"
import { buildPdfBytes } from "kapow/pdf"

const SVG_NS = "http://www.w3.org/2000/svg"
const EXPORT_MIME = "image/png"
// The PDF export path rasterizes each page as JPEG instead (see
// renderPageToBlob/exportPdf) so its bytes can be embedded directly via
// /DCTDecode — see kapow/pdf.js's own header comment for why.
const EXPORT_PDF_PAGE_MIME = "image/jpeg"
const EXPORT_PDF_PAGE_QUALITY = 0.92
// Projects screen thumbnail (see renderThumbnailBlob) — small enough to be
// cheap to store/list many of, but still recognizable at list-item size.
const THUMBNAIL_MAX_WIDTH = 320
const THUMBNAIL_MIME = "image/jpeg"
const THUMBNAIL_QUALITY = 0.8
// Canvas zoom (see zoomIn/zoomOut/applyZoom) — session-only, like "Hide
// text", not persisted; always starts back at 100% on the next visit.
const ZOOM_MIN = 0.5
const ZOOM_MAX = 2.5
const ZOOM_STEP = 0.25
// A fixed step per wheel *event*, not scaled by that event's own deltaY —
// deltaY magnitude varies enormously by input device (a literal mouse
// wheel typically reports one large value like ±100 per physical click,
// while a trackpad's ctrl+scroll/pinch reports many small values per
// second), so scaling by it made one mouse-wheel click jump by a huge,
// inconsistent amount instead of a small, predictable one. Every wheel
// event now moves by exactly this much regardless of its own deltaY size
// — one physical mouse-wheel click is one event, so this is that click's
// zoom step; a trackpad gesture fires many events in quick succession, so
// it still zooms smoothly, just as a rapid sequence of small steps.
const WHEEL_ZOOM_STEP = 0.01

function blobToDataUrl(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(reader.result)
    reader.onerror = () => reject(reader.error)
    reader.readAsDataURL(blob)
  })
}

// New single-panel adds are dropped near page center, offset a bit further
// each time so several adds in a row don't stack exactly on top of each
// other. Cycles rather than drifting off-page indefinitely.
const ADD_PANEL_OFFSET_STEP = 30
const ADD_PANEL_OFFSET_CYCLE = 5

// Editor shell: mode-tab switching, plus the Layout tray's "add panel" and
// "apply preset" buttons. For paginated formats (comic/manga/newspaper),
// panels target whichever page was last clicked (see selectPage) — the
// newest page by default, matching the doc ("New panels drop near page
// center of the newest page" / "Applying a preset replaces panels on the
// newest page only"). Webtoon has only one (growing) page, so there's
// nothing to select — but a preset there can't "replace panels on the
// page" the way paginated formats do, since the page is one continuous,
// ever-growing canvas: see applyWebtoonPreset.
export default class extends Controller {
  static targets = [
    "tab", "tray", "emptyHint", "page",
    "drawTool", "drawColor",
    "sizeWrap", "sizePopover", "sizeSlider", "sizeDot", "sizeLabel",
    "drawLayerTab", "drawLayerPanel",
    "photoFileInput", "cameraFileInput", "photoInsert", "photoFit",
    "photoScale", "photoRotate", "photoFlip", "photoCover",
    "photoSubTab", "photoSubPanel",
    "photoBright", "photoContrast", "photoHue", "photoSat", "photoLook",
    "hideTextsButton", "textLayerButton",
    "columnsButton",
    "undoButton", "redoButton",
    "exportButton", "exportPdfButton",
    "zoomInButton", "zoomOutButton", "zoomLevel"
  ]
  static values = {
    format: String,
    pageUnitHeight: Number,
    mode: String,
    drawTool: { type: String, default: "pen" },
    drawColor: { type: String, default: INK_COLORS[0] },
    drawSize: { type: Number, default: INK_SIZE_DEFAULT },
    drawLayer: { type: String, default: "ink" },
    photoSubTab: { type: String, default: "fit" },
    zoom: { type: Number, default: 1 },
    columns: { type: Number, default: 1 }
  }

  connect() {
    this.activePageElement = null
    // Undo/redo (see undo/redo below) act on whichever page's store was
    // most recently mutated, not merely the most recently clicked one
    // (see targetPageElement/activePageElement above) — those can differ,
    // e.g. after editing page 2 and then just tapping over to page 1
    // without changing anything there.
    this.lastMutatedPageElement = null
    this.textsHidden = false
    this.markActivePage(this.newestPageElement)
    this.updateDrawToolUI()
    this.updateDrawColorUI()
    this.updateDrawSizeUI()
    this.updateDrawLayerUI()
    this.sizeDragging = false
    this.boundCloseSizePopoverOnOutsideTap = this.closeSizePopoverOnOutsideTap.bind(this)
    this.boundEndSizeDrag = this.endSizeDrag.bind(this)
    document.addEventListener("pointerdown", this.boundCloseSizePopoverOnOutsideTap)
    this.updatePhotoSubTabUI()
    this.syncPhotoControls()
    this.syncTextLayerButton()
    this.syncUndoRedoButtons()
    this.applyZoom()
    this.updateColumnsUI()
    this.applyColumns()

    // Trackpad/mouse ctrl+scroll and touchscreen pinch (see
    // handleWheelZoom/handleTouchStart/handleTouchMove) — both are on top
    // of the +/- buttons, not a replacement for them, so this app's
    // zooming works the same whether or not the input device supports
    // gestures at all.
    this.boundHandleWheelZoom = this.handleWheelZoom.bind(this)
    this.boundHandleTouchStart = this.handleTouchStart.bind(this)
    this.boundHandleTouchMove = this.handleTouchMove.bind(this)
    // { passive: false } on all three: each one calls preventDefault() on
    // exactly the gesture it recognizes as "zoom, not scroll" (see below),
    // which a passive listener isn't allowed to do.
    this.editorCanvasElement?.addEventListener("wheel", this.boundHandleWheelZoom, { passive: false })
    this.editorCanvasElement?.addEventListener("touchstart", this.boundHandleTouchStart, { passive: false })
    this.editorCanvasElement?.addEventListener("touchmove", this.boundHandleTouchMove, { passive: false })
  }

  disconnect() {
    document.removeEventListener("pointerdown", this.boundCloseSizePopoverOnOutsideTap)
    window.removeEventListener("pointerup", this.boundEndSizeDrag)
    window.removeEventListener("pointercancel", this.boundEndSizeDrag)
    this.editorCanvasElement?.removeEventListener("wheel", this.boundHandleWheelZoom)
    this.editorCanvasElement?.removeEventListener("touchstart", this.boundHandleTouchStart)
    this.editorCanvasElement?.removeEventListener("touchmove", this.boundHandleTouchMove)
  }

  switchMode(event) {
    const mode = event.currentTarget.dataset.mode
    this.modeValue = mode
    this.closeSizePopovers()

    this.tabTargets.forEach((tab) => {
      tab.classList.toggle("mode-tab--active", tab.dataset.mode === mode)
    })

    this.trayTargets.forEach((tray) => {
      tray.hidden = tray.dataset.mode !== mode
    })

    // Layout's selection UI, Draw's zoomed-in focus, and Letter's own
    // text selection are all mode-specific — leaving a mode resets it,
    // rather than letting it linger and resurface (still selected/still
    // zoomed) if the user tabs back.
    this.pageTargets.forEach((pageEl) => {
      const panelController = this.panelControllerFor(pageEl)
      panelController?.deselect()
      panelController?.exitFocus()
      this.textControllerFor(pageEl)?.deselect()
    })

    // "Hide text" (see toggleTextsVisibility) only persists until the
    // user explicitly toggles it back on *or* switches modes — whichever
    // comes first — so any mode switch resets it back to visible.
    if (this.textsHidden) this.toggleTextsVisibility()

    this.syncTextLayerButton()
  }

  // Draw tray's tool/color/size controls — panel_controller.js reads these
  // straight off this element's own data attributes (see its
  // currentDrawTool/currentDrawColor/currentDrawSize getters) rather than
  // through an event, the same pattern currentMode already uses, since the
  // setting applies to whichever panel gets drawn on next rather than to
  // any one page.
  selectDrawTool(event) {
    this.drawToolValue = event.currentTarget.dataset.tool
    this.updateDrawToolUI()

    // Touch has no hover, so a tap on a sized tool opens its slider instead;
    // a tap anywhere outside closes it (see closeSizePopoverOnOutsideTap).
    if (event.pointerType === "touch") {
      const wrap = event.currentTarget.closest(".ink-tool-wrap")
      if (wrap) this.openSizePopover(wrap)
    }
  }

  selectDrawColor(event) {
    this.drawColorValue = event.currentTarget.dataset.color
    this.updateDrawColorUI()
    this.updateDrawSizeUI()
  }

  updateDrawSize(event) {
    this.drawSizeValue = normalizeInkSize(event.currentTarget.value)
    this.updateDrawSizeUI()
  }

  // Size slider popover above Pen/Marker/Eraser. Touch pointers are ignored
  // here because a tap fires pointerenter and pointerleave back to back,
  // which would flash it open and shut.
  hoverSizeWrap(event) {
    if (event.pointerType === "touch") return
    this.openSizePopover(event.currentTarget)
  }

  leaveSizeWrap(event) {
    if (event.pointerType === "touch" || this.sizeDragging) return
    if (event.currentTarget.contains(document.activeElement) && document.activeElement.matches(":focus-visible")) return
    this.closeSizePopover(event.currentTarget)
  }

  // Keyboard only: a mouse click also focuses the button in most browsers,
  // and leaving it open on that focus would outlast the hover.
  focusSizeWrap(event) {
    if (event.target.matches(":focus-visible")) this.openSizePopover(event.currentTarget)
  }

  blurSizeWrap(event) {
    const wrap = event.currentTarget
    if (wrap.contains(event.relatedTarget) || this.sizeDragging || wrap.matches(":hover")) return
    this.closeSizePopover(wrap)
  }

  // A mouse drag on the slider can stray outside the wrap before release;
  // without this the popover would close mid-drag.
  startSizeDrag() {
    this.sizeDragging = true
    window.addEventListener("pointerup", this.boundEndSizeDrag)
    window.addEventListener("pointercancel", this.boundEndSizeDrag)
  }

  endSizeDrag(event) {
    this.sizeDragging = false
    window.removeEventListener("pointerup", this.boundEndSizeDrag)
    window.removeEventListener("pointercancel", this.boundEndSizeDrag)
    if (event.pointerType === "touch") return
    this.sizeWrapTargets.forEach((wrap) => {
      if (!wrap.matches(":hover")) this.closeSizePopover(wrap)
    })
  }

  closeSizePopoverOnOutsideTap(event) {
    this.sizeWrapTargets.forEach((wrap) => {
      if (!wrap.contains(event.target)) this.closeSizePopover(wrap)
    })
  }

  openSizePopover(wrap) {
    this.sizeWrapTargets.forEach((other) => {
      if (other !== wrap) this.closeSizePopover(other)
    })
    const popover = wrap.querySelector(".ink-size-popover")
    if (popover) popover.hidden = false
  }

  closeSizePopover(wrap) {
    const popover = wrap.querySelector(".ink-size-popover")
    if (popover) popover.hidden = true
  }

  closeSizePopovers() {
    this.sizeWrapTargets.forEach((wrap) => this.closeSizePopover(wrap))
  }

  updateDrawToolUI() {
    this.drawToolTargets.forEach((button) => {
      button.classList.toggle("ink-tool--active", button.dataset.tool === this.drawToolValue)
    })
  }

  updateDrawColorUI() {
    this.drawColorTargets.forEach((button) => {
      button.classList.toggle("ink-color--active", button.dataset.color === this.drawColorValue)
    })
  }

  updateDrawSizeUI() {
    const size = normalizeInkSize(this.drawSizeValue)
    this.sizeSliderTargets.forEach((slider) => {
      if (Number(slider.value) !== size) slider.value = size
    })
    this.sizeDotTargets.forEach((dot) => {
      const tool = dot.dataset.tool
      const diameter = toolTipDiameter(size, tool)
      dot.style.width = `${diameter}px`
      dot.style.height = `${diameter}px`
      if (tool === "eraser") return
      // Black ink would vanish against the dark theme's popover, so the
      // preview shows it in the theme's text color instead (identical in
      // light mode).
      dot.style.backgroundColor = this.drawColorValue === INK_COLORS[0] ? "var(--color-text)" : this.drawColorValue
      dot.style.opacity = INK_TOOLS[tool]?.opacity ?? 1
    })
    this.sizeLabelTargets.forEach((label) => {
      label.textContent = `${toolTipDiameter(size, label.dataset.tool)}px`
    })
  }

  // Draw mode's Ink/Photo sub-tabs — which of the two tool panels the tray
  // shows underneath the mode tabs. panel_controller.js reads the current
  // value the same way it reads currentDrawTool/Color/Size.
  selectDrawLayer(event) {
    this.drawLayerValue = event.currentTarget.dataset.layer
    this.updateDrawLayerUI()
  }

  updateDrawLayerUI() {
    this.drawLayerTabTargets.forEach((tab) => {
      tab.classList.toggle("draw-layer-tab--active", tab.dataset.layer === this.drawLayerValue)
    })
    this.drawLayerPanelTargets.forEach((panel) => {
      panel.hidden = panel.dataset.layer !== this.drawLayerValue
    })
  }

  // Photo insert buttons just proxy to their own (hidden) file input —
  // "Camera" is the same upload pipeline as "Photos", just a second input
  // with a `capture` attribute so mobile browsers offer the camera instead
  // of a file browser (inert on desktop, where this test suite runs).
  choosePhoto() {
    this.photoFileInputTarget.click()
  }

  capturePhoto() {
    this.cameraFileInputTarget.click()
  }

  uploadPhoto(event) {
    const file = event.target.files[0]
    event.target.value = "" // allow choosing the same file again later
    if (!file) return

    this.focusedPanelController?.insertPhotoFile(file)
  }

  updatePhotoScale(event) {
    this.focusedPanelController?.setPhotoScale(Number(event.target.value))
  }

  updatePhotoRotate(event) {
    this.focusedPanelController?.setPhotoRotate(Number(event.target.value))
  }

  flipPhoto() {
    this.focusedPanelController?.flipPhoto()
  }

  togglePhotoCover() {
    this.focusedPanelController?.togglePhotoCover()
  }

  removePhoto() {
    this.focusedPanelController?.removePhoto()
  }

  // Fit/Adjust sub-tabs within the Photo layer — which of the two control
  // panels shows underneath the Insert/Fit-or-Adjust split, same
  // tab/panel-toggle pattern as selectDrawLayer/updateDrawLayerUI above.
  selectPhotoSubTab(event) {
    this.photoSubTabValue = event.currentTarget.dataset.subtab
    this.updatePhotoSubTabUI()
  }

  updatePhotoSubTabUI() {
    this.photoSubTabTargets.forEach((tab) => {
      tab.classList.toggle("draw-layer-tab--active", tab.dataset.subtab === this.photoSubTabValue)
    })
    this.photoSubPanelTargets.forEach((panel) => {
      panel.hidden = panel.dataset.subtab !== this.photoSubTabValue
    })
  }

  updatePhotoBright(event) {
    this.focusedPanelController?.setPhotoBright(Number(event.target.value))
  }

  updatePhotoContrast(event) {
    this.focusedPanelController?.setPhotoContrast(Number(event.target.value))
  }

  updatePhotoHue(event) {
    this.focusedPanelController?.setPhotoHue(Number(event.target.value))
  }

  updatePhotoSat(event) {
    this.focusedPanelController?.setPhotoSat(Number(event.target.value))
  }

  selectPhotoLook(event) {
    this.focusedPanelController?.setPhotoLook(event.currentTarget.dataset.look)
  }

  // Keeps the Fit/Adjust tabs' sliders/toggles reflecting whichever panel
  // is actually focused (rather than whatever the last-focused panel's
  // photo happened to be set to) — called whenever focus changes and after
  // any document mutation, since panning/inserting/removing/adjusting a
  // photo all need the same resync.
  syncPhotoControls() {
    const photo = this.focusedPanelController?.focusedPanelPhoto ?? null

    if (this.hasPhotoInsertTarget) this.photoInsertTarget.hidden = !!photo
    if (this.hasPhotoFitTarget) this.photoFitTarget.hidden = !photo
    if (this.hasPhotoScaleTarget) this.photoScaleTarget.value = photo?.pct ?? 100
    if (this.hasPhotoRotateTarget) this.photoRotateTarget.value = photo?.rot ?? 0
    if (this.hasPhotoFlipTarget) this.photoFlipTarget.classList.toggle("ink-tool--active", !!photo?.flip)
    if (this.hasPhotoCoverTarget) this.photoCoverTarget.classList.toggle("ink-tool--active", !!photo?.cover)
    if (this.hasPhotoBrightTarget) this.photoBrightTarget.value = photo?.bright ?? 0
    if (this.hasPhotoContrastTarget) this.photoContrastTarget.value = photo?.contrast ?? 0
    if (this.hasPhotoHueTarget) this.photoHueTarget.value = photo?.hue ?? 0
    if (this.hasPhotoSatTarget) this.photoSatTarget.value = photo?.sat ?? 0
    this.photoLookTargets.forEach((button) => {
      button.classList.toggle("ink-tool--active", button.dataset.look === (photo?.look ?? "none"))
    })
  }

  get focusedPanelController() {
    return this.pageTargets.map((pageEl) => this.panelControllerFor(pageEl)).find((pc) => pc?.focusedPanelId)
  }

  // Draw tray's "Whole page" button and the header's ✕ (see
  // updateFocusIndicator) — panel_controller reads the current mode
  // straight off this element's data-editor-mode-value attribute (see
  // panel_controller.js#currentMode), so exiting focus doesn't need its
  // own mode check here.
  exitFocus() {
    this.pageTargets.forEach((pageEl) => this.panelControllerFor(pageEl)?.exitFocus())
  }

  // Shows/hides the header's ✕ exit button (see panel_controller.js's
  // "focused"/"unfocused" dispatches) — re-derived from actual state
  // rather than a simple counter, so it stays correct even in the
  // (currently unreachable in the UI, but not actually prevented)
  // edge case of more than one page being focused at once.
  updateFocusIndicator() {
    const anyFocused = this.pageTargets.some((pageEl) => this.panelControllerFor(pageEl)?.focusedPanelId)
    this.element.classList.toggle("editor--focused", anyFocused)
  }

  selectPage(event) {
    this.markActivePage(event.currentTarget)
  }

  markActivePage(pageEl) {
    this.activePageElement = pageEl
    this.pageTargets.forEach((el) => el.classList.toggle("page--active", el === pageEl))
  }

  // Fires for every page element as it connects — both the ones already
  // in the DOM at startup (redundant with, but harmless alongside,
  // connect()'s own markActivePage(newestPageElement) call above) and,
  // more importantly, one appended later without a full page reload (see
  // PagesController#create's turbo_stream branch): "+Page" used to
  // always land on a fresh reload, where connect() naturally re-picked
  // the newest page as active; now that adding a page no longer reloads
  // anything, this is what makes the newly added page become the active
  // one (so the next "Add panel"/preset click lands on it) instead of
  // silently leaving whichever page was active before untouched.
  pageTargetConnected(pageEl) {
    this.markActivePage(pageEl)
  }

  // Mirrors pageTargetConnected above, for a page removed without a full
  // reload (see PagesController#destroy's turbo_stream branch). Without
  // this, deleting whichever page happened to be active/last-mutated
  // would leave activePageElement/lastMutatedPageElement pointing at a
  // now-detached element — targetPageElement would keep "targeting" a
  // page that's no longer in the document instead of falling back to a
  // real one, and documentStoreControllerFor(pageEl) would return
  // nothing for it (Stimulus tears down a disconnected element's own
  // controllers), so the very next "Add panel"/undo/redo would silently
  // do nothing.
  pageTargetDisconnected(pageEl) {
    if (this.activePageElement === pageEl) this.activePageElement = null
    if (this.lastMutatedPageElement === pageEl) this.lastMutatedPageElement = null
  }

  // "Delete page" button's click handler, alongside its own (unchanged)
  // form submission — see DocumentStore#disable in kapow/document_store.js.
  // This page's own record is about to be destroyed by this same click's
  // request, so its store has no reason to ever try saving again: not
  // its regular debounce timer (which fires on its own schedule,
  // independent of this element even still being in the DOM), and not
  // document_store_controller.js#disconnect's flush() once
  // PagesController#destroy's turbo_stream.remove takes this element out
  // — either would just 404 otherwise.
  markPageDeleting(event) {
    const pageEl = event.currentTarget.closest(".page")
    this.documentStoreControllerFor(pageEl)?.store.disable()
  }

  addPanel(event) {
    const pageEl = this.targetPageElement
    if (!pageEl) return

    const documentStore = this.documentStoreControllerFor(pageEl)
    const { width, height } = this.pageDimensions(pageEl)

    const size = Math.min(width, height) * 0.35
    const existingCount = documentStore.store.getState().panels.length
    const offset = (existingCount % ADD_PANEL_OFFSET_CYCLE) * ADD_PANEL_OFFSET_STEP
    const x = (width - size) / 2 + offset
    const y = (height - size) / 2 + offset

    documentStore.store.mutate((state) => {
      state.panels.push(newPanel(event.params.shape, x, y, size, size))
    })

    this.hideEmptyHint()
  }

  applyPreset(event) {
    const pageEl = this.targetPageElement
    if (!pageEl) return

    const documentStore = this.documentStoreControllerFor(pageEl)

    if (this.formatValue === "webtoon") {
      this.applyWebtoonPreset(documentStore, event.params.preset)
    } else {
      const { width, height } = this.pageDimensions(pageEl)
      const panels = generatePreset(this.formatValue, event.params.preset, width, height, newPanel)
      documentStore.store.mutate((state) => {
        state.panels = panels
      })
    }

    this.hideEmptyHint()
  }

  // Webtoon's page has no fixed height — it grows in whole units (see
  // Page#height) and never gets page seams. Presets are authored per
  // single unit (pageUnitHeightValue), so applying one always fits that
  // one unit rather than stretching to however tall the page currently is
  // (which would balloon a preset across any extra length the user had
  // already grown). And since the page is one continuous document rather
  // than a series of independent pages, applying a preset appends a new
  // section after the existing content instead of replacing it — growing
  // the page destroys nothing that was already there.
  applyWebtoonPreset(documentStore, presetName) {
    const existingPanels = documentStore.store.getState().panels
    const startY = existingPanels.length
      ? Math.max(...existingPanels.map((panel) => boundingBox(panel.pts).maxY)) + GUTTER
      : 0

    const panels = generatePreset(this.formatValue, presetName, this.pageWidth, this.pageUnitHeightValue, newPanel)
    const offsetPanels = panels.map((panel) => ({ ...panel, pts: translatePoints(panel.pts, 0, startY) }))

    documentStore.store.mutate((state) => {
      state.panels = [ ...state.panels, ...offsetPanels ]
    })
  }

  // Letter tray's "Add" buttons — same center-of-page, cycled-offset drop
  // point as addPanel above (so several adds in a row don't stack exactly
  // on top of each other), just targeting state.texts instead of
  // state.panels.
  addText(event) {
    const pageEl = this.targetPageElement
    if (!pageEl) return

    const documentStore = this.documentStoreControllerFor(pageEl)
    const { width, height } = this.pageDimensions(pageEl)

    const existingCount = documentStore.store.getState().texts.length
    const offset = (existingCount % ADD_PANEL_OFFSET_CYCLE) * ADD_PANEL_OFFSET_STEP

    documentStore.store.mutate((state) => {
      state.texts.push(defaultText(event.params.kind, width / 2 + offset, height / 2 + offset))
    })
  }

  // Layout tray's "Hide text"/"Show text" toggle — lets the user see the
  // panel layout with no lettering in the way. Persists until either this
  // same button is pressed again, or the mode changes (see switchMode),
  // per the feedback this was built from.
  toggleTextsVisibility() {
    this.textsHidden = !this.textsHidden
    this.pageTargets.forEach((pageEl) => this.textControllerFor(pageEl)?.setForceHidden(this.textsHidden))

    if (this.hasHideTextsButtonTarget) {
      this.hideTextsButtonTarget.textContent = this.textsHidden ? "Show text" : "Hide text"
      this.hideTextsButtonTarget.classList.toggle("ink-tool--active", this.textsHidden)
    }
  }

  // Letter tray's layer button — bring-to-front/send-to-back for whichever
  // text is currently selected, living in the tool panel rather than a
  // per-text floating-bar button (same z-order model as panels; see
  // text_controller.js#toggleLayerPosition).
  toggleTextLayer() {
    this.selectedTextController?.toggleLayerPosition()
  }

  // Keeps the Letter tray's layer button reflecting whichever text (if
  // any) is currently selected, across pages — called on selection change
  // and after any document mutation (reordering can happen without a
  // selection change), same pattern as syncPhotoControls.
  syncTextLayerButton() {
    if (!this.hasTextLayerButtonTarget) return

    const controller = this.selectedTextController
    const hasSelection = !!controller?.selectedTextId
    this.textLayerButtonTarget.disabled = !hasSelection
    this.textLayerButtonTarget.textContent = hasSelection && controller.isSelectedTextFrontmost
      ? "⬇ Send to back"
      : "⬆ Bring to front"
  }

  get selectedTextController() {
    return this.pageTargets.map((pageEl) => this.textControllerFor(pageEl)).find((tc) => tc?.selectedTextId)
  }

  // Every page's document-store dispatches this on every mutation
  // (including undo()/redo() themselves — see kapow/document_store.js),
  // so this both tracks which page undo/redo should act on next and keeps
  // the header buttons' enabled state in sync as history grows/shrinks.
  handleDocumentChange(event) {
    this.lastMutatedPageElement = event.target
    this.syncUndoRedoButtons()
  }

  undo() {
    this.documentStoreControllerFor(this.undoRedoTargetPageElement)?.store.undo()
  }

  redo() {
    this.documentStoreControllerFor(this.undoRedoTargetPageElement)?.store.redo()
  }

  syncUndoRedoButtons() {
    const store = this.documentStoreControllerFor(this.undoRedoTargetPageElement)?.store
    if (this.hasUndoButtonTarget) this.undoButtonTarget.disabled = !store?.canUndo
    if (this.hasRedoButtonTarget) this.redoButtonTarget.disabled = !store?.canRedo
  }

  get undoRedoTargetPageElement() {
    return this.lastMutatedPageElement || this.targetPageElement
  }

  // Canvas zoom — works the same in every mode, independent of Draw
  // mode's own separate per-panel focus-zoom (which overrides .page-canvas
  // 's width outright, see editor.css, so the two never conflict). Applied
  // as a single CSS custom property on this element (see --canvas-zoom in
  // editor.css) rather than a transform, so it never touches .page--
  // focused's fixed positioning or panel_controller.js/text_controller.js
  // 's own coordinate math — both already derive everything from the
  // canvas SVG's own *rendered* size, which changing a plain CSS width
  // naturally keeps correct (including re-firing text_controller.js's
  // existing ResizeObserver) with no changes needed there at all.
  zoomIn() {
    this.setZoom(this.zoomValue + ZOOM_STEP)
  }

  zoomOut() {
    this.setZoom(this.zoomValue - ZOOM_STEP)
  }

  setZoom(zoom) {
    this.zoomValue = Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, zoom))
    this.applyZoom()
  }

  applyZoom() {
    this.element.style.setProperty("--canvas-zoom", this.zoomValue)
    if (this.hasZoomLevelTarget) this.zoomLevelTarget.textContent = `${Math.round(this.zoomValue * 100)}%`
    if (this.hasZoomInButtonTarget) this.zoomInButtonTarget.disabled = this.zoomValue >= ZOOM_MAX
    if (this.hasZoomOutButtonTarget) this.zoomOutButtonTarget.disabled = this.zoomValue <= ZOOM_MIN
  }

  // Layout tray's "Columns" control — how many pages sit side by side per
  // row (1/2/3), independent of canvas zoom. Session-only like zoom/"Hide
  // text", not persisted; always starts back at 1 on the next visit.
  // Applied the same way as zoom: a single CSS custom property on this
  // element (see --pages-columns in editor.css) rather than any JS layout
  // math, so .pages's own grid handles wrapping pages into rows.
  selectColumns(event) {
    this.columnsValue = Number(event.currentTarget.dataset.columns)
    this.updateColumnsUI()
    this.applyColumns()
  }

  updateColumnsUI() {
    this.columnsButtonTargets.forEach((button) => {
      button.classList.toggle("ink-size--active", Number(button.dataset.columns) === this.columnsValue)
    })
  }

  applyColumns() {
    this.element.style.setProperty("--pages-columns", this.columnsValue)
  }

  // Trackpad pinch gestures and literal ctrl+scroll-wheel both arrive as
  // plain "wheel" events with ctrlKey set — this is the standard browser
  // convention (not something read from a device-type check), the same
  // signal a native page zoom would use, which is exactly why it has to be
  // preventDefault()'d here: without that, the browser would zoom the
  // whole page instead of just this canvas. A plain wheel/scroll (no
  // ctrlKey) is left completely alone, so scrolling through a tall page
  // list still works exactly as before.
  handleWheelZoom(event) {
    if (!event.ctrlKey) return
    event.preventDefault()
    this.setZoom(this.zoomValue - Math.sign(event.deltaY) * WHEEL_ZOOM_STEP)
  }

  // Two-finger touchscreen pinch. Deliberately keyed off touch *count*
  // (exactly 2), not any other heuristic — a single-finger touch here is
  // always some other gesture already handled elsewhere (drawing a
  // stroke, dragging a panel, tapping a button), and must keep working
  // completely untouched, so this only ever engages once a second finger
  // actually lands.
  handleTouchStart(event) {
    if (event.touches.length !== 2) {
      this.pinchStartDistance = null
      return
    }
    this.pinchStartDistance = this.touchDistance(event.touches)
    this.pinchStartZoom = this.zoomValue
  }

  handleTouchMove(event) {
    if (event.touches.length !== 2 || this.pinchStartDistance == null) return
    event.preventDefault() // otherwise the browser also pinch-zooms the whole page
    const scale = this.touchDistance(event.touches) / this.pinchStartDistance
    this.setZoom(this.pinchStartZoom * scale)
  }

  touchDistance(touches) {
    const [ a, b ] = touches
    return Math.hypot(b.clientX - a.clientX, b.clientY - a.clientY)
  }

  get editorCanvasElement() {
    if (!this._editorCanvasElement) this._editorCanvasElement = this.element.querySelector(".editor-canvas")
    return this._editorCanvasElement
  }

  // Phase 10 fast-follow: "switching projects" in this app just means
  // clicking the header logo back to the Projects list (see
  // shared/_logo.html.erb) — an ordinary Turbo Drive visit that tears down
  // every document-store controller here, taking each one's in-memory
  // undo/redo stack with it (session-only by design, see
  // kapow/document_store.js). The page content itself is always safe
  // (continuously autosaved via debounced PATCH), so nothing is actually
  // lost except the ability to undo recent edits — rather than the far
  // more complex alternative of persisting undo history across a real page
  // navigation, this just warns before that capability quietly disappears,
  // and lets the user cancel if they'd rather stay and undo first.
  confirmLeaveIfUnsavedHistory(event) {
    const anyUndoAvailable = this.pageTargets.some((pageEl) => this.documentStoreControllerFor(pageEl)?.store.canUndo)
    if (!anyUndoAvailable) return

    const leave = window.confirm(
      "You have undo history on this page. Leaving will clear it — your changes are already saved, "
      + "but you won't be able to undo them anymore. Leave anyway?"
    )
    if (!leave) event.preventDefault()
  }

  // Per-page PNG export (see the plan's Phase 9) — rasterizes whichever
  // page Add-panel/Undo/etc. would currently target. See exportPdf below
  // for the whole-project, every-page PDF export.
  exportPage() {
    const pageEl = this.targetPageElement
    if (!pageEl) return

    // A clean, non-editing snapshot — otherwise resize handles, tail
    // handles, floating bars, and dashed selection outlines would bake
    // into the exported image. Mirrors exactly what switchMode already
    // does when leaving a mode, just triggered by Export instead.
    this.panelControllerFor(pageEl)?.deselect()
    this.panelControllerFor(pageEl)?.exitFocus()
    this.textControllerFor(pageEl)?.deselect()

    if (this.hasExportButtonTarget) this.exportButtonTarget.disabled = true

    this.renderPageToBlob(pageEl)
      .then((blob) => this.downloadBlob(blob, exportFilename(this.projectNameText, this.pageNameText(pageEl))))
      .catch((error) => {
        console.error("Kapow: export failed", error)
        alert("Sorry, exporting this page failed. Please try again.")
      })
      .finally(() => {
        if (this.hasExportButtonTarget) this.exportButtonTarget.disabled = false
      })
  }

  // Whole-project PDF export (see the plan's Phase 9) — every page, in page
  // order, assembled into one PDF file. Reuses exportPage's own per-page
  // rasterization pipeline (buildExportSvgMarkup/inlinePhotoImages/
  // inlineCssFontUrls all apply just the same to each page in turn) rather
  // than duplicating it; only the final "one PNG download" step differs.
  exportPdf() {
    if (!this.pageTargets.length) return

    this.pageTargets.forEach((pageEl) => {
      this.panelControllerFor(pageEl)?.deselect()
      this.panelControllerFor(pageEl)?.exitFocus()
      this.textControllerFor(pageEl)?.deselect()
    })

    if (this.hasExportPdfButtonTarget) this.exportPdfButtonTarget.disabled = true

    Promise.all(this.pageTargets.map(async (pageEl) => {
      const { width, height } = this.pageDimensions(pageEl)
      const blob = await this.renderPageToBlob(pageEl, {
        mimeType: EXPORT_PDF_PAGE_MIME,
        quality: EXPORT_PDF_PAGE_QUALITY
      })
      const jpegBytes = new Uint8Array(await blob.arrayBuffer())
      return { jpegBytes, width, height }
    }))
      .then((pages) => {
        const pdfBytes = buildPdfBytes(pages)
        const blob = new Blob([ pdfBytes ], { type: "application/pdf" })
        this.downloadBlob(blob, exportPdfFilename(this.projectNameText))
      })
      .catch((error) => {
        console.error("Kapow: PDF export failed", error)
        alert("Sorry, exporting this comic failed. Please try again.")
      })
      .finally(() => {
        if (this.hasExportPdfButtonTarget) this.exportPdfButtonTarget.disabled = false
      })
  }

  get projectNameText() {
    return this.element.querySelector(".editor-project-name")?.textContent
  }

  pageNameText(pageEl) {
    return pageEl.querySelector(".page-label")?.textContent
  }

  // Builds a standalone SVG combining the page's own SVG content (panels/
  // ink/photos) with its HTML text overlay (Speech/Caption/etc. — kept as
  // HTML rather than SVG for the reasons text_controller.js documents)
  // via a <foreignObject>, so the whole page can be rasterized as one
  // flat image below. A <canvas> can't draw arbitrary HTML directly,
  // which is what makes this combining step necessary in the first place.
  //
  // This only has to render correctly once, statically — not
  // interactively — so foreignObject's known Safari contenteditable/caret
  // bugs (the reason the live editor avoids it) don't apply here.
  //
  // Async: each photo's own bytes get fetched and inlined as a data: URI
  // (see inlinePhotoImages) before this resolves, rather than leaving its
  // original URL in place for the browser to fetch later while
  // rasterizing — see inlinePhotoImages' own comment for why that
  // matters.
  async buildExportSvgMarkup(pageEl) {
    const svg = pageEl.querySelector("svg.page-canvas")
    const textLayer = pageEl.querySelector(".page-text-layer")
    const { width, height } = this.pageDimensions(pageEl)

    const exportSvg = svg.cloneNode(true)
    // .page-canvas's own border/border-radius/background (see editor.css)
    // are CSS box-model properties on the *live* <svg> element itself —
    // real UI chrome (showing where the page sits on the desk), not part
    // of the actual page content. A standalone rasterized SVG still
    // renders them around its own viewport the same way, so keeping this
    // class here baked that border (and its rounded corner) right into
    // the exported image, offsetting everything inward by its width —
    // confirmed by a user screenshot showing exactly that in one corner.
    exportSvg.removeAttribute("class")
    exportSvg.setAttribute("width", width)
    exportSvg.setAttribute("height", height)
    exportSvg.setAttribute("xmlns", SVG_NS)

    // Every same-origin stylesheet's actual rules, inlined — a standalone
    // serialized SVG doesn't automatically inherit the host page's <link>
    // stylesheets, so without this neither the panel outline/background
    // classes nor any of the text boxes' kind-specific styling (fonts,
    // colors, the speech/shout/think shapes' fill/stroke, SFX's
    // ink-outline text...) would render.
    const style = document.createElementNS(SVG_NS, "style")
    style.textContent = await this.inlineCssFontUrls(this.collectStylesheetText())
    exportSvg.insertBefore(style, exportSvg.firstChild)

    await this.inlinePhotoImages(exportSvg)

    const textClone = textLayer.cloneNode(true)
    // The live layer's own transform maps page units into the SVG's
    // actual on-screen CSS pixel size (see text_controller.js#
    // updateTransform) — inside this foreignObject, already sized in the
    // same page-unit coordinate space as the rest of the SVG, that
    // transform would double-apply and throw every text box's position
    // off. Its children's own inline left/top/width/height are already
    // in plain page units, needing no transform of their own here.
    textClone.style.transform = "none"
    textClone.hidden = false // Layout mode's "Hide text" may have this hidden

    const foreignObject = document.createElementNS(SVG_NS, "foreignObject")
    foreignObject.setAttribute("x", "0")
    foreignObject.setAttribute("y", "0")
    foreignObject.setAttribute("width", String(width))
    foreignObject.setAttribute("height", String(height))
    foreignObject.appendChild(textClone)
    exportSvg.appendChild(foreignObject)

    return new XMLSerializer().serializeToString(exportSvg)
  }

  // Fetches each photo <image>'s own bytes and replaces its href with a
  // data: URI holding them, rather than leaving the original blob-
  // redirect URL in place for the browser to fetch once rasterization
  // starts. That turned out to be necessary, not just tidy: the outer
  // SVG's own "loaded" event (see renderPageToBlob) fires once the SVG
  // document itself is parsed, with no guarantee every nested <image>'s
  // own separate network fetch has *also* finished by then — in testing,
  // photos were silently missing from the exported PNG even though the
  // same URL loaded instantly on its own, a classic race rather than a
  // permissions problem. Inlining the bytes upfront means there's no
  // further fetch left for that race to lose.
  //
  // This fetch is itself the thing that actually needs CORS (a plain
  // <img crossorigin> attribute doesn't help once the image is inlined
  // as a data: URI) — see the plan's own note that this needs S3's
  // bucket to be CORS-enabled (PR15) once photos live there in
  // production; same-origin dev/test photos need no such thing.
  async inlinePhotoImages(exportSvg) {
    const images = Array.from(exportSvg.querySelectorAll("image"))

    await Promise.all(images.map(async (image) => {
      const href = image.getAttribute("href")
      if (!href) return

      const absoluteHref = new URL(href, window.location.href).href

      try {
        const response = await fetch(absoluteHref, { mode: "cors" })
        if (!response.ok) throw new Error(`photo fetch failed with status ${response.status}`)
        const blob = await response.blob()
        image.setAttribute("href", await blobToDataUrl(blob))
      } catch (error) {
        console.error("Kapow: failed to inline a photo for export, leaving it as a plain (best-effort) URL", error)
        // Falls back to the plain absolute URL — imperfect (still subject
        // to the race/CORS issues above), but better than aborting the
        // whole export over one photo.
        image.setAttribute("href", absoluteHref)
        image.setAttribute("crossorigin", "anonymous")
      }
    }))
  }

  collectStylesheetText() {
    const cssText = Array.from(document.styleSheets)
      .map((sheet) => {
        try {
          return Array.from(sheet.cssRules).map((rule) => rule.cssText).join("\n")
        } catch {
          // Only reachable for a cross-origin stylesheet, which this app
          // doesn't have (fonts are self-hosted, not a Google Fonts
          // <link> — see the plan's Phase 1 branding PR).
          return ""
        }
      })
      .join("\n")

    // The vendored fonts' own @font-face rules point at root-relative
    // URLs (e.g. url("/assets/bangers-regular-<digest>.woff2")) — like
    // photoUrl()'s href (see inlinePhotoImages), these can't resolve once
    // this whole stylesheet is embedded in an SVG loaded from a data:
    // URI, which has no meaningful base URL of its own. Without this,
    // Comic Neue/Bangers/etc. silently fail to load and every text box
    // falls back to a generic font instead.
    return cssText.replace(/url\((['"]?)([^'")]+)\1\)/g, (match, quote, url) => {
      if (/^(?:[a-z][a-z\d+.-]*:|\/\/)/i.test(url)) return match // already absolute
      return `url(${quote}${new URL(url, window.location.href).href}${quote})`
    })
  }

  // Replaces every http(s) url(...) reference in the collected stylesheet
  // text (in practice, just the vendored fonts' own @font-face src) with
  // a data: URI holding the actual font bytes — the same "inline it,
  // don't leave it as a URL for the browser to fetch later" fix as
  // inlinePhotoImages, and for the same underlying reason: the outer
  // SVG's own load event doesn't wait for @font-face resources referenced
  // from an embedded <style> to actually finish downloading, so without
  // this every text box in the exported image silently rendered in a
  // fallback font instead of Comic Neue/Bangers/etc — confirmed by
  // rendering an actual export and inspecting it, not just assumed.
  async inlineCssFontUrls(cssText) {
    const urls = [ ...new Set(Array.from(cssText.matchAll(/url\(['"]?(https?:\/\/[^'")]+)['"]?\)/g), (m) => m[1])) ]

    const dataUrls = await Promise.all(urls.map(async (url) => {
      try {
        const response = await fetch(url)
        if (!response.ok) throw new Error(`font fetch failed with status ${response.status}`)
        return [ url, await blobToDataUrl(await response.blob()) ]
      } catch (error) {
        console.error(`Kapow: failed to inline font asset ${url} for export, leaving it as a plain URL`, error)
        return [ url, null ]
      }
    }))

    let result = cssText
    for (const [ url, dataUrl ] of dataUrls) {
      if (dataUrl) result = result.split(url).join(dataUrl)
    }
    return result
  }

  // mimeType/quality let exportPdf reuse this for JPEG-encoded pages (see
  // EXPORT_PDF_PAGE_MIME) instead of PNG export's default; both need the
  // exact same SVG-building/rasterization steps ahead of that, just a
  // different final canvas.toBlob encoding. outputWidth/outputHeight (see
  // renderThumbnailBlob) draw that same full-resolution source scaled down
  // into a smaller canvas, rather than rasterizing at full size and
  // resizing afterward.
  async renderPageToBlob(pageEl, { mimeType = EXPORT_MIME, quality, outputWidth, outputHeight } = {}) {
    const { width, height } = this.pageDimensions(pageEl)
    const canvasWidth = outputWidth ?? width
    const canvasHeight = outputHeight ?? height
    const svgMarkup = await this.buildExportSvgMarkup(pageEl)
    const dataUrl = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svgMarkup)}`

    return new Promise((resolve, reject) => {
      const image = new Image()
      image.onload = () => {
        const canvas = document.createElement("canvas")
        canvas.width = canvasWidth
        canvas.height = canvasHeight
        const ctx = canvas.getContext("2d")
        // The comic page itself always stays white (see the doc), which
        // used to come for free from .page-canvas's own CSS background —
        // now stripped from the exported SVG along with its border (see
        // buildExportSvgMarkup), so it needs to be filled in explicitly
        // instead of leaving a transparent PNG background. JPEG has no
        // alpha channel at all, so this matters even more there.
        ctx.fillStyle = "#fff"
        ctx.fillRect(0, 0, canvasWidth, canvasHeight)
        ctx.drawImage(image, 0, 0, canvasWidth, canvasHeight)
        canvas.toBlob((blob) => {
          if (blob) resolve(blob)
          else reject(new Error("canvas.toBlob returned null"))
        }, mimeType, quality)
      }
      image.onerror = () => reject(new Error("Failed to load the page's SVG for export"))
      image.src = dataUrl
    })
  }

  // Projects screen thumbnail (see the plan's Phase 10 fast-follow) —
  // reuses this same per-page rasterization pipeline against just the
  // first page, scaled down, rather than needing any server-side
  // rendering. Called from save_dialog_controller.js right before Save/
  // Save As actually submits; returns null (rather than throwing) if
  // there's no page at all to snapshot.
  async renderThumbnailBlob() {
    const pageEl = this.pageTargets[0]
    if (!pageEl) return null

    this.panelControllerFor(pageEl)?.deselect()
    this.panelControllerFor(pageEl)?.exitFocus()
    this.textControllerFor(pageEl)?.deselect()

    const { width, height } = this.pageDimensions(pageEl)
    const outputWidth = Math.min(THUMBNAIL_MAX_WIDTH, width)
    const outputHeight = Math.round(height * (outputWidth / width))

    return this.renderPageToBlob(pageEl, {
      mimeType: THUMBNAIL_MIME,
      quality: THUMBNAIL_QUALITY,
      outputWidth,
      outputHeight
    })
  }

  // Read the same way panel_controller.js reads it (a plain data attribute
  // on this same .editor element, not a typed Stimulus value of this
  // controller's own) — save_dialog_controller.js needs it too, for its
  // own thumbnail upload.
  get directUploadUrl() {
    return this.element.dataset.editorDirectUploadUrlValue
  }

  downloadBlob(blob, filename) {
    const url = URL.createObjectURL(blob)
    const link = document.createElement("a")
    link.href = url
    link.download = filename
    link.click()
    URL.revokeObjectURL(url)
  }

  hideEmptyHint() {
    if (this.hasEmptyHintTarget) this.emptyHintTarget.hidden = true
  }

  get targetPageElement() {
    return this.activePageElement || this.newestPageElement
  }

  get newestPageElement() {
    const pages = this.element.querySelectorAll('[data-controller~="document-store"]')
    return pages.length ? pages[pages.length - 1] : null
  }

  documentStoreControllerFor(pageEl) {
    return this.application.getControllerForElementAndIdentifier(pageEl, "document-store")
  }

  panelControllerFor(pageEl) {
    return this.application.getControllerForElementAndIdentifier(pageEl, "panel")
  }

  textControllerFor(pageEl) {
    return this.application.getControllerForElementAndIdentifier(pageEl, "text")
  }

  pageDimensions(pageEl) {
    const svg = pageEl.querySelector("svg.page-canvas")
    return { width: svg.viewBox.baseVal.width, height: svg.viewBox.baseVal.height }
  }

  get pageWidth() {
    return this.pageDimensions(this.targetPageElement).width
  }
}
