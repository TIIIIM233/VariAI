/**
 * Native-only "reopen current model" guard.
 *
 * Desktop bridge adds a native File-menu item (fixed action "reopen") that
 * emits REOPEN_EVENT instead of posting directly. This module is the single
 * web-side Save / Don't-save / Cancel guard. The NativeSession host performs
 * the final trusted reload-from-disk confirmation; no path/save argument is
 * accepted from the page. The pure controller and key decision are DOM-free
 * for mock unit tests; initReopenCurrent wires the event and <dialog>.
 */

export const REOPEN_EVENT = "vai:reopen-request";
export const REOPEN_ACTION = "reopen";

/**
 * Decide whether a keydown inside the reopen modal must be swallowed so it
 * never reaches canvas/document shortcuts. Esc is handled as modal cancel;
 * Ctrl/Cmd+S, Delete and F5 are blocked. Enter/Tab and normal typing pass.
 * Pure so it can be unit tested without a DOM.
 */
export function reopenModalKeyDecision(e) {
  if (!e) return { block: false, cancel: false };
  const key = e.key || "";
  if (key === "Escape" || key === "Esc") return { block: true, cancel: true };
  if (key === "F5") return { block: true, cancel: false };
  if (key === "Delete") return { block: true, cancel: false };
  if ((e.ctrlKey || e.metaKey) && (key === "s" || key === "S")) {
    return { block: true, cancel: false };
  }
  return { block: false, cancel: false };
}

export function createReopenController(deps) {
  const d = deps || {};
  const notify = (msg, kind) => { if (typeof d.notify === "function") d.notify(msg, kind); };
  let pending = false;

  async function requestReopen() {
    if (pending) return { allowed: false, reason: "already-pending" };
    pending = true;
    try {
      return await run();
    } finally {
      pending = false;
    }
  }

  async function run() {
    if (typeof d.isBusy === "function" && d.isBusy()) {
      notify("操作进行中，请稍候再重新打开模型。", "busy");
      return { allowed: false, reason: "busy" };
    }

    if (typeof d.isDirty === "function" && d.isDirty()) {
      let choice = "cancel";
      try {
        choice = typeof d.confirmDirty === "function" ? await d.confirmDirty() : "cancel";
      } catch (err) {
        choice = "cancel";
      }

      if (choice === "cancel" || choice == null) {
        return { allowed: false, reason: "cancel" };
      }

      // The modal can stay open for a while; re-check in-flight state after choice.
      if (typeof d.isBusy === "function" && d.isBusy()) {
        notify("操作状态已变化，请稍后重试重新打开。", "busy");
        return { allowed: false, reason: "busy-after-choice" };
      }

      if (choice === "save") {
        let saved;
        try {
          saved = await d.saveModel();
        } catch (err) {
          notify("保存失败，已取消重开；请处理错误后再试。", "error");
          return { allowed: false, reason: "save-failed" };
        }
        // Explicit clean-success only. Early return / PUT failure / stale version
        // / non-empty layout warning all resolve to false or undefined.
        if (saved !== true) {
          notify("保存未完全成功（可能布局尚未保存或保存被阻止），已取消重开。", "error");
          return { allowed: false, reason: "save-not-confirmed" };
        }
        // Even after an acknowledged save, do not reload if a write/refresh/apply
        // is still running or a brand-new change appeared during the save tail.
        if (typeof d.isBusy === "function" && d.isBusy()) {
          notify("保存后仍有操作在进行，已取消重开。", "busy");
          return { allowed: false, reason: "busy-after-save" };
        }
        if (typeof d.isDirty === "function" && d.isDirty()) {
          notify("保存后又出现新的修改，为避免覆盖已取消重开。", "error");
          return { allowed: false, reason: "dirty-after-save" };
        }
      } else if (choice !== "discard") {
        return { allowed: false, reason: "cancel" };
      }
      // choice === "discard": explicit Don't-save-and-continue.
    }

    // Parameterless fixed native action; failures are surfaced, never swallowed.
    await d.postReopen();
    return { allowed: true };
  }

  return { requestReopen };
}

function defaultNotify(message, kind) {
  if (typeof document === "undefined") return;
  const toast = document.getElementById("vai-dsk-toast");
  if (!toast) return;
  toast.textContent = message || "";
  if (kind === "error") toast.setAttribute("data-error", "1");
  else toast.removeAttribute("data-error");
  toast.hidden = false;
  if (toast._vaiReopenTimer) clearTimeout(toast._vaiReopenTimer);
  toast._vaiReopenTimer = setTimeout(() => { toast.hidden = true; }, 5200);
}

function defaultConfirmDirty() {
  return new Promise((resolve) => {
    if (typeof document === "undefined") { resolve("cancel"); return; }
    const old = document.getElementById("vai-reopen-dialog");
    if (old) old.remove();

    const dialog = document.createElement("dialog");
    dialog.id = "vai-reopen-dialog";
    dialog.className = "vai-dsk-modal vai-reopen-dialog";
    dialog.setAttribute("aria-labelledby", "vai-reopen-title");
    dialog.innerHTML =
      '<h3 id="vai-reopen-title" class="vai-dsk-modal-title">重开前是否保存修改？</h3>' +
      '<p class="vai-dsk-modal-text">重新打开会从磁盘读取当前模型，丢弃未保存的画布与布局修改。如果文件已在外部修改，请选“不保存，继续”以读取外部版本；保存可能覆盖外部修改。</p>' +
      '<div class="vai-dsk-modal-actions">' +
      '<button type="button" class="vai-dsk-btn" data-choice="cancel">取消</button>' +
      '<button type="button" class="vai-dsk-btn" data-choice="discard">不保存，继续</button>' +
      '<button type="button" class="vai-dsk-btn vai-dsk-btn-primary" data-choice="save">保存后继续</button>' +
      "</div>";
    const style = document.createElement("style");
    style.textContent =
      ".vai-reopen-dialog{max-width:min(440px,92vw)}" +
      ".vai-reopen-dialog::backdrop{background:rgba(15,23,42,.34)}";
    dialog.appendChild(style);
    document.body.appendChild(dialog);

    let settled = false;
    const done = (choice) => {
      if (settled) return;
      settled = true;
      try { dialog.close(choice); } catch (e) {}
      dialog.remove();
      window.removeEventListener("keydown", onKeyDown, true);
      resolve(choice);
    };

    // Window capture is the first JS-visible propagation point: block canvas /
    // document / window shortcuts (Esc, Ctrl+S, Delete, F5) while modal is open.
    // Enter and Tab are intentionally not blocked so buttons and focus work.
    const onKeyDown = (e) => {
      const g = reopenModalKeyDecision(e);
      if (!g.block) return;
      e.preventDefault();
      e.stopPropagation();
      try { e.stopImmediatePropagation(); } catch (_) {}
      if (g.cancel) done("cancel");
    };
    window.addEventListener("keydown", onKeyDown, true);

    dialog.addEventListener("click", (e) => {
      if (e.target === dialog) { done("cancel"); return; }
      const btn = e.target && e.target.closest ? e.target.closest("[data-choice]") : null;
      if (btn) done(btn.getAttribute("data-choice"));
    });

    if (typeof dialog.showModal === "function") {
      dialog.showModal();
      const cancelBtn = dialog.querySelector('[data-choice="cancel"]');
      if (cancelBtn) cancelBtn.focus();
    } else {
      dialog.setAttribute("open", "");
      const cancelBtn = dialog.querySelector('[data-choice="cancel"]');
      if (cancelBtn) cancelBtn.focus();
    }
  });
}

export function initReopenCurrent(deps) {
  if (typeof document === "undefined" || typeof window === "undefined") return null;
  if (window.__vaiReopenCurrent) return window.__vaiReopenCurrent;
  const full = {
    confirmDirty: defaultConfirmDirty,
    notify: defaultNotify,
    ...(deps || {}),
  };
  const controller = createReopenController(full);
  const onRequest = () => {
    controller.requestReopen().catch((err) => {
      full.notify("重开失败：" + ((err && err.message) || err || "未知错误"), "error");
    });
  };
  document.addEventListener(REOPEN_EVENT, onRequest);
  const api = {
    controller,
    destroy() {
      document.removeEventListener(REOPEN_EVENT, onRequest);
      try { delete window.__vaiReopenCurrent; } catch (e) { window.__vaiReopenCurrent = undefined; }
    },
  };
  window.__vaiReopenCurrent = api;
  return api;
}
