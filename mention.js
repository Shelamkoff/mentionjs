/*!
 * MentionJS v2.0.0
 * Lightweight @-mention autocomplete for textarea and contenteditable
 * MIT License
 */
(function (global, factory) {
    if (typeof exports === 'object' && typeof module !== 'undefined') {
        module.exports = factory();
    } else if (typeof define === 'function' && define.amd) {
        define(factory);
    } else {
        const root = typeof globalThis !== 'undefined' ? globalThis : global || self;
        root.MentionJS = factory();
    }
})(this, function () {
    'use strict';

    const DEFAULTS = {
        trigger: '@',
        searchFunction: null,
        provideSearchContext: false,
        emitInputOnProgrammaticChange: false,
        allowSpacesInQuery: undefined,
        debounceDelay: 300,
        noResultsText: 'No results found',
        dropdownClass: '',
        onMentionSelect: null,
        renderItem: null,
        renderNoResults: null,
        renderLoading: null,
    };

    let instanceCounter = 0;
    const activeInstances = new WeakMap();
    // Custom renderers can use provider-specific fields and methods. Keep
    // their original object separate from the validated selection data.
    const rendererData = new WeakMap();
    const SEARCH_CANCELLED = Symbol('MentionJS search cancelled');
    const SEARCH_FAILED = Symbol('MentionJS search failed');
    const MAX_TIMEOUT_MS = 2_147_483_647;

    function isHostShortcut(event) {
        return event.altKey || event.ctrlKey || event.metaKey ||
            (event.shiftKey && (event.key === 'ArrowUp' || event.key === 'ArrowDown'));
    }

    function runCleanups(actions) {
        const errors = [];
        for (const action of actions) {
            try { action(); } catch (error) { errors.push(error); }
        }
        if (errors.length) throw errors[0];
    }

    function observeResult(result, onFulfilled, onRejected) {
        try {
            // Observe native Promises in any realm without forwarding
            // their already-assimilated fulfillment value.
            Promise.prototype.then.call(result, onFulfilled, onRejected);
        } catch (_) {
            // Ordinary thenables still use native assimilation.
            void Promise.resolve(result).then(onFulfilled, onRejected);
        }
    }

    function observeIgnoredResult(result, onRejected) {
        if (result !== undefined) observeResult(result, () => {}, onRejected);
    }

    function warnSafely(message, detail) {
        try {
            observeIgnoredResult(console.warn(message, detail), () => {});
        } catch (_) {
            // A failing logging hook must not break editing or async cleanup.
        }
    }

    const graphemeSegmenter = typeof Intl?.Segmenter === 'function'
        ? new Intl.Segmenter(undefined, { granularity: 'grapheme' })
        : null;

    function graphemeAt(str, offset) {
        if (offset < 0 || offset >= str.length) return null;
        if (graphemeSegmenter) {
            const { segment, index } = graphemeSegmenter.segment(str).containing(offset);
            return { segment, start: index, end: index + segment.length };
        }

        // Preserve common extended graphemes on runtimes without Intl.Segmenter.
        let index = 0;
        let start = 0;
        let cluster = '';
        let regionalCount = 0;
        for (const unit of str) {
            const regional = /\p{Regional_Indicator}/u.test(unit);
            const extend = /\p{Mark}/u.test(unit) ||
                /\p{Emoji_Modifier}/u.test(unit);
            const joins = cluster && (
                extend || unit === '\u200D' || cluster.endsWith('\u200D') ||
                (unit === '\n' && cluster.endsWith('\r')) ||
                (regional && regionalCount === 1)
            );
            if (!joins && cluster) {
                if (offset < index) return { segment: cluster, start, end: index };
                start = index;
                cluster = '';
                regionalCount = 0;
            }
            cluster += unit;
            if (regional) regionalCount++;
            else if (!extend && unit !== '\u200D') regionalCount = 0;
            index += unit.length;
        }
        return { segment: cluster, start, end: index };
    }

    function removeGraphemeBefore(str, offset) {
        if (offset <= 0 || !str) return { text: str, offset };
        return removeGraphemeAt(str, Math.min(str.length, offset) - 1);
    }

    function removeGraphemeAt(str, offset) {
        const target = graphemeAt(str, offset);
        if (!target) return { text: str, offset };

        return {
            text: str.substring(0, target.start) + str.substring(target.end),
            offset: target.start,
        };
    }

    function explicitEditableState(node) {
        const value = node.getAttribute?.('contenteditable')?.trim().toLowerCase();
        if (value === '' || value === 'true' || value === 'plaintext-only') return true;
        if (value === 'false') return false;
        return null;
    }

    function contentEditableState(element) {
        for (let current = element; current instanceof HTMLElement; current = current.parentElement) {
            const state = explicitEditableState(current);
            if (state !== null) return state;
        }
        return false;
    }

    function createElement(tag, className) {
        const el = document.createElement(tag);
        if (className) el.className = className;
        return el;
    }

    function createStatusRow(className, icon, message) {
        const row = createElement('div', className);
        const placeholder = createElement('div', 'mention-avatar-placeholder');
        placeholder.textContent = icon;
        const info = createElement('div', 'mention-info');
        const label = createElement('div', 'mention-name');
        label.textContent = message;
        info.appendChild(label);
        row.append(placeholder, info);
        return row;
    }

    // The textarea value API normalizes CRLF and lone CR to LF. Calculate
    // ranges from that rendered text while retaining the provider's name.
    function textareaMentionText(trigger, name) {
        return trigger + name.replace(/\r\n?/g, '\n');
    }

    function followingSeparator(text) {
        if (/^[\s\u00A0]/u.test(text)) return 'space';
        if (/^[,;!?]/u.test(text)) return 'punctuation';
        return 'missing';
    }

    function setCaretAt(node, offset) {
        const sel = window.getSelection();
        const range = document.createRange();
        range.setStart(node, offset);
        range.collapse(true);
        sel.removeAllRanges();
        sel.addRange(range);
    }

    function setCaretAfterNode(node) {
        const sel = window.getSelection();
        const range = document.createRange();
        range.setStartAfter(node);
        range.collapse(true);
        sel.removeAllRanges();
        sel.addRange(range);
    }

    function setCaretBeforeNode(node) {
        const sel = window.getSelection();
        const range = document.createRange();
        range.setStartBefore(node);
        range.collapse(true);
        sel.removeAllRanges();
        sel.addRange(range);
    }

    function removeNodeAndLocateCaret(node, preferPreviousText = false) {
        const previous = node.previousSibling;
        const next = node.nextSibling;
        // A live Range remembers the exact parent and child boundary even
        // when this was the only child of an inline formatting element.
        const range = document.createRange();
        range.setStartBefore(node);
        range.collapse(true);
        node.remove();
        if (previous?.nodeType === Node.TEXT_NODE && (preferPreviousText || !next)) {
            range.setStart(previous, previous.textContent.length);
        } else if (next) {
            range.setStartBefore(next);
        }
        range.collapse(true);
        return range;
    }

    function readScaledRootCoordinateSpace() {
        const scaled = [document.body, document.documentElement].some(node => {
            const style = window.getComputedStyle(node);
            const zoom = parseFloat(style.zoom);
            return (style.transform && style.transform !== 'none') ||
                (Number.isFinite(zoom) && zoom !== 1);
        });
        if (!scaled) return null;

        // A transformed/zoomed root can establish a different coordinate
        // space for body-attached absolute children. Measure its origin
        // and positive axis scales rather than guessing from scroll or
        // offsetParent metrics (which vary between engines for CSS zoom).
        const probe = createElement('div');
        probe.style.cssText = 'all:initial;position:absolute;display:block;left:0;top:0;width:100px;height:100px;visibility:hidden;pointer-events:none;';
        document.body.appendChild(probe);
        try {
            const bounds = probe.getBoundingClientRect();
            const scaleX = bounds.width / 100;
            const scaleY = bounds.height / 100;
            if (!(scaleX > 0) || !(scaleY > 0) ||
                !Number.isFinite(scaleX) || !Number.isFinite(scaleY)) return null;
            return {
                originX: bounds.left + window.scrollX,
                originY: bounds.top + window.scrollY,
                scaleX, scaleY,
            };
        } finally {
            probe.remove();
        }
    }

    class DropdownUI {
        constructor(options, id) {
            this._options = options;
            this._id = id;
            this._el = null;
        }

        get el() {
            return this._el;
        }

        mount(type) {
            if (this._el) this.destroy();

            this._el = createElement(
                'div',
                ['mention-dropdown', this._options.dropdownClass].filter(Boolean).join(' ')
            );
            this._layout = { rows: [] };
            this._el.dataset.mentionType = type;
            this._el.id = this._id;
            this._el.setAttribute('role', 'listbox');
            this._el.setAttribute('aria-label', 'Mention suggestions');
            document.body.appendChild(this._el);
            return this._el;
        }

        render(items, selectedIndex) {
            const root = this._el;
            if (!root) return;
            this._discardLayout();
            const layout = { rows: [] };
            this._layout = layout;
            root.replaceChildren();
            if (layout !== this._layout) return;

            if (items.length === 0) {
                const emptyRow = this._buildNoResults();
                if (layout === this._layout) root.appendChild(emptyRow);
                return;
            }

            this.appendItems(items, 0, selectedIndex);
        }

        appendItems(newItems, startIndex, selectedIndex) {
            const root = this._el;
            const layout = this._layout;
            if (!root || !layout) return;
            for (const [i, item] of newItems.entries()) {
                if (layout !== this._layout) return;
                const row = this._buildItem(item, startIndex + i, selectedIndex);
                if (layout !== this._layout) return;
                layout.rows[startIndex + i] = row;
                root.appendChild(row);
            }
        }

        _safeRender(name, ...args) {
            try {
                // Match the original callback receiver (the options object).
                return this._options[name].apply(this._options, args);
            } catch (error) {
                warnSafely('MentionJS: ' + name + ' failed', error);
                return null;
            }
        }

        _buildItem(data, index, selectedIndex) {
            if (this._options.renderItem) {
                const custom = this._safeRender('renderItem', rendererData.get(data) ?? data, index, index === selectedIndex);
                if (custom instanceof HTMLElement) {
                    if (!custom.classList.contains('mention-item')) custom.classList.add('mention-item');
                    custom.classList.toggle('mention-active', index === selectedIndex);
                    custom.dataset.index = index;
                    custom.id = this.getOptionId(index);
                    custom.setAttribute('role', 'option');
                    custom.setAttribute('aria-selected', index === selectedIndex ? 'true' : 'false');
                    return custom;
                }
            }

            const el = createElement('div', 'mention-item' + (index === selectedIndex ? ' mention-active' : ''));
            el.dataset.index = index;
            el.id = this.getOptionId(index);
            el.setAttribute('role', 'option');
            el.setAttribute('aria-selected', index === selectedIndex ? 'true' : 'false');

            if (data.avatar) {
                const img = document.createElement('img');
                img.src = data.avatar;
                img.alt = '';
                img.className = 'mention-avatar';
                el.appendChild(img);
            } else {
                const placeholder = createElement('div', 'mention-avatar-placeholder');
                const firstGrapheme = graphemeAt(data.name || '?', 0).segment;
                placeholder.textContent = firstGrapheme.toUpperCase();
                el.appendChild(placeholder);
            }

            const info = createElement('div', 'mention-info');
            const name = createElement('div', 'mention-name');
            name.textContent = data.name || '';
            info.appendChild(name);

            if (data.details) {
                const details = createElement('div', 'mention-details');
                details.textContent = data.details;
                info.appendChild(details);
            }

            el.appendChild(info);
            return el;
        }

        _buildNoResults() {
            const text = this._options.noResultsText;
            const custom = this._options.renderNoResults ? this._safeRender('renderNoResults', text) : null;
            const el = custom instanceof HTMLElement ? custom : createStatusRow('mention-item mention-no-results', '?', text);
            el.setAttribute('role', 'option');
            el.setAttribute('aria-disabled', 'true');
            el.setAttribute('aria-live', 'polite');
            return el;
        }

        getOptionId(index) {
            return this._id + '-option-' + index;
        }

        optionIndexAt(target) {
            // A custom card owns its descendants, including their classes and indices.
            let row = target;
            while (row && row.parentNode !== this._el) row = row.parentNode;
            const index = row?.dataset?.index;
            return index !== undefined && this._layout?.rows[index] === row ? Number(index) : -1;
        }

        updateSelection(selectedIndex) {
            this._layout?.rows.forEach((row, index) => {
                if (row.parentNode !== this._el) return;
                const isSelected = index === selectedIndex;
                row.classList.toggle('mention-active', isSelected);
                row.setAttribute('aria-selected', isSelected ? 'true' : 'false');
            });
        }

        scrollToActive(selectedIndex) {
            const row = this._layout?.rows[selectedIndex];
            if (row && row.parentNode === this._el) row.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
        }

        showLoading() {
            const root = this._el;
            const layout = this._layout;
            if (!root || !layout || layout.loader) return;

            if (this._options.renderLoading) {
                const custom = this._safeRender('renderLoading');
                if (this._el !== root || this._layout !== layout) return;
                if (custom instanceof HTMLElement) {
                    if (!custom.classList.contains('mention-loading')) custom.classList.add('mention-loading');
                    if (!custom.hasAttribute('role')) custom.setAttribute('role', 'status');
                    custom.setAttribute('aria-live', 'polite');
                    layout.loader = custom;
                    root.appendChild(custom);
                    return;
                }
            }

            const loader = createElement('div', 'mention-loading');
            loader.setAttribute('role', 'status');
            loader.setAttribute('aria-live', 'polite');
            loader.appendChild(createStatusRow('mention-item', '⏳', 'Loading...'));
            layout.loader = loader;
            root.appendChild(loader);
        }

        hideLoading() {
            const layout = this._layout;
            const loader = layout?.loader;
            if (!loader) return;
            // Custom results can contain their own loading UI. Remove only
            // the indicator mounted for this layout and still owned by it.
            layout.loader = null;
            if (loader.parentElement === this._el) loader.remove();
        }

        _discardLayout() {
            const layout = this._layout;
            this._layout = null;
            if (!layout) return;
            layout.update = null;
            this._cancelFrame(layout.frame);
        }

        _cancelFrame(frame) {
            if (frame == null || typeof cancelAnimationFrame !== 'function') return;
            try { cancelAnimationFrame(frame); }
            catch (error) { warnSafely('MentionJS: frame cancellation failed', error); }
        }

        schedulePosition(update) {
            // A new query can hide and reuse the same dropdown before the next
            // frame. Keep layout work tied to the currently rendered results.
            const layout = this._layout;
            if (!layout) return;
            const scheduled = !!layout.update;
            layout.update = update;
            if (scheduled) return;
            const frame = requestAnimationFrame(() => {
                if (this._layout !== layout) return;
                layout.frame = null;
                const latest = layout.update;
                layout.update = null;
                latest();
            });
            // A custom scheduler may synchronously dispose the dropdown.
            if (layout !== this._layout) this._cancelFrame(frame);
            else if (layout.update) layout.frame = frame;
        }

        position({ top, left, cursorY, lineHeight = 20 }) {
            this.schedulePosition(() => this._positionRaw({ top, left, cursorY, lineHeight }));
        }

        // Synchronous variant — use inside requestAnimationFrame to avoid double-rAF delay.
        positionRaw({ top, left, cursorY, lineHeight = 20, coordinateSpace }) {
            if (!this._el) return;
            this._positionRaw({ top, left, cursorY, lineHeight, coordinateSpace });
        }

        _positionRaw({ top, left, cursorY, lineHeight, coordinateSpace }) {
            const layout = this._layout;
            const element = this._el;
            if (!layout || !element) return;
            if (coordinateSpace === undefined) coordinateSpace = readScaledRootCoordinateSpace();

            const margin = 10;
            // Rects and caret positions are in layout-viewport coordinates,
            // even when zoom or an on-screen keyboard reduces the visible area.
            const visual = window.visualViewport;
            const hasVisualBounds = visual &&
                [visual.width, visual.height, visual.offsetLeft, visual.offsetTop].every(Number.isFinite) &&
                visual.width > 0 && visual.height > 0;
            // At ordinary scale, clientWidth/clientHeight already exclude
            // layout scrollbars. Preserve the existing layout positioning
            // when the visual viewport differs only by those scrollbars.
            const clientWidth = document.documentElement.clientWidth || window.innerWidth;
            const clientHeight = document.documentElement.clientHeight || window.innerHeight;
            const visualDiffers = hasVisualBounds && (
                (Number.isFinite(visual.scale) && visual.scale !== 1) ||
                visual.offsetLeft !== 0 || visual.offsetTop !== 0 ||
                Math.round(visual.width) < clientWidth || Math.round(visual.height) < clientHeight
            );
            const vw = visualDiffers ? visual.width : window.innerWidth;
            const vh = visualDiffers ? visual.height : window.innerHeight;
            const viewportLeft = visualDiffers ? visual.offsetLeft : 0;
            const viewportTop = visualDiffers ? visual.offsetTop : 0;
            const viewportRight = viewportLeft + vw;
            const viewportBottom = viewportTop + vh;
            const below = Math.max(0, viewportBottom - margin - cursorY);
            const above = Math.max(0, cursorY - lineHeight - viewportTop - margin);

            // The body-attached absolute dropdown normally uses the initial
            // containing block. A positioned body (or document root) instead
            // uses that element's padding edge. Convert document coordinates
            // before measuring the list or clamping it to the viewport.
            let originX = coordinateSpace?.originX ?? 0;
            let originY = coordinateSpace?.originY ?? 0;
            const scaleX = coordinateSpace?.scaleX ?? 1;
            const scaleY = coordinateSpace?.scaleY ?? 1;
            const positioned = node => {
                const position = window.getComputedStyle(node).position;
                return position && position !== 'static';
            };
            const containingBlock = coordinateSpace ? null : [document.body, document.documentElement].find(positioned);
            if (containingBlock) {
                const bounds = containingBlock.getBoundingClientRect();
                const pageScroller = containingBlock === document.scrollingElement;
                let paddingEdgeX = containingBlock.clientLeft;
                let paddingEdgeY = containingBlock.clientTop;
                if (containingBlock === document.documentElement) {
                    // Firefox reports zero client borders for the scrolling
                    // root even when it establishes a bordered containing block.
                    // Keep larger client metrics (e.g. scrollbar placement).
                    const style = window.getComputedStyle(containingBlock);
                    paddingEdgeX = Math.max(paddingEdgeX, parseFloat(style.borderLeftWidth) || 0);
                    paddingEdgeY = Math.max(paddingEdgeY, parseFloat(style.borderTopWidth) || 0);
                }
                originX = bounds.left + paddingEdgeX + window.scrollX -
                    (pageScroller ? 0 : containingBlock.scrollLeft);
                originY = bounds.top + paddingEdgeY + window.scrollY -
                    (pageScroller ? 0 : containingBlock.scrollTop);
            }
            if (layout !== this._layout) return;
            top = (top - originY) / scaleY;
            left = (left - originX) / scaleX;

            element.style.top = top + 'px';
            element.style.left = left + 'px';
            if (coordinateSpace || vw !== window.innerWidth) {
                element.style.setProperty('--mention-dropdown-available-width', Math.max(0, vw - margin * 2) / scaleX + 'px');
            } else {
                element.style.removeProperty('--mention-dropdown-available-width');
            }
            // Measure at the larger available height. The default stylesheet
            // also caps the list at 240px and keeps long result sets scrollable.
            element.style.setProperty('--mention-dropdown-available-height', Math.max(above, below) / scaleY + 'px');
            const rect = element.getBoundingClientRect();
            if (layout !== this._layout) return;

            let horizontalOffset = 0;
            if (rect.right > viewportRight - margin) {
                horizontalOffset -= rect.right - (viewportRight - margin);
            }
            if (rect.left + horizontalOffset < viewportLeft + margin) {
                horizontalOffset += viewportLeft + margin - (rect.left + horizontalOffset);
            }

            const placeAbove = rect.height > below && above > below;
            const availableHeight = placeAbove ? above : below;
            element.style.setProperty('--mention-dropdown-available-height', availableHeight / scaleY + 'px');
            // When the upper side is chosen it already had the larger limit
            // during measurement; its measured height is the final height.
            element.style.top = (placeAbove ? top - (rect.height + lineHeight) / scaleY : top) + 'px';
            element.style.left = (left + horizontalOffset / scaleX) + 'px';
            element.classList.add('active');
        }

        hide() {
            this._discardLayout();
            if (this._el) this._el.classList.remove('active');
        }

        destroy() {
            this._discardLayout();
            if (this._el) {
                this._el.remove();
                this._el = null;
            }
        }
    }


    class SearchSession {
        constructor(options) {
            this._options = options;
            this._requestId = 0;
            this._currentQuery = '';
            this._items = [];
            this._nextPageUrl = null;
            this._isLoadingMore = false;
            this._loadingMoreGeneration = 0;
            this._debounceTimer = null;
            this._debounceReject = null;
            this._activeController = null;
            this._activeReject = null;
        }

        get items() {
            return this._items;
        }

        get requestId() {
            return this._requestId;
        }

        get currentQuery() {
            return this._currentQuery;
        }

        get nextPageUrl() {
            return this._nextPageUrl;
        }

        get isLoadingMore() {
            return this._isLoadingMore;
        }

        beginLoadingMore() {
            if (this._isLoadingMore) return null;
            this._isLoadingMore = true;
            return ++this._loadingMoreGeneration;
        }

        finishLoadingMore(generation) {
            if (generation !== this._loadingMoreGeneration) return false;
            this._isLoadingMore = false;
            return true;
        }

        _invalidateLoadingMore() {
            this._loadingMoreGeneration++;
            this._isLoadingMore = false;
        }

        async search(query, nextPageUrl = null) {
            // Allocate ownership before cancelling the previous request:
            // abort listeners can synchronously cancel or start another search.
            const requestId = ++this._requestId;
            const reportFailure = (message, detail) => {
                if (requestId !== this._requestId) return null;
                warnSafely(message, detail);
                return requestId === this._requestId ? SEARCH_FAILED : null;
            };
            if (!nextPageUrl) {
                this._currentQuery = query;
                if (!this._resetSearch(requestId)) return null;
            }

            const execute = async () => {
                if (requestId !== this._requestId) return null;
                if (!this._options.searchFunction) return { value: { items: [], nextPageUrl: null } };

                this._cancelActiveRequest();
                if (requestId !== this._requestId) return null;

                const controller = typeof AbortController === 'function'
                    ? new AbortController()
                    : null;
                let requestReject = null;
                this._activeController = controller;

                try {
                    return await new Promise((resolve, reject) => {
                        requestReject = reject;
                        this._activeReject = reject;

                        const searchFunction = this._options.searchFunction;
                        const args = [query, nextPageUrl];

                        if (this._options.provideSearchContext || searchFunction.length >= 3) {
                            args.push({ signal: controller?.signal });
                        }

                        // Carry settled data in an internal envelope so the
                        // cancellation and debounce Promises do not assimilate
                        // the provider's fulfilled value a second time.
                        observeResult(searchFunction(...args), value => resolve({ value }), reject);
                    });
                } finally {
                    if (this._activeController === controller) {
                        this._activeController = null;
                    }
                    if (this._activeReject === requestReject) {
                        this._activeReject = null;
                    }
                }
            };

            let outcome;
            try {
                if (!nextPageUrl && query.trim() !== '') {
                    outcome = await new Promise((resolve, reject) => {
                        this._debounceReject = reject;
                        // Native timers wrap longer delays to near-zero. Only
                        // rearm the current query, accounting for late wakeups.
                        const delay = this._options.debounceDelay;
                        const deadline = delay > MAX_TIMEOUT_MS ? performance.now() + delay : null;
                        const schedule = (remaining) => {
                            try {
                                const timer = setTimeout(() => {
                                    if (this._debounceReject !== reject) return;
                                    this._debounceTimer = null;
                                    if (remaining > MAX_TIMEOUT_MS) {
                                        const next = deadline - performance.now();
                                        if (next > 0) return schedule(next);
                                    }
                                    this._debounceReject = null;
                                    execute().then(resolve, reject);
                                }, Math.min(remaining, MAX_TIMEOUT_MS));
                                if (this._debounceReject === reject) this._debounceTimer = timer;
                                else clearTimeout(timer);
                            } catch (error) {
                                if (this._debounceReject === reject) this._debounceReject = null;
                                reject(error);
                            }
                        };
                        schedule(delay);
                    });
                } else {
                    outcome = await execute();
                }
            } catch (err) {
                if (err === SEARCH_CANCELLED || requestId !== this._requestId) return null;
                // An independent provider abort still owns its dropdown. Finish it
                // silently, unless reading the rejection reason started a new request.
                let aborted = false;
                try { aborted = err?.name === 'AbortError'; } catch (_) { /* unreadable reason */ }
                if (aborted) return requestId === this._requestId ? SEARCH_FAILED : null;
                return reportFailure('MentionJS: search failed', err);
            }

            if (requestId !== this._requestId) return null;

            const raw = outcome?.value;
            try {
                const isArrayResult = Array.isArray(raw);
                const isObjectResult =
                    raw !== null &&
                    typeof raw === 'object' &&
                    !isArrayResult &&
                    Object.prototype.hasOwnProperty.call(raw, 'items');

                if (!isArrayResult && !isObjectResult) {
                    return reportFailure('MentionJS: searchFunction returned an invalid result', raw);
                }

                const sourceItems = isArrayResult ? raw : raw.items;
                const next = isArrayResult ? null : (raw.nextPageUrl ?? null);
                const items = [];
                const validItems = Array.isArray(sourceItems) && Array.from(sourceItems).every(item => {
                    if (item === null || typeof item !== 'object') return false;
                    const { id, name, avatar, details } = item;
                    if ((typeof id !== 'string' && !Number.isFinite(id)) ||
                        typeof name !== 'string' ||
                        (avatar !== undefined && typeof avatar !== 'string') ||
                        (details !== undefined && typeof details !== 'string')) return false;

                    // A reactive search provider may reuse a record while its
                    // row is visible. Commit the identity that was displayed.
                    const suggestion = { id, name };
                    if (avatar !== undefined) suggestion.avatar = avatar;
                    if (details !== undefined) suggestion.details = details;
                    if (this._options.renderItem) rendererData.set(suggestion, item);
                    items.push(suggestion);
                    return true;
                });

                if (!validItems || (next !== null && typeof next !== 'string')) {
                    return reportFailure('MentionJS: searchFunction returned an invalid result', raw);
                }

                // A caller-owned result getter can synchronously start a newer request.
                if (requestId !== this._requestId) return null;
                this._nextPageUrl = next;
                this._items = nextPageUrl ? [...this._items, ...items] : items;

                return items;
            } catch (error) {
                // Reactive/proxy results may throw from property access or iteration.
                // Treat them as invalid results instead of rejecting the input handler.
                return reportFailure('MentionJS: searchFunction returned an invalid result', error);
            }
        }

        cancel() {
            this._resetSearch(++this._requestId);
        }

        _resetSearch(requestId) {
            this._cancelDebounce();
            if (requestId !== this._requestId) return false;
            this._cancelActiveRequest();
            if (requestId !== this._requestId) return false;
            this._items = [];
            this._nextPageUrl = null;
            this._invalidateLoadingMore();
            return true;
        }

        _cancelDebounce() {
            if (this._debounceReject) {
                this._debounceReject(SEARCH_CANCELLED);
                this._debounceReject = null;
            }
            if (this._debounceTimer !== null) {
                // A patched timer can start another query while cancelling.
                const timer = this._debounceTimer;
                this._debounceTimer = null;
                clearTimeout(timer);
            }
        }

        _cancelActiveRequest() {
            // Detach the outgoing request before dispatching the synchronous
            // abort event, so reentrant searches retain their own controller.
            const controller = this._activeController;
            const reject = this._activeReject;
            this._activeController = null;
            this._activeReject = null;
            if (controller && !controller.signal.aborted) controller.abort();
            if (reject) reject(SEARCH_CANCELLED);
        }
    }

    class TextareaMentionStore {
        constructor(initialValue = '', trigger = '@') {
            this._value = initialValue;
            this._trigger = trigger;
            this._edit = null;
            this._intent = null;
            this._mentions = [];
            this._dismissedTrigger = null;
            this._drag = null;
            this._undoHistory = [];
            this._redoHistory = [];
        }

        get dismissedTriggerStart() {
            return this._dismissedTrigger?.start ?? null;
        }

        setDismissedTrigger(start) {
            this._dismissedTrigger = start === null ? null : { start, end: start + this._trigger.length };
        }

        beginDrag(element, event) {
            this.sync(element);
            const start = element.selectionStart;
            const end = element.selectionEnd;
            this._drag = start < end ? { value: element.value, start, end, event } : null;
        }

        noteDrop(event) {
            if (this._drag) this._drag.drop = event;
        }

        endDrag() {
            this._drag = null;
        }

        resetHistory() {
            this._drag = null;
            this._undoHistory.length = 0;
            this._redoHistory.length = 0;
        }

        _recordMove(type, edit, previousText, text) {
            const drag = this._drag;
            if (!drag) return;
            if (!edit || drag.event.defaultPrevented || !drag.drop || drag.drop.defaultPrevented) {
                this.endDrag();
                return;
            }
            if (type === 'deleteByDrag' && drag.value === previousText &&
                drag.start === edit.start && drag.end === edit.end &&
                text === previousText.slice(0, edit.start) + previousText.slice(edit.end)) {
                drag.deleted = text;
                return;
            }
            if (type === 'insertFromDrop' && drag.deleted === previousText && edit.start === edit.end) {
                const moved = drag.value.slice(drag.start, drag.end);
                if (text === previousText.slice(0, edit.start) + moved + previousText.slice(edit.start) &&
                    drag.value !== text) {
                    // A native internal drag is two edits but one history
                    // transaction. Record only its verified reversible move.
                    this._undoHistory.push({
                        kind: 'move', before: drag.value, after: text,
                        from: drag.start, to: edit.start, length: moved.length,
                    });
                }
            }
            this.endDrag();
        }

        _projectMove(range, from, to, length) {
            // Remove, then insert at the recorded post-deletion position.
            // Never revive metadata for a token touched by either edit.
            if (range.start < from + length && range.end > from) return null;
            const shift = range.start >= from + length ? length : 0;
            let start = range.start - shift;
            let end = range.end - shift;
            if (end > to) {
                if (start < to) return null;
                start += length;
                end += length;
            }
            return { start, end };
        }

        _recordSelectedDeletion(type, edit, previousText, text, element) {
            if (!['deleteContentBackward', 'deleteContentForward'].includes(type) ||
                !edit?.selected || element.selectionStart !== edit.start ||
                element.selectionEnd !== edit.start ||
                text !== previousText.slice(0, edit.start) + previousText.slice(edit.end)) return;

            // Identical displayed names can make undo of a selected deletion
            // ambiguous. Keep the exact native operation, not removed metadata.
            this._undoHistory.push({
                kind: 'selected-delete', before: previousText, after: text,
                start: edit.start, end: edit.end,
            });
        }

        _projectSelectedDeletion(range, deletion, undo) {
            const { start, end } = deletion;
            const removedEnd = undo ? start : end;
            const shift = (end - start) * (undo ? 1 : -1);
            if (range.end <= start) return { start: range.start, end: range.end };
            if (range.start >= removedEnd) {
                return { start: range.start + shift, end: range.end + shift };
            }
            return null;
        }

        _replayHistory(type, previousText, text, element) {
            if (type !== 'historyUndo' && type !== 'historyRedo') return false;
            const undo = type === 'historyUndo';
            const source = undo ? this._undoHistory : this._redoHistory;
            const target = undo ? this._redoHistory : this._undoHistory;
            const record = source.at(-1);
            if (!record || previousText !== (undo ? record.after : record.before) ||
                text !== (undo ? record.before : record.after)) return false;

            // A native undo restores the deleted selection; a redo collapses
            // it at its original start. Contradictory selection evidence must
            // not attach the remaining ID to a different identical token.
            if (record.kind === 'selected-delete' &&
                (element.selectionStart !== record.start ||
                    element.selectionEnd !== (undo ? record.end : record.start))) {
                source.pop();
                return false;
            }
            const project = record.kind === 'selected-delete'
                ? range => this._projectSelectedDeletion(range, record, undo)
                : range => this._projectMove(range, undo ? record.to : record.from,
                    undo ? record.from : record.to, record.length);
            this._mentions = this._mentions.flatMap(mention => {
                const range = project(mention);
                return range ? [{ ...mention, ...range }] : [];
            });
            if (this._dismissedTrigger) this._dismissedTrigger = project(this._dismissedTrigger);
            source.pop();
            target.push(record);
            return true;
        }

        captureEdit(element, event) {
            // A form reset or host assignment may change value without an
            // input event. Reconcile that real edit before capturing the
            // next native range, so retyping the old text cannot revive an
            // ID lost between the two edits.
            this._edit = null;
            this._intent = null;
            this.sync(element);
            if (event.defaultPrevented) return;
            this._intent = { value: element.value, event };
            const inputType = event.inputType || '';
            const supported = new Set([
                'insertText',
                'insertCompositionText',
                'insertFromPaste',
                'insertFromDrop',
                'insertReplacementText',
                'deleteContentBackward',
                'deleteContentForward',
                'deleteByCut',
                'deleteByDrag',
            ]);

            if (!supported.has(inputType)) {
                this._edit = null;
                return;
            }

            let start = element.selectionStart ?? 0;
            let end = element.selectionEnd ?? start;
            const selected = start < end;

            if (!selected) {
                if (inputType === 'deleteContentBackward' && start > 0) {
                    start--;
                } else if (inputType === 'deleteContentForward' && end < element.value.length) {
                    end++;
                }
            }

            this._edit = {
                start,
                end,
                selected,
                value: element.value,
                event,
            };
        }

        reconcile(element) {
            const text = element.value;
            const previousText = this._value ?? '';
            const delta = text.length - previousText.length;
            const intent = this._intent?.event.defaultPrevented ? null : this._intent;
            const type = intent?.value === previousText ? intent.event.inputType : '';
            if (previousText !== text && !type) this.resetHistory();
            // A host listener can cancel beforeinput after our listener returns.
            // Its selection then describes an intention, not a committed edit.
            let edit = this._edit?.event.defaultPrevented ? null : this._edit;

            // A later host listener can also redirect a contiguous deletion.
            // Identical tokens make the old prefix/suffix look valid even
            // when the browser's collapsed caret contradicts that range.
            // A caret can itself be moved by host code, so discard this
            // evidence rather than assigning identity to a new inferred range.
            if (edit?.value === previousText && delta < 0 && edit.end - edit.start === -delta &&
                ['deleteContentBackward', 'deleteContentForward', 'deleteByCut', 'deleteByDrag'].includes(edit.event.inputType)) {
                const caret = element.selectionStart;
                if (Number.isInteger(caret) && caret === element.selectionEnd && caret !== edit.start) edit = null;
            }

            // An actual input may replace a selected mention with identical
            // visible text. The beforeinput range still proves the original
            // mention was overwritten even if the final value is unchanged.
            const replacedSelection =
                edit?.value === previousText && edit.start < edit.end;
            if (previousText !== text || replacedSelection) {
                const suffix = previousText.substring(edit?.end ?? previousText.length);
                const trustedEdit = edit &&
                    edit.value === previousText &&
                    // The unchanged prefix and suffix must not overlap in
                    // the new value, even when they happen to be identical.
                    text.length >= edit.start + suffix.length &&
                    text.startsWith(previousText.substring(0, edit.start)) &&
                    text.endsWith(suffix);

                if (!this._replayHistory(type, previousText, text, element)) {
                    const project = ({ start, end }, ranges = this._mentions) => ranges.flatMap((mention) => {
                        if (mention.end <= start) {
                            return [{ mention, start: mention.start, end: mention.end }];
                        }
                        if (mention.start >= end) {
                            return [{
                                mention,
                                start: mention.start + delta,
                                end: mention.end + delta,
                            }];
                        }
                        return [];
                    });

                    const primaryEdit = this._resolveEdit(previousText, text, trustedEdit ? edit : null);
                    const alternateEdit = trustedEdit ? null : this._resolveEditFromEnd(previousText, text);
                    const primary = project(primaryEdit);

                    if (trustedEdit) {
                        this._mentions = primary.map(({ mention, start, end }) => ({
                            ...mention, start, end,
                        }));
                    } else {
                        // Without a trustworthy beforeinput range, identical text can
                        // match different original mentions. Keep metadata only if
                        // both possible edit alignments preserve the same source.
                        const alternate = project(alternateEdit);
                        const positions = new Map(
                            alternate.map((item) => [item.mention, item])
                        );
                        this._mentions = primary
                            .filter((item) => {
                                const candidate = positions.get(item.mention);
                                return candidate &&
                                    candidate.start === item.start &&
                                    candidate.end === item.end;
                            })
                            .map(({ mention, start, end }) => ({ ...mention, start, end }));
                    }

                    // Escape dismisses the original trigger, not whichever
                    // character later occupies its offset. Apply the same
                    // proven edit range (and ambiguous alignment check) without
                    // adding the dismissed trigger to committed metadata.
                    if (this._dismissedTrigger) {
                        const tracked = [this._dismissedTrigger];
                        const kept = project(primaryEdit, tracked)[0];
                        const other = alternateEdit ? project(alternateEdit, tracked)[0] : kept;
                        this._dismissedTrigger = kept && other && kept.start === other.start && kept.end === other.end
                            ? { start: kept.start, end: kept.end } : null;
                    }
                }
                if (type === 'historyUndo' || type === 'historyRedo') {
                    this.endDrag();
                } else {
                    this._redoHistory.length = 0;
                    this._recordMove(type, trustedEdit ? edit : null, previousText, text);
                    this._recordSelectedDeletion(type, trustedEdit ? edit : null, previousText, text, element);
                }
            }
            if (this._dismissedTrigger && text.substring(this._dismissedTrigger.start, this._dismissedTrigger.end) !== this._trigger) {
                this._dismissedTrigger = null;
            }

            this._mentions = this._mentions.filter((mention) => (
                mention.start >= 0 &&
                mention.end >= mention.start &&
                mention.end <= text.length &&
                text.substring(mention.start, mention.end) ===
                    textareaMentionText(this._trigger, mention.name)
            ));

            if (!this._mentions.length && !this._dismissedTrigger) this.resetHistory();
            this.acknowledge(text);
        }

        sync(element) {
            // Reading metadata before the browser's native input event must not
            // consume the pending beforeinput range while the value is unchanged.
            if (element.value !== this._value) this.reconcile(element);
        }

        replaceRange(start, end, replacementLength, mention) {
            this.resetHistory();
            const delta = replacementLength - (end - start);

            this._mentions = this._mentions.filter(
                (item) => item.end <= start || item.start >= end
            );

            this._mentions.forEach((item) => {
                if (item.start >= end) {
                    item.start += delta;
                    item.end += delta;
                }
            });

            if (this._dismissedTrigger) {
                if (this._dismissedTrigger.start >= end) {
                    this._dismissedTrigger.start += delta;
                    this._dismissedTrigger.end += delta;
                } else if (this._dismissedTrigger.end > start) {
                    this._dismissedTrigger = null;
                }
            }

            this._mentions.push(mention);
            this._mentions.sort((a, b) => a.start - b.start);
        }

        acknowledge(value) {
            this._value = value;
            this._edit = null;
            this._intent = null;
        }

        containsTrigger(start) {
            return this._mentions.some(mention => start >= mention.start && start < mention.end);
        }

        getMentions() {
            return this._mentions.map(({ id, name, start, end }) => ({ id, name, start, end }));
        }

        clear() {
            this._mentions = [];
            this.setDismissedTrigger(null);
            this.resetHistory();
            this.acknowledge('');
        }

        _resolveEditFromEnd(previousText, text) {
            const previousLength = previousText.length;
            const currentLength = text.length;
            let suffix = 0;
            while (
                suffix < previousLength &&
                suffix < currentLength &&
                previousText[previousLength - 1 - suffix] === text[currentLength - 1 - suffix]
            ) {
                suffix++;
            }

            let prefix = 0;
            while (
                prefix < previousLength - suffix &&
                prefix < currentLength - suffix &&
                previousText[prefix] === text[prefix]
            ) {
                prefix++;
            }

            return { start: prefix, end: previousLength - suffix };
        }

        _resolveEdit(previousText, text, edit) {
            if (edit && edit.value === previousText) {
                return { start: edit.start, end: edit.end };
            }

            const previousLength = previousText.length;
            const currentLength = text.length;
            let prefix = 0;

            while (
                prefix < previousLength &&
                prefix < currentLength &&
                previousText[prefix] === text[prefix]
            ) {
                prefix++;
            }

            let suffix = 0;
            while (
                suffix < previousLength - prefix &&
                suffix < currentLength - prefix &&
                previousText[previousLength - 1 - suffix] === text[currentLength - 1 - suffix]
            ) {
                suffix++;
            }

            return {
                start: prefix,
                end: previousLength - suffix,
            };
        }
    }

    class MentionJS {
        constructor(element, options = {}) {
            if (!(element instanceof HTMLElement)) {
                throw new Error('MentionJS: first argument must be an HTMLElement');
            }

            const tagName = element.tagName.toLowerCase();
            const isTextarea = tagName === 'textarea';
            const isContentEditable = explicitEditableState(element) === true;
            const isEditingHost =
                isContentEditable &&
                !contentEditableState(element.parentElement);

            if (!isTextarea && !isEditingHost) {
                throw new Error('MentionJS: element must be a textarea or contenteditable editing host');
            }

            if (activeInstances.has(element)) {
                throw new Error('MentionJS: this editing host already has an active instance');
            }

            this._opts = Object.assign({}, options);
            // Forwarded optional values behave like omitted options. Leave
            // explicit null and all other invalid values to normal validation.
            for (const [key, fallback] of Object.entries(DEFAULTS)) {
                if (this._opts[key] === undefined) this._opts[key] = fallback;
            }
            // Preserve the v1 search boundary behavior:
            // rich text accepts spaces in a person's name, textarea ends
            // at whitespace unless the caller explicitly opts in.
            if (this._opts.allowSpacesInQuery === undefined) {
                this._opts.allowSpacesInQuery = !isTextarea;
            }

            if (
                typeof this._opts.trigger !== 'string' ||
                graphemeAt(this._opts.trigger, 0)?.end !== this._opts.trigger.length ||
                /\s/u.test(this._opts.trigger)
            ) {
                throw new Error('MentionJS: trigger must be exactly one non-whitespace grapheme');
            }

            if (
                typeof this._opts.debounceDelay !== 'number' ||
                !Number.isFinite(this._opts.debounceDelay) ||
                this._opts.debounceDelay < 0
            ) {
                throw new Error('MentionJS: debounceDelay must be a non-negative finite number');
            }

            for (const optionName of [
                'searchFunction',
                'onMentionSelect',
                'renderItem',
                'renderNoResults',
                'renderLoading',
            ]) {
                const value = this._opts[optionName];
                if (value !== null && value !== undefined && typeof value !== 'function') {
                    throw new Error(`MentionJS: ${optionName} must be a function or null`);
                }
            }

            if (typeof this._opts.noResultsText !== 'string') {
                throw new Error('MentionJS: noResultsText must be a string');
            }
            if (typeof this._opts.dropdownClass !== 'string') {
                throw new Error('MentionJS: dropdownClass must be a string');
            }
            for (const optionName of [
                'provideSearchContext', 'emitInputOnProgrammaticChange', 'allowSpacesInQuery',
            ]) {
                if (typeof this._opts[optionName] !== 'boolean') {
                    throw new Error(`MentionJS: ${optionName} must be a boolean`);
                }
            }

            this._el = element;
            this._isTextarea = isTextarea;
            this._instanceId = ++instanceCounter;
            this._dropdownId = 'mentionjs-dropdown-' + this._instanceId;

            this._ui = new DropdownUI(this._opts, this._dropdownId);
            this._searchSession = new SearchSession(this._opts);
            this._textareaMentions = this._isTextarea
                ? new TextareaMentionStore(element.value, this._opts.trigger)
                : null;

            this._selectedIndex = 0;
            this._mentionStart = null;
            this._mentionEnd = null;
            this._mentionSpan = null;
            this._mentionCounter = 0;
            this._syntheticInput = null;
            this._nativeTriggerPending = false;
            this._nativeMentionEdit = null;
            this._nativeBoundaryMarker = null;
            this._isComposing = false;
            this._compositionChanged = false;
            this._destroyed = false;

            this._h = {};
            this._a11yOriginal = {};

            // Options can run getters, and attribute writes can synchronously
            // invoke custom element callbacks. Reserve the host before setup.
            if (activeInstances.has(element)) {
                throw new Error('MentionJS: this editing host already has an active instance');
            }
            activeInstances.set(element, this);
            try {
                this._configureAccessibility();
                this._bindElementEvents();
                this._bindDocumentClick();
            } catch (error) {
                try { this.destroy(); }
                catch (cleanup) { warnSafely('MentionJS: setup cleanup failed', cleanup); }
                throw error;
            }
        }

        _assertAlive() {
            if (this._destroyed) {
                throw new Error('MentionJS: instance has been destroyed');
            }
        }

        _isHostFocused() {
            const root = this._el.getRootNode?.();
            if (root && 'activeElement' in root) {
                return root.activeElement === this._el;
            }
            return document.activeElement === this._el;
        }

        _isTextareaEditable() {
            // :disabled also reflects disabled ancestor fieldsets.
            return !this._el.readOnly && !this._el.matches(':disabled');
        }

        _isUserEditable() {
            if (this._isTextarea) return this._isTextareaEditable();
            // A focusable rich host can retain focus and its selection after
            // application code disables editing or changes its editing root.
            return explicitEditableState(this._el) === true &&
                !contentEditableState(this._el.parentElement);
        }

        _configureAccessibility() {
            const attributes = [
                'role',
                'aria-autocomplete',
                'aria-haspopup',
                'aria-controls',
                'aria-expanded',
                'aria-activedescendant',
            ];

            attributes.forEach((name) => {
                this._a11yOriginal[name] = this._el.getAttribute(name);
            });

            if (!this._isTextarea && !this._el.hasAttribute('role')) this._el.setAttribute('role', 'combobox');
            this._el.setAttribute('aria-autocomplete', 'list');
            this._el.setAttribute('aria-haspopup', 'listbox');
            this._setExpanded(false);
        }

        _restoreAccessibility() {
            Object.entries(this._a11yOriginal).forEach(([name, value]) => {
                if (value === null) this._el.removeAttribute(name);
                else this._el.setAttribute(name, value);
            });
        }

        _setExpanded(expanded) {
            if (this._el.getAttribute('role') === 'combobox') {
                this._el.setAttribute('aria-expanded', expanded ? 'true' : 'false');
            } else {
                this._el.removeAttribute('aria-expanded');
            }
            if (expanded) {
                this._el.setAttribute('aria-controls', this._dropdownId);
            } else {
                this._el.removeAttribute('aria-controls');
                this._el.removeAttribute('aria-activedescendant');
            }
        }

        _syncActiveDescendant() {
            if (!this._ui.el || !this._searchSession.items[this._selectedIndex]) {
                this._el.removeAttribute('aria-activedescendant');
                return;
            }

            this._el.setAttribute(
                'aria-activedescendant',
                this._ui.getOptionId(this._selectedIndex)
            );
        }

        _bindElementEvents() {
            // An editable island can be nested inside a non-editable part of
            // another host. Its events must belong only to that island.
            const onHost = (handler) => (event) => {
                if (event.target === this._el) handler(event);
            };
            // A blur must not restore a selection inside the old host:
            // setBaseAndExtent() can focus that editor again in browsers.
            this._h.blur = () => {
                // A host can lose focus without receiving compositionend.
                // Never carry an abandoned IME session into the next focus.
                this._isComposing = false;
                this._compositionChanged = false;
                this._clearNativeBoundaryMarker();
                this._closeDropdown(false);
            };

            this._h.compositionstart = onHost(() => { this._isComposing = true; });
            this._h.compositionend = onHost((event) => {
                this._isComposing = false;
                this._clearNativeBoundaryMarker();
                if (this._compositionChanged) this._h.input(event);
            });
            this._el.addEventListener('compositionend', this._h.compositionend);

            if (this._isTextarea) {
                this._el.addEventListener('compositionstart', this._h.compositionstart);
                this._h.beforeinput = (e) => this._onTextareaBeforeInput(e);
                this._h.input = (event) => this._onTextareaInput(event);
                this._h.keydown = (e) => this._onTextareaKeydown(e);
                this._h.dragstart = onHost(e => this._textareaMentions.beginDrag(this._el, e));
                this._h.drop = onHost(e => this._textareaMentions.noteDrop(e));
                this._h.dragend = onHost(() => this._textareaMentions.endDrag());
                this._el.addEventListener('dragstart', this._h.dragstart);
                this._el.addEventListener('drop', this._h.drop);
                this._el.addEventListener('dragend', this._h.dragend);
                this._el.addEventListener('beforeinput', this._h.beforeinput);
                this._el.addEventListener('input', this._h.input);
                this._el.addEventListener('keydown', this._h.keydown);
            } else {
                this._h.beforeinput = (event) => {
                    // Native paste may target an inline descendant instead
                    // of the editing host itself. Never handle an independent
                    // contenteditable island behind a non-editable boundary.
                    if (event.target === this._el || (event.inputType === 'insertFromPaste' &&
                        this._ownsEditingNode(event.target))) this._onBeforeInput(event);
                };
                this._h.input = onHost((event) => this._onContentEditableInput(event));
                this._h.keydown = onHost((e) => this._onContentEditableKeydown(e));
                this._h.compositionstart = onHost(() => {
                    this._isComposing = true;
                    this._onContentEditableCompositionStart();
                });
                this._el.addEventListener('beforeinput', this._h.beforeinput);
                this._el.addEventListener('input', this._h.input);
                this._el.addEventListener('keydown', this._h.keydown);
                this._el.addEventListener('compositionstart', this._h.compositionstart);
            }

            this._el.addEventListener('blur', this._h.blur);
        }

        _unbindElementEvents() {
            const names = ['compositionend', 'compositionstart', 'beforeinput', 'input', 'keydown', 'blur',
                'dragstart', 'drop', 'dragend'];
            runCleanups(names.map(name => () => {
                if (this._h[name]) this._el.removeEventListener(name, this._h[name]);
            }));
        }

        _bindDocumentClick() {
            this._h.docClick = (e) => {
                const hasActiveSearch =
                    !!this._ui.el ||
                    this._mentionStart !== null ||
                    !!this._mentionSpan;
                if (!hasActiveSearch) return;

                const path = typeof e.composedPath === 'function' ? e.composedPath() : [];
                const insideEditor =
                    path.includes(this._el) ||
                    this._el.contains(e.target) ||
                    e.target === this._el;
                const insideDropdown =
                    !!this._ui.el &&
                    (path.includes(this._ui.el) || this._ui.el.contains(e.target));

                if (!insideEditor && !insideDropdown) this._closeDropdown();
            };
            document.addEventListener('click', this._h.docClick);
        }

        _unbindDocumentClick() {
            if (this._h.docClick) document.removeEventListener('click', this._h.docClick);
        }

        _bindDropdownEvents() {
            if (!this._ui.el) return;

            this._h.ddClick = (e) => {
                if (e.defaultPrevented) return;
                const data = this._searchSession.items[this._ui.optionIndexAt(e.target)];
                if (data) this._commitMention(data);
            };
            this._h.ddScroll = (e) => {
                const list = this._ui.el;
                // Replacing rows can clamp the former query's scroll offset
                // to zero and fire a scroll event. Only an actually scrolled,
                // overflowing list can request a page through this path.
                if (!list || list !== e.currentTarget || !list.classList.contains('active') ||
                    list.scrollTop <= 0 || list.scrollHeight <= list.clientHeight) return;
                this._onDropdownScroll();
            };
            this._h.ddWheel = (e) => {
                if (e.defaultPrevented || isHostShortcut(e) || e.shiftKey ||
                    !(e.deltaY > Math.abs(e.deltaX))) return;
                const list = this._ui.el;
                if (!list || list !== e.currentTarget || !list.classList.contains('active')) return;
                // A short (or empty) page can advertise a continuation
                // without being scrollable enough to emit a scroll event.
                // Honor an explicit downward wheel without trapping the host.
                if (list.clientHeight > 0 && list.scrollHeight <= list.clientHeight) {
                    this._onDropdownScroll();
                }
            };
            this._h.ddMousedown = (e) => e.preventDefault();
            this._h.ddMousemove = (e) => {
                const index = this._ui.optionIndexAt(e.target);
                if (index < 0 || index === this._selectedIndex) return;

                this._selectedIndex = index;
                this._ui.updateSelection(index);
                this._syncActiveDescendant();
            };

            this._ui.el.addEventListener('click', this._h.ddClick);
            this._ui.el.addEventListener('scroll', this._h.ddScroll);
            this._ui.el.addEventListener('wheel', this._h.ddWheel, { passive: true });
            this._ui.el.addEventListener('mousedown', this._h.ddMousedown);
            this._ui.el.addEventListener('mousemove', this._h.ddMousemove);
        }

        _unbindDropdownEvents() {
            if (!this._ui.el) return;
            const EVENT_MAP = {
                ddClick: 'click',
                ddScroll: 'scroll',
                ddWheel: 'wheel',
                ddMousedown: 'mousedown',
                ddMousemove: 'mousemove',
            };
            Object.entries(EVENT_MAP).forEach(([key, eventName]) => {
                if (this._h[key]) this._ui.el.removeEventListener(eventName, this._h[key]);
            });
        }

        _bindScrollResize() {
            const dropdown = this._ui.el;
            const reposition = () => {
                if (this._h.reposition === reposition && this._ui.el === dropdown && !this._destroyed) {
                    this._repositionDropdown();
                }
            };
            this._h.reposition = reposition;
            document.addEventListener('scroll', reposition, { passive: true, capture: true });
            window.addEventListener('resize', reposition, { passive: true });

            // A visual viewport may resize or pan independently of the layout
            // viewport. Keep its exact owner and coalesce through the same RAF.
            const viewport = window.visualViewport;
            if (typeof viewport?.addEventListener === 'function' && typeof viewport.removeEventListener === 'function') {
                this._h.visualViewport = viewport;
                try {
                    viewport.addEventListener('resize', reposition, { passive: true });
                    if (this._h.reposition === reposition) {
                        viewport.addEventListener('scroll', reposition, { passive: true });
                    }
                } catch (error) {
                    if (this._h.reposition === reposition) this._h.visualViewport = null;
                    this._removeViewportListeners(viewport, reposition);
                    warnSafely('MentionJS: visual viewport observation failed', error);
                }
                if (this._h.reposition !== reposition) {
                    this._removeViewportListeners(viewport, reposition);
                    return;
                }
            }

            // The editor can wrap its trigger, and custom results can change
            // their dimensions after rendering (for example after image load).
            // Both belong to the current dropdown's positioning lifetime.
            if (!dropdown || typeof window.ResizeObserver !== 'function') return;
            const binding = { observer: null, targets: new Set() };
            this._h.editorResize = binding;
            try {
                binding.observer = new window.ResizeObserver(entries => {
                    if (this._h.editorResize !== binding || this._destroyed ||
                        this._ui.el !== dropdown || !dropdown.classList.contains('active') ||
                        !this._el.isConnected || !entries.some(entry => binding.targets.has(entry.target))) return;
                    // Existing frame scheduling coalesces notifications and
                    // measures outside the ResizeObserver delivery cycle.
                    this._repositionDropdown();
                });
            } catch (error) {
                this._failResizeObservation(binding, error);
                return;
            }
            this._syncResizeTargets(binding);
        }

        _syncResizeTargets(binding = this._h.editorResize) {
            if (!binding?.observer) return;
            const { observer, targets } = binding;
            const owns = () => this._h.editorResize === binding;
            const dropdown = this._ui.el;
            if (owns() && dropdown) {
                // A capped popup may keep the same box while a row grows.
                // Observe its direct children too, without retaining retired
                // rows or changing custom renderer markup.
                const rows = typeof observer.unobserve === 'function' ? dropdown.children : [];
                const current = new Set([this._el, dropdown, ...rows]);
                try {
                    for (const target of targets) {
                        if (!owns()) break;
                        if (!current.has(target)) {
                            targets.delete(target);
                            observer.unobserve(target);
                        }
                    }
                    for (const target of current) {
                        if (!owns()) break;
                        if (!targets.has(target)) {
                            targets.add(target);
                            observer.observe(target);
                        }
                    }
                } catch (error) {
                    this._failResizeObservation(binding, error);
                    return;
                }
            }
            // A synchronous polyfill may finish observing after the host
            // has already closed or destroyed this instance.
            if (!owns()) this._disconnectEditorResize(binding);
        }

        _failResizeObservation(binding, error) {
            if (this._h.editorResize === binding) this._h.editorResize = null;
            this._disconnectEditorResize(binding);
            warnSafely('MentionJS: editor resize observation failed', error);
        }

        _disconnectEditorResize(binding) {
            binding?.targets.clear();
            try { binding?.observer?.disconnect(); }
            catch (error) { warnSafely('MentionJS: editor resize cleanup failed', error); }
        }

        _removeViewportListeners(viewport, reposition) {
            for (const type of ['resize', 'scroll']) {
                try { viewport?.removeEventListener(type, reposition); }
                catch { /* The layout-viewport listeners remain the fallback. */ }
            }
        }

        _unbindScrollResize() {
            const binding = this._h.editorResize;
            this._h.editorResize = null;
            const reposition = this._h.reposition;
            this._h.reposition = null;
            const viewport = this._h.visualViewport;
            this._h.visualViewport = null;
            try {
                if (reposition) {
                    document.removeEventListener('scroll', reposition, true);
                    window.removeEventListener('resize', reposition);
                }
            } finally {
                this._removeViewportListeners(viewport, reposition);
                this._disconnectEditorResize(binding);
            }
        }

        _bindSelectionChange() {
            if (this._h.selectionChange) return;
            this._h.selectionChange = () => this._onSelectionChange();
            document.addEventListener('selectionchange', this._h.selectionChange);
        }

        _unbindSelectionChange() {
            if (this._h.selectionChange) {
                document.removeEventListener('selectionchange', this._h.selectionChange);
                this._h.selectionChange = null;
            }
        }

        _onSelectionChange() {
            if (this._isComposing) return;
            const hasActiveContext =
                !!this._ui.el ||
                this._mentionStart !== null ||
                !!this._mentionSpan;
            if (!hasActiveContext) return;
            if (!this._isUserEditable()) {
                this._closeDropdown(false);
                return;
            }

            if (this._isTextarea) {
                if (this._el.selectionStart !== this._el.selectionEnd) {
                    this._closeDropdown();
                    return;
                }

                const token = this._findTokenAtCursor(this._el.value, this._el.selectionStart);
                if (!token || token.start === this._textareaMentions.dismissedTriggerStart) {
                    this._closeDropdown();
                    return;
                }

                if (
                    token.start !== this._mentionStart ||
                    token.end !== this._mentionEnd ||
                    token.query !== this._searchSession.currentQuery
                ) {
                    this._mentionStart = token.start;
                    this._mentionEnd = token.end;
                    void this._searchForToken(token.query, { requireFocus: true });
                }
                return;
            }

            const sel = window.getSelection();
            if (!sel?.isCollapsed || this._getMentionSpan(sel) !== this._mentionSpan) {
                this._closeDropdown();
            }
        }

        _currentTextareaToken(query = this._searchSession.currentQuery) {
            if (this._el.selectionStart !== this._el.selectionEnd) return null;
            const token = this._findTokenAtCursor(
                this._el.value, this._el.selectionStart
            );
            if (!token ||
                token.start !== this._mentionStart ||
                token.end !== this._mentionEnd ||
                token.query !== query ||
                token.start === this._textareaMentions.dismissedTriggerStart) {
                return null;
            }
            return token;
        }

        _onTextareaBeforeInput(e) {
            this._textareaMentions.captureEdit(this._el, e);
        }

        async _onTextareaInput(e) {
            if (e === this._syntheticInput) return;

            this._textareaMentions.reconcile(this._el);
            if (this._isComposing || e?.isComposing) {
                this._compositionChanged = true;
                return;
            }
            this._compositionChanged = false;

            const pos = this._el.selectionStart;
            const hasSelection = this._el.selectionStart !== this._el.selectionEnd;
            const token = hasSelection ? null : this._findTokenAtCursor(this._el.value, pos);

            // The store follows the original dismissed trigger through
            // committed textarea edits until that identity is lost.
            if (token && token.start === this._textareaMentions.dismissedTriggerStart) {
                this._closeDropdown();
                return;
            }

            if (token) {
                this._mentionStart = token.start;
                this._mentionEnd = token.end;
                await this._searchForToken(token.query);
            } else {
                this._closeDropdown();
            }
        }

        _onTextareaKeydown(e) {
            if (!this._isTextareaEditable()) {
                if (this._ui.el || this._mentionStart !== null) this._closeDropdown();
                return;
            }
            // Enter and navigation keys may belong to an active IME conversion.
            if (e.defaultPrevented || e.isComposing || this._isComposing || e.keyCode === 229 || isHostShortcut(e)) return;
            // The textarea caret can move before selectionchange is dispatched.
            if (this._ui.el && !this._currentTextareaToken()) {
                this._closeDropdown();
                return;
            }
            if (e.key === 'Escape' && (this._ui.el || this._mentionStart !== null)) {
                e.preventDefault();
                this._textareaMentions.sync(this._el);
                this._textareaMentions.setDismissedTrigger(this._mentionStart);
                this._closeDropdown();
                return;
            }

            if (!this._ui.el) return;

            if (this._searchSession.items.length === 0) {
                // A new query can reuse the previous popup while hidden.
                // With no visible result to accept, Enter is a native edit,
                // just as when the first query has not mounted a popup.
                if (e.key === 'Enter' && !this._ui.el.classList.contains('active')) return;
                if (e.key === 'Tab') {
                    // No candidate to accept: keep normal form focus traversal.
                    this._closeDropdown();
                } else if (e.key === 'Enter' || e.key === 'Escape') {
                    e.preventDefault();
                    this._closeDropdown();
                } else {
                    this._handleNavigationKey(e, (data) => this._commitTextareaMention(data));
                }
                return;
            }

            this._handleNavigationKey(e, (data) => this._commitTextareaMention(data));
        }

        _onContentEditableCompositionStart() {
            this._takeNativeMentionEdit();
            this._clearNativeBoundaryMarker();
            const sel = window.getSelection();
            const span = this._getMentionSpan(sel);
            if (!sel?.isCollapsed) return;
            if (!span) {
                const adjacent = this._adjacentPunctuationMention(sel);
                if (adjacent) this._lockNativeMentionBoundary(adjacent);
                return;
            }

            const text = span.textContent || '';
            const cursor = this._textOffsetInMention(span, sel);
            const isCommitted = span.hasAttribute('data-mention-id') &&
                span.hasAttribute('data-mention-name');

            if (cursor === 0) {
                // Move the selection while the token is still connected.
                // Closing a pending token replaces its span with a text node.
                if (isCommitted) this._insertNativeBoundaryMarker(span, true);
                else setCaretBeforeNode(span);
                this._closeDropdown();
                return;
            }

            if (isCommitted && cursor === text.length) {
                const next = span.nextSibling;
                if (next?.nodeType === Node.TEXT_NODE && next.length > 0) {
                    setCaretAt(next, 0);
                } else {
                    this._insertNativeBoundaryMarker(span, false);
                }
                this._closeDropdown();
            }
        }

        async _onBeforeInput(e) {
            this._takeNativeMentionEdit();
            if (!this._isUserEditable()) {
                this._closeDropdown(false);
                return;
            }
            if (e.defaultPrevented || this._isComposing || e.isComposing) return;
            this._clearNativeBoundaryMarker();
            this._nativeTriggerPending = false;
            const sel = window.getSelection();
            if (!sel?.rangeCount || !this._ownsEditingRange(sel.getRangeAt(0))) {
                this._closeDropdown(false);
                return;
            }
            const span = this._getMentionSpan(sel);

            if (this._prepareNativePasteBoundary(e, sel, span)) return;
            if (span) {
                if (this._prepareNativeTextBeforeMention(e, sel, span)) return;
                if (this._insertLineBreakBeforeCommittedMention(e, sel, span)) return;
                await this._handleInputInsideSpan(e, span, sel);
                return;
            }

            if (this._insertLineBreakBeforeCommittedMention(e, sel)) return;
            if (this._prepareNativeTextBeforeMention(e, sel)) return;
            if (this._prepareNativeTextAfterMention(e, sel)) return;

            if (e.inputType === 'insertText' && e.data === this._opts.trigger) {
                if (!this._canInsertMentionHere(sel)) return;
                if (!e.cancelable || this._isHyperlinkEdge(sel)) {
                    // At a link boundary the browser can move the native insertion
                    // outside the link. Adopt the trigger where it actually lands.
                    this._nativeTriggerPending = true;
                    return;
                }
                e.preventDefault();
                const newSpan = this._insertMentionSpan(sel);
                this._mentionSpan = newSpan;
                if (!this._dispatchContentEditableInput('insertText', this._opts.trigger)) return;
                if (this._mentionSpan !== newSpan) return;
                if (!newSpan.isConnected || !this._ownsEditingNode(newSpan)) {
                    this._closeDropdown();
                    return;
                }
                await this._searchForToken('', { span: newSpan });
            } else {
                this._closeDropdown();
            }
        }

        _insertLineBreakBeforeCommittedMention(e, sel, span = null) {
            // Native Enter at the boundary of an inline mention can clone the
            // entire span (including its ID) into the new block. A library
            // managed <br> preserves the existing mention as one atomic node.
            if (!e.cancelable || !sel?.isCollapsed ||
                !['insertParagraph', 'insertLineBreak'].includes(e.inputType)) {
                return false;
            }

            let target = span;
            if (target) {
                if (!this._isMentionSpan(target) ||
                    this._textOffsetInMention(target, sel) !== 0) return false;
            } else {
                const range = sel.getRangeAt(0);
                const container = range.startContainer;
                if (container === this._el ||
                    (container.nodeType === Node.ELEMENT_NODE && this._el.contains(container))) {
                    target = container.childNodes[range.startOffset];
                } else if (container.nodeType === Node.TEXT_NODE &&
                    this._el.contains(container) &&
                    range.startOffset === container.textContent.length) {
                    target = container.nextSibling;
                }
            }

            if (!this._isMentionSpan(target) ||
                !target.hasAttribute('data-mention-id') ||
                !target.hasAttribute('data-mention-name') ||
                target.textContent !== this._opts.trigger + target.dataset.mentionName) {
                return false;
            }

            e.preventDefault();
            setCaretBeforeNode(target);
            if (this._insertBr(window.getSelection())) {
                this._dispatchContentEditableInput(e.inputType);
            }
            return true;
        }

        _prepareNativePasteBoundary(e, sel, span) {
            if (e.inputType !== 'insertFromPaste' || !sel.isCollapsed) return false;
            const committed = node => this._isMentionSpan(node) &&
                node.hasAttribute('data-mention-id') && node.hasAttribute('data-mention-name') &&
                node.textContent === this._opts.trigger + node.dataset.mentionName &&
                explicitEditableState(node) !== false && this._ownsEditingNode(node);
            const range = sel.getRangeAt(0).cloneRange();
            if (span) {
                if (!committed(span)) return false;
                const offset = this._textOffsetInMention(span, sel);
                if (offset === 0) range.setStartBefore(span);
                else if (offset === span.textContent.length) range.setStartAfter(span);
                else return false;
                range.collapse(true);
            }

            const container = range.startContainer;
            const offset = range.startOffset;
            const adjacent = fromEnd => {
                let branch;
                if (container.nodeType === Node.TEXT_NODE) {
                    if (offset !== (fromEnd ? 0 : container.length)) return null;
                    branch = fromEnd ? container.previousSibling : container.nextSibling;
                } else if (container.nodeType === Node.ELEMENT_NODE) {
                    branch = container.childNodes[offset + (fromEnd ? -1 : 0)];
                }
                const step = node => fromEnd ? node.previousSibling : node.nextSibling;
                const find = node => {
                    for (let sibling = node; sibling; sibling = step(sibling)) {
                        const edge = this._findEdgeEditableNode(sibling, fromEnd, true);
                        if (edge) return edge;
                    }
                    return null;
                };
                const nearby = find(branch);
                if (nearby) return nearby;
                // Continue through an otherwise empty inline boundary, never
                // across a block or independent editing island.
                for (let current = container; current !== this._el && current.parentNode; current = current.parentNode) {
                    if (this._isBlockBoundaryElement(current) || explicitEditableState(current) === false) break;
                    const edge = find(step(current));
                    if (edge) return edge;
                }
                return null;
            };
            const targets = [adjacent(true), adjacent(false)].filter(committed);
            if (!targets.length) return false;

            // Paste can be formatted and should remain a native editing
            // action. Temporarily exclude just the adjacent committed span(s),
            // not the host, so the browser cannot absorb pasted content into
            // an untouched mention. Reapply the outside range after locking
            // so the browser uses its editable boundary for the native paste.
            const marker = this._lockNativeMentionBoundary(...targets);
            sel.removeAllRanges();
            sel.addRange(range);
            this._armNativeBoundaryCleanup(marker);
            return true;
        }

        _prepareNativeTextBeforeMention(e, sel, insideSpan = null) {
            // Chrome can absorb a native insertion at an inline boundary into
            // the adjacent committed span. A temporary nonempty text node
            // gives its editing engine an outside target, so the actual input
            // remains browser-managed and participates in Undo/Redo history.
            if (!sel?.rangeCount || !sel.isCollapsed ||
                !['insertText', 'insertReplacementText'].includes(e.inputType) ||
                typeof e.data !== 'string' || e.data.length === 0 ||
                e.data === this._opts.trigger) return false;

            const range = sel.getRangeAt(0);
            const container = range.startContainer;
            const offset = range.startOffset;
            if (container !== this._el && !this._el.contains(container)) return false;

            let next = insideSpan;
            if (next) {
                if (this._textOffsetInMention(next, sel) !== 0) return false;
            } else if (container.nodeType === Node.TEXT_NODE &&
                offset === container.textContent.length) {
                next = container.nextSibling;
            } else if (container.nodeType === Node.ELEMENT_NODE) {
                next = container.childNodes[offset];
            }

            if (!this._isMentionSpan(next) ||
                !next.hasAttribute('data-mention-id') ||
                !next.hasAttribute('data-mention-name') ||
                next.textContent !== this._opts.trigger + next.dataset.mentionName) {
                return false;
            }

            this._armNativeBoundaryCleanup(this._insertNativeBoundaryMarker(next, true));
            return true;
        }

        _prepareNativeTextAfterMention(e, sel) {
            if (!['insertText', 'insertReplacementText'].includes(e.inputType) ||
                typeof e.data !== 'string' || e.data.length === 0) return false;
            const adjacent = this._adjacentPunctuationMention(sel);
            if (!adjacent) return false;
            const marker = this._lockNativeMentionBoundary(adjacent);
            if (this._nativeBoundaryMarker === marker) this._armNativeBoundaryCleanup(marker);
            return true;
        }

        _adjacentPunctuationMention(sel) {
            if (!sel?.rangeCount || !sel.isCollapsed) return null;
            const range = sel.getRangeAt(0);
            const text = range.startContainer;
            if (!this._ownsEditingRange(range) || text.nodeType !== Node.TEXT_NODE || range.startOffset !== 0 ||
                followingSeparator(text.data) !== 'punctuation') return null;

            // The browser may move an outside caret at an immediately adjacent
            // punctuation suffix into the preceding committed span. Find only
            // the actual adjacent token, never across an editing boundary.
            for (let current = text; current && current !== this._el; current = current.parentNode) {
                for (let prev = current.previousSibling; prev; prev = prev.previousSibling) {
                    const edge = this._findEdgeEditableNode(prev, true, true);
                    if (!edge) continue;
                    if (!this._isMentionSpan(edge) ||
                        !edge.hasAttribute('data-mention-id') ||
                        !edge.hasAttribute('data-mention-name') ||
                        edge.textContent !== this._opts.trigger + edge.dataset.mentionName ||
                        this._findAdjacentSeparatorText(edge) !== text ||
                        explicitEditableState(edge) === false) return null;
                    return edge;
                }
                const parent = current.parentNode;
                if (!parent || parent === this._el || this._isBlockBoundaryElement(parent) ||
                    explicitEditableState(parent) === false) break;
            }
            return null;
        }

        _lockNativeMentionBoundary(...spans) {
            // Retire only the adjacent committed tokens as editing targets.
            // Unlike a text marker, this keeps native Undo/Redo offsets intact.
            // The HTML keyword is case-insensitive; the distinct spelling
            // lets cleanup preserve ordinary host edits.
            const locked = [...new Set(spans)].map(span => ({ span, originalEditable: span.getAttribute('contenteditable') }));
            const marker = { locked, timeout: null };
            this._nativeBoundaryMarker = marker;
            for (const { span } of locked) span.setAttribute('contenteditable', 'FALSE');
            return marker;
        }

        _armNativeBoundaryCleanup(marker) {
            // A third-party beforeinput listener can cancel the insertion;
            // clean up even if no native input event follows.
            marker.timeout = setTimeout(() => {
                if (this._nativeBoundaryMarker === marker) {
                    this._clearNativeBoundaryMarker();
                }
            }, 0);
        }

        _insertNativeBoundaryMarker(span, before) {
            const node = document.createTextNode('\u200B');
            if (before) span.before(node);
            else span.after(node);
            const marker = { node, span, before, timeout: null };
            this._nativeBoundaryMarker = marker;
            setCaretAt(node, before ? 0 : 1);
            return marker;
        }

        _clearNativeBoundaryMarker() {
            const marker = this._nativeBoundaryMarker;
            if (!marker) return;
            this._nativeBoundaryMarker = null;
            clearTimeout(marker.timeout);
            if (marker.locked) {
                for (const { span, originalEditable } of marker.locked) {
                    if (span.getAttribute('contenteditable') === 'FALSE') {
                        if (originalEditable === null) span.removeAttribute('contenteditable');
                        else span.setAttribute('contenteditable', originalEditable);
                    }
                }
                return;
            }
            const adjacent = marker.before ? marker.span.previousSibling : marker.span.nextSibling;
            const node = marker.node.isConnected ? marker.node :
                adjacent?.nodeType === Node.TEXT_NODE ? adjacent : null;
            if (!node) return;
            const index = marker.before ? node.data.lastIndexOf('\u200B') : node.data.indexOf('\u200B');
            if (index >= 0) node.deleteData(index, 1);
            if (node.textContent.length === 0) node.remove();
        }

        _captureNativeMentionEdit(span, event, selected = false) {
            // Native beforeinput describes intent, not a committed edit. A
            // later host listener can cancel it. A selected replacement may
            // have identical visible text, so retain its span until input.
            const edit = {
                span, event, text: span.textContent,
                editorText: selected ? this._el.textContent : null,
                lineBreak: selected && ['insertParagraph', 'insertLineBreak'].includes(event.inputType)
                    ? {
                        markup: span.innerHTML,
                        id: span.dataset.mentionId,
                        name: span.dataset.mentionName,
                        tokenId: span.id,
                        existing: new Set(this._el.querySelectorAll('span.mention')),
                    } : null,
                timeout: null,
            };
            this._nativeMentionEdit = edit;
            edit.timeout = setTimeout(() => {
                if (this._nativeMentionEdit === edit) this._nativeMentionEdit = null;
            }, 0);
        }

        _takeNativeMentionEdit() {
            const edit = this._nativeMentionEdit;
            this._nativeMentionEdit = null;
            if (edit) clearTimeout(edit.timeout);
            return edit;
        }

        _retireNativeLineBreakFragments(edit) {
            const lineBreak = edit.lineBreak;
            if (!lineBreak || (this._inDOM(edit.span) && edit.span.innerHTML === lineBreak.markup)) return false;

            // Native paragraph insertion may split a selected inline span
            // and clone its attributes. Retire only the edited span and
            // newly cloned fragments, never another occurrence of its ID.
            for (const fragment of this._el.querySelectorAll('span.mention')) {
                if (!this._ownsEditingNode(fragment)) continue;
                const clone = !lineBreak.existing.has(fragment) && (
                    lineBreak.id !== undefined
                        ? fragment.dataset.mentionId === lineBreak.id && fragment.dataset.mentionName === lineBreak.name &&
                            fragment.textContent !== this._opts.trigger + lineBreak.name
                        : fragment.dataset.mentionId === undefined && (
                            lineBreak.tokenId
                                ? fragment.id === lineBreak.tokenId
                                : fragment.dataset.mentionjsToken === 'true' && fragment.classList.contains('active')
                        )
                );
                if (fragment !== edit.span && !clone) continue;
                if (lineBreak.id === undefined && fragment.id === lineBreak.tokenId) fragment.removeAttribute('id');
                delete fragment.dataset.mentionId;
                delete fragment.dataset.mentionName;
                delete fragment.dataset.mentionjsToken;
                fragment.classList.remove('mention', 'active');
                if (this._mentionSpan === fragment) this._mentionSpan = null;
            }
            if (this._mentionSpan === edit.span) this._mentionSpan = null;
            // Keep the browser's new blocks, BRs, inline wrappers and caret.
            this._closeDropdown(false);
            return true;
        }

        async _onContentEditableInput(e) {
            if (e === this._syntheticInput) return;
            const edit = this._takeNativeMentionEdit();
            if (!this._isUserEditable()) {
                this._clearNativeBoundaryMarker();
                this._closeDropdown(false);
                this._reconcileCommittedContentEditableMentions();
                return;
            }
            // Provisional IME text may contain separators absent from the
            // finalized value. Replacing the token now cancels the IME range.
            if (this._isComposing || e.isComposing) {
                this._compositionChanged = true;
                return;
            }
            this._clearNativeBoundaryMarker();
            this._compositionChanged = false;

            const pendingNativeTrigger = this._nativeTriggerPending;
            const committedCompositionTrigger = e.data === this._opts.trigger &&
                (e.type === 'compositionend' || e.inputType === 'insertCompositionText');
            this._nativeTriggerPending = false;
            if (edit && !edit.event.defaultPrevented &&
                (!e.inputType || e.inputType === edit.event.inputType) &&
                this._retireNativeLineBreakFragments(edit)) return;
            const sel = window.getSelection();
            const span = this._getMentionSpan(sel);

            if (edit && !edit.event.defaultPrevented &&
                (!e.inputType || e.inputType === edit.event.inputType) &&
                this._inDOM(edit.span) && this._ownsEditingNode(edit.span)) {
                // A host can redirect the native edit after beforeinput. If
                // the saved mention is unchanged but other text changed, the
                // previous selection is not proof of an overwritten mention.
                const changed = edit.span.textContent !== edit.text;
                const identicalReplacement = edit.editorText !== null &&
                    sel?.isCollapsed && span === edit.span &&
                    this._el.textContent === edit.editorText;
                if (changed || identicalReplacement) {
                    this._invalidateMentionMetadata(edit.span);
                    edit.span.classList.add('active');
                    this._mentionSpan = edit.span;
                }
            }

            if (!span) {
                if (pendingNativeTrigger || committedCompositionTrigger) {
                    if (this._ui.el || this._mentionSpan) {
                        this._closeDropdown();
                        if (this._destroyed || this._ui.el || this._mentionSpan) return;
                    }
                    const adopted = this._adoptNativeTriggerAtCaret(window.getSelection());
                    if (adopted) {
                        await this._searchForToken('', { span: adopted });
                        return;
                    }
                }
                if (this._ui.el || this._mentionSpan) this._closeDropdown();
                return;
            }

            const text = span.textContent || '';
            // Engines may publish the final composition input on either
            // side of compositionend. Do not start the adopted empty query
            // twice if that final event already refers to the same token.
            if (committedCompositionTrigger && span === this._mentionSpan &&
                text === this._opts.trigger && this._searchSession.currentQuery === '') return;

            // An unrelated input event must not erase a committed mention.
            if (
                span.hasAttribute('data-mention-id') &&
                span.hasAttribute('data-mention-name') &&
                !span.classList.contains('active') &&
                text === this._opts.trigger + span.dataset.mentionName
            ) {
                if (this._mentionSpan && this._mentionSpan !== span) {
                    // Selection may have reached another committed mention
                    // before the queued selectionchange event is delivered.
                    // Do not leave results attached to the previous token.
                    this._closeDropdown();
                }
                return;
            }

            if (!text.startsWith(this._opts.trigger)) {
                this._invalidateMentionMetadata(span);
                this._unwrapMentionSpan(span, sel);
                this._closeDropdown();
                return;
            }

            const query = text.substring(this._opts.trigger.length);
            if (this._queryHasTerminator(query)) {
                // The token ended at whitespace. Keep the typed text, but stop
                // treating it as an unfinished mention or a search context.
                this._invalidateMentionMetadata(span);
                this._unwrapMentionSpan(span, sel);
                this._closeDropdown();
                return;
            }

            this._invalidateMentionMetadata(span);
            span.classList.add('active');
            this._mentionSpan = span;

            await this._searchForToken(query, { span });
        }

        async _handleInputInsideSpan(e, span, sel) {
            if (!this._inDOM(span)) { this._closeDropdown(); return; }

            const isActive = span.classList.contains('active');

            const spanText = span.textContent;
            const cursorInText = this._textOffsetInMention(span, sel);

            const isAtStart = cursorInText === 0;
            const isAtEnd = cursorInText === spanText.length;
            const browserManagedSelectionEdit =
                !sel.isCollapsed &&
                (
                    e.inputType.startsWith('delete') ||
                    [
                        'insertText',
                        'insertCompositionText',
                        'insertFromPaste',
                        'insertFromDrop',
                        'insertReplacementText',
                        'insertParagraph',
                        'insertLineBreak',
                    ].includes(e.inputType)
                );

            if (browserManagedSelectionEdit) {
                this._captureNativeMentionEdit(span, e, true);
                return;
            }

            if (isAtStart) {
                // Cancelling an uncommitted search unwraps the span. Preserve the
                // actual replacement node before performing an adjacent edit.
                const target = this._mentionSpan === span &&
                    !span.hasAttribute('data-mention-id')
                    ? this._unwrapMentionSpan(span, sel)
                    : span;
                this._closeDropdown();

                const manuallyInsertedText =
                    ['insertText', 'insertReplacementText'].includes(e.inputType) &&
                    typeof e.data === 'string' &&
                    e.data.length > 0;

                if (manuallyInsertedText) {
                    if (!e.cancelable) return;
                    e.preventDefault();
                    const tn = document.createTextNode(e.data);
                    target.parentNode.insertBefore(tn, target);
                    setCaretAt(tn, e.data.length);
                    this._dispatchContentEditableInput(e.inputType, e.data);
                    return;
                }

                if (e.inputType === 'deleteContentBackward') {
                    if (!e.cancelable) return;
                    e.preventDefault();
                    if (this._backspaceBeforeSpan(target, sel)) {
                        this._dispatchContentEditableInput(e.inputType);
                    }
                    return;
                }

                if (e.inputType === 'deleteContentForward') {
                    if (!e.cancelable) return;
                    e.preventDefault();
                    if (this._deleteForwardInSpan(target, spanText)) {
                        this._dispatchContentEditableInput(e.inputType);
                    }
                    return;
                }

                // Paste/drop and other browser-managed edits must not be swallowed.
                // Native input will reconcile the resulting DOM.
                return;
            }

            if (isAtEnd && !isActive) {
                if (
                    ['insertText', 'insertReplacementText'].includes(e.inputType) &&
                    typeof e.data === 'string' &&
                    e.data.length > 0
                ) {
                    if (!e.cancelable) return;
                    e.preventDefault();
                    const next = span.nextSibling;
                    if (next?.nodeType === Node.TEXT_NODE) {
                        next.textContent = e.data + next.textContent;
                        setCaretAt(next, e.data.length);
                    } else {
                        const char = e.data === ' ' ? '\u00A0' : e.data;
                        const tn = document.createTextNode(char);
                        span.after(tn);
                        setCaretAt(tn, char.length);
                    }
                    this._dispatchContentEditableInput(e.inputType, e.data);
                    return;
                }
                if (e.inputType === 'deleteContentForward') {
                    if (!e.cancelable) return;
                    e.preventDefault();
                    if (this._deleteForwardAfterNode(span)) {
                        this._dispatchContentEditableInput(e.inputType);
                    }
                    return;
                }
            }

            if (e.inputType === 'insertLineBreak' || e.inputType === 'insertParagraph') {
                if (!e.cancelable) return;
                e.preventDefault();
                if (isActive && this._searchSession.items.length > 0) return;

                const unfinished = this._hasPendingUncommittedToken(span);
                span.classList.remove('active');
                // Unwrapping maps an inside endpoint to the replacement text.
                // A native outside Range may instead move before that text.
                if (unfinished) setCaretAt(span, span.childNodes.length);
                else setCaretAfterNode(span);
                this._closeDropdown();
                if (this._insertBr(window.getSelection(), unfinished)) {
                    this._dispatchContentEditableInput(e.inputType);
                }
                return;
            }

            if (e.inputType === 'deleteContentBackward') {
                if (!e.cancelable) return;
                const offset = cursorInText ?? spanText.length;

                if (spanText === this._opts.trigger) {
                    e.preventDefault();
                    const range = removeNodeAndLocateCaret(span, true);
                    if (this._mentionSpan === span) this._mentionSpan = null;
                    this._closeDropdown();
                    sel.removeAllRanges();
                    sel.addRange(range);

                    this._dispatchContentEditableInput(e.inputType);
                    return;
                }

                // Backspace over the trigger char → unwrap to plain text.
                if (offset === this._opts.trigger.length && spanText.startsWith(this._opts.trigger)) {
                    e.preventDefault();
                    const tn = document.createTextNode(
                        spanText.substring(this._opts.trigger.length)
                    );
                    span.parentNode.insertBefore(tn, span);
                    span.remove();
                    this._closeDropdown();
                    setCaretAt(tn, 0);
                    this._dispatchContentEditableInput(e.inputType);
                    return;
                }

                const removal = removeGraphemeBefore(spanText, offset);
                const newText = removal.text;
                if (!this._deleteMentionGrapheme(e, span, spanText, removal)) return;
                if (!this._dispatchContentEditableInput(e.inputType)) return;

                if (!isActive) span.classList.add('active');
                this._mentionSpan = span;

                await this._searchForToken(newText.substring(this._opts.trigger.length), { span });
                return;
            }

            if (e.inputType === 'deleteContentForward') {
                if (!e.cancelable) return;
                const offset = cursorInText ?? spanText.length;

                // At end of span → delete next sibling content.
                if (offset >= spanText.length) {
                    e.preventDefault();
                    if (this._deleteForwardAfterNode(span)) {
                        this._dispatchContentEditableInput(e.inputType);
                    }
                    return;
                }

                const removal = removeGraphemeAt(spanText, offset);
                const newText = removal.text;

                if (newText.length === 0) {
                    e.preventDefault();
                    this._invalidateMentionMetadata(span);
                    const range = removeNodeAndLocateCaret(span);
                    if (this._mentionSpan === span) this._mentionSpan = null;
                    this._closeDropdown();
                    sel.removeAllRanges();
                    sel.addRange(range);

                    this._dispatchContentEditableInput(e.inputType);
                    return;
                }

                // Deleted the trigger character → unwrap to plain text.
                if (
                    offset < this._opts.trigger.length &&
                    !newText.startsWith(this._opts.trigger)
                ) {
                    e.preventDefault();
                    this._invalidateMentionMetadata(span);
                    const tn = document.createTextNode(newText);
                    span.parentNode.insertBefore(tn, span);
                    span.remove();
                    this._closeDropdown();
                    setCaretAt(tn, 0);
                    this._dispatchContentEditableInput(e.inputType);
                    return;
                }

                if (!this._deleteMentionGrapheme(e, span, spanText, removal)) return;
                if (!this._dispatchContentEditableInput(e.inputType)) return;

                if (!isActive) span.classList.add('active');
                this._mentionSpan = span;

                await this._searchForToken(newText.substring(this._opts.trigger.length), { span });
                return;
            }

            if (e.inputType === 'insertText' && e.data) {
                // Let input reconcile the actual native mutation. Do not
                // invalidate metadata or search for a predicted edit.
                this._captureNativeMentionEdit(span, e);
            }
        }

        async _onContentEditableKeydown(e) {
            if (!this._isUserEditable()) {
                if (this._ui.el || this._mentionSpan) this._closeDropdown(false);
                return;
            }
            // Do not intercept Enter, Escape or arrows while an IME owns the keys.
            if (e.defaultPrevented || e.isComposing || this._isComposing || e.keyCode === 229 || isHostShortcut(e)) return;
            const sel = window.getSelection();
            const span = this._getMentionSpan(sel);

            // Selectionchange is asynchronous in browsers. Keyboard
            // navigation and commit must not use a former token when the
            // caret has already moved elsewhere in the editor.
            if (this._ui.el && !this._isCurrentContentEditableToken(sel, span)) {
                this._closeDropdown();
                return;
            }

            if (e.key === 'Escape' && (this._ui.el || this._mentionSpan)) {
                e.preventDefault();
                this._closeDropdown();
                return;
            }

            if (e.key === 'Enter') {
                // A noncollapsed range is a native replacement, not a
                // request to commit a suggestion or move after a saved span.
                if (sel && !sel.isCollapsed) return;
                // A pending query has no visible result to accept. Let the
                // native linebreak intent reach beforeinput, including host
                // cancellation, rather than swallowing the editing key.
                if (this._hasPendingUncommittedToken(span)) return;
                if (span?.classList.contains('active') || this._ui.el) {
                    e.preventDefault();
                    if (this._searchSession.items.length > 0) {
                        this._commitMention(this._searchSession.items[this._selectedIndex]);
                    } else {
                        if (span) span.classList.remove('active');
                        this._closeDropdown();
                    }
                    return;
                }

                if (span) {
                    // A zero text offset is the same caret position as the
                    // outside boundary before a saved mention. Let native
                    // beforeinput handle it (including host cancellation and
                    // the distinction between Enter and Shift+Enter).
                    if (span.hasAttribute('data-mention-id') &&
                        span.hasAttribute('data-mention-name') &&
                        span.textContent === this._opts.trigger + span.dataset.mentionName &&
                        this._textOffsetInMention(span, sel) === 0) return;
                    e.preventDefault();
                    setCaretAfterNode(span);
                    if (this._insertBr(window.getSelection())) {
                        this._dispatchContentEditableInput('insertParagraph');
                    }
                    return;
                }
            }

            if (!this._ui.el) return;

            this._handleNavigationKey(e, (data) => this._commitMention(data));
        }

        _handleNavigationKey(e, onSelect) {
            if (e.key === 'Tab' && e.shiftKey) {
                this._closeDropdown();
                return;
            }

            const max = this._searchSession.items.length - 1;

            if (max < 0) {
                if (e.key === 'ArrowDown' && this._searchSession.nextPageUrl) {
                    e.preventDefault();
                    this._maybeLoadMore();
                } else if (e.key === 'Escape') {
                    e.preventDefault();
                    this._closeDropdown();
                }
                return;
            }

            switch (e.key) {
                case 'ArrowDown':
                    e.preventDefault();
                    this._selectedIndex = Math.min(this._selectedIndex + 1, max);
                    this._ui.updateSelection(this._selectedIndex);
                    this._syncActiveDescendant();
                    this._ui.scrollToActive(this._selectedIndex);
                    this._maybeLoadMore();
                    break;
                case 'ArrowUp':
                    e.preventDefault();
                    this._selectedIndex = Math.max(this._selectedIndex - 1, 0);
                    this._ui.updateSelection(this._selectedIndex);
                    this._syncActiveDescendant();
                    this._ui.scrollToActive(this._selectedIndex);
                    break;
                case 'Enter':
                case 'Tab':
                    e.preventDefault();
                    if (this._searchSession.items[this._selectedIndex]) {
                        onSelect(this._searchSession.items[this._selectedIndex]);
                    }
                    break;
                case 'Escape':
                    e.preventDefault();
                    this._closeDropdown();
                    break;
            }
        }

        _commitMention(data) {
            if (this._isComposing) return;
            if (this._isTextarea) {
                this._commitTextareaMention(data);
            } else {
                if (!this._isCurrentContentEditableToken()) {
                    this._closeDropdown();
                    return;
                }
                this._commitSpanMention(data);
            }
        }

        _commitTextareaMention(data) {
            if (!this._currentTextareaToken()) {
                this._closeDropdown();
                return;
            }

            const mentionText = textareaMentionText(this._opts.trigger, data.name);
            const before = this._el.value.substring(0, this._mentionStart);
            const after = this._el.value.substring(this._mentionEnd);
            const separatorKind = followingSeparator(after);
            const separator = separatorKind === 'missing' ? ' ' : '';

            this._el.value = before + mentionText + separator + after;
            this._textareaMentions.replaceRange(
                this._mentionStart,
                this._mentionEnd,
                mentionText.length + separator.length,
                {
                    id: data.id,
                    name: data.name,
                    start: this._mentionStart,
                    end: this._mentionStart + mentionText.length,
                }
            );
            this._textareaMentions.acknowledge(this._el.value);

            const newPos = this._mentionStart + mentionText.length +
                (separatorKind === 'space' ? 1 : separator.length);
            this._el.setSelectionRange(newPos, newPos);
            this._el.focus();
            this._closeDropdown();

            this._dispatchTextareaInput();
            this._fireSelect(data);
        }

        _commitSpanMention(data) {
            const span = this._mentionSpan;
            if (!span || !this._inDOM(span)) return;

            span.textContent = this._opts.trigger + data.name;
            span.classList.remove('active');
            span.dataset.mentionjsToken = 'true';
            span.dataset.mentionId = String(data.id);
            span.dataset.mentionName = data.name;
            span.removeAttribute('id');

            const nextText = this._findAdjacentSeparatorText(span);
            const separatorKind = followingSeparator(nextText?.textContent ?? '');

            if (separatorKind === 'space') {
                setCaretAt(nextText, 1);
            } else if (separatorKind === 'punctuation') {
                // Place the caret before punctuation, even inside inline formatting.
                setCaretAt(nextText, 0);
            } else {
                const space = document.createTextNode('\u00A0');
                span.after(space);
                setCaretAt(space, 1);
            }

            this._closeDropdown();
            this._dispatchContentEditableInput(
                'insertReplacementText',
                this._opts.trigger + data.name
            );
            this._fireSelect(data);
        }

        _notifyProgrammaticChange(inputType, data = null) {
            if (this._destroyed || !this._opts.emitInputOnProgrammaticChange) return;

            if (this._isTextarea) {
                this._dispatchTextareaInput();
            } else {
                this._dispatchContentEditableInput(inputType, data);
            }
        }

        _dispatchSyntheticInput(event) {
            // An earlier listener may dispatch another edit before this event
            // reaches us, or stop propagation of the original event entirely.
            const previous = this._syntheticInput;
            this._syntheticInput = event;
            try {
                this._el.dispatchEvent(event);
            } finally {
                this._syntheticInput = previous;
            }
        }

        _dispatchTextareaInput() {
            try {
                this._dispatchSyntheticInput(new Event('input', { bubbles: true }));
            } finally {
                this._textareaMentions.reconcile(this._el);
            }
        }

        _dispatchContentEditableInput(inputType = '', data = null) {
            let event;
            try {
                event = new InputEvent('input', { bubbles: true, inputType, data });
            } catch (_) {
                event = new Event('input', { bubbles: true });
            }
            // A listener can edit this very span and start a newer search.
            const requestId = this._searchSession.requestId;
            this._dispatchSyntheticInput(event);
            this._reconcileCommittedContentEditableMentions();
            return !this._destroyed && this._searchSession.requestId === requestId;
        }

        _reconcileCommittedContentEditableMentions() {
            // A host input or selection callback can release this instance
            // and install another with a different trigger. The retired
            // instance must never interpret the replacement's saved IDs.
            const ownsHost = () => !this._destroyed && activeInstances.get(this._el) === this;
            if (!ownsHost()) return;

            const selection = window.getSelection();
            const committed = Array.from(
                this._el.querySelectorAll(
                    'span.mention[data-mention-id][data-mention-name]'
                )
            );

            committed.forEach((span) => {
                if (!ownsHost() || !this._ownsEditingNode(span.parentElement, { includeReadOnly: true })) return;
                const expected = this._opts.trigger + span.dataset.mentionName;
                if (span.textContent === expected) return;

                delete span.dataset.mentionId;
                delete span.dataset.mentionName;
                delete span.dataset.mentionjsToken;
                span.classList.remove('mention', 'active');

                if (span.isConnected) this._unwrapMentionSpan(span, selection);
            });
        }

        _fireSelect(data) {
            try {
                if (typeof this._opts.onMentionSelect === 'function') {
                    const result = this._opts.onMentionSelect({ id: data.id, name: data.name });
                    observeIgnoredResult(result, error => warnSafely('MentionJS: onMentionSelect failed', error));
                }
            } finally {
                if (this._isTextarea) {
                    this._textareaMentions.reconcile(this._el);
                } else {
                    this._reconcileCommittedContentEditableMentions();
                }
            }
        }

        // ─────────────────────────────────────────────
        // ContentEditable utilities
        // ─────────────────────────────────────────────

        // DOM containment also includes independent editing hosts nested
        // behind a contenteditable=false boundary.
        _ownsEditingNode(node, { includeReadOnly = false } = {}) {
            // A read-only wrapper can still contain this host's saved tokens.
            let editableInside = false;
            for (let current = node; current; current = current.parentElement) {
                if (current === this._el) return true;
                const state = explicitEditableState(current);
                if (state === false && (!includeReadOnly || editableInside)) return false;
                if (state) editableInside = true;
            }
            return false;
        }

        _ownsEditingRange(range) {
            return this._ownsEditingNode(range.startContainer) &&
                (range.collapsed || this._ownsEditingNode(range.endContainer));
        }

        _isMentionSpan(span) {
            if (!(span instanceof HTMLElement) || !span.matches('span.mention')) return false;
            return span.dataset.mentionjsToken === 'true' ||
                (span.hasAttribute('data-mention-id') && span.hasAttribute('data-mention-name'));
        }

        _getMentionSpan(sel) {
            if (!sel || sel.rangeCount === 0) return null;

            const range = sel.getRangeAt(0);
            const findSpan = (node) => {
                const element = node.nodeType === Node.ELEMENT_NODE ? node : node.parentElement;
                const span = element?.closest?.('span.mention') ?? null;
                return span && this._ownsEditingNode(span.parentElement) && this._isMentionSpan(span) ? span : null;
            };

            const startSpan = findSpan(range.startContainer);
            const endSpan = findSpan(range.endContainer);

            return startSpan && startSpan === endSpan ? startSpan : null;
        }

        _invalidateMentionMetadata(span) {
            span.dataset.mentionjsToken = 'true';
            delete span.dataset.mentionId;
            delete span.dataset.mentionName;
        }

        _textOffsetInMention(span, sel) {
            if (!sel?.rangeCount) return null;
            const range = sel.getRangeAt(0);
            const container = range.startContainer;
            if (container !== span && !span.contains(container)) return null;

            // An Element-node boundary offset counts children, not UTF-16
            // characters. A Range measures the same text coordinates for
            // text nodes, element boundaries, and nested formatted nodes.
            const prefix = document.createRange();
            prefix.selectNodeContents(span);
            prefix.setEnd(container, range.startOffset);
            return prefix.toString().length;
        }

        _deleteMentionGrapheme(event, span, previousText, removal) {
            // The grapheme was located in flattened UTF-16 text. Map that
            // interval to the actual text nodes before modifying any of them.
            // Replacing only firstChild with the full new text duplicates
            // later children; replacing the whole span discards formatting.
            const count = previousText.length - removal.text.length;
            const start = removal.offset;
            const end = start + count;
            const walker = document.createTreeWalker(span, window.NodeFilter.SHOW_TEXT);
            const edits = [];
            let position = 0;
            let planned = 0;
            for (let node = walker.nextNode(); node && position < end; node = walker.nextNode()) {
                const next = position + node.length;
                const from = Math.max(start, position);
                const to = Math.min(end, next);
                if (from < to) {
                    if (!this._ownsEditingNode(node)) break;
                    edits.push({ node, offset: from - position, count: to - from });
                    planned += to - from;
                }
                position = next;
            }

            // Do not partially mutate an interval crossing another editing
            // host or a non-editable subtree. Reconcile native input instead.
            if (count <= 0 || planned !== count) {
                this._captureNativeMentionEdit(span, event);
                return false;
            }

            event.preventDefault();
            this._invalidateMentionMetadata(span);
            for (const edit of edits) edit.node.deleteData(edit.offset, edit.count);
            const first = edits[0];
            setCaretAt(first.node, first.offset);
            return true;
        }

        _unwrapMentionSpan(span, sel = window.getSelection()) {
            const text = span.textContent || '';
            const selectedRange = sel?.rangeCount ? sel.getRangeAt(0) : null;
            const inside = (node) => !!node && (node === span || span.contains(node));
            const textOffset = (node, offset) => {
                const prefix = document.createRange();
                prefix.selectNodeContents(span);
                prefix.setEnd(node, offset);
                return Math.min(prefix.toString().length, text.length);
            };

            // Capture both ends before replacing the element. Native Range
            // retargeting may otherwise collapse a cross-boundary selection.
            const captured = selectedRange && {
                startNode: selectedRange.startContainer,
                startOffset: selectedRange.startOffset,
                endNode: selectedRange.endContainer,
                endOffset: selectedRange.endOffset,
                startInside: inside(selectedRange.startContainer),
                endInside: inside(selectedRange.endContainer),
            };
            if (captured?.startInside) {
                captured.startOffset = textOffset(captured.startNode, captured.startOffset);
            }
            if (captured?.endInside) {
                captured.endOffset = textOffset(captured.endNode, captured.endOffset);
            }
            const endpoints = selectedRange && sel.anchorNode && sel.focusNode && {
                anchorNode: sel.anchorNode,
                anchorOffset: sel.anchorOffset,
                focusNode: sel.focusNode,
                focusOffset: sel.focusOffset,
                anchorInside: inside(sel.anchorNode),
                focusInside: inside(sel.focusNode),
            };
            if (endpoints?.anchorInside) {
                endpoints.anchorOffset = textOffset(endpoints.anchorNode, endpoints.anchorOffset);
            }
            if (endpoints?.focusInside) {
                endpoints.focusOffset = textOffset(endpoints.focusNode, endpoints.focusOffset);
            }

            const textNode = document.createTextNode(text);
            span.replaceWith(textNode);

            if (captured && (captured.startInside || captured.endInside)) {
                const range = document.createRange();
                range.setStart(
                    captured.startInside ? textNode : captured.startNode,
                    captured.startOffset
                );
                range.setEnd(
                    captured.endInside ? textNode : captured.endNode,
                    captured.endOffset
                );
                let restored = false;
                if (endpoints && typeof sel.setBaseAndExtent === 'function') {
                    try {
                        // Preserve the original anchor/focus direction, including
                        // backwards selections extended with Shift + Arrow.
                        sel.setBaseAndExtent(
                            endpoints.anchorInside ? textNode : endpoints.anchorNode,
                            endpoints.anchorOffset,
                            endpoints.focusInside ? textNode : endpoints.focusNode,
                            endpoints.focusOffset
                        );
                        restored = true;
                    } catch (_) {
                        // A stale external selection endpoint may have been
                        // removed by another editor; use a normalized range.
                    }
                }
                if (!restored) {
                    sel.removeAllRanges();
                    sel.addRange(range);
                }
            }

            if (this._mentionSpan === span) this._mentionSpan = null;
            return textNode;
        }

        _findEdgeTextNode(node, fromEnd) {
            if (!node) return null;
            if (explicitEditableState(node) === false) return null;
            // Empty text nodes are not an editable character or separator.
            if (node.nodeType === Node.TEXT_NODE) {
                return node.textContent.length ? node : null;
            }
            if (node.nodeType !== Node.ELEMENT_NODE) return null;

            const children = node.childNodes;
            if (fromEnd) {
                for (let i = children.length - 1; i >= 0; i--) {
                    const found = this._findEdgeTextNode(children[i], true);
                    if (found) return found;
                }
            } else {
                for (let i = 0; i < children.length; i++) {
                    const found = this._findEdgeTextNode(children[i], false);
                    if (found) return found;
                }
            }

            return null;
        }

        _findAdjacentSeparatorText(mention) {
            const edge = this._followingInlineEdge(mention);
            return edge?.nodeType === Node.TEXT_NODE ? edge : null;
        }

        _followingInlineEdge(node) {
            // Range.insertNode can leave empty text siblings. Continue through
            // inline formatting, but not past a visible unit or editing boundary.
            for (let current = node; current && current !== this._el; current = current.parentNode) {
                for (let next = current.nextSibling; next; next = next.nextSibling) {
                    const edge = this._findEdgeEditableNode(next, false, true);
                    if (edge) return edge;
                }
                const parent = current.parentElement;
                if (!parent || parent === this._el || this._isBlockBoundaryElement(parent) ||
                    explicitEditableState(parent) === false) break;
            }
            return null;
        }

        // Boundary operations must stop at the nearest visible editing unit.
        // Text-only traversal skips <br> and can target a mention past a break.
        _findEdgeEditableNode(node, fromEnd, stopAtBlock = false) {
            if (!node) return null;
            if (this._isMentionSpan(node)) return node;
            if (node.nodeType === Node.TEXT_NODE) {
                return node.textContent.length ? node : null;
            }
            if (node.nodeType !== Node.ELEMENT_NODE) return null;
            if (node.tagName === 'BR' || explicitEditableState(node) === false ||
                (stopAtBlock && (this._isBlockBoundaryElement(node) ||
                    node.matches('img, input, video, audio, canvas, svg, iframe, object, embed, select, textarea')))) return node;

            const children = node.childNodes;
            if (fromEnd) {
                for (let i = children.length - 1; i >= 0; i--) {
                    const found = this._findEdgeEditableNode(children[i], true, stopAtBlock);
                    if (found) return found;
                }
            } else {
                for (let i = 0; i < children.length; i++) {
                    const found = this._findEdgeEditableNode(children[i], false, stopAtBlock);
                    if (found) return found;
                }
            }
            return null;
        }

        _edgeMention(node, fromEnd) {
            const edge = this._findEdgeEditableNode(node, fromEnd);
            return this._isMentionSpan(edge) ? edge : null;
        }

        _deleteEdgeCharacter(node, fromEnd) {
            const edge = this._findEdgeEditableNode(node, fromEnd);
            if (!edge || this._isMentionSpan(edge)) return false;

            if (edge.nodeType === Node.ELEMENT_NODE && edge.tagName === 'BR') {
                edge.remove();
                return true;
            }
            if (edge.nodeType === Node.TEXT_NODE) {
                const text = edge.textContent;
                const removal = fromEnd
                    ? removeGraphemeBefore(text, text.length)
                    : removeGraphemeAt(text, 0);

                edge.textContent = removal.text;
                if (edge.textContent.length === 0) edge.remove();
                return removal.text !== text;
            }
            return false;
        }

        _isBlockBoundaryElement(node) {
            if (!(node instanceof Element)) return false;
            if (node.tagName === 'BR') return true;

            const blockTags = new Set([
                'ADDRESS', 'ARTICLE', 'ASIDE', 'BLOCKQUOTE', 'DD', 'DIV', 'DL', 'DT',
                'FIELDSET', 'FIGCAPTION', 'FIGURE', 'FOOTER', 'FORM', 'H1', 'H2',
                'H3', 'H4', 'H5', 'H6', 'HEADER', 'HR', 'LI', 'MAIN', 'NAV', 'OL',
                'P', 'PRE', 'SECTION', 'TABLE', 'UL',
            ]);
            if (blockTags.has(node.tagName)) return true;

            const display = window.getComputedStyle(node).display;
            return display === 'block' ||
                display === 'list-item' ||
                display === 'table' ||
                display === 'flex' ||
                display === 'grid' ||
                display === 'flow-root' ||
                display.startsWith('table-');
        }

        _charBeforeCaret(sel) {
            if (!sel || sel.rangeCount === 0) return null;

            const range = sel.getRangeAt(0);
            const container = range.startContainer;
            const offset = range.startOffset;

            if (container.nodeType === Node.TEXT_NODE && offset > 0) {
                return container.textContent[offset - 1];
            }

            if (container.nodeType === Node.ELEMENT_NODE && offset > 0) {
                const prev = container.childNodes[offset - 1];
                if (this._isBlockBoundaryElement(prev)) return '\n';

                const edge = this._findEdgeEditableNode(prev, true);
                if (edge?.tagName === 'BR') return '\n';
                const textNode = this._findEdgeTextNode(edge, true);
                if (textNode?.textContent?.length) return textNode.textContent.slice(-1);
            }

            let current = container;
            while (current && current !== this._el) {
                const prev = current.previousSibling;
                if (prev) {
                    if (this._isBlockBoundaryElement(prev)) return '\n';

                    const edge = this._findEdgeEditableNode(prev, true);
                    if (edge?.tagName === 'BR') return '\n';
                    const textNode = this._findEdgeTextNode(edge, true);
                    if (textNode?.textContent?.length) return textNode.textContent.slice(-1);
                }

                const parent = current.parentNode;
                if (!parent) break;
                if (parent !== this._el && this._isBlockBoundaryElement(parent)) return '\n';
                current = parent;
            }

            return null;
        }

        _canInsertMentionHere(sel) {
            const charBefore = this._charBeforeCaret(sel);
            return charBefore === null || /[\s\u00A0]/.test(charBefore);
        }

        _isHyperlinkEdge(sel) {
            if (!sel.isCollapsed) return false;
            const { startContainer: container, startOffset: offset } = sel.getRangeAt(0);
            const element = container.nodeType === Node.ELEMENT_NODE ? container : container.parentElement;
            const link = element?.closest('a[href]');
            if (!link || link === this._el || !this._ownsEditingNode(link)) return false;

            const noContent = (node, direction) => {
                while (node?.nodeType === Node.TEXT_NODE && node.length === 0) node = node[direction];
                return !node;
            };
            // Range insertions can leave empty text siblings at a visual edge.
            const isText = container.nodeType === Node.TEXT_NODE;
            let atStart = isText ? offset === 0 : noContent(container.childNodes[offset - 1], 'previousSibling');
            let atEnd = isText ? offset === container.length : noContent(container.childNodes[offset], 'nextSibling');
            for (let node = container; node !== link && (atStart || atEnd); node = node.parentNode) {
                atStart &&= noContent(node.previousSibling, 'previousSibling');
                atEnd &&= noContent(node.nextSibling, 'nextSibling');
            }
            return atStart || atEnd;
        }

        _adoptNativeTriggerAtCaret(sel) {
            if (!sel?.isCollapsed || !sel.rangeCount || !this._isHostFocused() ||
                !this._ownsEditingRange(sel.getRangeAt(0))) return null;
            const node = sel.anchorNode;
            const offset = sel.anchorOffset;
            const trigger = this._opts.trigger;
            if (node?.nodeType !== Node.TEXT_NODE || offset < trigger.length ||
                node.textContent.slice(offset - trigger.length, offset) !== trigger) {
                return null;
            }

            const boundary = document.createRange();
            boundary.setStart(node, offset - trigger.length);
            boundary.collapse(true);
            const before = this._charBeforeCaret({
                rangeCount: 1,
                getRangeAt: () => boundary,
            });
            if (before !== null && !/[\s\u00A0]/u.test(before)) return null;

            const range = document.createRange();
            range.setStart(node, offset - trigger.length);
            range.setEnd(node, offset);
            range.deleteContents();

            const span = createElement('span', 'mention active');
            span.dataset.mentionjsToken = 'true';
            span.id = 'mjs-' + this._instanceId + '-' + (++this._mentionCounter);
            span.textContent = trigger;
            range.insertNode(span);
            setCaretAt(span.firstChild, trigger.length);
            this._mentionSpan = span;
            return span;
        }

        _insertMentionSpan(sel) {
            const range = sel.getRangeAt(0);
            range.deleteContents();

            const span = createElement('span', 'mention active');
            span.dataset.mentionjsToken = 'true';
            span.id = 'mjs-' + this._instanceId + '-' + (++this._mentionCounter);
            span.appendChild(document.createTextNode(this._opts.trigger));
            range.insertNode(span);

            setCaretAt(span.firstChild, this._opts.trigger.length);
            return span;
        }

        _backspaceBeforeSpan(span, sel) {
            const prev = span.previousSibling;

            if (prev?.nodeType === Node.TEXT_NODE && prev.textContent.length > 0) {
                const text = prev.textContent;
                const removal = removeGraphemeBefore(text, text.length);
                prev.textContent = removal.text;
                if (prev.textContent.length === 0) prev.remove();
                setCaretBeforeNode(span);
                return removal.text !== text;
            }

            const priorMention = this._edgeMention(prev, true);
            if (priorMention) {
                // Match the normal adjacent-mention behavior even if formatting
                // elements are between the active caret and the previous token.
                priorMention.classList.add('active');
                const lastText = this._findEdgeTextNode(priorMention, true);
                if (lastText) setCaretAt(lastText, lastText.textContent.length);
                else setCaretAt(priorMention, priorMention.childNodes.length);
                this._mentionSpan = priorMention;
                const query = priorMention.textContent.substring(this._opts.trigger.length);
                void this._searchForToken(query, { span: priorMention });
                return false;
            }

            if (prev) {
                const changed = this._deleteEdgeCharacter(prev, true);
                setCaretBeforeNode(span);
                return changed;
            }

            return false;
        }

        // Forward delete at left edge of span — deletes the trigger character.
        _deleteForwardInSpan(span, spanText) {
            if (spanText === this._opts.trigger) {
                const range = removeNodeAndLocateCaret(span);
                const selection = window.getSelection();
                selection.removeAllRanges();
                selection.addRange(range);
            } else {
                const remaining = spanText.substring(this._opts.trigger.length);
                const tn = document.createTextNode(remaining);
                span.parentNode.insertBefore(tn, span);
                span.remove();
                setCaretAt(tn, 0);
            }

            return true;
        }

        // Delete the first character of the next sibling after a node.
        _deleteForwardAfterNode(node) {
            const next = node.nextSibling;
            if (!next) return false;

            const nextMention = this._edgeMention(next, false);
            if (nextMention) {
                // Forward delete already treats a directly adjacent mention as
                // atomic. Preserve that rule through formatting wrappers too.
                nextMention.remove();
                return true;
            }

            return this._deleteEdgeCharacter(next, false);
        }

        _hasPendingUncommittedToken(span) {
            return span === this._mentionSpan && span?.classList.contains('active') &&
                this._searchSession.items.length === 0 && !this._ui.el?.classList.contains('active') &&
                !(span.hasAttribute('data-mention-id') && span.hasAttribute('data-mention-name'));
        }

        _hasFollowingInlineContent(node) {
            const edge = this._followingInlineEdge(node);
            return !!edge && (edge.tagName === 'BR' || !this._isBlockBoundaryElement(edge));
        }

        _insertBr(sel, ensureTrailingCaret = false) {
            if (!sel.rangeCount) return false;

            const range = sel.getRangeAt(0);
            range.deleteContents();
            const br = document.createElement('br');
            range.insertNode(br);
            // At the end of an editing line, a lone BR can leave native
            // typing before the break. A terminal placeholder permits the
            // next character to enter the new line without an extra break.
            if (ensureTrailingCaret && !this._hasFollowingInlineContent(br)) {
                br.after(document.createElement('br'));
            }
            range.setStartAfter(br);
            range.collapse(true);
            sel.removeAllRanges();
            sel.addRange(range);
            return true;
        }

        _queryHasTerminator(query) {
            // In multi-word mode, spaces (including contenteditable's NBSP)
            // are part of a person's name; line and tab breaks still end it.
            return this._opts.allowSpacesInQuery
                ? /[\r\n\t\f\v]/u.test(query)
                : /\s/u.test(query);
        }

        _normalizeQuery(query) {
            // Chrome inserts NBSP into contenteditable when a user types a
            // space. Search adapters should always receive an ordinary space.
            return this._opts.allowSpacesInQuery
                ? query.replace(/\u00A0/gu, ' ')
                : query;
        }

        _findTokenAtCursor(text, position) {
            if (!this._isTextareaEditable()) return null;
            const before = text.substring(0, position);
            const triggerIdx = before.lastIndexOf(this._opts.trigger);

            if (triggerIdx === -1) return null;
            if (triggerIdx > 0 && !/\s/.test(text[triggerIdx - 1])) return null;

            // A saved mention keeps its original trigger and may even
            // contain another trigger in its display name. It is not a
            // new query just because the user types beside it. Reconcile
            // externally assigned textarea values before checking identity.
            this._textareaMentions.sync(this._el);
            if (this._textareaMentions.containsTrigger(triggerIdx)) return null;

            const triggerEnd = triggerIdx + this._opts.trigger.length;
            const query = before.substring(triggerEnd);
            if (this._queryHasTerminator(query)) return null;
            if (triggerEnd + query.length !== position) return null;

            // The query ends at the caret, but accepting a result must
            // replace the whole token, including characters after the caret.
            let end = position;
            const delimiter = this._opts.allowSpacesInQuery
                ? /[\r\n\t\f\v,;!?]/u
                : /[\s,;!?]/u;
            while (end < text.length && !delimiter.test(text[end])) {
                // Two mentions separated by a space remain separate tokens.
                if (text.startsWith(this._opts.trigger, end) &&
                    end > triggerEnd && /\s/u.test(text[end - 1])) break;
                end++;
            }

            return { start: triggerIdx, end, query: this._normalizeQuery(query) };
        }

        _openDropdownForSpan(items, span) {
            if (this._mentionSpan !== span) return;
            if (!this._isCurrentContentEditableToken()) {
                if (!this._isComposing) this._closeDropdown();
                return;
            }
            this._openDropdown(items);
        }

        _isCurrentContentEditableToken(sel = window.getSelection(), span = this._getMentionSpan(sel)) {
            if (!this._isUserEditable() || !sel?.isCollapsed || !this._inDOM(span) || span !== this._mentionSpan) return false;
            const text = span.textContent;
            const query = text.slice(this._opts.trigger.length);
            return text.startsWith(this._opts.trigger) && !this._queryHasTerminator(query) &&
                this._normalizeQuery(query) === this._searchSession.currentQuery;
        }

        _openDropdown(items) {
            if (!this._el.isConnected) {
                this._closeDropdown();
                return;
            }

            const isNew = !this._ui.el;
            if (isNew) {
                const mounted = this._ui.mount(this._isTextarea ? 'textarea' : 'contenteditable');
                this._bindDropdownEvents();
                this._bindScrollResize();
                if (this._destroyed || this._ui.el !== mounted) return;
                this._bindSelectionChange();
            }

            const dropdown = this._ui.el;
            const requestId = this._searchSession.requestId;
            this._ui.hide();
            this._selectedIndex = 0;
            this._ui.render(items, 0);
            // Custom renderers can synchronously trigger another input.
            if (this._destroyed || this._ui.el !== dropdown || requestId !== this._searchSession.requestId) return;
            this._syncResizeTargets();
            if (this._destroyed || this._ui.el !== dropdown || requestId !== this._searchSession.requestId) return;
            if (!this._isUserEditable()) {
                this._closeDropdown();
                return;
            }
            // A fresh query selects its first result. Start at the top even
            // when the same scrolling element (or cached rows) was reused.
            dropdown.scrollTop = 0;
            this._setExpanded(true);
            this._syncActiveDescendant();
            this._repositionDropdown();
        }

        _closeDropdown(preserveSelection = true) {
            this._resetDropdown(preserveSelection);
            // Abort observers can synchronously close or start a search.
            this._searchSession.cancel();
        }

        _resetDropdown(preserveSelection = true) {
            this._takeNativeMentionEdit();
            this._nativeTriggerPending = false;
            this._setExpanded(false);

            this._unbindDropdownEvents();
            this._unbindScrollResize();
            this._unbindSelectionChange();
            this._ui.destroy();

            if (this._mentionSpan) {
                const span = this._mentionSpan;
                const isCommitted =
                    span.hasAttribute('data-mention-id') &&
                    span.hasAttribute('data-mention-name');

                span.classList.remove('active');
                span.removeAttribute('id');

                if (!isCommitted) {
                    this._unwrapMentionSpan(
                        span, preserveSelection ? window.getSelection() : null
                    );
                }
            }

            this._mentionStart = null;
            this._mentionEnd = null;
            this._mentionSpan = null;
            this._selectedIndex = 0;
        }

        _repositionDropdown() {
            if (!this._ui.el) return;
            if (this._isTextarea) {
                this._positionNearCursorInTextarea();
            } else {
                this._positionNearMentionSpan();
            }
        }

        _positionNearCursorInTextarea() {
            const dropdown = this._ui.el;
            const tokenStart = this._mentionStart;
            this._ui.schedulePosition(() => {
                if (!dropdown || this._ui.el !== dropdown || this._mentionStart !== tokenStart) return;

                const el = this._el;
                const cursorPos = tokenStart !== null ? tokenStart : el.selectionStart;
                const value = el.value;
                const cs = window.getComputedStyle(el);
                const coordinateSpace = readScaledRootCoordinateSpace();

                const mirror = document.createElement('div');
                const copyProps = [
                    'font', 'fontSize', 'fontFamily', 'fontWeight', 'fontStyle',
                    'lineHeight', 'letterSpacing', 'wordSpacing', 'textTransform',
                    'paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft',
                    'borderTopWidth', 'borderRightWidth', 'borderBottomWidth', 'borderLeftWidth',
                    'boxSizing', 'direction', 'unicodeBidi', 'textAlign', 'textIndent', 'tabSize',
                    'whiteSpace', 'overflowWrap', 'wordBreak',
                ];
                copyProps.forEach((p) => { mirror.style[p] = cs[p]; });
                mirror.style.position = 'absolute';
                mirror.style.visibility = 'hidden';
                mirror.style.top = '0';
                mirror.style.left = '0';
                mirror.style.borderStyle = 'solid';
                mirror.style.borderColor = 'transparent';
                // Exclude the real textarea's vertical scrollbar from line wrapping.
                const borderLeft = parseFloat(cs.borderLeftWidth) || 0;
                const borderRight = parseFloat(cs.borderRightWidth) || 0;
                const paddingLeft = parseFloat(cs.paddingLeft) || 0;
                const paddingRight = parseFloat(cs.paddingRight) || 0;
                const mirrorWidth = cs.boxSizing === 'border-box'
                    ? el.clientWidth + borderLeft + borderRight
                    : el.clientWidth - paddingLeft - paddingRight;
                mirror.style.width = Math.max(0, mirrorWidth) + 'px';
                mirror.style.overflow = 'hidden';

                // Layout the entire text, not just the prefix before the trigger.
                // The rest of the token can move the trigger to the next line,
                // and surrounding text determines its visual bidi position.
                mirror.textContent = value;
                document.body.appendChild(mirror);
                let elRect, mirrorRect, markerRect;
                try {
                    elRect = el.getBoundingClientRect();
                    mirrorRect = mirror.getBoundingClientRect();
                    if (mirror.firstChild) {
                        const range = document.createRange();
                        const start = Math.min(value.length, cursorPos);
                        range.setStart(mirror.firstChild, start);
                        range.setEnd(mirror.firstChild, Math.min(value.length, start + this._opts.trigger.length));
                        // Some non-rendering DOM implementations have no Range geometry.
                        markerRect = range.getClientRects?.()[0] || range.getBoundingClientRect?.();
                    }
                } finally {
                    mirror.remove();
                }
                if (this._ui.el !== dropdown || this._mentionStart !== tokenStart) return;
                markerRect ||= mirrorRect;

                // The mirror is in CSS layout pixels; the textarea's bounds
                // are in viewport pixels, including positive axis-aligned
                // ancestor scaling and CSS zoom. Scroll offsets are in layout pixels.
                const scaleX = el.offsetWidth ? elRect.width / el.offsetWidth : 1;
                const scaleY = el.offsetHeight ? elRect.height / el.offsetHeight : 1;
                const scrollbarLeft = Math.max(0, el.clientLeft - Math.round(borderLeft));
                const mirrorScaleX = coordinateSpace?.scaleX ?? 1;
                const mirrorScaleY = coordinateSpace?.scaleY ?? 1;
                const relX = (markerRect.left - mirrorRect.left) / mirrorScaleX + scrollbarLeft - el.scrollLeft;
                const relY = (markerRect.bottom - mirrorRect.top) / mirrorScaleY - el.scrollTop;
                const lineHeight = (markerRect.height / mirrorScaleY || parseFloat(cs.lineHeight) || parseFloat(cs.fontSize) * 1.4 || 20) * scaleY;
                const cursorY = elRect.top + relY * scaleY;

                this._ui.positionRaw({
                    top: cursorY + window.scrollY,
                    left: elRect.left + relX * scaleX + window.scrollX,
                    cursorY,
                    lineHeight,
                    coordinateSpace,
                });
            });
        }

        _positionNearMentionSpan() {
            const span = this._mentionSpan;
            if (!span || !this._inDOM(span)) {
                this._closeDropdown();
                return;
            }
            const rect = span.getBoundingClientRect();
            this._ui.position({
                top: rect.bottom + window.scrollY,
                left: rect.left + window.scrollX,
                cursorY: rect.bottom,
                lineHeight: rect.height || 20,
            });
        }

        async _searchForToken(query, { span, requireFocus = false } = {}) {
            if (!this._isUserEditable()) {
                this._closeDropdown(false);
                return;
            }
            const pending = this._search(query);
            const requestId = this._searchSession.requestId;
            const items = await pending;
            // Another input can run between settling the search and resuming
            // this handler, even when both queries have identical text.
            if (requestId !== this._searchSession.requestId || items === null) return;
            if (items === SEARCH_FAILED) {
                this._closeDropdown();
            } else if (!this._isTextarea) {
                this._openDropdownForSpan(items, span);
            } else if (!this._currentTextareaToken(query)) {
                this._closeDropdown();
            } else if (!requireFocus || this._isHostFocused()) {
                this._openDropdown(items);
            }
        }

        async _search(query, nextPageUrl = null) {
            query = this._normalizeQuery(query);
            if (!nextPageUrl) {
                this._bindSelectionChange();
                if (this._ui.el) {
                    this._ui.hide();
                    this._setExpanded(false);
                }
            }
            return await this._searchSession.search(query, nextPageUrl);
        }

        _onDropdownScroll() {
            if (!this._ui.el || this._searchSession.isLoadingMore || !this._searchSession.nextPageUrl) return;
            const { scrollTop, scrollHeight, clientHeight } = this._ui.el;
            if (scrollTop + clientHeight >= scrollHeight - 10) this._loadMoreResults();
        }

        _maybeLoadMore() {
            if (this._selectedIndex >= this._searchSession.items.length - 2 &&
                this._searchSession.nextPageUrl &&
                !this._searchSession.isLoadingMore) {
                this._loadMoreResults();
            }
        }

        async _loadMoreResults() {
            if (!this._isUserEditable()) {
                this._closeDropdown();
                return;
            }
            if (!this._searchSession.nextPageUrl) return;

            const loadingGeneration = this._searchSession.beginLoadingMore();
            if (loadingGeneration === null) return;

            const dropdown = this._ui.el;
            const ownsDropdown = requestId => !this._destroyed && this._ui.el === dropdown &&
                requestId === this._searchSession.requestId;
            const reposition = requestId => {
                if (!ownsDropdown(requestId) || this._isComposing) return;
                const currentToken = this._isTextarea
                    ? this._currentTextareaToken()
                    : this._isCurrentContentEditableToken();
                if (currentToken) this._repositionDropdown();
            };
            // renderLoading may start a new query that reuses the same node.
            const owner = this._searchSession.requestId;
            this._ui.showLoading();
            if (ownsDropdown(owner)) this._syncResizeTargets();
            if (!ownsDropdown(owner)) {
                this._searchSession.finishLoadingMore(loadingGeneration);
                return;
            }
            try {
                // Both the temporary indicator and the settled page change
                // the height used to anchor an above-placed dropdown.
                reposition(owner);
                if (!ownsDropdown(owner)) return;
                const prevLen = this._searchSession.items.length;
                const pending = this._search(
                    this._searchSession.currentQuery,
                    this._searchSession.nextPageUrl
                );
                const requestId = this._searchSession.requestId;
                const newItems = await pending;
                if (requestId !== this._searchSession.requestId || newItems === null) return;
                // Programmatic edits and removal need not dispatch input or selectionchange.
                if (!this._el.isConnected) {
                    this._closeDropdown(false);
                    return;
                }
                const staleToken = this._isTextarea
                    ? this._mentionStart !== null && !this._currentTextareaToken()
                    : this._mentionSpan !== null && !this._isCurrentContentEditableToken();
                if (staleToken) {
                    // Unwrapping provisional text would cancel the IME selection.
                    if (!this._isComposing) this._closeDropdown();
                    return;
                }
                if (newItems === SEARCH_FAILED) return;
                if (prevLen === 0 && newItems.length > 0) {
                    // Replace the empty status row with the first selectable page.
                    this._ui.render(newItems, this._selectedIndex);
                    if (!ownsDropdown(requestId)) return;
                    this._syncActiveDescendant();
                } else {
                    this._ui.appendItems(newItems, prevLen, this._selectedIndex);
                }
                if (ownsDropdown(requestId)) this._syncResizeTargets();
                if (ownsDropdown(requestId) && !this._isUserEditable()) this._closeDropdown(false);
            } catch (err) {
                warnSafely('MentionJS: load more failed', err);
            } finally {
                if (this._searchSession.finishLoadingMore(loadingGeneration)) {
                    const requestId = this._searchSession.requestId;
                    this._ui.hideLoading();
                    if (ownsDropdown(requestId)) this._syncResizeTargets();
                    // A custom loader's removal can also replace the query.
                    // Measure the final row set only for the current token.
                    try {
                        reposition(requestId);
                    } catch (error) {
                        warnSafely('MentionJS: load more failed', error);
                    }
                }
            }
        }

        _inDOM(el) {
            return !!el && el.isConnected;
        }

        /**
         * Returns all committed mentions.
         * Textarea: [{id, name, start, end}]
         * ContentEditable: [{id, name}]
         */
        getMentions() {
            this._assertAlive();

            if (this._isTextarea) {
                // Programmatic value changes do not emit input events.
                this._textareaMentions.sync(this._el);
                return this._textareaMentions.getMentions();
            }
            return Array.from(
                this._el.querySelectorAll(
                    'span.mention:not(.active)[data-mention-id][data-mention-name]'
                )
            )
                .filter((el) => (
                    this._ownsEditingNode(el.parentElement, { includeReadOnly: true }) &&
                    el.textContent === this._opts.trigger + el.dataset.mentionName
                ))
                .map((el) => ({
                    id: el.dataset.mentionId,
                    name: el.dataset.mentionName,
                }));
        }

        /**
         * Programmatically insert a mention at the current cursor / end of field.
         * @param {{ id: any, name: string }} mentionData
         */
        push(mentionData) {
            this._assertAlive();

            const id = mentionData && typeof mentionData === 'object'
                ? mentionData.id : undefined;
            const validId = typeof id === 'string' || Number.isFinite(id);
            const name = validId ? mentionData.name : undefined;
            if (typeof name !== 'string') {
                throw new Error('MentionJS: push() requires { id: string|number, name: string }');
            }

            // Reading an accessor may hand the host to another instance.
            if (this._destroyed) return;
            this._takeNativeMentionEdit();
            if (this._ui.el || this._mentionStart !== null || this._mentionSpan) {
                this._closeDropdown();
                // Cancelling search can synchronously hand the host to another instance.
                if (this._destroyed) return;
            }
            this._textareaMentions?.setDismissedTrigger(null);

            if (this._isTextarea) {
                this._textareaMentions.sync(this._el);
                const text = this._el.value;
                const mentionText = textareaMentionText(this._opts.trigger, name);
                const hasCaret = this._isHostFocused();
                const start = hasCaret ? (this._el.selectionStart ?? text.length) : text.length;
                const end = hasCaret ? (this._el.selectionEnd ?? start) : start;
                const after = text.substring(end);
                const separatorKind = followingSeparator(after);
                const separator = separatorKind === 'missing' ? ' ' : '';
                const insertion = mentionText + separator;

                this._el.value = text.substring(0, start) + insertion + after;
                this._textareaMentions.replaceRange(
                    start,
                    end,
                    insertion.length,
                    {
                        id,
                        name,
                        start,
                        end: start + mentionText.length,
                    }
                );

                const pos = start + insertion.length + (separatorKind === 'space' ? 1 : 0);
                this._textareaMentions.acknowledge(this._el.value);
                this._el.setSelectionRange(pos, pos);
                this._el.focus();
            } else {
                const sel = window.getSelection();
                let range = null;

                // Browsers can retain an editing range after the host blurs.
                // Match textarea: only a focused host has an active cursor.
                if (this._isHostFocused() && sel?.rangeCount) {
                    const candidate = sel.getRangeAt(0);
                    if (this._ownsEditingRange(candidate)) {
                        range = candidate.cloneRange();

                        // Committed mentions are atomic. Never split their DOM
                        // or nest a new mention inside their existing span.
                        const ownerOf = (node) => {
                            const element = node.nodeType === Node.ELEMENT_NODE
                                ? node : node.parentElement;
                            const owner = element?.closest?.('span.mention');
                            return owner && this._el.contains(owner) &&
                                owner.hasAttribute('data-mention-id') &&
                                owner.hasAttribute('data-mention-name')
                                ? owner : null;
                        };
                        const startOwner = ownerOf(range.startContainer);
                        const endOwner = ownerOf(range.endContainer);

                        if (range.collapsed && startOwner) {
                            // The caret may be at text offset zero inside
                            // nested formatting rather than the first child.
                            const atBeginning = this._textOffsetInMention(startOwner, sel) === 0;
                            if (atBeginning) {
                                range.setStartBefore(startOwner);
                            } else {
                                const after = startOwner.nextSibling;
                                if (after?.nodeType === Node.TEXT_NODE &&
                                    /^[\s\u00A0]/u.test(after.textContent)) {
                                    range.setStart(after, 1);
                                } else {
                                    range.setStartAfter(startOwner);
                                }
                            }
                            range.collapse(true);
                        } else if (!range.collapsed) {
                            if (startOwner) range.setStartBefore(startOwner);
                            if (endOwner) range.setEndAfter(endOwner);
                        }
                    }
                }

                const span = createElement('span', 'mention');
                span.dataset.mentionjsToken = 'true';
                span.dataset.mentionId = String(id);
                span.dataset.mentionName = name;
                span.textContent = this._opts.trigger + name;
                if (range) {
                    range.deleteContents();
                    range.insertNode(span);
                } else {
                    this._el.appendChild(span);
                }

                const nextText = this._findAdjacentSeparatorText(span);
                const separatorKind = followingSeparator(nextText?.textContent ?? '');
                const separator = separatorKind === 'missing'
                    ? document.createTextNode('\u00A0')
                    : nextText;
                if (separatorKind === 'missing') span.after(separator);

                this._el.focus();
                setCaretAt(separator, separatorKind === 'punctuation' ? 0 : 1);
            }

            this._notifyProgrammaticChange(
                'insertReplacementText',
                this._opts.trigger + name
            );
        }

        /**
         * Clear all content and committed mentions.
         */
        clear() {
            this._assertAlive();

            if (this._isTextarea) {
                this._el.value = '';
                this._textareaMentions.clear();
            } else {
                this._el.replaceChildren();
            }
            this._closeDropdown();
            this._notifyProgrammaticChange('deleteContent');
        }

        /**
         * Tear down all event listeners and remove the dropdown.
         */
        destroy() {
            if (this._destroyed) return;
            this._destroyed = true;

            this._textareaMentions?.setDismissedTrigger(null);
            this._textareaMentions?.resetHistory();
            runCleanups([
                () => this._unbindElementEvents(),
                () => this._unbindDocumentClick(),
                () => this._clearNativeBoundaryMarker(),
                () => this._resetDropdown(),
                () => this._restoreAccessibility(),
                () => {
                    if (activeInstances.get(this._el) === this) activeInstances.delete(this._el);
                },
                // Abort callbacks may mount a replacement on the released host.
                () => this._searchSession.cancel(),
            ]);
        }

        static create(element, options) {
            return new MentionJS(element, options);
        }
    }

    return MentionJS;
});
