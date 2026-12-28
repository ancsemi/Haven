// Dragging in the role menu (app-role-menu.js): the order of the list is the
// rank of the roles.
export default {

// ── Drag to reorder: mouse or pen anywhere on the row, touch on the handle,
// arrow keys on the handle ──
_rmDrag(side) {
  side.addEventListener('pointerdown', (e) => {
    const row = e.target.closest('.rm-row[data-drag]');
    if (!row || this._rm.saving || e.button || (e.pointerType === 'touch' && !e.target.closest('.rm-grip'))) return;
    const x0 = e.clientX, y0 = e.clientY, home = row.getBoundingClientRect();
    const calm = matchMedia('(prefers-reduced-motion: reduce)').matches;
    let ghost = null, line = null, next, at = e, timer = 0;
    // The list stays still: a copy of the row floats under the pointer and a
    // line shows where it will land.
    const lift = () => {
      ghost = row.cloneNode(true);
      ghost.classList.add('rm-ghost');
      Object.assign(ghost.style, { left: `${home.left}px`, top: `${home.top}px`, width: `${home.width}px`, height: `${home.height}px` });
      document.getElementById('role-menu-overlay').appendChild(ghost);
      row.classList.add('is-lifted');
      line = document.createElement('div');
      line.className = 'rm-line';
      side.appendChild(line);
      document.body.classList.add('rm-dragging');
      timer = setInterval(() => {
        const b = side.getBoundingClientRect(), edge = 36;
        const step = at.clientY < b.top + edge ? -8 : at.clientY > b.bottom - edge ? 8 : 0;
        if (step && at.clientX > b.left && at.clientX < b.right) { side.scrollTop += step; place(); }
      }, 16);
    };
    const place = () => {
      const rows = [...side.querySelectorAll('.rm-row[data-drag]')], last = rows[rows.length - 1];
      const middle = home.top + (at.clientY - y0) + home.height / 2 - side.getBoundingClientRect().top + side.scrollTop;
      next = rows.find(r => middle < r.offsetTop + r.offsetHeight / 2) || null;
      const same = next === row || next === (rows[rows.indexOf(row) + 1] || null);
      line.hidden = same;
      line.style.top = `${next ? next.offsetTop - 2 : last.offsetTop + last.offsetHeight}px`;
      if (same) next = undefined;
    };
    const move = (ev) => {
      at = ev;
      if (!ghost && Math.hypot(ev.clientX - x0, ev.clientY - y0) < 5) return;
      if (!ghost) lift();
      ev.preventDefault();
      ghost.style.transform = `translate(${ev.clientX - x0}px, ${ev.clientY - y0}px) rotate(${calm ? 0 : 1.5}deg)`;
      place();
    };
    const key = (ev) => { if (ev.key === 'Escape' && ghost) { ev.preventDefault(); ev.stopImmediatePropagation(); end(ev); } };
    const end = (ev) => {
      document.removeEventListener('pointermove', move);
      document.removeEventListener('pointerup', end);
      document.removeEventListener('pointercancel', end);
      window.removeEventListener('keydown', key, true);
      if (!ghost) return;
      clearInterval(timer);
      // The click that ends a drag must not open the row, the next one must.
      const swallow = (c) => { c.stopPropagation(); c.preventDefault(); };
      side.addEventListener('click', swallow, true);
      const letGo = () => side.removeEventListener('click', swallow, true);
      setTimeout(letGo, 0);
      document.addEventListener('pointerdown', letGo, { capture: true, once: true });
      document.body.classList.remove('rm-dragging');
      line.remove();
      const rows = () => [...side.querySelectorAll('.rm-row[data-role]')];
      const was = new Map(rows().map(r => [r.dataset.role, r.getBoundingClientRect().top]));
      if (ev.type === 'pointerup' && next !== undefined) {
        if (next) next.before(row); else rows().filter(r => 'drag' in r.dataset).pop().after(row);
        this._rmReorder(rows().map(r => r.dataset.role));
      }
      this._rmRender();
      const slot = rows().find(r => r.dataset.role === row.dataset.role), to = slot.getBoundingClientRect();
      if (!calm) {
        for (const r of rows()) {
          const by = was.get(r.dataset.role) - r.getBoundingClientRect().top;
          if (r !== slot && by) r.animate([{ transform: `translateY(${by}px)` }, { transform: 'none' }], { duration: 170, easing: 'cubic-bezier(0.2, 0, 0, 1)' });
        }
      }
      // Glide into the slot, which stays empty until the copy lands.
      slot.classList.add('is-landing-spot');
      ghost.classList.add('is-landing');
      ghost.style.transform = `translate(${to.left - home.left}px, ${to.top - home.top}px)`;
      setTimeout(() => { ghost.remove(); slot.classList.remove('is-landing-spot'); }, calm ? 0 : 170);
    };
    document.addEventListener('pointermove', move, { passive: false });
    document.addEventListener('pointerup', end);
    document.addEventListener('pointercancel', end);
    window.addEventListener('keydown', key, true);
  });
  side.addEventListener('keydown', (e) => {
    const row = e.target.closest('.rm-grip')?.closest('.rm-row[data-drag]');
    if (!row || !['ArrowUp', 'ArrowDown'].includes(e.key)) return;
    e.preventDefault();
    const ids = this._rm.state.roles.map(r => String(r.id));
    const i = ids.indexOf(row.dataset.role), j = i + (e.key === 'ArrowUp' ? -1 : 1);
    const other = this._rm.state.roles[j];
    if (this._rm.saving || !other || other.group || !this._rmCanEditRole(other)) return;
    [ids[i], ids[j]] = [ids[j], ids[i]];
    this._rmReorder(ids);
    this._rmRender();
    side.querySelector(`[data-role="${row.dataset.role}"] .rm-grip`)?.focus();
  });
},
_rmReorder(ids) { this._rm.state.roles.sort((a, b) => ids.indexOf(String(a.id)) - ids.indexOf(String(b.id))); },

};
