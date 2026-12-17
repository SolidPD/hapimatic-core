// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Issue #4491 (R5, R12): the sign-in page of a single-use login link,
 * `GET /api/auth/link#code=<code>`.
 *
 * This module imports nothing, so the route (`loginLink.ts`) and the CI browser
 * check (`scripts/login-link-browser-check-v1.ts`) serve the exact same page
 * without loading the server's configuration.
 *
 * What the inline script does, in order:
 *   1. reads the code ONLY from the URL fragment (`#code=`), never the query;
 *   2. removes the fragment (and any query) from the address with
 *      `history.replaceState` before anything else, keeping the code in a
 *      variable only;
 *   3. with no code, goes to `/` when this browser already holds a token for
 *      this origin, else shows the no-code card (a reload before the press lands
 *      here while the code is still live, so it never says "used");
 *   4. with a code, shows one button, "Sign in to <host>" (set with
 *      `textContent`), and POSTs the code only when a person presses it
 *      (D-4491-8 A), disabling the button at the first press so a second press
 *      sends nothing; a prefetch, prerender or previewer that runs the page
 *      cannot spend the code;
 *   5. on 200 stores the token under `hapi_access_token::<origin>` (the key
 *      `web/src/hooks/useAuthSource.ts` reads) and goes to `/`; when the
 *      browser refuses the storage write, it shows the failure card instead;
 *   6. on any other answer shows the failure card, which links to this origin's
 *      `/` (a 429 says to wait a minute, because the limiter answers before the
 *      code is read, so the code is not spent). Unlike the Google handoff page there is NO redirect on a 401 for a
 *      browser that already holds a token: a code someone else spent must stay
 *      visible as a failure.
 *
 * The script uses string concatenation and no request data is interpolated
 * into the page.
 */

const LOGIN_LINK_PAGE_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<meta name="referrer" content="no-referrer" />
<title>Sign in to Hapimatic</title>
<style>
  body { font-family: -apple-system, system-ui, sans-serif; background: #1c1c1e; color: #e5e5e7;
         display: flex; align-items: center; justify-content: center; min-height: 100vh; margin: 0; }
  .card { text-align: center; max-width: 26rem; padding: 2rem; line-height: 1.6; }
  h1 { color: #4ade80; font-size: 1.25rem; }
  a { color: #5ae6ab; }
  button { font: inherit; font-size: 1.05rem; color: #0f1f1a; background: #5ae6ab; border: 0;
           border-radius: 0.75rem; padding: 0.8rem 1.4rem; min-height: 44px; cursor: pointer; }
  button:disabled { opacity: 0.6; cursor: default; }
</style>
</head>
<body>
  <div class="card" id="card"><p>Loading…</p></div>
  <script>
  (function () {
    var code = null;
    try {
      code = new URLSearchParams(location.hash ? location.hash.slice(1) : "").get("code");
    } catch (e) {
      code = null;
    }
    // Remove the code from the address and the current history entry at once.
    try {
      history.replaceState(null, "", location.pathname);
    } catch (e) {
      /* history API unavailable */
    }
    var card = document.getElementById("card");
    function showCard(title, text, withLink) {
      card.textContent = "";
      var h = document.createElement("h1");
      h.textContent = title;
      card.appendChild(h);
      var p = document.createElement("p");
      p.textContent = text;
      card.appendChild(p);
      if (withLink) {
        var linkP = document.createElement("p");
        var a = document.createElement("a");
        a.href = "/";
        a.textContent = "Open Hapimatic";
        linkP.appendChild(a);
        card.appendChild(linkP);
      }
    }
    function fail(text) {
      showCard("Sign-in failed", text, true);
    }
    function alreadySignedIn() {
      try {
        return !!localStorage.getItem("hapi_access_token::" + location.origin);
      } catch (e) {
        return false;
      }
    }
    if (!code) {
      if (alreadySignedIn()) { location.replace("/"); return; }
      showCard("No sign-in code", "This page has no sign-in code. Tap the link again.", false);
      return;
    }
    card.textContent = "";
    var heading = document.createElement("h1");
    heading.textContent = "Hapimatic";
    card.appendChild(heading);
    var button = document.createElement("button");
    button.type = "button";
    button.id = "sign-in";
    button.textContent = "Sign in to " + location.host;
    card.appendChild(button);
    var sent = false;
    button.addEventListener("click", function () {
      if (sent) return;
      sent = true;
      button.disabled = true;
      var body = JSON.stringify({ code: code });
      code = null;
      fetch(location.pathname, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: body,
        cache: "no-store",
        credentials: "same-origin"
      }).then(function (res) {
        if (res.status === 429) {
          // The rate limit answers before the code is read, so it is not spent.
          fail("Too many sign-in attempts from this network. Wait a minute, then tap the link again.");
          return;
        }
        if (res.status !== 200) {
          fail("This sign-in link is invalid, expired, or already used. Ask for a fresh one.");
          return;
        }
        return res.json().then(function (data) {
          if (!data || typeof data.accessToken !== "string") {
            fail("This sign-in link is invalid, expired, or already used. Ask for a fresh one.");
            return;
          }
          try {
            localStorage.setItem("hapi_access_token::" + location.origin, data.accessToken);
          } catch (e) {
            // The code is spent: say why instead of landing on the sign-in prompt.
            fail("This browser would not save the sign-in: site storage is blocked or full. Allow site data for this address, then ask for a fresh link.");
            return;
          }
          location.replace("/");
        });
      }).catch(function () {
        fail("This machine did not answer. Ask for a fresh link and try again.");
      });
    });
  })();
  </script>
</body>
</html>`;

/** The login-link sign-in page. A constant: no request data ever reaches it. */
export function loginLinkPageHtml(): string {
  return LOGIN_LINK_PAGE_HTML;
}
