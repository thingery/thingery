// Password reset pages (THI-5278, spec docs/specs/password-reset.md): form
// logic for /forgot-password.html and /reset-password.html. One module serves
// both — each section is guarded by its form's presence, mirroring how
// account.js guards per-section elements. CSP is script-src 'self' (no inline
// scripts) and tests/website-security.test.ts bans HTML-string sinks, so all
// output goes through textContent and hidden toggles only.
//
// Strings go through the shared i18n dictionary (THI-445 mechanism): i18n.js
// is a classic script that always runs first; globalThis.__thingeryT keeps
// the English fallbacks working if it is absent.
const t = globalThis.__thingeryT || ((key, fallback, params) => {
  if (!params) return fallback;
  return Object.keys(params).reduce((s, k) => s.split(`{${k}}`).join(params[k]), fallback);
});

const $ = (id) => document.getElementById(id);

const GENERIC_ERR = "Something went wrong — try again.";
const RATE_ERR = "Too many attempts. Try again later.";

// --- /forgot-password.html -------------------------------------------------
const forgotForm = $("forgot-form");
if (forgotForm) {
  forgotForm.addEventListener("submit", async (e) => {
    e.preventDefault();
    const err = $("forgot-error");
    err.textContent = "";
    const email = $("forgot-email").value.trim();
    if (!email || !email.includes("@")) {
      err.textContent = t("pw.forgot.err", "Enter a valid email address.");
      return;
    }
    const btn = $("forgot-submit");
    btn.disabled = true;
    try {
      const res = await fetch("/api/forgot-password", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email }),
      });
      if (res.ok) {
        // Uniform confirmation (THI-5278): shown for every ok:true response —
        // the page must not reveal whether the address has an account.
        forgotForm.hidden = true;
        $("forgot-ok").hidden = false;
      } else {
        err.textContent = res.status === 429 ? t("pw.forgot.errRate", RATE_ERR) : t("pw.forgot.err", "Enter a valid email address.");
      }
    } catch {
      err.textContent = t("pw.forgot.errNet", GENERIC_ERR);
    }
    btn.disabled = false;
  });
}

// --- /reset-password.html --------------------------------------------------
const resetForm = $("reset-form");
if (resetForm) {
  const err = $("reset-error");
  // The token arrives only via the emailed link's ?token= (the reset POST is
  // fetch-from-page, so the secret-bearing URL is the one the user opens).
  const token = new URLSearchParams(location.search).get("token") || "";
  const showDead = () => {
    resetForm.hidden = true;
    $("reset-dead").hidden = false;
  };
  if (!token) showDead(); // opened without a token — nothing to submit
  resetForm.addEventListener("submit", async (e) => {
    e.preventDefault();
    err.textContent = "";
    const password = $("reset-password").value;
    // Same strength rule as signup (min 8) — checked client-side for UX and
    // re-checked server-side; a rejected weak password must not burn the
    // token (the route validates before consuming).
    if (password.length < 8) {
      err.textContent = t("pw.reset.errWeak", "The password must be at least 8 characters.");
      return;
    }
    const btn = $("reset-submit");
    btn.disabled = true;
    try {
      const res = await fetch("/api/reset-password", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ token, password }),
      });
      if (res.ok) {
        // N3 (THI-5281 follow-up): the token is now consumed — scrub it from
        // the address bar (and history entry) so it can't linger in the URL
        // bar, screen shares, or be re-bookmarked post-use.
        history.replaceState(null, "", location.pathname);
        resetForm.hidden = true;
        $("reset-ok").hidden = false;
      } else if (res.status === 400) {
        // One uniform server body for unknown/expired/replayed links —
        // surface the dead-link state (no oracle between those cases).
        showDead();
      } else {
        err.textContent = res.status === 429 ? t("pw.reset.errRate", RATE_ERR) : t("pw.reset.errNet", GENERIC_ERR);
      }
    } catch {
      err.textContent = t("pw.reset.errNet", GENERIC_ERR);
    }
    btn.disabled = false;
  });
}
