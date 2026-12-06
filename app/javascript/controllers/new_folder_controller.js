import { Controller } from "@hotwired/stimulus"

// "+ New folder" at the end of the Projects list's folder tabs (see
// projects/_new_folder_form.html.erb). The link opens an inline name field
// with Save/Cancel to its left, and stays put; clicking it again while
// open just refocuses the field. Esc or Cancel closes the field.
export default class extends Controller {
  static targets = [ "fields", "input" ]

  open() {
    this.fieldsTarget.hidden = false
    this.inputTarget.focus()
  }

  cancel() {
    this.inputTarget.value = ""
    this.fieldsTarget.hidden = true
  }

  keydown(event) {
    if (event.key === "Escape") this.cancel()
  }
}
