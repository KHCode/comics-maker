import { Controller } from "@hotwired/stimulus"

// Inline rename on the Projects list (see projects/_project.html.erb).
// The name field renders read-only so it reads as plain text; "Rename"
// unlocks it and swaps itself for Save/Cancel. Esc or Cancel restores the
// original name and locks the field again.
export default class extends Controller {
  static targets = [ "input", "renameButton", "editButtons" ]

  edit() {
    this.originalValue = this.inputTarget.value
    this.inputTarget.readOnly = false
    this.element.classList.add("inline-rename-form--editing")
    this.renameButtonTarget.hidden = true
    this.editButtonsTarget.hidden = false
    this.inputTarget.focus()
    this.inputTarget.select()
  }

  cancel() {
    this.inputTarget.value = this.originalValue
    this.inputTarget.readOnly = true
    this.element.classList.remove("inline-rename-form--editing")
    this.renameButtonTarget.hidden = false
    this.editButtonsTarget.hidden = true
  }

  keydown(event) {
    if (event.key === "Escape" && !this.inputTarget.readOnly) this.cancel()
  }

  // While locked, Enter would otherwise implicitly submit the form and
  // "save" an unchanged name.
  preventLockedSubmit(event) {
    if (this.inputTarget.readOnly) event.preventDefault()
  }
}
