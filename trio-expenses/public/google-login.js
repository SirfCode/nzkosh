"use strict";

(() => {
  const button = document.getElementById("google-button");
  const status = document.getElementById("login-status");
  const googleId = window.google?.accounts?.id;
  if (!googleId) {
    status.textContent = "Google sign-in didn’t load. Refresh the page to try again.";
    return;
  }

  googleId.initialize({
    client_id: button.dataset.clientId,
    nonce: button.dataset.nonce,
    ux_mode: "popup",
    auto_select: false,
    callback: async ({ credential }) => {
      status.textContent = "";
      try {
        const response = await fetch(button.dataset.loginUrl, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ credential }),
          credentials: "same-origin",
        });
        if (response.ok) {
          window.location.replace(button.dataset.homeUrl);
          return;
        }
        const body = await response.json().catch(() => null);
        status.textContent = body?.error ?? "Sign-in failed. Refresh the page and try again.";
      } catch {
        status.textContent = "Couldn’t connect. Try signing in again.";
      }
    },
  });
  googleId.renderButton(button, { type: "standard", theme: "outline", size: "large" });
})();
