/* ==========================================================================
   Frame Labs — landing page behaviour
   ========================================================================== */
(function () {
  "use strict";

  var doc = document;
  var head = doc.getElementById("siteHead");
  var navToggle = doc.getElementById("navToggle");
  var nav = doc.getElementById("navLinks");
  var toast = doc.getElementById("toast");
  var toastTimer = null;

  if (head) {
    var onScroll = function () {
      head.classList.toggle("is-scrolled", window.scrollY > 8);
    };
    window.addEventListener("scroll", onScroll, { passive: true });
    onScroll();
  }

  var closeNav = function () {
    if (!head || !navToggle) return;
    head.classList.remove("is-open");
    navToggle.setAttribute("aria-expanded", "false");
    navToggle.setAttribute("aria-label", "Open menu");
  };

  if (navToggle && head) {
    navToggle.addEventListener("click", function () {
      var open = head.classList.toggle("is-open");
      navToggle.setAttribute("aria-expanded", open ? "true" : "false");
      navToggle.setAttribute("aria-label", open ? "Close menu" : "Open menu");
    });
  }

  if (nav) {
    nav.addEventListener("click", function (event) {
      if (event.target.closest("a")) closeNav();
    });
  }

  doc.addEventListener("click", function (event) {
    if (!head || !head.classList.contains("is-open")) return;
    if (!head.contains(event.target)) closeNav();
  });

  doc.addEventListener("keydown", function (event) {
    if (event.key === "Escape") closeNav();
  });

  var showToast = function (message) {
    if (!toast) return;
    toast.textContent = message;
    toast.classList.add("is-visible");
    if (toastTimer) window.clearTimeout(toastTimer);
    toastTimer = window.setTimeout(function () { toast.classList.remove("is-visible"); }, 3200);
  };

  /* ----------------------------------------------------------- copy buttons */
  var copyText = function (text) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      return navigator.clipboard.writeText(text);
    }
    return new Promise(function (resolve, reject) {
      try {
        var field = doc.createElement("textarea");
        field.value = text;
        field.setAttribute("readonly", "");
        field.style.position = "fixed";
        field.style.opacity = "0";
        doc.body.appendChild(field);
        field.select();
        doc.execCommand("copy");
        doc.body.removeChild(field);
        resolve();
      } catch (error) {
        reject(error);
      }
    });
  };

  doc.querySelectorAll("[data-copy]").forEach(function (button) {
    button.addEventListener("click", function () {
      var target = doc.querySelector(button.getAttribute("data-copy"));
      if (!target) return;
      copyText(target.textContent.trim()).then(function () {
        button.textContent = "Copied";
        button.classList.add("is-done");
        showToast("SHA-256 copied to the clipboard.");
        window.setTimeout(function () {
          button.textContent = "Copy";
          button.classList.remove("is-done");
        }, 1800);
      }).catch(function () {
        showToast("Press Ctrl+C to copy the selected checksum.");
      });
    });
  });

  /* ------------------------------------------------------- download feedback */
  var messages = {
    "video-installer": "Downloading the Video Upscaler installer (142 MB)…",
    "video-portable": "Downloading the Video Upscaler portable ZIP (190 MB)…"
  };

  doc.querySelectorAll("[data-download]").forEach(function (link) {
    link.addEventListener("click", function () {
      var message = messages[link.getAttribute("data-download")];
      if (message) showToast(message);
    });
  });

  /* --------------------------------------------- warn about missing downloads */
  doc.querySelectorAll('a[href^="downloads/"]').forEach(function (link) {
    link.addEventListener("click", function () {
      fetch(link.getAttribute("href"), { method: "HEAD" }).then(function (response) {
        if (!response.ok) showToast("That file is not on this server — upload the build to /downloads.");
      }).catch(function () { /* file protocol or offline */ });
    });
  });
})();
