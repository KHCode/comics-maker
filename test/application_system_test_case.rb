require "test_helper"
require "minitest/retry"

# ChromeDriver's native click occasionally delivers no event at all —
# confirmed by tracing the browser directly: elementFromPoint resolves to
# the right target and its listener is attached, but nothing fires, not
# even a capture-phase listener on window. That's the input pipeline
# itself dropping the event, not an app bug, and it's rare enough that
# retrying the whole test (rather than guessing which click needs its own
# retry logic) is the more general fix. Scoped to system tests only —
# other test types should stay deterministic.
Minitest::Retry.use!(retry_count: 2, classes_to_retry: [ "ActionDispatch::SystemTestCase" ])

# Capybara (3.40.0, latest) resets Chrome between tests with
# Storage.clearDataForOrigin(origin: "*"), and Chrome 158+ rejects "*" as
# "not a valid URL" — failing every system test in teardown. Clear the
# app server's own origin instead, which is the only one tests touch.
# Drop this once a Capybara release stops passing the wildcard.
module ChromeStorageClearWithoutWildcard
  def execute_cdp(cmd, params = {})
    if cmd == "Storage.clearDataForOrigin" && params[:origin] == "*"
      origin = Capybara.current_session.server&.base_url
      return unless origin
      params = params.merge(origin: origin)
    end
    super
  end
end
Capybara::Selenium::Driver::ChromeDriver.prepend(ChromeStorageClearWithoutWildcard)

class ApplicationSystemTestCase < ActionDispatch::SystemTestCase
  driven_by :selenium, using: :headless_chrome, screen_size: [ 1400, 1400 ]
end
