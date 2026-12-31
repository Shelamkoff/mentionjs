// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runInNewContext } from 'node:vm';
import MentionModule from '../mention.js';

const MentionJS = MentionModule?.default ?? MentionModule;
const instances = [];
afterEach(() => {
    for (const instance of instances.splice(0)) instance.destroy();
    document.body.innerHTML = '';
    vi.restoreAllMocks();
});

function makeTextarea(options) {
    const field = document.createElement('textarea');
    document.body.appendChild(field);
    const instance = new MentionJS(field, options);
    instances.push(instance);
    return { field, instance };
}

function typeQuery(field, query) {
    field.value = '@' + query;
    field.setSelectionRange(field.value.length, field.value.length);
    field.dispatchEvent(new Event('input', { bubbles: true }));
}

describe('search-result and reporting isolation', () => {
    it('handles an item whose ID getter throws without rejecting a public input handler', async () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        const { field, instance } = makeTextarea({
            searchFunction: async () => [{ name: 'Alice', get id() { throw new Error('revoked data'); } }],
        });
        field.focus();
        field.value = '@';
        field.setSelectionRange(1, 1);
        await expect(instance._onTextareaInput()).resolves.toBeUndefined();
        expect(warn).toHaveBeenCalledWith(
            'MentionJS: searchFunction returned an invalid result',
            expect.any(Error)
        );
        expect(instance.getMentions()).toEqual([]);
        expect(document.querySelector('.mention-dropdown')).toBeNull();
    });

    it('handles a throwing nextPageUrl accessor as an invalid result', async () => {
        const { instance } = makeTextarea({
            searchFunction: async () => ({
                items: [{ id: 1, name: 'Alice' }],
                get nextPageUrl() { throw new Error('revoked pagination'); },
            }),
        });
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        const result = await instance._searchSession.search('');
        expect(typeof result).toBe('symbol');
        expect(instance._searchSession.items).toEqual([]);
    });

    it('isolates an exception from console.warn while the search callback rejects', async () => {
        const { field, instance } = makeTextarea({
            searchFunction: async () => { throw new Error('request failed'); },
        });
        vi.spyOn(console, 'warn').mockImplementation(() => {
            throw new Error('logging failed');
        });
        field.focus();
        field.value = '@';
        field.setSelectionRange(1, 1);
        await expect(instance._onTextareaInput()).resolves.toBeUndefined();
        expect(document.querySelector('.mention-dropdown')).toBeNull();
    });

    it('falls back to default renderer if both custom renderer and logger fail', () => {
        const { instance } = makeTextarea({
            renderItem() { throw new Error('renderer failed'); },
        });
        vi.spyOn(console, 'warn').mockImplementation(() => {
            throw new Error('logging failed');
        });
        instance._ui.mount('textarea');
        expect(() => instance._ui.render([{ id: 1, name: 'Alice' }], 0)).not.toThrow();
        expect(instance._ui.el.querySelector('.mention-name')?.textContent).toBe('Alice');
    });

    it('commits the displayed suggestion if the caller reorders its result array', async () => {
        const users = [{ id: 1, name: 'Alice' }, { id: 2, name: 'Bob' }];
        const { field, instance } = makeTextarea({ searchFunction: async () => users });
        field.focus();
        typeQuery(field, '');
        const firstOption = await vi.waitFor(() => {
            const option = document.querySelector('[role="option"]');
            expect(option?.textContent).toContain('Alice');
            return option;
        });

        users.reverse();
        firstOption.click();

        expect(field.value).toBe('@Alice ');
        expect(instance.getMentions()).toEqual([{ id: 1, name: 'Alice', start: 0, end: 6 }]);
    });

    it('does not inspect a rejected search reason unsafely', async () => {
        const reason = { get name() { throw new Error('inaccessible error name'); } };
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        const { field, instance } = makeTextarea({ searchFunction: async () => { throw reason; } });
        field.focus();
        field.value = '@';
        field.setSelectionRange(1, 1);
        await expect(instance._onTextareaInput()).resolves.toBeUndefined();
        expect(warn).toHaveBeenCalledWith('MentionJS: search failed', reason);
        expect(document.querySelector('.mention-dropdown')).toBeNull();
    });

    it('releases the previous dropdown when the current provider aborts independently', async () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        const { field, instance } = makeTextarea({
            debounceDelay: 0,
            searchFunction: async query => {
                if (query === 'b') throw new DOMException('Provider cancelled', 'AbortError');
                return [{ id: 1, name: 'Alice' }];
            },
        });
        field.focus();
        typeQuery(field, '');
        await vi.waitFor(() => expect(document.querySelector('[role="option"]')).toBeTruthy());
        field.value = '@b';
        field.setSelectionRange(2, 2);
        await instance._onTextareaInput();
        expect(document.querySelector('.mention-dropdown')).toBeNull();
        const escape = new KeyboardEvent('keydown', { key: 'Escape', cancelable: true });
        expect(field.dispatchEvent(escape)).toBe(true);
        expect(warn).not.toHaveBeenCalled();
    });

    it('ignores a settled search when another input arrives before the UI continuation', async () => {
        const { field } = makeTextarea({
            debounceDelay: 0,
            searchFunction: async query => query === '' ? {
                get items() {
                    queueMicrotask(() => typeQuery(field, 'b'));
                    return [{ id: 1, name: 'Alice' }];
                },
            } : [{ id: 2, name: 'Bob' }],
        });
        field.focus();
        typeQuery(field, '');
        await vi.waitFor(() => expect(document.querySelector('[role="option"]')?.textContent).toContain('Bob'));
        document.querySelector('[role="option"]').click();
        expect(field.value).toBe('@Bob ');
    });

    it('does not close a newer query after reporting a failed search', async () => {
        const { field } = makeTextarea({
            debounceDelay: 0,
            searchFunction: async query => {
                if (!query) throw new Error('offline');
                return [{ id: 2, name: 'Bob' }];
            },
        });
        vi.spyOn(console, 'warn').mockImplementationOnce(() => {
            queueMicrotask(() => typeQuery(field, 'b'));
        });
        field.focus();
        typeQuery(field, '');
        await vi.waitFor(() => expect(document.querySelector('[role="option"]')?.textContent).toContain('Bob'));
    });

    it.each(['changed', 'detached', 'detached before failure'])('drops pagination when the textarea is silently %s', async mode => {
        const rendered = [];
        const { field, instance } = makeTextarea({
            debounceDelay: 0,
            searchFunction: async (query, page) => {
                if (!page) return { items: [{ id: 1, name: 'Alice' }], nextPageUrl: 'next' };
                if (mode === 'changed') field.value = '@b';
                else field.remove();
                if (mode === 'detached before failure') throw new Error('offline');
                return [{ id: 2, name: 'Alfred' }];
            },
            renderItem(item) { rendered.push(item.name); },
        });
        field.focus();
        typeQuery(field, 'a');
        await vi.waitFor(() => expect(rendered).toEqual(['Alice']));
        await instance._loadMoreResults();
        expect(rendered).toEqual(['Alice']);
        expect(document.querySelector('.mention-dropdown')).toBeNull();
        expect(field.getAttribute('aria-expanded')).not.toBe('true');
    });

    it('does not render a page superseded in the microtask before append', async () => {
        const rendered = [];
        const { field, instance } = makeTextarea({
            debounceDelay: 0,
            searchFunction: async (query, page) => {
                if (query === 'b') return [{ id: 2, name: 'Bob' }];
                if (!page) return { items: [{ id: 1, name: 'Alice' }], nextPageUrl: 'next' };
                return {
                    get items() {
                        queueMicrotask(() => typeQuery(field, 'b'));
                        return [{ id: 3, name: 'Old page' }];
                    },
                };
            },
            renderItem(item) { rendered.push(item.name); },
        });
        field.focus();
        typeQuery(field, '');
        await vi.waitFor(() => expect(rendered).toEqual(['Alice']));
        await instance._loadMoreResults();
        await vi.waitFor(() => expect(document.querySelector('[role="option"]')?.textContent).toContain('Bob'));
        expect(rendered).toEqual(['Alice', 'Bob']);
    });

    it('keeps a newer query started while reading an earlier result', async () => {
        const lookup = vi.fn(async (query) => query === '' ? {
            get items() {
                typeQuery(field, 'b');
                return [{ id: 1, name: 'Alice' }];
            },
        } : [{ id: 2, name: 'Bob' }]);
        const { field } = makeTextarea({ debounceDelay: 0, searchFunction: lookup });
        field.focus();
        typeQuery(field, '');

        await vi.waitFor(() => {
            expect(lookup).toHaveBeenLastCalledWith('b', null);
            expect(document.querySelector('[role="option"]')?.textContent).toContain('Bob');
        });
        expect(field.value).toBe('@b');
    });
});

it('commits the suggestion shown before a search provider reuses its item object', async () => {
    const item = { id: 1, name: 'Alice', team: 'Support' };
    const selected = vi.fn();
    const { field, instance } = makeTextarea({
        searchFunction: async () => [item],
        onMentionSelect: selected,
        renderItem(data) {
            const row = document.createElement('div');
            row.textContent = data.name + ' / ' + data.team;
            return row;
        },
    });
    field.focus();
    typeQuery(field, '');
    const option = await vi.waitFor(() => {
        const row = document.querySelector('[role="option"]');
        expect(row?.textContent).toBe('Alice / Support');
        return row;
    });
    Object.assign(item, { id: 2, name: 'Bob' });
    option.click();
    expect(field.value).toBe('@Alice ');
    expect(instance.getMentions()).toEqual([{ id: 1, name: 'Alice', start: 0, end: 6 }]);
    expect(selected).toHaveBeenCalledWith({ id: 1, name: 'Alice' });
});

it('reports a rejected selection callback without losing the committed mention', async () => {
    const failure = new Error('selection could not be saved');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { field, instance } = makeTextarea({
        searchFunction: async () => [{ id: 1, name: 'Alice' }],
        onMentionSelect: async () => { throw failure; },
    });
    field.focus();
    typeQuery(field, '');
    await vi.waitFor(() => expect(document.querySelector('[role="option"]')).toBeTruthy());
    field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    await Promise.resolve();
    expect(field.value).toBe('@Alice ');
    expect(instance.getMentions()).toEqual([{ id: 1, name: 'Alice', start: 0, end: 6 }]);
    expect(warn).toHaveBeenCalledWith('MentionJS: onMentionSelect failed', failure);
});

it.each(['promise', 'thenable', 'foreign'])('ignores a fulfilled selection callback %s value', async kind => {
    let reads = 0;
    const value = { saved: true };
    Object.defineProperty(value, 'then', { get() { reads++; return undefined; } });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const onMentionSelect = vi.fn(() => kind === 'promise'
        ? Promise.resolve(value)
        : kind === 'foreign' ? runInNewContext('Promise.resolve(value)', { value })
            : { then(resolve) { resolve(value); } });
    const { field, instance } = makeTextarea({
        searchFunction: async () => [{ id: 1, name: 'Alice' }],
        onMentionSelect,
    });
    field.focus();
    typeQuery(field, '');
    await vi.waitFor(() => expect(document.querySelector('[role="option"]')).toBeTruthy());
    field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    // Allow the callback's native Promise resolution and attached reactions
    // to settle. Its fulfilled value is intentionally not part of this API.
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(onMentionSelect).toHaveBeenCalledExactlyOnceWith({ id: 1, name: 'Alice' });
    expect(field.value).toBe('@Alice ');
    expect(instance.getMentions()).toEqual([{ id: 1, name: 'Alice', start: 0, end: 6 }]);
    expect(reads).toBe(1);
    expect(warn).not.toHaveBeenCalled();
});

it('reports a genuine rejection from a foreign selection Promise', async () => {
    const failure = new Error('selection persistence unavailable');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { field, instance } = makeTextarea({
        searchFunction: async () => [{ id: 1, name: 'Alice' }],
        onMentionSelect: () => runInNewContext('Promise.reject(failure)', { failure }),
    });
    field.focus();
    typeQuery(field, '');
    await vi.waitFor(() => expect(document.querySelector('[role="option"]')).toBeTruthy());
    field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    await vi.waitFor(() => expect(warn).toHaveBeenCalledExactlyOnceWith(
        'MentionJS: onMentionSelect failed', failure
    ));
    expect(field.value).toBe('@Alice ');
    expect(instance.getMentions()).toEqual([{ id: 1, name: 'Alice', start: 0, end: 6 }]);
});

it('contains asynchronous warning failures during a provider outage', async () => {
    const original = console.warn;
    let reports = 0;
    console.warn = async () => { reports++; throw new Error('logging unavailable'); };
    try {
        const { field } = makeTextarea({ searchFunction: async () => { throw new Error('offline'); } });
        field.focus();
        typeQuery(field, '');
        await vi.waitFor(() => expect(reports).toBe(1));
        expect(document.querySelector('.mention-dropdown')).toBeNull();
    } finally {
        console.warn = original;
    }
});

describe('ignored warning completion', () => {
    it.each([
        ['provider', 'promise'], ['provider', 'thenable'], ['provider', 'foreign'],
        ['renderer', 'promise'], ['renderer', 'thenable'], ['renderer', 'foreign'],
    ])('does not forward the fulfilled %s warning result (%s)', async (source, kind) => {
        let reads = 0;
        let first = true;
        const value = { get then() { reads++; return undefined; } };
        const failure = new Error(source + ' unavailable');
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => kind === 'promise'
            ? Promise.resolve(value)
            : kind === 'foreign' ? runInNewContext('Promise.resolve(value)', { value })
                : { then(resolve) { resolve(value); } });
        const { field, instance } = makeTextarea({
            debounceDelay: 0,
            searchFunction: async () => {
                if (source === 'provider' && first) { first = false; throw failure; }
                return [{ id: 1, name: 'Alice' }];
            },
            renderItem: source === 'renderer' ? () => {
                if (first) { first = false; throw failure; }
                return null;
            } : null,
        });
        field.focus();
        typeQuery(field, '');
        await vi.waitFor(() => expect(warn).toHaveBeenCalledExactlyOnceWith(
            source === 'provider' ? 'MentionJS: search failed' : 'MentionJS: renderItem failed',
            failure
        ));
        // Let the logger fulfillment and attached reactions settle before
        // asserting that its application-owned result was not inspected again.
        await new Promise(resolve => setTimeout(resolve, 0));
        expect(reads).toBe(1);

        if (source === 'provider') {
            expect(document.querySelector('.mention-dropdown')).toBeNull();
            instance.clear();
            typeQuery(field, 'a');
        }
        const option = await vi.waitFor(() => {
            const row = document.querySelector('[role="option"]');
            expect(row?.textContent).toContain('Alice');
            return row;
        });
        option.click();
        expect(field.value).toBe('@Alice ');
        expect(instance.getMentions()).toEqual([{ id: 1, name: 'Alice', start: 0, end: 6 }]);
        expect(warn).toHaveBeenCalledTimes(1);
    });
});

it('does not replace a query started by renderLoading with an obsolete page fetch', async () => {
    const calls = [];
    const { field } = makeTextarea({
        debounceDelay: 0,
        searchFunction: async (query, page) => {
            calls.push([query, page]);
            return query === ''
                ? { items: [{ id: 1, name: 'Alice' }], nextPageUrl: '/next' }
                : [{ id: 2, name: 'Bob' }];
        },
        renderLoading() {
            typeQuery(field, 'bo');
            return document.createElement('span');
        },
    });
    field.focus();
    typeQuery(field, '');
    await vi.waitFor(() => expect(document.querySelector('.mention-name')?.textContent).toBe('Alice'));
    const list = document.querySelector('.mention-dropdown');
    Object.defineProperties(list, {
        scrollHeight: { configurable: true, value: 52 },
        clientHeight: { configurable: true, value: 52 },
    });
    list.dispatchEvent(new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: 100 }));
    await vi.waitFor(() => expect(document.querySelector('.mention-name')?.textContent).toBe('Bob'));
    expect(calls).toEqual([['', null], ['bo', null]]);
    expect(field.hasAttribute('aria-expanded')).toBe(false);
    expect(field.getAttribute('aria-controls')).toBe(document.querySelector('.mention-dropdown').id);
    expect(document.getElementById(field.getAttribute('aria-activedescendant'))?.textContent).toContain('Bob');
});

it('waits the full debounce interval across the browser timer limit and cancels the last chunk', async () => {
    vi.useFakeTimers();
    try {
        const limit = 2_147_483_647;
        const searchFunction = vi.fn(async () => []);
        const { field, instance } = makeTextarea({ debounceDelay: limit + 50, searchFunction });
        field.focus();
        typeQuery(field, 'old');
        await vi.advanceTimersByTimeAsync(limit);
        expect(searchFunction).not.toHaveBeenCalled();
        typeQuery(field, 'new');
        await vi.advanceTimersByTimeAsync(limit + 49);
        expect(searchFunction).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        expect(searchFunction).toHaveBeenCalledExactlyOnceWith('new', null);
        typeQuery(field, 'last');
        await vi.advanceTimersByTimeAsync(limit);
        instance.destroy();
        await vi.advanceTimersByTimeAsync(50);
        expect(searchFunction).toHaveBeenCalledTimes(1);
    } finally { vi.useRealTimers(); }
});

it.each(['input', 'cancel'])('keeps a search started while clearing a debounce during %s', async mode => {
    const { field } = makeTextarea({
        debounceDelay: 500,
        searchFunction: async query => [{ id: 1, name: query || 'Latest' }],
    });
    field.focus();
    typeQuery(field, 'old');
    const cancelTimer = globalThis.clearTimeout;
    vi.spyOn(globalThis, 'clearTimeout').mockImplementationOnce(timer => {
        cancelTimer(timer);
        typeQuery(field, '');
    });
    if (mode === 'cancel') field.dispatchEvent(new Event('blur'));
    else typeQuery(field, 'other');
    await vi.waitFor(() => expect(document.querySelector('.mention-name')?.textContent).toBe('Latest'));
});

it('resets the active class when cached custom rows change selection on a new query', async () => {
    const alice = { id: 1, name: 'Alice' };
    const bob = { id: 2, name: 'Bob' };
    const rows = new Map();
    const selected = vi.fn();
    const { field, instance } = makeTextarea({
        debounceDelay: 0,
        searchFunction: async query => query ? [bob, alice] : [alice, bob],
        renderItem(data) {
            if (!rows.has(data.id)) {
                const row = document.createElement('div');
                row.textContent = data.name;
                row.classList.add('custom-row');
                rows.set(data.id, row);
            }
            return rows.get(data.id);
        },
        onMentionSelect: selected,
    });
    field.focus();
    typeQuery(field, '');
    await vi.waitFor(() => {
        expect(document.querySelector('.mention-active')?.textContent).toBe('Alice');
        expect(document.querySelectorAll('[role="option"]')).toHaveLength(2);
    });

    typeQuery(field, 'a');
    await vi.waitFor(() => {
        expect(document.querySelector('[aria-selected="true"]')).toBe(rows.get(bob.id));
        expect(document.querySelectorAll('[role="option"]')).toHaveLength(2);
    });
    const options = [...document.querySelectorAll('[role="option"]')];
    expect(options).toEqual([rows.get(bob.id), rows.get(alice.id)]);
    expect([...document.querySelectorAll('.mention-active')]).toEqual([rows.get(bob.id)]);
    expect(rows.get(alice.id).getAttribute('aria-selected')).toBe('false');
    expect(rows.get(alice.id).classList.contains('custom-row')).toBe(true);
    expect(document.getElementById(field.getAttribute('aria-activedescendant'))).toBe(rows.get(bob.id));

    field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    expect(field.value).toBe('@Bob ');
    expect(instance.getMentions()).toEqual([{ id: 2, name: 'Bob', start: 0, end: 4 }]);
    expect(selected).toHaveBeenCalledExactlyOnceWith({ id: 2, name: 'Bob' });
});

describe('settled provider data is not re-assimilated', () => {
    it.each([
        ['array', 'initial'], ['object', 'initial'],
        ['foreign array', 'initial'],
        ['array', 'nonempty'], ['object', 'nonempty'],
        ['array', 'continuation'], ['object', 'continuation'],
    ])('accepts a fulfilled %s result during %s search', async (shape, phase) => {
        let reads = 0;
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        const lookup = vi.fn((query, page) => {
            const guarded = phase === 'initial' ||
                (phase === 'nonempty' && query === 'b') ||
                (phase === 'continuation' && page === 'next');
            if (!guarded) {
                return Promise.resolve({
                    items: [{ id: 1, name: 'Alice' }],
                    nextPageUrl: phase === 'continuation' ? 'next' : null,
                });
            }

            const items = [{ id: 2, name: 'Bob' }];
            const result = shape === 'object' ? { items, nextPageUrl: null } : items;
            Object.defineProperty(result, 'then', {
                get() {
                    if (++reads === 1) return undefined;
                    throw new Error('fulfilled search result re-inspected');
                },
            });
            return shape === 'foreign array' ? runInNewContext('Promise.resolve(result)', { result }) : Promise.resolve(result);
        });
        const { field, instance } = makeTextarea({ debounceDelay: 0, searchFunction: lookup });
        field.focus();
        typeQuery(field, '');

        if (phase !== 'initial') {
            await vi.waitFor(() => expect(document.querySelector('[role="option"]')?.textContent).toContain('Alice'));
            if (phase === 'nonempty') typeQuery(field, 'b');
            else {
                // jsdom has no layout/scrollIntoView. Exercise the public
                // keyboard action while supplying only the missing DOM method.
                document.querySelector('[role="option"]').scrollIntoView = vi.fn();
                field.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', cancelable: true, bubbles: true }));
            }
        }

        const bob = await vi.waitFor(() => {
            const option = Array.from(document.querySelectorAll('[role="option"]'))
                .find(row => row.textContent.includes('Bob'));
            expect(option).toBeTruthy();
            return option;
        });
        expect(reads).toBe(1);
        expect(warn).not.toHaveBeenCalled();
        expect(lookup).toHaveBeenLastCalledWith(
            phase === 'nonempty' ? 'b' : '',
            phase === 'continuation' ? 'next' : null
        );
        bob.click();
        expect(field.value).toBe('@Bob ');
        expect(instance.getMentions()).toEqual([{ id: 2, name: 'Bob', start: 0, end: 4 }]);
    });
});
