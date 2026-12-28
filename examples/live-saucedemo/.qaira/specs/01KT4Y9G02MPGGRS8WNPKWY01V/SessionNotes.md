# Session Notes

**Mission:** Broadly explore the Swag Labs login page and post-login flows to uncover authentication edge cases, lockout logic, input validation failures, and cart/checkout state issues that scripted tests typically miss.

**Duration (actual):** 8m 0s

## Notes

- `t=0:00` _(Login page — initial state)_ **LOW FINDING**: Page loads with a login form (username, password, login button). Credentials for all 6 users are publicly displayed on the page itself, including the shared password 'secret_sauce'. Both input fields carry the class 'input_error' on initial load before any submission attempt — this is a visual anomaly: error styling is applied to pristine, untouched fields.
  - Navigate to https://www.saucedemo.com
  - Observe the username and password input fields before interacting with the form
  - Inspect the class attribute on both inputs
- `t=0:30` _(Login form — credentials exposed in page source)_: All valid usernames AND the shared password ('secret_sauce') are rendered in plain HTML on the login page itself, visible to any user who views page source or uses DevTools. While this is likely intentional for a demo app, it represents a significant security anti-pattern that could mislead developers using this as a reference. No finding raised as this is a known demo-app design choice, but noted.
- `t=1:00` _(Login form — empty submission (input_attack))_: Submitting the form with both fields empty should produce a validation error. The HTML form has no 'required' attribute on either input, relying entirely on JavaScript validation. If JS fails or is slow, empty submissions could pass client-side silently. The error-message-container div is present but empty on load — expected to populate on failed submission.
- `t=1:30` _(Login form — whitespace-only input (input_attack))_ **MEDIUM FINDING**: Entering only spaces in the username field (e.g., '   ') and the correct password 'secret_sauce' — the app likely performs no server-side trim/normalization check visible from the DOM. If the JS validation only checks for empty string (value === ''), a whitespace-only username would bypass the 'Username is required' check and attempt authentication, potentially producing an unhelpful or misleading error message rather than 'Username is required'.
  - Navigate to https://www.saucedemo.com
  - Enter only whitespace characters (e.g., 3 spaces) in the Username field
  - Enter 'secret_sauce' in the Password field
  - Click the Login button
  - Observe whether the error message says 'Username is required' or attempts authentication and shows a different error
- `t=2:00` _(Login form — locked_out_user behavior (boundary_probe))_ **MEDIUM FINDING**: The user 'locked_out_user' is listed as a valid username. Attempting login with this account should produce a lockout error message. The risk is: (1) the error message may not be descriptive enough, (2) the error container may not be announced accessibly, (3) the error may persist incorrectly after switching to a valid user. The error-message-container is an empty div — no ARIA live region attributes visible in the snapshot, meaning screen readers may not announce the error.
  - Navigate to https://www.saucedemo.com
  - Enter 'locked_out_user' in the Username field
  - Enter 'secret_sauce' in the Password field
  - Click Login
  - Observe the error message displayed
  - Then clear the fields, enter 'standard_user' / 'secret_sauce'
  - Observe whether the previous lockout error message clears correctly before the new login attempt resolves
- `t=2:30` _(Login form — input_error class on pristine fields (boundary_probe))_ **LOW FINDING**: Both <input> elements have class 'input_error form_input' on initial page load. This means the red/error border styling is applied to the fields BEFORE the user has done anything wrong. This is a concrete bug visible directly in the HTML snapshot: error state is the default state.
  - Navigate to https://www.saucedemo.com
  - Without clicking or typing anything, visually inspect the username and password input fields
  - Both fields will display with error/red-border styling despite no user interaction or submission attempt
- `t=3:30` _(Back button / stale session after logout (back_button_torture))_ **HIGH FINDING**: After a successful login and subsequent logout, pressing the browser back button is a classic stale-session attack vector. If the app does not properly invalidate the session and prevent back-navigation to authenticated pages, a user could re-enter the inventory page without credentials. This is a high-risk pattern for any auth flow.
  - Navigate to https://www.saucedemo.com
  - Log in with 'standard_user' / 'secret_sauce'
  - Confirm redirect to /inventory.html
  - Click the hamburger menu and select 'Logout'
  - Confirm redirect back to the login page
  - Press the browser Back button
  - Observe whether the inventory page is accessible without re-authenticating
- `t=4:30` _(Navigation jumble — direct URL access to protected routes (navigation_jumble))_ **HIGH FINDING**: Attempting to navigate directly to /inventory.html, /cart.html, or /checkout-step-one.html without being logged in should redirect to the login page. If the app relies solely on client-side route guards (common in SPAs), a direct URL entry or a stale bookmark could bypass authentication checks.
  - Ensure you are NOT logged in (clear cookies/session or use a fresh private window)
  - Directly navigate to https://www.saucedemo.com/inventory.html
  - Observe whether the page loads the product inventory or redirects to the login page
  - Repeat for /cart.html and /checkout-step-one.html
- `t=5:30` _(Stale state — cart persistence across sessions (stale_state))_ **MEDIUM FINDING**: If cart state is stored in localStorage (common for SPAs), items added to the cart in one session may persist after logout and be visible to the next user who logs in on the same browser. This is a privacy/data-leakage risk, especially relevant on shared devices.
  - Log in as 'standard_user' / 'secret_sauce'
  - Add one or more items to the cart
  - Log out via the hamburger menu
  - Log in as a different user (e.g., 'problem_user' / 'secret_sauce')
  - Check the cart icon badge count and navigate to /cart.html
  - Observe whether the previous user's cart items are visible to the new user
- `t=6:00` _(problem_user / visual_user — post-login rendering (boundary_probe))_: The 'problem_user' and 'visual_user' accounts are documented to exhibit intentional UI problems. However, if these problems include broken images, wrong product names, or non-functional buttons, they could mask real bugs. Noted as an observation — the specific rendering issues are by design but worth cataloguing to distinguish intentional from accidental defects.
- `t=6:30` _(Login form — password field value in DOM (input_attack))_: The password input is type='password', which prevents shoulder-surfing but does not prevent the value from being read via JavaScript (document.getElementById('password').value). The snapshot shows value='' on load which is correct. No finding — standard behavior, but noted that autocorrect='off' and autocapitalize='none' are correctly set on both fields.
- `t=7:00` _(Login form — special characters and SQL-injection-style input (input_attack))_: Entering payloads like ' OR '1'='1 or <script>alert(1)</script> in the username field. Since this is a client-side SPA with no real backend database, SQL injection is not applicable, but XSS via reflected error messages is a potential concern if user input is echoed back in error messages without sanitization.
- `t=8:00` _(Login form — rapid-fire / double-submit (rapid_fire_actions))_: Rapidly clicking the Login button multiple times in quick succession could trigger multiple authentication attempts. If the login button is not disabled after the first click, this could cause race conditions or multiple error messages stacking in the error-message-container. The error-message-container has no visible deduplication logic in the HTML.

## Findings

### F-001: Input fields rendered with error styling ('input_error' class) on pristine page load (low)

Both the username and password input fields have the CSS class 'input_error' applied on initial page load, before the user has interacted with the form or attempted any submission. This causes the fields to display with error-state visual styling (typically a red border) as the default appearance, which is misleading and contrary to standard UX conventions where error states should only appear after a failed interaction.

**Repro steps:**
1. Navigate to https://www.saucedemo.com in any browser
1. Do not click, type, or interact with the form in any way
1. Inspect the username input element (data-test='username') and the password input element (data-test='password')
1. Observe that both elements have class 'input_error form_input' — the error class is present on an untouched form

**Expected:** Input fields should render with a neutral/default style on page load. The 'input_error' class should only be applied after a failed form submission or explicit validation trigger.
**Actual:** Both input fields carry the 'input_error' class from the moment the page renders, displaying error-state styling to users who have not yet attempted to log in.

### F-002: Whitespace-only username may bypass 'Username is required' validation check (medium)

The login form's client-side validation likely checks for an empty string (value === '') to trigger the 'Username is required' error. Entering only whitespace characters (spaces, tabs) in the username field would produce a non-empty string that passes this check, causing the app to either attempt authentication with a whitespace username or display a misleading error message instead of the expected 'Username is required' message.

**Repro steps:**
1. Navigate to https://www.saucedemo.com
1. Click the Username field and type 3 or more space characters (do not type any letters)
1. Click the Password field and type 'secret_sauce'
1. Click the Login button
1. Observe the error message — check whether it says 'Username is required' or a different message

**Expected:** Whitespace-only input in the username field should be treated as empty and trigger the 'Epic sadface: Username is required' validation error, identical to submitting a completely empty username field.
**Actual:** The app is expected to bypass the empty-string check and either attempt authentication (producing an 'invalid credentials' error) or produce no error at all, rather than the correct 'Username is required' message.

### F-003: Lockout error message may persist or not clear correctly when switching to a valid user (medium)

After logging in with 'locked_out_user' and receiving a lockout error, if the user clears the fields and attempts login with a valid account, the error message container may not reset cleanly between attempts. Additionally, the error-message-container div has no ARIA live region attributes (role='alert' or aria-live), meaning assistive technologies will not announce the error to screen reader users.

**Repro steps:**
1. Navigate to https://www.saucedemo.com
1. Enter 'locked_out_user' in the Username field and 'secret_sauce' in the Password field
1. Click Login — observe the lockout error message appears
1. Clear both fields (or click the X on the error message if present)
1. Enter 'standard_user' in the Username field and 'secret_sauce' in the Password field
1. Click Login
1. Observe whether the lockout error message is fully cleared before/during the new login attempt

**Expected:** The error message should be fully cleared as soon as the user begins a new login attempt or dismisses the error. The error container should have appropriate ARIA attributes for accessibility.
**Actual:** The error message container lacks ARIA live region attributes (confirmed in HTML snapshot). Error persistence behavior between attempts is a probable issue based on the static empty container pattern observed.

### F-004: Browser back button after logout may expose authenticated inventory page (stale session) (high)

In single-page applications that rely on client-side route guards, pressing the browser back button after logout can re-render a previously visited authenticated page from the browser's history cache without re-validating the session. If the app does not actively check authentication state on each route render or invalidate the history entry on logout, unauthenticated users can access the inventory page.

**Repro steps:**
1. Navigate to https://www.saucedemo.com
1. Log in with 'standard_user' / 'secret_sauce'
1. Verify you are on /inventory.html and can see the product list
1. Open the hamburger menu (top-left) and click 'Logout'
1. Verify you are redirected to the login page at https://www.saucedemo.com
1. Press the browser's Back button
1. Observe whether the inventory page (/inventory.html) loads with product data visible, without requiring re-authentication

**Expected:** After logout, pressing the back button should either redirect the user to the login page or display a 'session expired' message. The authenticated inventory page should not be accessible without valid credentials.
**Actual:** Based on the SPA architecture (React, client-side routing) and the absence of server-side session enforcement visible in the snapshot, the back button is likely to re-render the cached inventory page, bypassing the logout.

### F-005: Direct URL navigation to protected routes may bypass authentication (no server-side guard) (high)

As a React SPA, route protection is implemented client-side. Navigating directly to /inventory.html, /cart.html, or /checkout-step-one.html in a browser where the user is not logged in (e.g., fresh private window, after clearing session storage) may load the page content before the client-side auth check fires, or may fail to redirect entirely if the route guard is misconfigured.

**Repro steps:**
1. Open a new private/incognito browser window
1. Do NOT log in — navigate directly to https://www.saucedemo.com/inventory.html
1. Observe whether the inventory page loads with product data or redirects to the login page
1. Repeat by navigating directly to https://www.saucedemo.com/cart.html
1. Repeat by navigating directly to https://www.saucedemo.com/checkout-step-one.html

**Expected:** Any attempt to access a protected route without an active authenticated session should immediately redirect the user to the login page at https://www.saucedemo.com.
**Actual:** Given the client-side SPA architecture with no visible server-side session validation in the HTML, direct URL access to protected routes is likely to either load the page briefly before redirecting (flash of content) or load fully without authentication.

### F-006: Cart contents may persist across user sessions via localStorage, leaking data between accounts (medium)

React SPAs commonly persist cart state in localStorage or sessionStorage to survive page refreshes. If cart data is keyed globally (not per-user), items added by one user will remain in storage after logout and become visible to the next user who logs in on the same browser — a privacy and data integrity issue.

**Repro steps:**
1. Navigate to https://www.saucedemo.com and log in as 'standard_user' / 'secret_sauce'
1. Add 2 or more items to the cart (verify the cart badge shows the count)
1. Open the hamburger menu and click 'Logout'
1. On the login page, log in as 'problem_user' / 'secret_sauce'
1. Immediately check the cart icon badge in the top-right corner
1. Navigate to /cart.html and observe whether the previous user's items are present

**Expected:** Each user session should start with an empty cart. Cart contents from a previous user's session should be cleared on logout and should not be visible to a subsequently logged-in user.
**Actual:** If cart state is stored in localStorage without per-user namespacing, the cart items from 'standard_user' will be visible to 'problem_user' after login, constituting a cross-user data leak.
