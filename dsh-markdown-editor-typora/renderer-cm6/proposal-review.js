/* Pending AI changes live outside contentDOM. Only an explicit decision is
 * sent to the host; the preview, including its TeX, never enters the document. */
(function () {
  'use strict';
  let current = null;
  let retryButton = null;

  function el(tag, cls, text) {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function button(text, action, label) {
    const btn = el('button', '', text);
    btn.type = 'button';
    if (label) btn.setAttribute('aria-label', label);
    btn.addEventListener('click', action);
    return btn;
  }

  // Render complete formulas with the editor's existing trust:false KaTeX
  // renderer. Literal/code portions use text nodes exclusively.
  function preview(target, value) {
    const render = window.mpEngine.__renderMathHTML;
    const pattern = /(^[ \t]*(?:>\s*)?(?:`{3,}|~{3,})[^\n]*\n[\s\S]*?^[ \t]*(?:>\s*)?(?:`{3,}|~{3,})[^\n]*$)|(`+)([^\n]*?)\2|(?<!\\)\$\$([\s\S]+?)(?<!\\)\$\$|\\\[([\s\S]+?)\\\]|\\\(([^\n]+?)\\\)|(?<![\\$])\$(?!\s|\$)((?:\\.|[^$\\\n])+?)(?<![\s\\])\$(?!\$)|(\\begin\{(equation\*?|align\*?|aligned|alignat\*?|gather\*?|multline\*?|cases|matrix|[pbBvV]matrix)\}[\s\S]*?\\end\{\9\})/gm;
    let end = 0;
    for (const match of value.matchAll(pattern)) {
      target.append(value.slice(end, match.index));
      const display = match[4] !== undefined || match[5] !== undefined || match[8] !== undefined;
      const tex = match[4] ?? match[5] ?? match[6] ?? match[7] ?? match[8];
      const html = tex && typeof render === 'function' ? render(tex.replace(/\n\s*> ?/g, '\n'), display) : '';
      if (html) {
        const formula = el(display ? 'div' : 'span', 'mp-proposal-math');
        formula.innerHTML = html;
        target.append(formula);
      } else target.append(match[0]);
      end = match.index + match[0].length;
    }
    target.append(value.slice(end));
  }

  function mount(view, token, send) {
    let items = [], index = 0, responding = false, raf = 0, disposed = false, error = '';
    const card = el('section', 'mp-proposal-card');
    card.setAttribute('aria-label', '待审修改');
    const badge = button('', jump);
    badge.className = 'mp-proposal-locate';
    const spacer = el('style');
    view.dom.setAttribute('data-mp-review-view', '');
    document.body.append(card, badge);
    document.head.append(spacer);
    const observer = new MutationObserver(schedule);
    observer.observe(view.contentDOM, {childList:true, subtree:true, characterData:true});
    const resize = new ResizeObserver(schedule);
    resize.observe(card);
    resize.observe(view.dom);
    window.addEventListener('scroll', schedule, true);
    window.addEventListener('resize', schedule);

    function position() {
      return Math.min(view.state.doc.length, Math.max(0, items[index].to));
    }
    function jump() {
      const pos = position();
      view.dispatch({effects:view.constructor.scrollIntoView(pos, {y:'center'})});
      schedule();
    }
    function step(direction) {
      index = (index + direction + items.length) % items.length;
      draw();
      jump();
    }
    function decide(decision) {
      if (responding || (decision === 'accept' && items[index].conflict)) return;
      responding = true;
      const item = items[index];
      card.querySelectorAll('button').forEach(b => { b.disabled = true; });
      send('proposal-decision', {protocol:2, docToken:token, id:item.id, decision});
    }
    function draw() {
      const item = items[index];
      card.replaceChildren();
      const bar = el('header');
      bar.append(el('strong', '', item.original ? '修改建议' : '建议插入'));
      if (items.length > 1) {
        bar.append(button('‹', () => step(-1), '上一项'), el('span', 'mp-proposal-count', (index+1)+' / '+items.length), button('›', () => step(1), '下一项'));
      }
      const revisions = el('div', 'mp-proposal-versions');
      for (const [label, text] of [['原文',item.original], ['建议',item.suggested]]) {
        if (!text) continue;
        const part = el('div', label==='原文' ? 'mp-proposal-original' : 'mp-proposal-new');
        part.append(el('small', '', label));
        const body = el('div', 'mp-proposal-text');
        preview(body, text);
        part.append(body);
        revisions.append(part);
      }
      const actions = el('footer');
      const accept = button('采纳', () => decide('accept'));
      accept.disabled = !!item.conflict;
      accept.className = 'mp-proposal-accept';
      actions.append(button('拒绝', () => decide('reject')), accept);
      card.append(bar, revisions);
      if (error || item.conflict) {
        const notice = el('div', 'mp-proposal-notice', error || '原段已变，请重新提出修改。');
        notice.setAttribute('role','status');
        card.append(notice);
      }
      card.append(actions);
      schedule();
    }
    function schedule() {
      if (!raf && !disposed) raf = requestAnimationFrame(place);
    }
    function reserve(css) {
      if (spacer.textContent === css) return;
      spacer.textContent = css;
      view.requestMeasure();
      schedule();
    }
    function place() {
      raf = 0;
      if (disposed || !items.length || !view.dom.isConnected) return;
      const item = items[index];
      const pos = Math.max(0, Math.min(item.to, view.state.doc.length));
      const viewport = view.scrollDOM.getBoundingClientRect();
      const content = view.contentDOM.getBoundingClientRect();
      const top = Math.max(0,viewport.top), bottom = Math.min(innerHeight,viewport.bottom);
      const left = Math.max(8, content.left, viewport.left+6);
      const width = Math.min(680, Math.min(innerWidth-8, viewport.right-8)-left);
      let anchor;
      if (pos >= view.viewport.from && pos <= view.viewport.to) {
        const dom = view.domAtPos(pos);
        let node = dom.node;
        if (node === view.contentDOM) node = node.childNodes[Math.max(0,dom.offset-1)];
        if (node?.nodeType === 3) node = node.parentElement;
        anchor = node?.closest('.cm-content > *');
      }
      // Keep off-screen suggestions reachable without turning restore into a
      // scroll command. A user explicitly asks to visit them with the badge.
      const rect = anchor?.getBoundingClientRect();
      if (!rect || rect.bottom < top || rect.top > bottom || width < 60) {
        card.hidden = true;
        badge.hidden = false;
        badge.textContent = '查看待审修改 · 第 '+view.state.doc.lineAt(position()).number+' 行';
        reserve('');
        return;
      }
      badge.hidden = true;
      card.hidden = false;
      card.style.left = left+'px';
      card.style.width = width+'px';
      const physicalHeight = card.getBoundingClientRect().height + 10;
      const scale = view.scaleY || 1;
      // Reserve visual space using a pseudo-element outside editable text.
      // No child node, character, selection or undo entry is added to CM6.
      const n = Array.prototype.indexOf.call(view.contentDOM.children,anchor)+1;
      const css = '[data-mp-review-view] .cm-content > :nth-child('+n+')::after{content:"";display:block;height:'+Math.ceil(physicalHeight/scale)+'px;pointer-events:none}';
      reserve(css);
      const updated = anchor.getBoundingClientRect();
      const cardTop = Math.max(top + 2, Math.min(updated.bottom - physicalHeight + 4, bottom - physicalHeight));
      card.style.top = Math.round(cardTop)+'px';
    }
    function update(next, note) {
      const id = items[index]?.id;
      const oldIndex = index;
      items = next;
      index = items.findIndex(x => x.id === id);
      if (index < 0) index = Math.min(oldIndex,items.length-1);
      responding = false;
      error = typeof note === 'string' ? note : '';
      draw();
    }
    function close() {
      disposed = true;
      cancelAnimationFrame(raf);
      observer.disconnect(); resize.disconnect();
      window.removeEventListener('scroll', schedule, true);
      window.removeEventListener('resize', schedule);
      view.dom.removeAttribute('data-mp-review-view');
      spacer.remove(); card.remove(); badge.remove(); view.requestMeasure();
    }
    return {view,token,update,close};
  }

  window.mpProposalReview = function (payload, send) {
    const view = window.mpEngine?._view?.();
    retryButton?.remove();
    retryButton = null;
    const items = Array.isArray(payload.items) ? payload.items.filter(item => item && typeof item.id === 'string' &&
      Number.isSafeInteger(item.from) && Number.isSafeInteger(item.to) && typeof item.original === 'string' && typeof item.suggested === 'string') : [];
    if (current && (current.view !== view || current.token !== payload.docToken || !items.length)) {
      current.close();
      current = null;
    }
    if (payload.refreshFailed === true && view) {
      retryButton = button('重新加载待审修改', () => {
        retryButton.disabled = true;
        send('proposal-refresh', {protocol:2, docToken:payload.docToken});
      });
      retryButton.className = 'mp-proposal-locate';
      document.body.append(retryButton);
      return;
    }
    if (!view || !items.length) return;
    if (!current) current = mount(view, payload.docToken, send);
    current.update(items, payload.error);
  };
})();
