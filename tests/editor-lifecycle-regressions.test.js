// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import MentionJS from '../mention.js';

let instance;

afterEach(() => {
    instance?.destroy();
    instance = null;
    document.body.replaceChildren();
});

function makeHost(mode = 'contenteditable') {
    const host = document.createElement(mode === 'textarea' ? 'textarea' : 'div');
    if (mode === 'contenteditable') host.setAttribute('contenteditable', 'true');
    document.body.append(host);
    host.focus();
    return host;
}

function typeTrigger(host) {
    if (host.tagName === 'TEXTAREA') {
        host.value = '@';
        host.setSelectionRange(1, 1);
        host.dispatchEvent(new Event('input', { bubbles: true }));
        return;
    }
    window.getSelection().collapse(host, 0);
    host.dispatchEvent(new InputEvent('beforeinput', {
        bubbles: true,
        cancelable: true,
        inputType: 'insertText',
        data: '@',
    }));
}

it.each([
    ['textarea', 'keyboard'],
    ['contenteditable', 'keyboard'],
    ['textarea', 'scroll'],
    ['contenteditable', 'scroll'],
])('allows pagination past an empty page in %s through %s', async (mode, input) => {
    const host = makeHost(mode);
    const searchFunction = vi.fn(async (_query, page) => page
        ? { items: [{ id: 1, name: 'Alice' }], nextPageUrl: null }
        : { items: [], nextPageUrl: '/next' });
    instance = new MentionJS(host, { debounceDelay: 0, searchFunction });
    typeTrigger(host);
    await vi.waitFor(() => {
        expect(document.querySelector('.mention-dropdown.active .mention-no-results')).not.toBeNull();
    });

    let event;
    if (input === 'keyboard') {
        event = new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true });
        host.dispatchEvent(event);
    } else {
        // Even an empty status row can overflow a short viewport.
        const list = document.querySelector('.mention-dropdown');
        Object.defineProperties(list, {
            scrollHeight: { configurable: true, value: 52 },
            clientHeight: { configurable: true, value: 20 },
        });
        list.scrollTop = 32;
        list.dispatchEvent(new Event('scroll'));
    }

    await vi.waitFor(() => expect(searchFunction).toHaveBeenCalledWith('', '/next'));
    if (event) expect(event.defaultPrevented).toBe(true);
    await vi.waitFor(() => {
        const dropdown = document.querySelector('.mention-dropdown.active');
        const options = dropdown?.querySelectorAll('[role="option"]');
        expect(options).toHaveLength(1);
        expect(options[0].querySelector('.mention-name').textContent).toBe('Alice');
        expect(options[0].getAttribute('aria-selected')).toBe('true');
        expect(host.getAttribute('aria-activedescendant')).toBe(options[0].id);
    });

    host.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    expect(instance.getMentions()).toHaveLength(1);
    expect(instance.getMentions()[0].name).toBe('Alice');
});

it.each([
    ['textarea', 0], ['textarea', 1], ['contenteditable', 0], ['contenteditable', 1],
])('paginates a non-overflowing %s list by an explicit downward wheel (%i items)', async (mode, count) => {
    const host = makeHost(mode);
    const page = Promise.withResolvers();
    const searchFunction = vi.fn((_query, next) => next
        ? page.promise
        : { items: count ? [{ id: 1, name: 'First' }] : [], nextPageUrl: '/next' });
    instance = new MentionJS(host, { debounceDelay: 0, searchFunction });
    typeTrigger(host);
    await vi.waitFor(() => expect(document.querySelector('.mention-dropdown.active')).not.toBeNull());
    const list = document.querySelector('.mention-dropdown.active');
    Object.defineProperties(list, {
        scrollHeight: { configurable: true, value: 52 },
        clientHeight: { configurable: true, value: 52 },
    });
    // Layout can clamp a retired query's scroll offset to zero when
    // rendering a short page. That scroll event is not a request for more.
    list.dispatchEvent(new Event('scroll'));
    expect(searchFunction).toHaveBeenCalledTimes(1);
    const wheel = (extra = {}) => {
        const event = new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: 100, ...extra });
        list.dispatchEvent(event);
        return event;
    };
    for (const extra of [{ deltaY: -100 }, { deltaY: 0, deltaX: 100 },
        { deltaY: 1, deltaX: 100 }, { ctrlKey: true }, { shiftKey: true }]) {
        expect(wheel(extra).defaultPrevented).toBe(false);
    }
    const consume = event => event.preventDefault();
    list.addEventListener('wheel', consume, { capture: true, once: true });
    expect(wheel().defaultPrevented).toBe(true);
    expect(searchFunction).toHaveBeenCalledTimes(1);

    expect(wheel().defaultPrevented).toBe(false);
    await vi.waitFor(() => expect(searchFunction).toHaveBeenCalledTimes(2));
    expect(searchFunction).toHaveBeenLastCalledWith('', '/next');
    wheel(); wheel();
    expect(searchFunction).toHaveBeenCalledTimes(2);
    page.resolve({ items: [{ id: 2, name: 'Later' }], nextPageUrl: null });
    await vi.waitFor(() => expect(list.querySelectorAll('.mention-item[data-index]')).toHaveLength(count + 1));
    expect(list.querySelector('.mention-no-results')).toBeNull();
    wheel();
    expect(searchFunction).toHaveBeenCalledTimes(2);

    // JSDOM has no layout or scrollIntoView; native keyboard/scroll behavior
    // is covered by the browser fixture.
    for (const row of list.querySelectorAll('.mention-item[data-index]')) row.scrollIntoView = vi.fn();
    if (count) host.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }));
    host.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    expect(instance.getMentions()).toHaveLength(1);
    expect(instance.getMentions()[0].name).toBe('Later');
    instance.destroy();
    wheel();
    expect(searchFunction).toHaveBeenCalledTimes(2);
});

it.each(['textarea', 'contenteditable'])('leaves real scroll pagination as the owner of an overflowing %s list', async mode => {
    const host = makeHost(mode);
    const searchFunction = vi.fn(async (_query, page) => page
        ? { items: [{ id: 90, name: 'Later' }], nextPageUrl: null }
        : { items: Array.from({ length: 7 }, (_, index) => ({ id: index, name: 'First ' + index })), nextPageUrl: '/next' });
    instance = new MentionJS(host, { debounceDelay: 0, searchFunction });
    typeTrigger(host);
    await vi.waitFor(() => expect(document.querySelector('.mention-dropdown.active')).not.toBeNull());
    const list = document.querySelector('.mention-dropdown.active');
    Object.defineProperties(list, {
        scrollHeight: { configurable: true, value: 370 },
        clientHeight: { configurable: true, value: 236 },
    });
    const wheel = new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: 500 });
    list.dispatchEvent(wheel);
    expect(wheel.defaultPrevented).toBe(false);
    expect(searchFunction).toHaveBeenCalledTimes(1);
    list.scrollTop = 134;
    list.dispatchEvent(new Event('scroll'));
    await vi.waitFor(() => expect(searchFunction).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(list.querySelectorAll('.mention-item[data-index]')).toHaveLength(8));
});

it.each(['textarea', 'contenteditable'])('resets the reused %s list scroll for each current initial query, not for pagination', async mode => {
    const host = makeHost(mode);
    const old = Promise.withResolvers();
    const page = Promise.withResolvers();
    const search = vi.fn((query, next) => {
        if (next) return page.promise;
        if (query === 'a') return old.promise;
        return { items: Array.from({ length: 10 }, (_, id) => ({ id, name: query + ' Name ' + id })),
            nextPageUrl: query === 'ab' ? '/more' : null };
    });
    instance = new MentionJS(host, { debounceDelay: 0, searchFunction: search });
    typeTrigger(host);
    const list = await vi.waitFor(() => {
        const dropdown = document.querySelector('.mention-dropdown.active');
        expect(dropdown?.querySelectorAll('[data-index]')).toHaveLength(10);
        return dropdown;
    });
    const query = value => {
        if (host.tagName === 'TEXTAREA') {
            host.value = '@' + value;
            host.setSelectionRange(host.value.length, host.value.length);
        } else {
            const span = host.querySelector('.mention');
            span.textContent = '@' + value;
            window.getSelection().collapse(span.firstChild, span.firstChild.length);
        }
        host.dispatchEvent(new Event('input', { bubbles: true }));
    };
    Object.defineProperties(list, {
        scrollHeight: { configurable: true, value: 500 },
        clientHeight: { configurable: true, value: 200 },
    });
    list.scrollTop = 300;
    query('a');
    await vi.waitFor(() => expect(search).toHaveBeenCalledWith('a', null));
    query('ab');
    await vi.waitFor(() => {
        expect(list.classList.contains('active')).toBe(true);
        expect(list.querySelector('.mention-active')?.textContent).toContain('ab Name 0');
    });
    expect(list.scrollTop).toBe(0);
    expect(document.getElementById(host.getAttribute('aria-activedescendant'))).toBe(list.querySelector('.mention-active'));

    // Explicit actual bottom scroll requests a continuation, and a late
    // obsolete initial response must not change its position or selection.
    list.scrollTop = 300;
    list.dispatchEvent(new Event('scroll'));
    await vi.waitFor(() => expect(search).toHaveBeenCalledWith('ab', '/more'));
    old.resolve([{ id: 99, name: 'Retired' }]);
    page.resolve({ items: [{ id: 90, name: 'Later' }], nextPageUrl: null });
    await vi.waitFor(() => expect(list.querySelectorAll('[data-index]')).toHaveLength(11));
    expect(list.scrollTop).toBe(300);
    expect(list.querySelector('.mention-active')?.textContent).toContain('ab Name 0');
    expect(list.textContent).not.toContain('Retired');
    expect(document.activeElement).toBe(host);
});

it('pagination cannot unwrap a provisional IME token before compositionend', async () => {
    const host = makeHost();
    const page = Promise.withResolvers();
    const queries = [];
    instance = new MentionJS(host, {
        debounceDelay: 0,
        searchFunction(query, next) {
            if (next) return page.promise;
            queries.push(query);
            return { items: [{ id: 1, name: 'Alice' }], nextPageUrl: 'more' };
        },
    });
    typeTrigger(host);
    await vi.waitFor(() => expect(document.querySelector('[role="option"]')).not.toBeNull());
    const span = host.querySelector('.mention.active');
    const pending = instance._loadMoreResults();
    host.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
    span.textContent = '@東';
    window.getSelection().collapse(span.firstChild, 2);
    host.dispatchEvent(new InputEvent('input', { bubbles: true, isComposing: true }));
    page.resolve([{ id: 2, name: 'Bob' }]);
    await pending;
    expect(span.isConnected).toBe(true);
    host.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));
    await vi.waitFor(() => expect(queries).toEqual(['', '東']));
});

describe('contenteditable input listener lifecycle', () => {
    it.each(['clear', 'destroy'])('does not start search if an input listener calls %s()', (operation) => {
        const editor = makeHost();

        const searchFunction = vi.fn(() => new Promise(() => {}));
        instance = new MentionJS(editor, { searchFunction });
        editor.addEventListener('input', () => instance[operation](), { once: true });

        typeTrigger(editor);

        expect(searchFunction).not.toHaveBeenCalled();
        expect(document.querySelector('[role="listbox"]')).toBeNull();
        expect(editor.textContent).toBe(operation === 'clear' ? '' : '@');
        expect(editor.getAttribute('aria-expanded')).toBe(operation === 'clear' ? 'false' : null);
    });
});

describe('host-canceled editing events', () => {
    it('does not insert or search for a canceled contenteditable trigger', () => {
        const editor = makeHost();
        editor.addEventListener('beforeinput', (event) => event.preventDefault());
        const searchFunction = vi.fn().mockResolvedValue([]);
        instance = new MentionJS(editor, { searchFunction });

        typeTrigger(editor);

        expect(editor.textContent).toBe('');
        expect(searchFunction).not.toHaveBeenCalled();
    });

    it.each([
        ['insertText', 'x', 2, 2, '@Axlice', 'Axlice'],
        ['insertText', 'x', 2, 4, '@Axce', 'Axce'],
        ['deleteContentBackward', null, 2, 4, '@Ace', 'Ace'],
        ['insertText', 'l', 2, 3, '@Alice', 'Alice'],
    ])('preserves a canceled native %s inside a committed mention, then handles the real edit', async (inputType, data, start, end, edited, query) => {
        const editor = makeHost();
        const searchFunction = vi.fn().mockResolvedValue([{ id: 2, name: 'Result' }]);
        instance = new MentionJS(editor, { debounceDelay: 0, searchFunction });
        instance.push({ id: 1, name: 'Alice' });
        const span = editor.querySelector('span.mention');
        const text = span.firstChild;
        const selection = window.getSelection();
        const range = document.createRange();
        range.setStart(text, start);
        range.setEnd(text, end);
        selection.removeAllRanges();
        selection.addRange(range);
        const before = () => editor.dispatchEvent(new InputEvent('beforeinput', {
            bubbles: true, cancelable: true, inputType, data,
        }));
        editor.addEventListener('beforeinput', event => event.preventDefault(), { once: true });
        expect(before()).toBe(false);
        expect(span.textContent).toBe('@Alice');
        expect(instance.getMentions()).toEqual([{ id: '1', name: 'Alice' }]);
        expect(span.classList.contains('active')).toBe(false);
        expect(searchFunction).not.toHaveBeenCalled();
        expect(selection.anchorNode).toBe(text);
        expect(selection.anchorOffset).toBe(start);
        expect(selection.focusOffset).toBe(end);

        // A later input that did not follow an accepted beforeinput must
        // not treat the canceled edit as a committed replacement.
        editor.dispatchEvent(new InputEvent('input', { bubbles: true, inputType, data }));
        expect(instance.getMentions()).toEqual([{ id: '1', name: 'Alice' }]);
        expect(searchFunction).not.toHaveBeenCalled();

        expect(before()).toBe(true);
        // An observer reading metadata before the actual input still sees
        // the committed mention, even for an identical selected replacement.
        expect(instance.getMentions()).toEqual([{ id: '1', name: 'Alice' }]);
        expect(searchFunction).not.toHaveBeenCalled();
        text.data = edited;
        selection.collapse(text, Math.min(start + (data?.length ?? 0), edited.length));
        editor.dispatchEvent(new InputEvent('input', { bubbles: true, inputType, data }));
        expect(instance.getMentions()).toEqual([]);
        await vi.waitFor(() => expect(searchFunction).toHaveBeenCalledExactlyOnceWith(query, null));
    });

    it.each([false, true])('preserves an unchanged mention when a later host listener redirects native input (selected=%s)', selected => {
        const editor = makeHost();
        editor.textContent = 'prefix ';
        const prefix = editor.firstChild;
        const selection = window.getSelection();
        selection.collapse(prefix, prefix.length);
        const searchFunction = vi.fn().mockResolvedValue([]);
        instance = new MentionJS(editor, { debounceDelay: 0, searchFunction });
        instance.push({ id: 1, name: 'Alice' });
        const span = editor.querySelector('span.mention');
        selection.setBaseAndExtent(span.firstChild, 2, span.firstChild, selected ? 4 : 2);
        editor.addEventListener('beforeinput', () => selection.collapse(prefix, 2), { once: true });
        editor.dispatchEvent(new InputEvent('beforeinput', { bubbles: true, cancelable: true, inputType: 'insertText', data: 'x' }));
        prefix.insertData(2, 'x');
        // Native Chromium can restore its earlier caret even though the
        // actual mutation followed the later listener's plain-text range.
        selection.collapse(span.firstChild, 2);
        editor.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: 'x' }));
        expect(prefix.textContent).toBe('prxefix ');
        expect(span.textContent).toBe('@Alice');
        expect(instance.getMentions()).toEqual([{ id: '1', name: 'Alice' }]);
        expect(searchFunction).not.toHaveBeenCalled();
    });

    it('reconciles an input-only native change to the actual mention text', async () => {
        const editor = makeHost();
        const searchFunction = vi.fn().mockResolvedValue([{ id: 2, name: 'Result' }]);
        instance = new MentionJS(editor, { debounceDelay: 0, searchFunction });
        instance.push({ id: 1, name: 'Alice' });
        const span = editor.querySelector('span.mention');
        span.firstChild.insertData(2, 'x');
        window.getSelection().collapse(span.firstChild, 3);
        editor.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: 'x' }));
        expect(instance.getMentions()).toEqual([]);
        await vi.waitFor(() => expect(searchFunction).toHaveBeenCalledExactlyOnceWith('Axlice', null));
    });

    it.each(['blur', 'clear', 'push', 'destroy', 'next-beforeinput', 'unrelated-input', 'expired'])('retires uncommitted native selection intent on %s', async operation => {
        const editor = makeHost();
        const searchFunction = vi.fn().mockResolvedValue([]);
        instance = new MentionJS(editor, { debounceDelay: 0, searchFunction });
        instance.push({ id: 1, name: 'Alice' });
        const span = editor.querySelector('span.mention');
        const selection = window.getSelection();
        selection.setBaseAndExtent(span.firstChild, 2, span.firstChild, 3);
        const before = () => editor.dispatchEvent(new InputEvent('beforeinput', {
            bubbles: true, cancelable: true, inputType: 'insertText', data: 'l',
        }));
        expect(before()).toBe(true); // No browser input follows this intent.
        expect(instance.getMentions()).toEqual([{ id: '1', name: 'Alice' }]);
        if (operation === 'blur') {
            const other = document.createElement('button');document.body.append(other);other.focus();editor.focus();
        } else if (operation === 'clear') {
            instance.clear();instance.push({ id: 2, name: 'Bob' });
        } else if (operation === 'push') {
            selection.collapse(editor, editor.childNodes.length);instance.push({ id: 2, name: 'Bob' });
        } else if (operation === 'destroy') {
            instance.destroy();instance = new MentionJS(editor, { debounceDelay: 0, searchFunction });
        } else if (operation === 'next-beforeinput') {
            selection.collapse(editor, editor.childNodes.length);
            editor.dispatchEvent(new InputEvent('beforeinput', { bubbles: true, cancelable: true, inputType: 'insertText', data: 'y' }));
        } else if (operation === 'expired') {
            await new Promise(resolve => setTimeout(resolve, 0));
        }
        const target = editor.querySelector('span.mention');
        selection.collapse(target.firstChild, 3);
        editor.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: operation === 'unrelated-input' ? 'insertReplacementText' : 'insertText', data: 'l' }));
        expect(instance.getMentions()).toEqual(operation === 'clear' ? [{ id: '2', name: 'Bob' }] : operation === 'push' ? [{ id: '1', name: 'Alice' }, { id: '2', name: 'Bob' }] : [{ id: '1', name: 'Alice' }]);
        expect(searchFunction).not.toHaveBeenCalled();
    });

    it.each(['textarea', 'contenteditable'])('leaves the selection open after a canceled Enter in %s', async (mode) => {
        const host = makeHost(mode);
        host.addEventListener('keydown', (event) => event.preventDefault());
        instance = new MentionJS(host, {
            searchFunction: async () => [{ id: 1, name: 'Alice' }],
        });

        typeTrigger(host);
        await vi.waitFor(() => expect(document.querySelector('[role="option"]')).not.toBeNull());
        host.dispatchEvent(new KeyboardEvent('keydown', {
            key: 'Enter', bubbles: true, cancelable: true,
        }));

        expect(instance.getMentions()).toEqual([]);
        expect(document.querySelector('[role="option"]')).not.toBeNull();
    });
});

function makeIslandHosts() {
    const outer = makeHost();
    const boundary = document.createElement('div');
    boundary.setAttribute('contenteditable', 'false');
    const inner = document.createElement('div');
    inner.setAttribute('contenteditable', 'true');
    boundary.append(inner);
    outer.append(boundary);
    return { inner, outer };
}

describe('contenteditable editing-host ownership', () => {
    it('does not process input from an independently editable island', async () => {
        const { inner, outer } = makeIslandHosts();
        const outerSearch = vi.fn().mockResolvedValue([{ id: 1, name: 'Outer' }]);
        const outerInstance = new MentionJS(outer, { searchFunction: outerSearch });
        try {
            instance = new MentionJS(inner, {
                searchFunction: async () => [{ id: 2, name: 'Inner' }],
            });
            inner.focus();
            typeTrigger(inner);
            await vi.waitFor(() => expect(inner.getAttribute('aria-expanded')).toBe('true'));

            expect(outerSearch).not.toHaveBeenCalled();
            expect(outer.getAttribute('aria-expanded')).toBe('false');
            expect(document.querySelectorAll('[role="option"]')).toHaveLength(1);
            expect(document.querySelector('[role="option"]').textContent).toContain('Inner');
        } finally {
            outerInstance.destroy();
        }
    });

    it('leaves a selection outside the editing host untouched', () => {
        const editor = makeHost();
        const other = makeHost();
        other.textContent = 'Other editor';
        window.getSelection().collapse(other.firstChild, 0);
        const searchFunction = vi.fn().mockResolvedValue([]);
        instance = new MentionJS(editor, { searchFunction });

        const event = new InputEvent('beforeinput', {
            bubbles: true, cancelable: true, inputType: 'insertText', data: '@',
        });
        editor.dispatchEvent(event);

        expect(event.defaultPrevented).toBe(false);
        expect(other.textContent).toBe('Other editor');
        expect(searchFunction).not.toHaveBeenCalled();
    });
});

describe('contenteditable stale results', () => {
    function rewriteToken(host) {
        const token = host.querySelector('.mention').firstChild;
        token.textContent = '@Controlled';
        window.getSelection().collapse(token, token.length);
    }

    it('does not present results after a framework silently rewrites the pending token', async () => {
        const editor = makeHost();
        const { promise, resolve } = Promise.withResolvers();
        instance = new MentionJS(editor, { searchFunction: () => promise });
        typeTrigger(editor);

        rewriteToken(editor);
        resolve([{ id: 1, name: 'Alice' }]);
        await new Promise((complete) => setTimeout(complete, 0));

        expect(editor.textContent).toBe('@Controlled');
        expect(editor.getAttribute('aria-expanded')).toBe('false');
        expect(document.querySelector('[role="option"]')).toBeNull();
    });

    it.each(['pointer', 'keyboard'])('does not overwrite a silently rewritten token through %s selection', async (method) => {
        const editor = makeHost();
        instance = new MentionJS(editor, {
            searchFunction: async () => [{ id: 1, name: 'Alice' }],
        });
        typeTrigger(editor);
        await vi.waitFor(() => expect(editor.getAttribute('aria-expanded')).toBe('true'));

        rewriteToken(editor);
        if (method === 'pointer') {
            document.querySelector('[role="option"]').click();
        } else {
            editor.dispatchEvent(new KeyboardEvent('keydown', {
                key: 'Enter', bubbles: true, cancelable: true,
            }));
        }

        expect(editor.textContent).toBe('@Controlled');
        expect(editor.getAttribute('aria-expanded')).toBe('false');
        expect(instance.getMentions()).toEqual([]);
    });
});

describe('contenteditable search cancellation callbacks', () => {
    function dismiss(editor) {
        editor.dispatchEvent(new KeyboardEvent('keydown', {
            key: 'Escape', bubbles: true, cancelable: true,
        }));
    }

    it('preserves host attributes when an abort observer destroys the instance', () => {
        const editor = makeHost();
        editor.setAttribute('aria-expanded', 'true');
        instance = new MentionJS(editor, {
            searchFunction(query, page, { signal }) {
                signal.addEventListener('abort', () => instance.destroy(), { once: true });
                return new Promise(() => {});
            },
        });
        typeTrigger(editor);

        dismiss(editor);

        expect(editor.getAttribute('aria-expanded')).toBe('true');
        expect(editor.querySelector('.mention')).toBeNull();
        expect(() => instance.getMentions()).toThrow(/destroyed/);
    });

    it('keeps a new editor search started by an abort observer', async () => {
        const editor = makeHost();
        let isFirstRequest = true;
        instance = new MentionJS(editor, {
            searchFunction(query, page, { signal }) {
                if (!isFirstRequest) return Promise.resolve([{ id: 2, name: 'Bob' }]);
                isFirstRequest = false;
                signal.addEventListener('abort', () => {
                    editor.textContent = '';
                    typeTrigger(editor);
                }, { once: true });
                return new Promise(() => {});
            },
        });
        typeTrigger(editor);

        dismiss(editor);

        await vi.waitFor(() => {
            expect(document.querySelector('[role="option"]')?.textContent).toContain('Bob');
        });
        expect(editor.textContent).toBe('@');
    });

    it('allows an abort observer to mount the replacement instance during destruction', () => {
        const editor = makeHost();
        let replacement;
        let mountError;
        instance = new MentionJS(editor, {
            searchFunction(query, page, { signal }) {
                signal.addEventListener('abort', () => {
                    try {
                        replacement = new MentionJS(editor);
                    } catch (error) {
                        mountError = error;
                    }
                }, { once: true });
                return new Promise(() => {});
            },
        });
        typeTrigger(editor);

        try {
            instance.destroy();

            expect(mountError).toBeUndefined();
            expect(replacement?.getMentions()).toEqual([]);
            expect(editor.getAttribute('role')).toBe('combobox');
        } finally {
            replacement?.destroy();
        }
    });
});

it('rolls back host attributes and listeners after a late registration failure', () => {
    const host = makeHost('textarea');
    host.setAttribute('aria-controls', 'original');
    const add = host.addEventListener.bind(host);
    const searchFunction = vi.fn(() => []);
    host.addEventListener = (...args) => {
        add(...args);
        if (args[0] === 'blur') throw Error('registration failed');
    };
    expect(() => new MentionJS(host, { searchFunction })).toThrow('registration failed');
    host.addEventListener = add;
    expect(host.getAttribute('aria-controls')).toBe('original');
    expect(host.hasAttribute('aria-autocomplete')).toBe(false);
    instance = new MentionJS(host, { searchFunction });
    typeTrigger(host);
    expect(searchFunction).toHaveBeenCalledTimes(1);
});

it('reserves the editing host before synchronous accessibility callbacks can mount a second instance', () => {
    const host = makeHost('textarea');
    const set = host.setAttribute.bind(host);
    let nested;
    let failure;
    host.setAttribute = (name, value) => {
        set(name, value);
        host.setAttribute = set;
        try { nested = new MentionJS(host); } catch (error) { failure = error; }
    };
    try {
        instance = new MentionJS(host);
        expect(failure?.message).toMatch(/active instance/);
    } finally {
        nested?.destroy();
    }
});

it('releases the editing host and aborts active work even if a listener removal fails', () => {
    const host = makeHost('textarea');
    let signal;
    instance = new MentionJS(host, {
        searchFunction(query, page, context) {
            signal = context.signal;
            return new Promise(() => {});
        },
    });
    typeTrigger(host);
    const remove = host.removeEventListener.bind(host);
    host.removeEventListener = (...args) => {
        remove(...args);
        if (args[0] === 'compositionend') throw Error('failed removal');
    };
    expect(() => instance.destroy()).toThrow('failed removal');
    host.removeEventListener = remove;
    expect(signal.aborted).toBe(true);
    expect(host.hasAttribute('aria-autocomplete')).toBe(false);
    const searchFunction = vi.fn(() => []);
    instance = new MentionJS(host, { searchFunction });
    typeTrigger(host);
    expect(searchFunction).toHaveBeenCalledTimes(1);
});

describe('dropdown positioning while replacing results', () => {
    it.each(['textarea', 'contenteditable'])('keeps stale suggestions hidden across frames and resize in %s', async mode => {
        const host = makeHost(mode);
        const frames = [];
        const flushFrames = () => frames.splice(0).forEach(callback => callback(0));
        vi.stubGlobal('requestAnimationFrame', callback => frames.push(callback));
        try {
            const next = Promise.withResolvers();
            instance = new MentionJS(host, {
                debounceDelay: 0,
                searchFunction: query => query ? next.promise : [{ id: 1, name: 'Alice' }],
            });
            typeTrigger(host);
            await vi.waitFor(() => expect(host.hasAttribute('aria-controls')).toBe(true));
            const dropdown = document.querySelector('[role="listbox"]');
            if (mode === 'textarea') {
                host.value = '@b';
                host.setSelectionRange(2, 2);
            } else {
                const text = host.querySelector('.mention').firstChild;
                text.textContent = '@b';
                window.getSelection().collapse(text, 2);
            }
            host.dispatchEvent(new Event('input', { bubbles: true }));
            expect(host.hasAttribute('aria-controls')).toBe(false);
            flushFrames();
            expect(dropdown.classList.contains('active')).toBe(false);
            window.dispatchEvent(new Event('resize'));
            document.dispatchEvent(new Event('scroll'));
            flushFrames();
            expect(dropdown.classList.contains('active')).toBe(false);

            next.resolve([{ id: 2, name: 'Bob' }]);
            await vi.waitFor(() => expect(dropdown.textContent).toContain('Bob'));
            flushFrames();
            expect(dropdown.classList.contains('active')).toBe(true);
        } finally {
            vi.unstubAllGlobals();
        }
    });
});

describe('queries replaced during synchronous dropdown callbacks', () => {
    it.each(['render', 'field measurement', 'list measurement'])('does not republish a stale list after %s', async phase => {
        const host = makeHost('textarea');
        host.setAttribute('role', 'combobox');
        const next = Promise.withResolvers();
        const frames = [];
        vi.stubGlobal('requestAnimationFrame', callback => frames.push(callback));
        const replaceQuery = () => {
            host.value = '@b';
            host.setSelectionRange(2, 2);
            host.dispatchEvent(new Event('input', { bubbles: true }));
        };
        try {
            instance = new MentionJS(host, {
                debounceDelay: 0,
                searchFunction: query => query ? next.promise : [{ id: 1, name: 'Alice' }],
                renderItem(item) {
                    if (phase === 'render' && item.name === 'Alice') replaceQuery();
                    return null;
                },
            });
            typeTrigger(host);
            if (phase === 'render') {
                await vi.waitFor(() => expect(host.value).toBe('@b'));
                expect(document.querySelector('[role="option"]')).toBeNull();
            } else {
                await vi.waitFor(() => expect(document.querySelector('[role="listbox"]')?.textContent).toContain('Alice'));
            }
            const list = document.querySelector('[role="listbox"]');
            if (phase !== 'render') {
                const target = phase === 'field measurement' ? host : list;
                const bounds = target.getBoundingClientRect();
                vi.spyOn(target, 'getBoundingClientRect').mockImplementationOnce(() => {
                    replaceQuery();
                    return bounds;
                });
            }
            frames.splice(0).forEach(callback => callback(0));
            expect(host.value).toBe('@b');
            expect(host.getAttribute('aria-expanded')).toBe('false');
            expect(host.hasAttribute('aria-controls')).toBe(false);
            expect(list.classList.contains('active')).toBe(false);

            next.resolve([{ id: 2, name: 'Bob' }]);
            await vi.waitFor(() => expect(list.textContent).toContain('Bob'));
            frames.splice(0).forEach(callback => callback(0));
            expect(host.getAttribute('aria-expanded')).toBe('true');
            expect(list.classList.contains('active')).toBe(true);
        } finally {
            vi.restoreAllMocks();
            vi.unstubAllGlobals();
        }
    });
});

it('stops invoking custom row renderers when the first row starts a replacement query', async () => {
    const host = makeHost('textarea');
    const rendered = [];
    const next = Promise.withResolvers();
    instance = new MentionJS(host, {
        debounceDelay: 0,
        searchFunction: query => query ? next.promise : [{ id: 1, name: 'Alice' }, { id: 2, name: 'Anna' }],
        renderItem(item) {
            rendered.push(item.name);
            if (item.name === 'Alice') {
                host.value = '@b';
                host.setSelectionRange(2, 2);
                host.dispatchEvent(new Event('input', { bubbles: true }));
            }
            return null;
        },
    });
    typeTrigger(host);
    await vi.waitFor(() => expect(host.value).toBe('@b'));
    expect(rendered).toEqual(['Alice']);
    next.resolve([{ id: 3, name: 'Bob' }]);
    await vi.waitFor(() => expect(rendered).toEqual(['Alice', 'Bob']));
});

it.each(['textarea', 'contenteditable'])('cancels pending position frames on query replacement and destroy in %s', async mode => {
    const host = makeHost(mode);
    const frames = new Map();
    let nextId = 0;
    vi.stubGlobal('requestAnimationFrame', callback => {
        const id = nextId++;
        frames.set(id, callback);
        return id;
    });
    vi.stubGlobal('cancelAnimationFrame', id => frames.delete(id));
    try {
        instance = new MentionJS(host, {
            debounceDelay: 0,
            searchFunction: query => [{ id: 1, name: query ? 'Bob' : 'Alice' }],
        });
        typeTrigger(host);
        await vi.waitFor(() => expect(host.hasAttribute('aria-controls')).toBe(true));
        expect(frames.size).toBe(1);
        if (mode === 'textarea') {
            host.value = '@b';
            host.setSelectionRange(2, 2);
        } else {
            const text = host.querySelector('.mention').firstChild;
            text.textContent = '@b';
            window.getSelection().collapse(text, 2);
        }
        host.dispatchEvent(new Event('input', { bubbles: true }));
        expect(frames.has(0)).toBe(false);
        await vi.waitFor(() => expect(document.querySelector('[role="listbox"]').textContent).toContain('Bob'));
        expect(frames.size).toBe(1);
        instance.destroy();
        expect(frames.size).toBe(0);
    } finally {
        vi.unstubAllGlobals();
    }
});

it.each(['registration', 'cancellation'])('cleans up the dropdown during reentrant or failing frame %s', async phase => {
    const host = makeHost('textarea');
    const frames = new Map();
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const registered = Promise.withResolvers();
    vi.stubGlobal('requestAnimationFrame', callback => {
        frames.set(0, callback);
        registered.resolve();
        if (phase === 'registration') instance.destroy();
        return 0;
    });
    vi.stubGlobal('cancelAnimationFrame', id => {
        if (phase === 'cancellation') throw new Error('frame scheduler unavailable');
        frames.delete(id);
    });
    try {
        instance = new MentionJS(host, {
            debounceDelay: 0,
            searchFunction: () => [{ id: 1, name: 'Alice' }],
        });
        typeTrigger(host);
        await registered.promise;
        if (phase === 'registration') {
            expect(document.querySelector('[role="listbox"]')).toBeNull();
            expect(frames.size).toBe(0);
        } else {
            expect(frames.size).toBe(1);
            instance.destroy();
            for (const callback of frames.values()) callback(0);
            expect(document.querySelector('[role="listbox"]')).toBeNull();
        }
    } finally {
        warning.mockRestore();
        vi.unstubAllGlobals();
    }
});

it('searches a nested textarea edit even if the earlier listener consumes the clear event', async () => {
    const host = makeHost('textarea');
    host.value = 'old';
    host.addEventListener('input', (event) => {
        event.stopImmediatePropagation();
        typeTrigger(host);
    }, { once: true });
    const searchFunction = vi.fn().mockResolvedValue([{ id: 1, name: 'Alice' }]);
    instance = new MentionJS(host, { debounceDelay: 0, emitInputOnProgrammaticChange: true, searchFunction });
    instance.clear();

    await vi.waitFor(() => expect(searchFunction).toHaveBeenCalledWith('', null));
    expect(host.value).toBe('@');
});

it('keeps the query typed synchronously by a contenteditable input listener', async () => {
    const host = makeHost();
    const queries = [];
    instance = new MentionJS(host, {
        debounceDelay: 0,
        searchFunction: async query => {
            queries.push(query);
            return [{ id: 1, name: 'Alice' }];
        },
    });
    host.addEventListener('input', () => {
        const span = host.querySelector('.mention.active');
        span.textContent = '@al';
        window.getSelection().collapse(span.firstChild, 3);
        host.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: 'al' }));
    }, { once: true });
    typeTrigger(host);

    await vi.waitFor(() => expect(queries).toEqual(['al']));
    await vi.waitFor(() => expect(host.getAttribute('aria-expanded')).toBe('true'));
});

it.each([
    ['deleteContentBackward', 3],
    ['deleteContentForward', 2],
])('keeps the newer query entered while handling %s', async (inputType, offset) => {
    const host = makeHost();
    const queries = [];
    instance = new MentionJS(host, {
        debounceDelay: 0,
        searchFunction: async query => {
            queries.push(query);
            return [{ id: 1, name: 'Alex' }];
        },
    });
    typeTrigger(host);
    const span = host.querySelector('.mention.active');
    span.textContent = '@al';
    window.getSelection().collapse(span.firstChild, offset);
    host.dispatchEvent(new InputEvent('input', { bubbles: true }));
    await vi.waitFor(() => expect(host.getAttribute('aria-expanded')).toBe('true'));
    queries.length = 0;
    host.addEventListener('input', () => {
        span.textContent = '@alex';
        window.getSelection().collapse(span.firstChild, 5);
        host.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: 'lex' }));
    }, { once: true });
    host.dispatchEvent(new InputEvent('beforeinput', { bubbles: true, cancelable: true, inputType }));

    await vi.waitFor(() => expect(queries).toEqual(['alex']));
    await vi.waitFor(() => expect(host.getAttribute('aria-expanded')).toBe('true'));
});

it.each(['textarea', 'contenteditable'])('push stops when abort hands the %s to a replacement', mode => {
    const host = makeHost(mode);
    const input = vi.fn();
    instance = new MentionJS(host, {
        emitInputOnProgrammaticChange: true,
        searchFunction(query, next, { signal }) {
            signal.addEventListener('abort', () => {
                instance.destroy();
                instance = new MentionJS(host);
                instance.clear();
                instance.push({ id: 2, name: 'New' });
            });
            return new Promise(() => {});
        },
    });
    typeTrigger(host);
    host.addEventListener('input', input);
    instance.push({ id: 1, name: 'Stale' });

    expect((mode === 'textarea' ? host.value : host.textContent).trim()).toBe('@New');
    expect(instance.getMentions().map(item => item.name)).toEqual(['New']);
    expect(input).not.toHaveBeenCalled();
});

it.each(['textarea', 'contenteditable'])('clear emits no stale input when abort replaces the %s instance', mode => {
    const host = makeHost(mode);
    const input = vi.fn();
    instance = new MentionJS(host, {
        emitInputOnProgrammaticChange: true,
        searchFunction(query, next, { signal }) {
            signal.addEventListener('abort', () => {
                instance.destroy();
                instance = new MentionJS(host);
                host.addEventListener('input', input);
            });
            return new Promise(() => {});
        },
    });
    typeTrigger(host);
    instance.clear();

    expect(input).not.toHaveBeenCalled();
});

it.each(['textarea', 'contenteditable'])('push uses the validated mention even if abort mutates the input record in %s', mode => {
    const host = makeHost(mode);
    const record = { id: 'alice', name: 'Alice' };
    instance = new MentionJS(host, {
        searchFunction(query, next, { signal }) {
            signal.addEventListener('abort', () => {
                record.id = 'bob';
                record.name = 'Bob';
            });
            return new Promise(() => {});
        },
    });
    typeTrigger(host);
    instance.push(record);
    expect(record.name).toBe('Bob');
    const alice = { id: 'alice', name: 'Alice' };
    expect(instance.getMentions()).toEqual([
        mode === 'textarea' ? { ...alice, start: 1, end: 7 } : alice,
    ]);
    expect(mode === 'textarea' ? host.value : host.textContent).toContain('@Alice');
});

it.each(['textarea', 'contenteditable'])('push stops when reading the mention replaces the %s instance', mode => {
    const host = makeHost(mode);
    instance = new MentionJS(host);
    instance.push({
        id: 1,
        get name() {
            instance.destroy();
            instance = new MentionJS(host);
            instance.push({ id: 2, name: 'New' });
            return 'Stale';
        },
    });

    expect((mode === 'textarea' ? host.value : host.textContent).trim()).toBe('@New');
    expect(instance.getMentions().map(item => item.name)).toEqual(['New']);
});

it('does not commit a mention when a custom result cancels its click', async () => {
    const host = makeHost('textarea');
    instance = new MentionJS(host, {
        searchFunction: async () => [{ id: 1, name: 'Alice' }],
        renderItem() {
            const item = document.createElement('div');
            item.textContent = 'Alice';
            item.addEventListener('click', event => event.preventDefault(), { once: true });
            return item;
        },
    });
    typeTrigger(host);
    const option = await vi.waitFor(() => {
        const option = document.querySelector('[role="option"]');
        expect(option).not.toBeNull();
        return option;
    });

    option.click();
    expect(host.value).toBe('@');
    expect(instance.getMentions()).toEqual([]);
    option.click();
    expect(instance.getMentions()).toMatchObject([{ id: 1, name: 'Alice' }]);
});

function makeIsland(trigger = '@') {
    const { inner, outer } = makeIslandHosts();
    instance = new MentionJS(outer, { emitInputOnProgrammaticChange: true });
    const island = new MentionJS(inner, { trigger });
    return { outer, inner, island };
}

it('reports only mentions committed in its own editing host', () => {
    const { inner, island } = makeIsland();
    try {
        inner.focus();
        window.getSelection().collapse(inner, 0);
        island.push({ id: 1, name: 'Inner' });
        expect(island.getMentions()).toEqual([{ id: '1', name: 'Inner' }]);
        expect(instance.getMentions()).toEqual([]);
    } finally { island.destroy(); }
});

it('push ignores a selection in an independently editable island', () => {
    const { inner, island } = makeIsland();
    try {
        inner.textContent = 'draft';
        inner.focus();
        window.getSelection().selectAllChildren(inner);
        instance.push({ id: 2, name: 'Outer' });
        expect(inner.textContent).toBe('draft');
        expect(island.getMentions()).toEqual([]);
        expect(instance.getMentions()).toEqual([{ id: '2', name: 'Outer' }]);
    } finally { island.destroy(); }
});

it('reconciling an outer edit does not invalidate an inner mention with another trigger', () => {
    const { inner, outer, island } = makeIsland('#');
    try {
        inner.focus();
        window.getSelection().collapse(inner, 0);
        island.push({ id: 1, name: 'Inner' });
        outer.focus();
        window.getSelection().collapse(outer, 0);
        instance.push({ id: 2, name: 'Outer' });
        expect(island.getMentions()).toEqual([{ id: '1', name: 'Inner' }]);
    } finally { island.destroy(); }
});

it('ignores a beforeinput trigger while selection belongs to a nested editing host', () => {
    const { inner, outer, island } = makeIsland();
    try {
        inner.focus();
        window.getSelection().collapse(inner, 0);
        const event = new InputEvent('beforeinput', {
            bubbles: true, cancelable: true, inputType: 'insertText', data: '@',
        });
        outer.dispatchEvent(event);
        expect(event.defaultPrevented).toBe(false);
        expect(inner.textContent).toBe('');
    } finally { island.destroy(); }
});

it('keeps saved mentions wrapped in non-editable markup without an inner editor', () => {
    const host = makeHost();
    instance = new MentionJS(host);
    instance.push({ id: 1, name: 'Saved' });
    const mention = host.querySelector('.mention');
    const wrapper = document.createElement('span');
    wrapper.setAttribute('contenteditable', 'false');
    mention.replaceWith(wrapper);
    wrapper.append(mention);
    expect(instance.getMentions()).toEqual([{ id: '1', name: 'Saved' }]);
});

it('Backspace at the start of a mention cannot edit text in an adjacent island', () => {
    const { inner, outer, island } = makeIsland();
    try {
        inner.textContent = 'draft';
        window.getSelection().collapse(outer, outer.childNodes.length);
        instance.push({ id: 2, name: 'Outer' });
        window.getSelection().collapse(outer.querySelector('.mention').firstChild, 0);
        outer.dispatchEvent(new InputEvent('beforeinput', {
            bubbles: true, cancelable: true, inputType: 'deleteContentBackward',
        }));
        expect(inner.textContent).toBe('draft');
    } finally { island.destroy(); }
});

it('does not place the outer caret on a separator from a nested editor', () => {
    const { inner, outer, island } = makeIsland();
    try {
        inner.textContent = ' draft';
        const selection = window.getSelection();
        selection.collapse(outer, 0);
        instance.push({ id: 2, name: 'Outer' });
        expect(inner.contains(selection.anchorNode)).toBe(false);
        expect(outer.querySelector('.mention').nextSibling.textContent).toBe('\u00A0');
    } finally { island.destroy(); }
});

describe('viewport positioning during pagination', () => {
    it.each([['scroll', 'resolve'], ['scroll', 'reject'], ['keyboard', 'resolve'], ['keyboard', 'reject']])('reanchors a page triggered by %s after %s', async (input, outcome) => {
        const host = makeHost();
        const page = Promise.withResolvers();
        const frames = new Map();
        let nextFrame = 0;
        const flushFrames = () => {
            const scheduled = [...frames.values()];
            frames.clear();
            scheduled.forEach(callback => callback(0));
        };
        const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
        const originalRect = HTMLElement.prototype.getBoundingClientRect;
        const originalScroll = HTMLElement.prototype.scrollIntoView;
        HTMLElement.prototype.scrollIntoView = () => {};
        const bounds = (top, left, width, height) => ({
            top, bottom: top + height, left, right: left + width, width, height,
        });
        vi.stubGlobal('innerHeight', 400);
        vi.stubGlobal('innerWidth', 500);
        vi.stubGlobal('requestAnimationFrame', callback => {
            frames.set(++nextFrame, callback);
            return nextFrame;
        });
        vi.stubGlobal('cancelAnimationFrame', id => frames.delete(id));
        const geometry = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function () {
            if (this.classList.contains('mention-dropdown')) {
                const rows = this.querySelectorAll('.mention-item[data-index]').length;
                const loader = this.querySelector('.mention-loading') ? 1 : 0;
                const available = parseFloat(this.style.getPropertyValue('--mention-dropdown-available-height')) || 240;
                return bounds(parseFloat(this.style.top) || 0, parseFloat(this.style.left) || 0,
                    220, Math.min(240, available, (rows + loader) * 50));
            }
            if (this.classList.contains('mention')) return bounds(330, 45, 12, 20);
            return originalRect.call(this);
        });
        try {
            const search = vi.fn((_query, next) => next ? page.promise : {
                items: [{ id: 1, name: 'Alice' }, { id: 2, name: 'Bob' }], nextPageUrl: '/next',
            });
            instance = new MentionJS(host, { debounceDelay: 0, searchFunction: search });
            typeTrigger(host);
            await vi.waitFor(() => expect(host.hasAttribute('aria-controls')).toBe(true));
            const dropdown = document.querySelector('.mention-dropdown');
            flushFrames();
            expect(dropdown.style.top).toBe('230px');
            if (input === 'keyboard') {
                host.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }));
            } else {
                // Simulate actual overflow (e.g. custom row heights).
                Object.defineProperties(dropdown, {
                    scrollHeight: { configurable: true, value: 150 },
                    clientHeight: { configurable: true, value: 100 },
                });
                dropdown.scrollTop = 50;
                dropdown.dispatchEvent(new Event('scroll'));
            }
            const selected = host.getAttribute('aria-activedescendant');
            await vi.waitFor(() => expect(dropdown.querySelector('.mention-loading')).not.toBeNull());
            flushFrames();
            expect(dropdown.style.top).toBe('180px');
            expect(host.getAttribute('aria-activedescendant')).toBe(selected);

            if (outcome === 'reject') page.reject(new Error('page failed'));
            else page.resolve({ items: Array.from({ length: 6 }, (_, index) =>
                ({ id: index + 3, name: 'Person ' + (index + 3) })), nextPageUrl: null });
            await vi.waitFor(() => expect(dropdown.querySelector('.mention-loading')).toBeNull());
            flushFrames();
            expect(dropdown.style.top).toBe(outcome === 'reject' ? '230px' : '90px');
            expect(dropdown.querySelectorAll('[data-index]')).toHaveLength(outcome === 'reject' ? 2 : 8);
            expect(host.getAttribute('aria-activedescendant')).toBe(selected);
            expect(document.activeElement).toBe(host);
            expect(search.mock.calls).toEqual([['', null], ['', '/next']]);
        } finally {
            instance?.destroy();
            geometry.mockRestore();
            if (originalScroll === undefined) delete HTMLElement.prototype.scrollIntoView;
            else HTMLElement.prototype.scrollIntoView = originalScroll;
            warning.mockRestore();
            vi.unstubAllGlobals();
        }
    });
});

it('does not fetch an obsolete page when its position frame starts a newer query', async () => {
    const host = makeHost('textarea');
    const frames = new Map();
    const originalScroll = HTMLElement.prototype.scrollIntoView;
    HTMLElement.prototype.scrollIntoView = () => {};
    let nextFrame = 0;
    let replaceOnRegistration = false;
    const flushFrames = () => {
        const callbacks = [...frames.values()];
        frames.clear();
        callbacks.forEach(callback => callback(0));
    };
    vi.stubGlobal('requestAnimationFrame', callback => {
        const id = ++nextFrame;
        frames.set(id, callback);
        if (replaceOnRegistration) {
            replaceOnRegistration = false;
            host.value = '@b';
            host.setSelectionRange(2, 2);
            host.dispatchEvent(new Event('input', { bubbles: true }));
        }
        return id;
    });
    vi.stubGlobal('cancelAnimationFrame', id => frames.delete(id));
    try {
        const search = vi.fn((query, page) => page
            ? [{ id: 3, name: 'Obsolete page' }]
            : query ? [{ id: 2, name: 'Bob' }]
                : { items: [{ id: 1, name: 'Alice' }], nextPageUrl: '/next' });
        instance = new MentionJS(host, { debounceDelay: 0, searchFunction: search });
        typeTrigger(host);
        await vi.waitFor(() => expect(host.hasAttribute('aria-controls')).toBe(true));
        flushFrames();
        replaceOnRegistration = true;
        host.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }));
        await vi.waitFor(() => expect(document.querySelector('.mention-name')?.textContent).toBe('Bob'));
        flushFrames();
        expect(search.mock.calls).toEqual([['', null], ['b', null]]);
        expect(document.querySelector('.mention-dropdown.active .mention-loading')).toBeNull();
        expect(document.getElementById(host.getAttribute('aria-activedescendant'))?.textContent).toContain('Bob');
    } finally {
        instance?.destroy();
        if (originalScroll === undefined) delete HTMLElement.prototype.scrollIntoView;
        else HTMLElement.prototype.scrollIntoView = originalScroll;
        vi.unstubAllGlobals();
    }
});

for (const replacementTrigger of ['#', '@']) {
    it.each(['selection-callback', 'selection-input', 'programmatic-input'])(
        `does not reconcile ${replacementTrigger} tokens owned by a replacement during %s`, async (phase) => {
            const editor = makeHost();
            let old, replacement, before, replacementSpan, committedInputs = 0;
            const replace = () => {
                if (replacement) return;
                old.destroy();
                editor.replaceChildren();
                replacement = instance = new MentionJS(editor, { trigger: replacementTrigger });
                replacement.push({ id: 2, name: 'Bob' });
                replacementSpan = editor.querySelector('span.mention');
                before = replacement.getMentions();
            };
            const selected = vi.fn(() => {
                if (phase === 'selection-callback') replace();
            });
            old = instance = new MentionJS(editor, {
                searchFunction: async () => [{ id: 1, name: 'Alice' }],
                onMentionSelect: selected,
                emitInputOnProgrammaticChange: phase === 'programmatic-input',
            });
            editor.addEventListener('input', () => {
                if (!editor.querySelector('[data-mention-id="1"]')) return;
                committedInputs++;
                if (phase !== 'selection-callback') replace();
            });
            if (phase === 'programmatic-input') {
                old.push({ id: 1, name: 'Alice' });
            } else {
                typeTrigger(editor);
                await vi.waitFor(() => expect(document.querySelector('[role="option"]')).not.toBeNull());
                editor.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
            }
            expect(before).toEqual([{ id: '2', name: 'Bob' }]);
            expect(replacement.getMentions()).toEqual(before);
            expect(editor.querySelector('span.mention')).toBe(replacementSpan);
            expect(replacementSpan.textContent).toBe(replacementTrigger + 'Bob');
            expect(committedInputs).toBe(1);
            if (phase === 'programmatic-input') expect(selected).not.toHaveBeenCalled();
            else expect(selected).toHaveBeenCalledExactlyOnceWith({ id: 1, name: 'Alice' });
        }
    );
}

it.each(['selection-callback', 'selection-input', 'programmatic-input'])(
    'still reconciles a committed token edited by the live instance during %s', async (phase) => {
        const editor = makeHost();
        const edit = () => { editor.querySelector('[data-mention-id="1"]').textContent = '@Edited'; };
        const selected = vi.fn(() => { if (phase === 'selection-callback') edit(); });
        instance = new MentionJS(editor, {
            searchFunction: async () => [{ id: 1, name: 'Alice' }],
            onMentionSelect: selected,
            emitInputOnProgrammaticChange: phase === 'programmatic-input',
        });
        editor.addEventListener('input', () => {
            if (phase !== 'selection-callback' && editor.querySelector('[data-mention-id="1"]')) edit();
        });
        if (phase === 'programmatic-input') instance.push({ id: 1, name: 'Alice' });
        else {
            typeTrigger(editor);
            await vi.waitFor(() => expect(document.querySelector('[role="option"]')).not.toBeNull());
            editor.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
        }
        expect(instance.getMentions()).toEqual([]);
        expect(editor.querySelector('span.mention')).toBeNull();
        expect(editor.textContent).toBe('@Edited\u00A0');
    }
);

describe('body-attached dropdown containing block', () => {
    it.each([
        ['static', 0, 0],
        ['relative', 55, 42],
    ])('translates document coordinates for a %s body', async (position, originX, originY) => {
        const originalStyle = document.body.getAttribute('style');
        document.body.style.cssText = 'position:' + position + ';margin:35px 48px;border:7px solid transparent';
        const bounds = (top, left, width, height) => ({
            top, bottom: top + height, left, right: left + width, width, height,
        });
        const geometry = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function () {
            if (this === document.body) return bounds(35, 48, 704, 1400);
            if (this.classList.contains('mention-dropdown')) {
                return bounds((parseFloat(this.style.top) || 0) + originY,
                    (parseFloat(this.style.left) || 0) + originX, 220, 100);
            }
            if (this.classList.contains('mention')) return bounds(150, 200, 12, 20);
            return bounds(0, 0, 0, 0);
        });
        vi.spyOn(document.body, 'clientLeft', 'get').mockReturnValue(7);
        vi.spyOn(document.body, 'clientTop', 'get').mockReturnValue(7);
        vi.stubGlobal('innerHeight', 600);
        vi.stubGlobal('innerWidth', 800);
        try {
            const host = makeHost();
            instance = new MentionJS(host, { searchFunction: async () => [{ id: 1, name: 'Alice' }] });
            typeTrigger(host);
            await vi.waitFor(() => {
                const dropdown = document.querySelector('.mention-dropdown.active');
                expect(dropdown).not.toBeNull();
                const rect = dropdown.getBoundingClientRect();
                expect([rect.left, rect.top]).toEqual([200, 170]);
            });
        } finally {
            instance?.destroy();
            geometry.mockRestore();
            vi.restoreAllMocks();
            vi.unstubAllGlobals();
            if (originalStyle === null) document.body.removeAttribute('style');
            else document.body.setAttribute('style', originalStyle);
        }
    });
});

describe('positioned document root containing block', () => {
    it.each([[0, false], [0, true], [6, false], [6, true]])('retains the root border when CSSOM client metrics are %ipx (above=%s)', async (clientBorder, above) => {
        const root = document.documentElement;
        const originalStyle = root.getAttribute('style');
        const originalScroller = Object.getOwnPropertyDescriptor(document, 'scrollingElement');
        root.style.cssText = 'position:relative;margin:20px;border:6px solid transparent';
        Object.defineProperty(document, 'scrollingElement', { configurable: true, value: root });
        const bounds = (top, left, width, height) => ({
            top, bottom: top + height, left, right: left + width, width, height,
        });
        // Actual native root padding-edge measurement at page scrollY=200
        // is (26,-174) on both Chromium and Firefox, but their client
        // metrics differ (6px and 0px, respectively).
        const geometry = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function () {
            if (this === root) return bounds(-180, 20, 760, 1400);
            if (this.classList.contains('mention-dropdown')) {
                return bounds((parseFloat(this.style.top) || 0) - 174,
                    (parseFloat(this.style.left) || 0) + 26, 220, 100);
            }
            if (this.classList.contains('mention')) return above ? bounds(519, 636, 12, 24) : bounds(150, 200, 12, 24);
            return bounds(0, 0, 0, 0);
        });
        vi.spyOn(root, 'clientLeft', 'get').mockReturnValue(clientBorder);
        vi.spyOn(root, 'clientTop', 'get').mockReturnValue(clientBorder);
        vi.spyOn(root, 'scrollTop', 'get').mockReturnValue(200);
        vi.stubGlobal('scrollY', 200);
        vi.stubGlobal('innerHeight', 600);
        vi.stubGlobal('innerWidth', 800);
        try {
            const host = makeHost();
            instance = new MentionJS(host, { searchFunction: async () => [{ id: 1, name: 'Alice' }] });
            typeTrigger(host);
            await vi.waitFor(() => {
                const dropdown = document.querySelector('.mention-dropdown.active');
                expect(dropdown).not.toBeNull();
                const rect = dropdown.getBoundingClientRect();
                if (above) {
                    // Above the trigger and clamped at the viewport's right edge.
                    expect([rect.right, rect.bottom]).toEqual([790, 519]);
                } else {
                    expect([rect.left, rect.top]).toEqual([200, 174]);
                }
            });
        } finally {
            instance?.destroy();
            geometry.mockRestore();
            vi.restoreAllMocks();
            vi.unstubAllGlobals();
            if (originalStyle === null) root.removeAttribute('style');
            else root.setAttribute('style', originalStyle);
            if (originalScroller) Object.defineProperty(document, 'scrollingElement', originalScroller);
            else delete document.scrollingElement;
        }
    });
});

describe('textarea deletion range redirected by a host listener', () => {
    it.each([
        ['deleteContentForward', 0, 7],
        ['deleteContentBackward', 7, 0],
    ].flatMap(([inputType, start, target]) => [false, true].map(earlyRead => [inputType, start, target, earlyRead])))(
        'does not attach a deleted ID after %s moves from %i to %i (early read=%s)',
        (inputType, start, target, earlyRead) => {
            const host = makeHost('textarea');
            const inspected = [];
            if (earlyRead) host.addEventListener('input', () => inspected.push(instance.getMentions()));
            instance = new MentionJS(host);
            instance.push({ id: 'first', name: 'Alice' });
            instance.push({ id: 'second', name: 'Alice' });
            host.setSelectionRange(start, start + 7);
            host.addEventListener('beforeinput', () => host.setSelectionRange(target, target + 7), { once: true });
            host.dispatchEvent(new InputEvent('beforeinput', { bubbles: true, cancelable: true, inputType }));
            // Native Chromium applies the redirected deletion, with the
            // collapsed caret at the actual deletion start.
            host.value = '@Alice ';
            host.setSelectionRange(target, target);
            host.dispatchEvent(new InputEvent('input', { bubbles: true, inputType }));
            expect(instance.getMentions()).toEqual([]);
            if (earlyRead) expect(inspected).toEqual([[]]);
        }
    );

    it('does not use a caret moved by an earlier input listener to invent an ID', () => {
        const host = makeHost('textarea');
        const inspected = [];
        host.addEventListener('input', () => {
            host.setSelectionRange(7, 7);
            inspected.push(instance.getMentions());
        });
        instance = new MentionJS(host);
        instance.push({ id: 'first', name: 'Alice' });
        instance.push({ id: 'second', name: 'Alice' });
        host.setSelectionRange(0, 7);
        host.dispatchEvent(new InputEvent('beforeinput', { bubbles: true, cancelable: true, inputType: 'deleteContentForward' }));
        // The actual deletion removed the first token. The host moves the
        // resulting caret to the other plausible range before our listener.
        host.value = '@Alice ';
        host.setSelectionRange(0, 0);
        host.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'deleteContentForward' }));
        expect(instance.getMentions()).toEqual([]);
        expect(inspected).toEqual([[]]);
    });

    it.each([
        ['deleteContentForward', 0, 'second'],
        ['deleteContentBackward', 7, 'first'],
        ['deleteByCut', 0, 'second'],
    ])('retains the exact surviving ID for an unchanged %s range', (inputType, start, id) => {
        const host = makeHost('textarea');
        instance = new MentionJS(host);
        instance.push({ id: 'first', name: 'Alice' });
        instance.push({ id: 'second', name: 'Alice' });
        host.setSelectionRange(start, start + 7);
        host.dispatchEvent(new InputEvent('beforeinput', { bubbles: true, cancelable: true, inputType }));
        host.value = '@Alice ';
        host.setSelectionRange(start, start);
        host.dispatchEvent(new InputEvent('input', { bubbles: true, inputType }));
        expect(instance.getMentions()).toEqual([{ id, name: 'Alice', start: 0, end: 6 }]);
    });

    it.each([
        ['deleteContentForward', 0, 9, '@Alice | ', { id: 'first', name: 'Alice', start: 0, end: 6 }],
        ['deleteContentBackward', 9, 0, '| @Carol ', { id: 'second', name: 'Carol', start: 2, end: 8 }],
    ])('preserves unambiguous survivors despite conflicting %s and an early read', (inputType, start, target, value, survivor) => {
        const host = makeHost('textarea');
        const inspected = [];
        host.addEventListener('input', () => inspected.push(instance.getMentions()));
        instance = new MentionJS(host);
        instance.push({ id: 'first', name: 'Alice' });
        // The literal separator proves whole-token alignment independently
        // of the two mention triggers.
        host.value += '| ';
        host.setSelectionRange(host.value.length, host.value.length);
        instance.push({ id: 'second', name: 'Carol' });
        host.setSelectionRange(start, start + 7);
        host.addEventListener('beforeinput', () => host.setSelectionRange(target, target + 7), { once: true });
        host.dispatchEvent(new InputEvent('beforeinput', { bubbles: true, cancelable: true, inputType }));
        host.value = value;
        host.setSelectionRange(target, target);
        host.dispatchEvent(new InputEvent('input', { bubbles: true, inputType }));
        expect(instance.getMentions()).toEqual([survivor]);
        expect(inspected).toEqual([[survivor]]);
    });
});

it.each(['textarea', 'contenteditable'])('owns editor resize observation only for the current %s dropdown', async mode => {
    const observers = [];
    class ResizeObserver {
        constructor(callback) { this.callback = callback; this.observe = vi.fn(); this.disconnect = vi.fn(); observers.push(this); }
        deliver() { this.callback([{ target: host }], this); }
    }
    vi.stubGlobal('ResizeObserver', ResizeObserver);
    const host = makeHost(mode);
    const searchFunction = vi.fn(async () => [{ id: 1, name: 'Alice' }]);
    const nextFrame = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    let left = 120;
    const bounds = () => ({ left, top: 50, right: left + 180, bottom: 76, width: 180, height: 26 });
    const anchor = () => mode === 'textarea' ? host : host.querySelector('span.mention.active');
    const open = async () => {
        host.focus();
        typeTrigger(host);
        await vi.waitFor(() => expect(document.querySelector('.mention-dropdown.active')).not.toBeNull());
        vi.spyOn(anchor(), 'getBoundingClientRect').mockImplementation(bounds);
        const dropdown = document.querySelector('.mention-dropdown.active');
        // JSDOM has no layout; model the list's already assigned CSS box.
        vi.spyOn(dropdown, 'getBoundingClientRect').mockImplementation(() => {
            const x = parseFloat(dropdown.style.left) || 0, y = parseFloat(dropdown.style.top) || 0;
            return { left: x, top: y, right: x + 220, bottom: y + 56, width: 220, height: 56 };
        });
        return dropdown;
    };
    try {
        instance = new MentionJS(host, { debounceDelay: 0, searchFunction });
        const first = await open();
        expect(observers).toHaveLength(1);
        expect(observers[0].observe).toHaveBeenCalledWith(host);
        observers[0].deliver();
        await vi.waitFor(() => expect(first.style.left).toBe('120px'));
        expect(searchFunction).toHaveBeenCalledTimes(1);
        host.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
        expect(observers[0].disconnect).toHaveBeenCalledTimes(1);
        expect(first.isConnected).toBe(false);
        instance.clear();
        const second = await open();
        expect(observers).toHaveLength(2);
        observers[1].deliver();
        await vi.waitFor(() => expect(second.style.left).toBe('120px'));
        left = 180;
        observers[0].deliver();
        await nextFrame();
        expect(second.style.left).toBe('120px');
        observers[1].deliver();
        await vi.waitFor(() => expect(second.style.left).toBe('180px'));
        expect(searchFunction).toHaveBeenCalledTimes(2);
        instance.destroy();
        expect(observers[1].disconnect).toHaveBeenCalledTimes(1);
        observers[1].deliver();
        expect(document.querySelector('.mention-dropdown')).toBeNull();
    } finally {
        instance?.destroy();
        instance = null;
        vi.unstubAllGlobals();
        vi.restoreAllMocks();
    }
});

it.each(['constructor', 'observe'])('keeps the existing positioning fallback if ResizeObserver %s fails', async phase => {
    const disconnect = vi.fn();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.stubGlobal('ResizeObserver', class {
        constructor() { if (phase === 'constructor') throw Error('unavailable'); }
        observe() { throw Error('unavailable'); }
        disconnect() { disconnect(); }
    });
    try {
        const host = makeHost('textarea');
        instance = new MentionJS(host, { debounceDelay: 0, searchFunction: async () => [{ id: 1, name: 'Alice' }] });
        typeTrigger(host);
        await vi.waitFor(() => expect(document.querySelector('.mention-dropdown.active')).not.toBeNull());
        expect(disconnect).toHaveBeenCalledTimes(phase === 'observe' ? 1 : 0);
        host.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
        expect(instance.getMentions()).toHaveLength(1);
        expect(warn).toHaveBeenCalledTimes(1);
    } finally {
        instance?.destroy();
        instance = null;
        vi.unstubAllGlobals();
        vi.restoreAllMocks();
    }
});

it('disconnects even a late resize registration during reentrant editor destruction', async () => {
    let live = false;
    const disconnect = vi.fn(() => { live = false; });
    vi.stubGlobal('ResizeObserver', class {
        observe() { instance.destroy(); live = true; }
        disconnect() { disconnect(); }
    });
    try {
        const host = makeHost('textarea');
        instance = new MentionJS(host, { debounceDelay: 0, searchFunction: async () => [{ id: 1, name: 'Alice' }] });
        typeTrigger(host);
        await vi.waitFor(() => expect(disconnect).toHaveBeenCalledTimes(2));
        expect(live).toBe(false);
        expect(document.querySelector('.mention-dropdown')).toBeNull();
    } finally {
        instance?.destroy();
        instance = null;
        vi.unstubAllGlobals();
    }
});

it.each(['textarea', 'contenteditable'])('keeps %s custom row content separate from the pagination indicator', async mode => {
    const host = makeHost(mode);
    const page = Promise.withResolvers();
    const card = document.createElement('div');
    const avatarStatus = document.createElement('span');
    avatarStatus.className = 'mention-loading';
    avatarStatus.textContent = 'Loading avatar';
    card.append(avatarStatus);
    const indicator = document.createElement('div');
    indicator.textContent = 'Loading more results';
    const renderLoading = vi.fn(() => indicator);
    instance = new MentionJS(host, {
        debounceDelay: 0,
        searchFunction: (_query, next) => next ? page.promise : {
            items: [{ id: 1, name: 'Alice' }], nextPageUrl: '/next',
        },
        renderItem: data => data.id === 1 ? card : document.createElement('div'),
        renderLoading,
    });
    typeTrigger(host);
    await vi.waitFor(() => expect(card.closest('.mention-dropdown.active')).not.toBeNull());
    const list = card.parentElement;
    // JSDOM has no native layout; the visible row's keyboard interaction is the public seam.
    card.scrollIntoView = () => {};
    host.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }));
    expect(renderLoading).toHaveBeenCalledTimes(1);
    expect(indicator.parentElement).toBe(list);
    expect(avatarStatus.parentElement).toBe(card);
    page.resolve({ items: [{ id: 2, name: 'Bob' }], nextPageUrl: null });
    await vi.waitFor(() => expect(list.querySelectorAll('[role="option"]')).toHaveLength(2));
    expect(indicator.isConnected).toBe(false);
    expect(avatarStatus.parentElement).toBe(card);
    expect(card.parentElement).toBe(list);
    host.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    expect(instance.getMentions()[0].name).toBe('Alice');
});

it.each(['textarea', 'contenteditable'])('selects the owning %s suggestion when custom result content has a local item index', async mode => {
    const host = makeHost(mode);
    const renderItem = ({ name }) => {
        const card = document.createElement('div');
        const badge = document.createElement('span');
        badge.className = 'mention-item';
        badge.dataset.index = '0';
        badge.textContent = name;
        card.append(badge);
        return card;
    };
    instance = new MentionJS(host, {
        debounceDelay: 0,
        searchFunction: async () => [{ id: 1, name: 'Alice' }, { id: 2, name: 'Bob' }],
        renderItem,
    });
    typeTrigger(host);
    const second = await vi.waitFor(() => {
        const option = document.querySelector('.mention-dropdown.active > [role="option"][data-index="1"]');
        expect(option).not.toBeNull();
        return option;
    });
    const badge = second.firstElementChild;
    badge.dispatchEvent(new MouseEvent('mousemove', { bubbles: true }));
    expect(host.getAttribute('aria-activedescendant')).toBe(second.id);
    expect(second.getAttribute('aria-selected')).toBe('true');
    expect(badge.hasAttribute('aria-selected')).toBe(false);
    badge.click();
    expect(instance.getMentions().map(({ name }) => name)).toEqual(['Bob']);
});

it.each(['textarea','contenteditable'])('repositions an above-placed %s dropdown when late custom content changes size', async mode => {
    const observers=[];
    class ResizeObserver {
        constructor(callback) { this.callback=callback;this.targets=new Set();this.disconnect=vi.fn(()=>this.targets.clear());observers.push(this); }
        observe(target) { this.targets.add(target); }
        unobserve(target) { this.targets.delete(target); }
        deliver(target) { if(this.targets.has(target))this.callback([{target}],this); }
    }
    vi.stubGlobal('ResizeObserver',ResizeObserver);
    vi.stubGlobal('innerHeight',600);
    const host=makeHost(mode);
    const searchFunction=vi.fn(async()=>[{id:'alice',name:'Alice'}]);
    const renderItem=()=>{const row=document.createElement('div');row.textContent='Alice';return row;};
    try {
        instance=new MentionJS(host,{debounceDelay:0,searchFunction,renderItem});
        typeTrigger(host);
        await vi.waitFor(()=>expect(document.querySelector('.mention-dropdown.active')).not.toBeNull());
        const list=document.querySelector('.mention-dropdown.active'),row=list.querySelector('[data-index]');
        const anchor=mode==='textarea'?host:host.querySelector('span.mention.active');
        vi.spyOn(anchor,'getBoundingClientRect').mockImplementation(()=>({left:20,top:545,right:200,bottom:571,width:180,height:26}));
        let height=65;
        vi.spyOn(list,'getBoundingClientRect').mockImplementation(()=>{
            const top=parseFloat(list.style.top)||0,left=parseFloat(list.style.left)||0;
            return {left,top,right:left+220,bottom:top+height,width:220,height};
        });
        observers[0].deliver(host);
        await vi.waitFor(()=>expect(parseFloat(list.style.top)).toBeGreaterThan(300));
        const firstTop=parseFloat(list.style.top),selectedId=host.getAttribute('aria-activedescendant');
        height=215;
        // A rendered row or the popup itself expands independently of the editor.
        observers[0].deliver(list);
        await vi.waitFor(()=>expect(parseFloat(list.style.top)).toBe(firstTop-150));
        height=65;
        observers[0].deliver(row);
        await vi.waitFor(()=>expect(parseFloat(list.style.top)).toBe(firstTop));
        expect(host.getAttribute('aria-activedescendant')).toBe(selectedId);
        expect(searchFunction).toHaveBeenCalledTimes(1);
        host.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true,cancelable:true}));
        expect(instance.getMentions()).toHaveLength(1);
        expect(observers[0].targets.size).toBe(0);
        expect(observers[0].disconnect).toHaveBeenCalledTimes(1);
    } finally { instance?.destroy();instance=null;vi.unstubAllGlobals();vi.restoreAllMocks(); }
});

it('observes natural row sizes through loading and pagination, releasing retired rows', async () => {
    const observers=[];
    class ResizeObserver {
        constructor(callback) { this.callback=callback;this.targets=new Set();observers.push(this); }
        observe(target) { this.targets.add(target); }
        unobserve(target) { this.targets.delete(target); }
        disconnect() { this.targets.clear(); }
    }
    vi.stubGlobal('ResizeObserver',ResizeObserver);
    const host=makeHost('textarea'),load=Promise.withResolvers();
    const searchFunction=vi.fn(async(_query,next)=>next?load.promise:{items:[{id:'one',name:'One'}],nextPageUrl:'/next'});
    try {
        instance=new MentionJS(host,{debounceDelay:0,searchFunction});
        typeTrigger(host);
        await vi.waitFor(()=>expect(document.querySelector('.mention-dropdown.active')).not.toBeNull());
        const list=document.querySelector('.mention-dropdown.active'),first=list.querySelector('[data-index]');
        expect(observers[0].targets).toEqual(new Set([host,list,first]));
        Object.defineProperties(list, {
            scrollHeight: { configurable:true,value:52 },
            clientHeight: { configurable:true,value:20 },
        });
        list.scrollTop=32;
        list.dispatchEvent(new Event('scroll'));
        await vi.waitFor(()=>expect(list.querySelector('.mention-loading')).not.toBeNull());
        const loader=list.querySelector('.mention-loading');
        expect(observers[0].targets.has(loader)).toBe(true);
        load.resolve({items:[{id:'two',name:'Two'}],nextPageUrl:null});
        await vi.waitFor(()=>expect(list.querySelectorAll('[data-index]')).toHaveLength(2));
        const second=list.querySelector('[data-index="1"]');
        expect(observers[0].targets).toEqual(new Set([host,list,first,second]));
        host.value='@New';host.setSelectionRange(4,4);
        host.dispatchEvent(new Event('input',{bubbles:true}));
        await vi.waitFor(()=>expect(list.querySelector('[data-index]')).not.toBe(first));
        expect(observers[0].targets).toEqual(new Set([host,list,list.querySelector('[data-index]')]));
        instance.destroy();instance=null;
        expect(observers[0].targets.size).toBe(0);
    } finally { instance?.destroy();instance=null;vi.unstubAllGlobals();vi.restoreAllMocks(); }
});

it.each(['textarea','contenteditable'])('keeps %s popup in the visible viewport through resize and pan, with owned listeners', async mode => {
    const viewport = new EventTarget();
    Object.assign(viewport,{width:390,height:800,offsetLeft:0,offsetTop:0});
    const add=vi.spyOn(viewport,'addEventListener'),remove=vi.spyOn(viewport,'removeEventListener');
    vi.stubGlobal('visualViewport',viewport);
    vi.stubGlobal('innerWidth',390);
    vi.stubGlobal('innerHeight',800);
    const host=makeHost(mode),searchFunction=vi.fn(async()=>[{id:'alice',name:'Alice'}]);
    const nextFrame=()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
    try {
        instance=new MentionJS(host,{debounceDelay:0,searchFunction});
        typeTrigger(host);
        await vi.waitFor(()=>expect(document.querySelector('.mention-dropdown.active')).not.toBeNull());
        const list=document.querySelector('.mention-dropdown.active');
        const anchor=mode==='textarea'?host:host.querySelector('span.mention.active');
        let left=20,top=350;
        vi.spyOn(anchor,'getBoundingClientRect').mockImplementation(()=>({
            left,top,right:left+35,bottom:top+22,width:35,height:22,
        }));
        vi.spyOn(list,'getBoundingClientRect').mockImplementation(()=>{
            const x=parseFloat(list.style.left)||0,y=parseFloat(list.style.top)||0;
            const width=Math.min(220,parseFloat(list.style.getPropertyValue('--mention-dropdown-available-width'))||370);
            const height=Math.min(200,parseFloat(list.style.getPropertyValue('--mention-dropdown-available-height'))||240);
            return {left:x,top:y,right:x+width,bottom:y+height,width,height};
        });
        window.dispatchEvent(new Event('resize'));
        await vi.waitFor(()=>expect(parseFloat(list.style.top)).toBeGreaterThan(300));
        const active=host.getAttribute('aria-activedescendant');
        Object.assign(viewport,{width:195,height:400});
        viewport.dispatchEvent(new Event('resize'));
        await vi.waitFor(()=>{
            const rect=list.getBoundingClientRect();
            expect(rect.right).toBeLessThanOrEqual(185);
            expect(rect.bottom).toBeLessThanOrEqual(top+5);
            expect(rect.top).toBeGreaterThanOrEqual(10);
        });
        expect(list.style.getPropertyValue('--mention-dropdown-available-width')).toBe('175px');
        Object.assign(viewport,{offsetLeft:171,offsetTop:326});
        left=260;top=680;
        viewport.dispatchEvent(new Event('scroll'));
        await vi.waitFor(()=>{
            const rect=list.getBoundingClientRect();
            expect(rect.left).toBeGreaterThanOrEqual(181);
            expect(rect.right).toBeLessThanOrEqual(356);
            expect(rect.top).toBeGreaterThanOrEqual(336);
            expect(rect.bottom).toBeLessThanOrEqual(top+5);
        });
        Object.assign(viewport,{width:390,height:800,offsetLeft:0,offsetTop:0});
        left=20;top=350;
        viewport.dispatchEvent(new Event('resize'));
        await vi.waitFor(()=>{
            expect(list.style.getPropertyValue('--mention-dropdown-available-width')).toBe('');
            expect(parseFloat(list.style.top)).toBeGreaterThan(300);
        });
        expect(host.getAttribute('aria-activedescendant')).toBe(active);
        expect(searchFunction).toHaveBeenCalledTimes(1);
        expect(add.mock.calls.map(([type])=>type)).toEqual(['resize','scroll']);
        const stale=add.mock.calls[0][1];
        host.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true,cancelable:true}));
        expect(remove.mock.calls.map(([type,handler])=>[type,handler])).toEqual([['resize',stale],['scroll',stale]]);
        instance.clear();host.focus();typeTrigger(host);
        await vi.waitFor(()=>expect(document.querySelector('.mention-dropdown.active')).not.toBeNull());
        const second=document.querySelector('.mention-dropdown.active'),secondTop=second.style.top;
        stale();
        await nextFrame();
        expect(second.style.top).toBe(secondTop);
        instance.destroy();instance=null;
        expect(remove.mock.calls.map(([type])=>type)).toEqual(['resize','scroll','resize','scroll']);
    } finally { instance?.destroy();instance=null;vi.unstubAllGlobals();vi.restoreAllMocks(); }
});

it('retains the layout viewport fallback after a partial visual viewport registration failure', async () => {
    const listeners=new Map(),warn=vi.spyOn(console,'warn').mockImplementation(()=>{});
    const viewport={
        width:390,height:600,offsetLeft:0,offsetTop:0,
        addEventListener(type,handler) {
            if(type==='scroll')throw Error('visual scroll unavailable');
            listeners.set(type,handler);
        },
        removeEventListener(type,handler) {
            if(listeners.get(type)===handler)listeners.delete(type);
        },
    };
    vi.stubGlobal('visualViewport',viewport);
    try {
        const host=makeHost('textarea');
        instance=new MentionJS(host,{debounceDelay:0,searchFunction:async()=>[{id:'alice',name:'Alice'}]});
        typeTrigger(host);
        await vi.waitFor(()=>expect(document.querySelector('.mention-dropdown.active')).not.toBeNull());
        expect(listeners.size).toBe(0);
        expect(warn).toHaveBeenCalledTimes(1);
        host.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true,cancelable:true}));
        expect(instance.getMentions()).toHaveLength(1);
    } finally { instance?.destroy();instance=null;vi.unstubAllGlobals();vi.restoreAllMocks(); }
});

it('removes a visual viewport listener registered after reentrant destruction', async () => {
    const listeners=new Map();
    const viewport={
        width:390,height:600,offsetLeft:0,offsetTop:0,
        addEventListener(type,handler) {
            instance.destroy();
            listeners.set(type,handler);
        },
        removeEventListener(type,handler) {
            if(listeners.get(type)===handler)listeners.delete(type);
        },
    };
    vi.stubGlobal('visualViewport',viewport);
    try {
        const host=makeHost('textarea');
        instance=new MentionJS(host,{debounceDelay:0,searchFunction:async()=>[{id:'alice',name:'Alice'}]});
        typeTrigger(host);
        await vi.waitFor(()=>expect(document.querySelector('.mention-dropdown')).toBeNull());
        await new Promise(resolve=>setTimeout(resolve,30));
        expect(listeners.size).toBe(0);
    } finally { instance?.destroy();instance=null;vi.unstubAllGlobals();vi.restoreAllMocks(); }
});

it.each(['textarea','contenteditable'])('keeps %s scale-one scrollbar geometry unless the visual area truly shrinks', async mode => {
    const viewport=new EventTarget();
    Object.assign(viewport,{width:785,height:600,offsetLeft:0,offsetTop:0,scale:1});
    vi.stubGlobal('visualViewport',viewport);
    vi.stubGlobal('innerWidth',800);
    vi.stubGlobal('innerHeight',600);
    vi.spyOn(document.documentElement,'clientWidth','get').mockReturnValue(785);
    vi.spyOn(document.documentElement,'clientHeight','get').mockReturnValue(600);
    const host=makeHost(mode);
    try {
        instance=new MentionJS(host,{debounceDelay:0,searchFunction:async()=>[{id:'alice',name:'Alice'}]});
        typeTrigger(host);
        await vi.waitFor(()=>expect(document.querySelector('.mention-dropdown.active')).not.toBeNull());
        const list=document.querySelector('.mention-dropdown.active'),anchor=mode==='textarea'?host:host.querySelector('span.mention.active');
        let top=550;
        vi.spyOn(anchor,'getBoundingClientRect').mockImplementation(()=>({
            left:650,top,right:685,bottom:top+22,width:35,height:22,
        }));
        vi.spyOn(list,'getBoundingClientRect').mockImplementation(()=>{
            const left=parseFloat(list.style.left)||0,y=parseFloat(list.style.top)||0;
            return {left,top:y,right:left+220,bottom:y+160,width:220,height:160};
        });
        window.dispatchEvent(new Event('resize'));
        await vi.waitFor(()=>expect(list.getBoundingClientRect().right).toBe(790));
        expect(list.style.getPropertyValue('--mention-dropdown-available-width')).toBe('');
        // A genuine visual-only height reduction at scale 1, unlike a
        // classic layout scrollbar, must use the visible viewport bounds.
        viewport.height=375;top=330;
        viewport.dispatchEvent(new Event('resize'));
        await vi.waitFor(()=>{
            const rect=list.getBoundingClientRect();
            expect(rect.right).toBe(775);
            expect(rect.bottom).toBeLessThanOrEqual(top+5);
        });
        expect(list.style.getPropertyValue('--mention-dropdown-available-width')).toBe('765px');
        viewport.height=600;top=550;
        viewport.dispatchEvent(new Event('resize'));
        await vi.waitFor(()=>expect(list.getBoundingClientRect().right).toBe(790));
        expect(list.style.getPropertyValue('--mention-dropdown-available-width')).toBe('');
    } finally { instance?.destroy();instance=null;vi.unstubAllGlobals();vi.restoreAllMocks(); }
});
