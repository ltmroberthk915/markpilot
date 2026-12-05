'use strict';
const {strict: assert} = require('node:assert');

class CoveredWheelScroll {
    constructor(view) {
        this.view = view;
        this.frame = 0;
        this.lastWheelTime = -Infinity;
        this.lastWheelByState = new WeakMap();
        this.burst = null;
        this.wheel = event => {
            const pending = this.ticket;
            this.earlier = this.ticket = null;
            if (view.state.facet(viewportMargin) >= 1000 || !event.isTrusted || event.defaultPrevented ||
                event.ctrlKey || event.metaKey || event.shiftKey || event.altKey || event.buttons || event.deltaX || !event.deltaY) {
                // Modifier wheels belong to zoom or nested scrolling. The original
                // measurement frame still runs, without a previous wheel's bias.
                if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey)
                    this.next = this.goal = null;
                this.lastWheelTime = -Infinity;
                this.lastWheelByState.delete(view.state);
                this.burst = null;
                return;
            }
            const sc = view.scrollDOM;
            this.ticket = {event, state: view.state, win: view.win, at: view.win.performance.now(), dir: Math.sign(event.deltaY),
                x: sc.scrollLeft, before: sc.scrollTop};
            this.earlier = pending;
            const gap = event.timeStamp - this.lastWheelTime;
            const prior = this.lastWheelByState.get(view.state), current = this.ticket;
            // Browsers can dispatch successive physical ticks hundreds of milliseconds
            // apart under load. Actual same-direction travel warrants checking the
            // glyphs before accepting a height-map correction in this document.
            const advanced = prior && !prior.event.defaultPrevented && prior.win === current.win &&
                prior.x === current.x && prior.dir === current.dir && (current.before-prior.before)*current.dir > 0;
            this.burst = gap >= 0 && (gap < 60 || advanced) ? current : null;
            this.lastWheelByState.set(view.state, current);
            this.lastWheelTime = event.timeStamp;
        };
        this.pointer = () => this.cancel();
        this.afterWheel = event => {
            const ticket = this.ticket, s = view.viewState, line = event.target?.closest?.(".cm-line");
            if (!ticket || ticket.event !== event || ticket.dir < 0 || event.deltaMode !== 0 ||
                event.defaultPrevented || !line || line.parentNode !== view.contentDOM || s.scrollTarget ||
                !s.viewportLines.length || s.viewport.to >= view.state.doc.length) return;
            const spare = s.viewportLines[s.viewportLines.length - 1].bottom - s.pixelViewport.bottom;
            if (spare > Math.min(400, Math.abs(event.deltaY) * s.scaleY)) return;
            const viewport = s.viewport, scaleX = s.scaleX, scaleY = s.scaleY;
            // A task runs after bubbling, default cancellation and the DOM mutation checkpoint.
            ticket.win.setTimeout(() => this.prepareTextEdge(ticket, line, viewport, scaleX, scaleY), 0);
        };
        view.scrollDOM.addEventListener("wheel", this.wheel, {capture:true, passive:true});
        view.scrollDOM.addEventListener("pointerdown", this.pointer, {capture:true, passive:true});
        view.dom.addEventListener?.("wheel", this.afterWheel, {passive:true});
    }
    cancel(destroy = false) {
        const v = this.view;
        if (!destroy) {
            this.burst = null;
            this.lastWheelTime = -Infinity;
            this.lastWheelByState.delete(v.state);
        }
        this.earlier = this.ticket = this.next = this.goal = null;
        if (!destroy) this.lastScroll = null;
        if (this.frame) {
            this.frameWindow.cancelAnimationFrame(this.frame);
            this.frame = 0;
            this.frameWindow = null;
            if (!destroy && !v.destroyed) {
                v.requestMeasure(v.observer.editContext?.measureReq);
                if (v.updateState == 0) v.measure();
            }
        }
    }
    destroy() {
        this.cancel(true);
        this.view.scrollDOM.removeEventListener("wheel", this.wheel, true);
        this.view.scrollDOM.removeEventListener("pointerdown", this.pointer, true);
        this.view.dom.removeEventListener?.("wheel", this.afterWheel);
    }
    prepareTextEdge(ticket, line, viewport, scaleX, scaleY) {
        const v = this.view, s = v.viewState, sc = v.scrollDOM, o = v.observer, e = ticket.event;
        if (this.ticket !== ticket || v.destroyed || ticket.state !== v.state || ticket.win !== v.win ||
            e.defaultPrevented || e.eventPhase !== 0 || v.win.performance.now() - ticket.at > 84 ||
            !v.dom.isConnected || v.updateState !== 0 || !s.inView || s.printing || s.scrollParent !== sc ||
            s.scrollTarget || s.lineGaps.length || s.mustMeasureContent || s.mustEnforceCursorAssoc ||
            v.compositionStarted || v.inputState.mouseSelection || v.inputState.draggedContent ||
            v.state.selection.ranges.length !== 1 || !v.state.selection.main.empty ||
            o.delayedAndroidKey || o.delayedFlush >= 0 || o.selectionChanged || o.resizeTimeout >= 0 ||
            v.measureScheduled >= 0 || v.measureRequests.length || sc.scrollTop !== ticket.before ||
            sc.scrollLeft !== ticket.x || sc.clientWidth !== s.editorWidth || sc.clientHeight !== s.editorHeight ||
            s.viewport !== viewport || s.scaleX !== scaleX || s.scaleY !== scaleY || line.parentNode !== v.contentDOM) return;
        const tail = s.viewportLines[s.viewportLines.length - 1];
        if (!tail || tail.bottom - s.pixelViewport.bottom > Math.min(400, Math.abs(e.deltaY) * scaleY)) return;
        const selection = getSelection(v.root);
        if (selection && !o.selectionRange.eq(selection)) return;
        if (o.pendingRecords().length) { o.flushSoon(); return; }
        const edge = this.textBeforeWidget(s);
        if (!edge) return;
        const active = v.root.activeElement, hit = v.root.elementFromPoint?.(e.clientX, e.clientY);
        if (!hit || !line.contains(hit) || active && sc.contains(active) && active !== sc && active !== v.contentDOM) return;
        // Only the editor's ordinary text line owns this input. Nested controls and
        // scrolling elements keep their native wheel behavior and rendering schedule.
        for (let el = hit; el && el !== v.contentDOM; el = el.parentElement) {
            if (el.hasAttribute("contenteditable") || el.shadowRoot ||
                /^(auto|scroll|overlay)$/.test(v.win.getComputedStyle(el).overflowY)) return;
        }
        const scale = getScale(v.contentDOM, v.contentDOM.getBoundingClientRect());
        if (Math.abs(scale.scaleX - scaleX) > .005 || Math.abs(scale.scaleY - scaleY) > .005) return;
        edge.widget.prepareScrollFonts(v);
        if (edge.to === s.viewport.to) return;
        this.textEdge = {viewport: s.viewport, next: new Viewport(s.viewport.from, edge.to)};
        try { v.measure(false); } finally { this.textEdge = null; }
    }
    textBeforeWidget(s) {
        const doc = s.state.doc;
        let end = s.viewport.to;
        // Include at most three ordinary lines; never mount the widget as preparation.
        for (let count = 0; count <= 3 && end < doc.length; count++) {
            const at = end + 1, block = s.heightMap.lineAt(at, QueryType.ByPos, s.heightOracle, 0, 0);
            if (block.from !== at) return null;
            if (block.widget?.prepareScrollFonts) return {to: end, widget: block.widget};
            if (count === 3 || block.type !== BlockType.Text || block.widgetLineBreaks || block.to - at > 128 ||
                /[!$<>\[\]`|*_~\\]/.test(doc.sliceString(at, block.to))) return null;
            end = block.to;
        }
        return null;
    }
    take(e) {
        const latest = this.ticket, earlier = this.earlier, v = this.view, sc = v.scrollDOM;
        this.earlier = this.ticket = null;
        if (e.target !== sc || !e.isTrusted || e.type !== "scroll") return null;
        if (!latest && !earlier) { this.lastScroll = null; return null; }
        const top = sc.scrollTop, x = sc.scrollLeft, now = v.win.performance.now();
        const last = this.lastScroll, s = v.viewState;
        const origin = last && last.state === v.state && last.win === v.win && last.x === x ? last.top :
            s.scrollParent === sc && s.scaleY > 0 ? s.scrollOffset / s.scaleY : null;
        this.lastScroll = {top, x, state: v.state, win: v.win};
        const live = t => t && !t.event.defaultPrevented && t.state === v.state && t.win === v.win &&
            now - t.at <= 180 && t.x === x;
        if (live(latest) && (top - latest.before) * latest.dir > 0) {
            latest.top = top;
            return latest;
        }
        // A subsequent native wheel can arrive before the scroll event for its
        // predecessor. Consume the older ticket only when both measured ends
        // and its direction agree. Preserve the later ticket at its real origin.
        if (!live(latest) || latest.before !== top || !live(earlier) || earlier.before !== origin ||
            (top - earlier.before) * earlier.dir <= 0) return null;
        this.ticket = latest;
        earlier.top = top;
        return earlier;
    }
    defer(t) {
        const v = this.view, s = v.viewState, o = v.observer, sc = v.scrollDOM, active = v.root.activeElement;
        // Called after all scroll handlers. Any reentrant transaction, movement,
        // selection, composition, resize, or queued measurement has priority.
        if (t.state !== v.state || sc.scrollTop !== t.top || sc.scrollLeft !== t.x ||
            v.destroyed || !v.dom.isConnected || s.scrollParent !== sc || !s.inView || s.printing ||
            !v.state.selection.main.empty || v.state.selection.ranges.length !== 1 ||
            v.compositionStarted || v.inputState.mouseSelection || v.inputState.draggedContent ||
            active && sc.contains(active) && active !== v.contentDOM && active !== sc ||
            s.scrollTarget || s.mustMeasureContent || s.mustEnforceCursorAssoc || s.lineGaps.length ||
            o.delayedAndroidKey || o.resizeTimeout >= 0 || v.measureScheduled === 0 || v.measureRequests.length ||
            sc.clientWidth !== s.editorWidth || sc.clientHeight !== s.editorHeight || !o.gapIntersection) return false;
        const blocks = s.viewportLines, {from, to} = s.viewport, delta = t.top * s.scaleY - s.scrollOffset;
        const top = s.pixelViewport.top + delta, bottom = s.pixelViewport.bottom + delta;
        if (!blocks.length || !(bottom > top) || !Number.isFinite(top + bottom + blocks[0].top + blocks[blocks.length - 1].bottom) ||
            (from || to !== v.state.doc.length) && !o.gaps.length ||
            from && top < blocks[0].top + 1 || to !== v.state.doc.length && bottom > blocks[blocks.length - 1].bottom - 1) return false;
        // Height-map and DOM coordinates differ on very tall documents. The
        // pixelViewport and viewportLines here are both in scaled DOM pixels.
        const box = sc.getBoundingClientRect();
        for (const gap of o.gaps) {
            if (!gap.isConnected) return false;
            const rect = gap.getBoundingClientRect();
            if (rect.height > 0 && rect.bottom > box.top + .25 && rect.top < box.bottom - .25) return false;
        }
        this.goal = {state: v.state, top: t.top, bias: t.dir * Math.min(250, Math.abs(delta) + 12)};
        // The real viewport is already drawn and CM has an outstanding animation
        // frame. Let that frame run its original callbacks. A synchronous measure
        // here would force layout inside the native scroll dispatch.
        if (v.measureScheduled > 0) {
            if (this.frame) this.frameWindow.cancelAnimationFrame(this.frame);
            this.frame = 0;
            this.frameWindow = null;
            this.next = this.goal;
            this.goal = null;
            if (o.editContext) v.requestMeasure(o.editContext.measureReq);
            return true;
        }
        if (!this.frame) {
            this.frameWindow = v.win;
            this.frame = this.frameWindow.requestAnimationFrame(() => {
                this.next = this.frameWindow === v.win ? this.goal : null;
                this.goal = this.frameWindow = null;
                this.frame = 0;
                // The next rAF can extend overscan after mounted content is presented.
                if (!v.destroyed) v.requestMeasure(o.editContext?.measureReq);
            });
        }
        return true;
    }
    takeBias(bias) {
        const goal = this.next, v = this.view;
        this.next = null;
        return goal && goal.state === v.state && goal.top === v.scrollDOM.scrollTop && !v.viewState.scrollTarget &&
            (!bias || Math.sign(bias) === Math.sign(goal.bias)) && Math.abs(bias) < Math.abs(goal.bias) ? goal.bias : 0;
    }
    prepareAnchor() {
        const v = this.view, sc = v.scrollDOM, s = v.viewState, burst = this.burst;
        if (!burst || burst.event.defaultPrevented || burst.state !== v.state || burst.win !== v.win ||
            v.win.performance.now() - burst.at > 180 || !s.inView || s.scrollParent !== sc || s.printing ||
            s.scrollTarget || s.lineGaps.length || s.mustMeasureContent === "refresh" || v.observer.resizeTimeout >= 0 ||
            sc.clientWidth !== s.editorWidth || sc.clientHeight !== s.editorHeight ||
            v.compositionStarted || v.inputState.mouseSelection ||
            v.inputState.draggedContent || !v.state.selection.main.empty || v.state.selection.ranges.length !== 1) return null;
        const doc = v.dom.ownerDocument;
        if (v.root !== doc || !doc.caretRangeFromPoint) return null;
        return {burst, doc, scale: s.scaleY, top: sc.scrollTop, left: sc.scrollLeft,
            width: sc.clientWidth, height: sc.clientHeight};
    }
    visibleAnchor(anchor = this.prepareAnchor()) {
        if (!anchor) return null;
        const v = this.view, sc = v.scrollDOM, doc = anchor.doc;
        const box = sc.getBoundingClientRect(), points = [];
        for (const fraction of [.15, .43, .72, .88]) {
            for (const column of [.36, .64]) {
                const caret = doc.caretRangeFromPoint(box.left + box.width * column, box.top + box.height * fraction);
                const node = caret?.startContainer;
                if (node?.nodeType !== 3 || !node.length || !v.contentDOM.contains(node)) continue;
                const at = Math.min(caret.startOffset, node.length - 1), range = doc.createRange();
                range.setStart(node, at);
                range.setEnd(node, at + 1);
                const rect = range.getBoundingClientRect();
                if (rect.width < .4 || rect.height < 1 || rect.bottom <= box.top || rect.top >= box.bottom ||
                    rect.left < box.left || rect.right > box.right) continue;
                const hit = doc.elementFromPoint(rect.left + rect.width / 2,
                    Math.min(box.bottom - .5, Math.max(box.top + .5, rect.top + rect.height / 2)));
                if (!hit || !(hit.contains(node) || node.parentElement?.contains(hit))) continue;
                points.push({range, node, at, rect});
                break;
            }
        }
        return points.length > 1 ? {...anchor, points} : null;
    }
    anchorStayed(anchor) {
        const v = this.view, sc = v.scrollDOM;
        if (!anchor || v.destroyed || !v.dom.isConnected || anchor.burst !== this.burst || anchor.burst.state !== v.state ||
            v.win !== anchor.burst.win || v.root !== v.dom.ownerDocument || v.compositionStarted || v.viewState.scrollTarget ||
            sc.scrollTop !== anchor.top || sc.scrollLeft !== anchor.left || sc.clientWidth !== anchor.width ||
            sc.clientHeight !== anchor.height || v.viewState.scaleY !== anchor.scale) return false;
        let min = Infinity, max = -Infinity;
        for (const {node, range, at, rect} of anchor.points) {
            if (!v.contentDOM.contains(node) || range.startContainer !== node || range.endContainer !== node ||
                range.startOffset !== at || range.endOffset !== at + 1) continue;
            const now = range.getBoundingClientRect();
            if (Math.abs(now.left - rect.left) > .6 || Math.abs(now.width - rect.width) > .6 ||
                Math.abs(now.height - rect.height) > .6 || Math.abs(now.top - rect.top) > .6) return false;
            min = Math.min(min, rect.top);
            max = Math.max(max, rect.top);
        }
        // Two distinct visible lines must still occupy their original screen
        // positions. A height-map estimate alone must not move those glyphs.
        return max - min >= 16;
    }
    static retain(s, next, lead) {
        if (!lead) return next;
        // A short reverse scroll should not recreate rows above the viewport and
        // invoke height compensation. Retain only already-mounted trailing tiles.
        // During measure(), viewportLines can still describe the previous
        // height map. Read the freshly measured map just as getViewport does.
        const at = y => s.heightMap.lineAt(s.scaler.fromDOM(y), QueryType.ByHeight, s.heightOracle, 0, 0);
        if (lead > 0) next.from = Math.min(next.from, Math.max(s.viewport.from, at(s.pixelViewport.top - lead).from));
        if (lead < 0) next.to = Math.max(next.to, Math.min(s.viewport.to, at(s.pixelViewport.bottom - lead).to));
        return next;
    }
}

function patchCoveredWheel(source) {
    const change = (oldText, newText) => {
        assert.equal(source.split(oldText).length, 2, 'upstream covered-wheel anchor: ' + oldText);
        source = source.replace(oldText, () => newText);
    };
    change('class DOMObserver {', CoveredWheelScroll.toString() + '\nclass DOMObserver {');
    change('        this.onScroll = this.onScroll.bind(this);',
        '        this.coveredWheel = new CoveredWheelScroll(view);\n        this.onScroll = this.onScroll.bind(this);');
    change('        this.removeWindowListeners(this.win);\n        clearTimeout(this.parentCheck);',
        '        this.coveredWheel.destroy();\n        this.removeWindowListeners(this.win);\n        clearTimeout(this.parentCheck);');
    change('    handleEvent(event) {\n        if (!eventBelongsToEditor',
        '    handleEvent(event) {\n        if (event.isTrusted && /^(keydown|beforeinput|compositionstart|touchstart|dragstart)$/.test(event.type))\n            this.view.observer.coveredWheel.cancel();\n        if (!eventBelongsToEditor');
    change('        let updated = null, wrappedEnd = null;',
        `        const wheel = this.observer.coveredWheel;
        let pendingAnchor = wheel?.prepareAnchor(), wheelAnchor = null;
        // Keep entry-time eligibility. A read-only pass that exits without an
        // update cannot use a glyph anchor. Capture once before the first
        // operation that can change DOM, selection, or widget geometry.
        const captureAnchor = pendingAnchor && (() => {
            if (pendingAnchor) {
                wheelAnchor = wheel.visibleAnchor(pendingAnchor);
                pendingAnchor = null;
            }
        });
        let updated = null, wrappedEnd = null;`);
    change('    measure() {\n        let { view } = this, dom = view.contentDOM',
        '    measure(captureAnchor) {\n        let { view } = this, dom = view.contentDOM');
    change('        if (measureContent) {\n            let lineHeights',
        '        if (measureContent) {\n            captureAnchor?.();\n            let lineHeights');
    const checkLineGaps = '        if (this.lineGaps.length || this.viewport.to - this.viewport.from > (2000 /* LG.Margin */ << 1))';
    const measureLineGaps = '            this.updateLineGaps(this.ensureLineGaps(refresh ? [] : this.lineGaps, view));';
    change(checkLineGaps + '\n' + measureLineGaps,
        checkLineGaps + ' {\n            captureAnchor?.();\n' + measureLineGaps + '\n        }');
    change('        if (this.mustEnforceCursorAssoc) {\n            this.mustEnforceCursorAssoc = false;',
        '        if (this.mustEnforceCursorAssoc) {\n            captureAnchor?.();\n            this.mustEnforceCursorAssoc = false;');
    change('                let changed = this.viewState.measure();',
        '                let changed = this.viewState.measure(i === 0 ? captureAnchor : null);');
    change('                let measuring = [];',
        '                if (i === 0) captureAnchor?.();\n                let measuring = [];');
    change('                            if ((diff > 1 || diff < -1) &&',
        '                            if ((diff > 1 || diff < -1) &&\n                                !(wheelAnchor && scrollAnchorPos >= 0 && scroll === this.scrollDOM && this.observer.coveredWheel.anchorStayed(wheelAnchor)) &&');
    change('    flush(readSelection = true) {','    flush(readSelection = true, scheduleEmpty = true) {');
    change('        if (!domChange) {\n            this.view.requestMeasure();',
        '        if (!domChange) {\n            if (scheduleEmpty) this.view.requestMeasure();');
    change('    onScroll(e) {\n        if (this.intersecting)\n            this.flush(false);',
        `    onScroll(e) {
        const view = this.view, wheel = this.coveredWheel, ticket = wheel.take(e);
        if (this.intersecting) this.flush(false, !ticket);
        if (ticket && this.intersecting) {
            view.inputState.runHandlers("scroll", e);
            if (view.destroyed) return;
            if (this.intersecting && wheel.defer(ticket)) return;
            const pending = wheel.ticket;
            wheel.cancel(true);
            if (pending && pending.state === view.state) wheel.ticket = pending;
            if (this.editContext) view.requestMeasure(this.editContext.measureReq);
            if (this.intersecting) view.measure();
            return;
        }
        wheel.cancel(true);`);
    change('        let viewportChange = !this.viewportIsAppropriate(this.viewport, bias) ||',
        '        const wheel = view.observer?.coveredWheel, wheelLead = wheel?.takeBias(bias) || 0;\n        if (wheelLead) bias = wheelLead;\n        const edge = wheel?.textEdge, nativeFit = this.viewportIsAppropriate(this.viewport, bias);\n        const prefix = edge && edge.viewport === this.viewport && nativeFit && !this.scrollTarget && !result ? edge.next : null;\n        let viewportChange = !!prefix || !nativeFit ||');
    change('            this.viewport = this.getViewport(bias, this.scrollTarget);',
        '            this.viewport = prefix || CoveredWheelScroll.retain(this, this.getViewport(bias, this.scrollTarget), wheelLead);');
    change("            if (height < 0)\n                height = this.oracle.lineHeight;", "            if (height < 0)\n                height = deco.widget?.estimateUnseenRow?.(this.oracle.lineHeight) ?? this.oracle.lineHeight;");
    return source;
}
module.exports = {patchCoveredWheel};
