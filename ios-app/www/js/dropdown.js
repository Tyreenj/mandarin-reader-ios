// Dropdowns that match the app. Each <select> stays in the page (it shows the value and fires
// "change" as before); a transparent button over it opens our own menu instead of the system list.
(function () {
  let open = null;

  function close(refocus) {
    if (!open) return;
    const { menu, button, wrap } = open;
    open = null;
    menu.remove();
    wrap.classList.remove('open');
    button.setAttribute('aria-expanded', 'false');
    if (refocus) button.focus({ preventScroll: true });
  }

  function show(select, button) {
    if (open && open.button === button) { close(true); return; }
    close();
    if (select.disabled || !select.options.length) return;
    const menu = document.createElement('div');
    menu.className = 'menu';
    menu.setAttribute('role', 'listbox');
    [...select.options].forEach((option, index) => {
      const item = document.createElement('button');
      item.type = 'button';
      item.className = 'menu-item';
      item.setAttribute('role', 'option');
      item.setAttribute('aria-selected', String(index === select.selectedIndex));
      item.disabled = option.disabled;
      item.textContent = option.textContent;
      item.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        const changed = select.selectedIndex !== index;
        select.selectedIndex = index;
        close(true);
        if (changed) {
          select.dispatchEvent(new Event('input', { bubbles: true }));
          select.dispatchEvent(new Event('change', { bubbles: true }));
        }
      });
      menu.appendChild(item);
    });
    // Inside a modal dialog the menu must belong to the dialog to appear above it.
    (select.closest('dialog') || document.body).appendChild(menu);
    const wrap = button.parentElement;
    wrap.classList.add('open');
    button.setAttribute('aria-expanded', 'true');
    open = { menu, button, wrap };

    const r = button.getBoundingClientRect();
    const height = window.innerHeight, width = window.innerWidth;
    menu.style.minWidth = Math.min(Math.max(r.width, 180), width - 16) + 'px';
    menu.style.maxWidth = Math.min(Math.max(r.width, 360), width - 16) + 'px';
    const below = height - r.bottom - 14, above = r.top - 14;
    const wanted = Math.min(menu.scrollHeight + 2, 380);
    const up = below < wanted && above > below;
    menu.style.maxHeight = Math.max(120, Math.min(wanted, up ? above : below)) + 'px';
    menu.style.left = Math.max(8, Math.min(r.left, width - menu.offsetWidth - 8)) + 'px';
    menu.style.top = (up ? Math.max(8, r.top - menu.offsetHeight - 6) : r.bottom + 6) + 'px';
    const chosen = menu.querySelector('[aria-selected="true"]') || menu.firstElementChild;
    chosen.scrollIntoView({ block: 'nearest' });
    chosen.focus({ preventScroll: true });
  }

  function enhance(select) {
    if (select.multiple || select.parentElement.classList.contains('dd')) return;
    const wrap = document.createElement('span');
    wrap.className = 'dd';
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'dd-button';
    button.setAttribute('aria-haspopup', 'listbox');
    button.setAttribute('aria-expanded', 'false');
    const label = select.getAttribute('aria-label') ||
      (select.closest('label') && select.closest('label').firstChild.textContent.trim()) || 'Choose';
    const describe = () => button.setAttribute('aria-label', `${label}: ${select.selectedOptions[0] ? select.selectedOptions[0].textContent : ''}`);
    describe();
    button.addEventListener('focus', describe);
    button.addEventListener('click', (e) => { e.preventDefault(); e.stopPropagation(); show(select, button); });
    button.addEventListener('keydown', (e) => {
      if (['ArrowDown', 'ArrowUp'].includes(e.key)) { e.preventDefault(); e.stopPropagation(); show(select, button); }
    });
    select.before(wrap);
    select.tabIndex = -1;
    wrap.append(button, select);        // button first: a surrounding <label> then points at it
  }

  const scan = (root) => {
    if (root.tagName === 'SELECT') enhance(root);
    else if (root.querySelectorAll) root.querySelectorAll('select').forEach(enhance);
  };

  document.addEventListener('pointerdown', (e) => {
    if (open && !open.menu.contains(e.target) && e.target !== open.button) close();
  }, true);
  document.addEventListener('keydown', (e) => {
    if (!open) return;
    e.stopPropagation();                // page shortcuts stay quiet while a menu is open
    const items = [...open.menu.querySelectorAll('.menu-item:not(:disabled)')];
    const at = items.indexOf(document.activeElement);
    const go = (i) => { e.preventDefault(); items[(i + items.length) % items.length].focus(); };
    if (e.key === 'Escape') { e.preventDefault(); close(true); }
    else if (e.key === 'ArrowDown') go(at + 1);
    else if (e.key === 'ArrowUp') go(at - 1);
    else if (e.key === 'Home') go(0);
    else if (e.key === 'End') go(items.length - 1);
    else if (e.key === 'Tab') close(true);
  }, true);
  window.addEventListener('resize', () => close());
  document.addEventListener('scroll', (e) => { if (open && !open.menu.contains(e.target)) close(); }, true);

  const start = () => {
    scan(document.body);
    new MutationObserver((changes) => {
      changes.forEach((c) => c.addedNodes.forEach((n) => { if (n.nodeType === 1) scan(n); }));
      if (open && !open.button.isConnected) close();
    }).observe(document.body, { childList: true, subtree: true });
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start); else start();
})();
