require "test_helper"

class HomeControllerTest < ActionDispatch::IntegrationTest
  test "redirects to sign in when signed out" do
    get root_path
    assert_redirected_to new_session_path
  end

  test "shows New Comic and Open Comic links to their own pages" do
    sign_in_as users(:one)
    get root_path
    assert_response :success
    assert_select "a[href=?]", new_project_path, text: "New Comic"
    assert_select "a[href=?]", projects_path, text: "Open Comic"
  end
end
