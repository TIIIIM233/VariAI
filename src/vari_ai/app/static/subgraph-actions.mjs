/**
 * Confirmation dialog for "释放到上一级" (release a subgraph one level up).
 * Owns only the DOM presentation and the safe yes/no answer. Planning and the
 * document mutation stay in the release planner and the entry controller;
 * this module never imports them and never mutates the supplied plan.
 */

const DIALOG_ID = 'release-dialog';
const CHOICE_IDS = {
  cancel: 'release-cancel',
  confirm: 'release-confirm',
  close: 'release-close',
};

function userDocument() {
  return typeof document !== 'undefined' && document ? document : null;
}

function setText(doc, id, text) {
  const el = typeof doc.getElementById === 'function' ? doc.getElementById(id) : null;
  if (el) el.textContent = text;
  return el;
}

function mapSize(value) {
  return value && typeof value.size === 'number' ? value.size : 0;
}

function renderRelease(doc, name, plan) {
  const moduleCount = mapSize(plan.moduleNames);
  const variableCount = mapSize(plan.variableNames);
  const renames = Array.isArray(plan.renames) ? plan.renames.filter((entry) => entry && typeof entry === 'object') : [];

  setText(doc, 'release-name', name);
  setText(
    doc,
    'release-lead',
    '将子图「' + name + '」释放到上一级：只解除这一层，内部模块与私有变量移到上一级；嵌套子图保留，不递归拆解。',
  );
  setText(doc, 'release-summary', '将移出 ' + moduleCount + ' 个直接下级模块/子图、' + variableCount + ' 个私有变量。');
  setText(doc, 'release-renames-title', '自动改名（' + renames.length + ' 项）');

  const list = typeof doc.getElementById === 'function' ? doc.getElementById('release-renames') : null;
  if (list) {
    list.textContent = '';
    for (const rename of renames) {
      const kind = rename.kind === 'variable' ? '变量' : (rename.kind === 'subgraph' ? '子图' : '模块');
      const from = rename.from == null ? '' : String(rename.from);
      const to = rename.to == null ? '' : String(rename.to);
      const item = doc.createElement('li');
      item.className = 'release-rename';
      item.textContent = kind + '「' + from + '」→「' + to + '」';
      list.appendChild(item);
    }
  }
  const none = typeof doc.getElementById === 'function' ? doc.getElementById('release-rename-none') : null;
  if (none) none.hidden = renames.length > 0;
}

/**
 * Show #release-dialog for { name, plan } and resolve true only when the user
 * activates the explicit "释放到上一级" button. Cancel, Esc, the close button,
 * backdrop clicks and a native close event all resolve false. Focus starts on
 * cancel, Enter never becomes a default submit, and focus returns afterwards.
 */
export function confirmRelease(input) {
  const params = input && typeof input === 'object' ? input : {};
  const name = typeof params.name === 'string' && params.name ? params.name : '子图';
  const plan = params.plan && typeof params.plan === 'object' ? params.plan : {};
  const doc = userDocument();
  const dialog = doc && typeof doc.getElementById === 'function' ? doc.getElementById(DIALOG_ID) : null;
  if (!dialog || typeof dialog.addEventListener !== 'function') {
    return Promise.resolve(false);
  }
  if (dialog.open === true) return Promise.resolve(false);

  renderRelease(doc, name, plan);

  return new Promise((resolve) => {
    const cancelButton = doc.getElementById(CHOICE_IDS.cancel);
    const confirmButton = doc.getElementById(CHOICE_IDS.confirm);
    const closeButton = doc.getElementById(CHOICE_IDS.close);
    const priorFocus = doc.activeElement && doc.activeElement !== dialog ? doc.activeElement : null;
    const listeners = [];
    let settled = false;

    const listen = (target, type, handler, options) => {
      if (!target || typeof target.addEventListener !== 'function') return;
      target.addEventListener(type, handler, options);
      listeners.push([target, type, handler, options]);
    };
    const cleanup = () => {
      for (const [target, type, handler, options] of listeners) {
        try {
          target.removeEventListener(type, handler, options);
        } catch {
          /* the element may already be gone */
        }
      }
      listeners.length = 0;
    };
    const restoreFocus = () => {
      if (!priorFocus || priorFocus === doc.activeElement || priorFocus.isConnected === false) return;
      if (typeof priorFocus.focus !== 'function') return;
      try {
        priorFocus.focus({ preventScroll: true });
      } catch {
        try {
          priorFocus.focus();
        } catch {
          /* focus restoration is best-effort */
        }
      }
    };
    const closeDialog = () => {
      const isOpen = dialog.open === true
        || (typeof dialog.hasAttribute === 'function' && dialog.hasAttribute('open'));
      if (!isOpen) return;
      if (typeof dialog.close === 'function') {
        try {
          dialog.close();
          return;
        } catch {
          /* fall back to removing the open state manually */
        }
      }
      dialog.open = false;
      if (typeof dialog.removeAttribute === 'function') dialog.removeAttribute('open');
    };
    const settle = (value) => {
      if (settled) return;
      settled = true;
      cleanup();
      closeDialog();
      restoreFocus();
      resolve(value);
    };

    // Native modal cancellation (Esc) must not close or confirm implicitly.
    listen(dialog, 'cancel', (event) => {
      if (event && typeof event.preventDefault === 'function') event.preventDefault();
      settle(false);
    });
    // Any close that did not come from our explicit choice is a safe "no".
    listen(dialog, 'close', () => settle(false));
    listen(dialog, 'keydown', (event) => {
      const key = event && event.key;
      if (key === 'Escape' || key === 'Esc') {
        if (event.preventDefault) event.preventDefault();
        if (event.stopPropagation) event.stopPropagation();
        settle(false);
        return;
      }
      // Enter/Space on the dialog itself would otherwise feel like "submit".
      if (key === 'Enter' || key === ' ') {
        const target = event.target;
        const tag = target && target.tagName ? String(target.tagName).toUpperCase() : '';
        const onControl = tag === 'BUTTON' || tag === 'A'
          || (target && typeof target.closest === 'function' && !!target.closest('button, [role="button"], a[href]'));
        if (!onControl) {
          if (event.preventDefault) event.preventDefault();
          if (event.stopPropagation) event.stopPropagation();
        }
      }
    });
    // Clicking the dialog element itself is the backdrop; the body is inside
    // an inner wrapper, so real content clicks never hit this branch.
    listen(dialog, 'click', (event) => {
      if (event && event.target === dialog) {
        if (event.preventDefault) event.preventDefault();
        settle(false);
      }
    });
    listen(closeButton, 'click', (event) => {
      if (event && event.preventDefault) event.preventDefault();
      settle(false);
    });
    listen(cancelButton, 'click', (event) => {
      if (event && event.preventDefault) event.preventDefault();
      settle(false);
    });
    listen(confirmButton, 'click', (event) => {
      if (event && event.preventDefault) event.preventDefault();
      settle(true);
    });

    try {
      if (typeof dialog.showModal === 'function') dialog.showModal();
      else if (typeof dialog.show === 'function') dialog.show();
      else {
        dialog.open = true;
        if (typeof dialog.setAttribute === 'function') dialog.setAttribute('open', '');
      }
    } catch {
      cleanup();
      resolve(false);
      return;
    }
    // Safe default: Esc/Enter and the first click all land on cancel.
    const focusTarget = cancelButton || dialog;
    if (focusTarget && typeof focusTarget.focus === 'function') {
      try {
        focusTarget.focus({ preventScroll: true });
      } catch {
        try {
          focusTarget.focus();
        } catch {
          /* focus is best-effort */
        }
      }
    }
  });
}
