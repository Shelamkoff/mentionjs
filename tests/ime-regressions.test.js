// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import MentionModule from '../mention.js';

const MentionJS = MentionModule?.default ?? MentionModule;

if (!globalThis.requestAnimationFrame) {
    globalThis.requestAnimationFrame = (callback) => {
        callback();
        return 0;
    };
}
if (!HTMLElement.prototype.scrollIntoView) {
    HTMLElement.prototype.scrollIntoView = () => {};
}

const instances = [];
afterEach(() => {
    for (const instance of instances.splice(0)) instance.destroy();
    document.body.innerHTML = '';
    vi.restoreAllMocks();
});

function selectionAt(node, offset) {
    const selection = window.getSelection();
    const range = document.createRange();
    range.setStart(node, offset);
    range.collapse(true);
    selection.removeAllRanges();
    selection.addRange(range);
}

async function setup(mode) {
    const host = document.createElement(mode === 'textarea' ? 'textarea' : 'div');
    if (mode === 'contenteditable') host.contentEditable = 'true';
    if (mode === 'contenteditable') host.setAttribute('contenteditable', 'true');
    document.body.appendChild(host);
    host.focus();
    const instance = new MentionJS(host, {
        debounceDelay: 0,
        searchFunction: async () => [
            { id: 1, name: 'Alice' },
            { id: 2, name: 'Bob' },
        ],
    });
    instances.push(instance);

    if (mode === 'textarea') {
        host.value = '@';
        host.setSelectionRange(1, 1);
        host.dispatchEvent(new Event('input', { bubbles: true }));
    } else {
        selectionAt(host, 0);
        host.dispatchEvent(new InputEvent('beforeinput', {
            inputType: 'insertText', data: '@', cancelable: true, bubbles: true,
        }));
    }

    await vi.waitFor(() => {
        expect(document.querySelector('.mention-dropdown.active')).not.toBeNull();
        expect(document.querySelectorAll('.mention-item[data-index]')).toHaveLength(2);
    });
    return { host, instance };
}

function keydown(host, key, isComposing = false) {
    const event = new KeyboardEvent('keydown', {
        key, bubbles: true, cancelable: true, isComposing,
    });
    host.dispatchEvent(event);
    return event;
}

for (const mode of ['textarea', 'contenteditable']) {
    describe(`IME safety in ${mode}`, () => {
        it('leaves legacy IME keydown events to the input method before compositionstart', async () => {
            const { host, instance } = await setup(mode);
            for (const key of ['ArrowDown', 'Enter', 'Escape']) {
                const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
                Object.defineProperty(event, 'keyCode', { value: 229 });
                host.dispatchEvent(event);
                expect(event.defaultPrevented).toBe(false);
                expect(instance.getMentions()).toEqual([]);
                expect(document.querySelector('.mention-item.mention-active')?.dataset.index).toBe('0');
            }
        });

        it('does not commit or navigate with composing keyboard events', async () => {
            const { host, instance } = await setup(mode);
            for (const key of ['ArrowDown', 'Tab', 'Escape', 'Enter']) {
                const event = keydown(host, key, true);
                expect(event.defaultPrevented).toBe(false);
                expect(instance.getMentions()).toEqual([]);
                expect(document.querySelector('.mention-dropdown.active')).not.toBeNull();
                expect(document.querySelector('.mention-item.mention-active')?.dataset.index)
                    .toBe('0');
            }
        });

        it('resets abandoned composition after blur so later keyboard selection works', async () => {
            const { host, instance } = await setup(mode);
            host.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
            expect(instance._isComposing).toBe(true);

            // Some browsers or focus transitions omit compositionend.
            host.dispatchEvent(new Event('blur'));
            expect(instance._isComposing).toBe(false);

            host.focus();
            if (mode === 'textarea') {
                host.dispatchEvent(new Event('input', { bubbles: true }));
            } else {
                host.textContent = '';
                selectionAt(host, 0);
                host.dispatchEvent(new InputEvent('beforeinput', {
                    inputType: 'insertText', data: '@',
                    cancelable: true, bubbles: true,
                }));
            }
            await vi.waitFor(() => {
                expect(document.querySelector('.mention-dropdown.active')).not.toBeNull();
            });

            const enter = keydown(host, 'Enter');
            expect(enter.defaultPrevented).toBe(true);
            expect(instance.getMentions()).toHaveLength(1);
            expect(instance.getMentions()[0].name).toBe('Alice');
        });

        it('tracks compositionstart through compositionend even if keydown lacks isComposing', async () => {
            const { host, instance } = await setup(mode);
            host.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
            const composingEnter = keydown(host, 'Enter');
            expect(composingEnter.defaultPrevented).toBe(false);
            expect(instance.getMentions()).toEqual([]);
            host.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));
            const normalEnter = keydown(host, 'Enter');
            expect(normalEnter.defaultPrevented).toBe(true);
            expect(instance.getMentions()).toHaveLength(1);
            expect(instance.getMentions()[0].name).toBe('Alice');
        });
    });
}

it('does not consume textarea keys if the caret moved before selectionchange', async () => {
    const { host, instance } = await setup('textarea');
    host.setSelectionRange(0, 0);
    const event = keydown(host, 'Enter');
    expect(event.defaultPrevented).toBe(false);
    expect(instance.getMentions()).toEqual([]);
    expect(document.querySelector('.mention-dropdown.active')).toBeNull();
});

for (const mode of ['textarea', 'contenteditable']) {
    it(`keeps selection keys and application shortcuts available in ${mode}`, async () => {
        const { host, instance } = await setup(mode);
        for (const options of [
            { key: 'ArrowDown', shiftKey: true },
            { key: 'ArrowUp', altKey: true },
            { key: 'Enter', ctrlKey: true },
            { key: 'Enter', metaKey: true },
        ]) {
            const event = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...options });
            host.dispatchEvent(event);
            expect(event.defaultPrevented).toBe(false);
            expect(instance.getMentions()).toEqual([]);
            expect(document.querySelector('.mention-item.mention-active')?.dataset.index).toBe('0');
        }
        expect(keydown(host, 'Enter').defaultPrevented).toBe(true);
        expect(instance.getMentions().map(item => item.name)).toEqual(['Alice']);
    });
}

describe('Mentions initiated by a committed IME trigger', () => {
    it.each(['textarea', 'contenteditable'].flatMap(mode =>
        ['@', '石', '💬'].map(trigger => ({ mode, trigger }))))(
        'starts exactly one query after committing $trigger in $mode',
        async ({ mode, trigger }) => {
            const host = document.createElement(mode === 'textarea' ? 'textarea' : 'div');
            if (mode === 'contenteditable') host.setAttribute('contenteditable', 'true');
            document.body.append(host);
            host.focus();
            const searchFunction = vi.fn().mockResolvedValue([{ id: 1, name: 'Alice' }]);
            const instance = new MentionJS(host, { trigger, debounceDelay: 0, searchFunction });
            instances.push(instance);

            host.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
            if (mode === 'textarea') {
                host.value = trigger;
                host.setSelectionRange(trigger.length, trigger.length);
            } else {
                host.textContent = trigger;
                selectionAt(host.firstChild, trigger.length);
            }
            host.dispatchEvent(new InputEvent('input', {
                bubbles: true, inputType: 'insertCompositionText', data: trigger, isComposing: true,
            }));
            expect(searchFunction).not.toHaveBeenCalled();
            expect(document.querySelector('.mention-dropdown')).toBeNull();

            host.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: trigger }));
            await vi.waitFor(() => {
                expect(searchFunction).toHaveBeenCalledExactlyOnceWith('', null);
                expect(document.querySelector('.mention-dropdown.active [data-index]')).not.toBeNull();
            });
            expect(keydown(host, 'Enter').defaultPrevented).toBe(true);
            expect(instance.getMentions().map(item => item.name)).toEqual(['Alice']);
        }
    );

    it.each(['cancelled', 'mid-word', 'after-focus-loss'])(
        'does not adopt a provisional or ineligible rich trigger after %s',
        async scenario => {
            const host = document.createElement('div'), external = document.createElement('button');
            host.setAttribute('contenteditable', 'true');
            document.body.append(host, external);
            host.focus();
            const searchFunction = vi.fn().mockResolvedValue([{ id: 1, name: 'Alice' }]);
            const instance = new MentionJS(host, { searchFunction });
            instances.push(instance);
            host.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
            host.textContent = scenario === 'mid-word' ? 'word@' : '@';
            selectionAt(host.firstChild, host.textContent.length);
            host.dispatchEvent(new InputEvent('input', {
                bubbles: true, inputType: 'insertCompositionText', data: '@', isComposing: true,
            }));
            if (scenario === 'cancelled') {
                host.textContent = '';
                selectionAt(host, 0);
            } else if (scenario === 'after-focus-loss') external.focus();
            host.dispatchEvent(new CompositionEvent('compositionend', {
                bubbles: true, data: scenario === 'cancelled' ? '' : '@',
            }));
            await Promise.resolve();
            expect(searchFunction).not.toHaveBeenCalled();
            expect(host.querySelector('span.mention')).toBeNull();
        }
    );

    it('coalesces a final input when compositionend already adopted the trigger', async () => {
        const host = document.createElement('div');
        host.setAttribute('contenteditable', 'true');
        document.body.append(host);
        host.focus();
        const searchFunction = vi.fn().mockResolvedValue([{ id: 1, name: 'Alice' }]);
        const instance = new MentionJS(host, { searchFunction });
        instances.push(instance);
        host.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
        host.textContent = '@';
        selectionAt(host.firstChild, 1);
        host.dispatchEvent(new InputEvent('input', {
            bubbles: true, inputType: 'insertCompositionText', data: '@', isComposing: true,
        }));
        host.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '@' }));
        host.dispatchEvent(new InputEvent('input', {
            bubbles: true, inputType: 'insertCompositionText', data: '@', isComposing: false,
        }));
        await vi.waitFor(() => {
            expect(searchFunction).toHaveBeenCalledExactlyOnceWith('', null);
            expect(document.querySelector('.mention-dropdown.active [data-index]')).not.toBeNull();
        });
        expect(host.querySelectorAll('span.mention.active')).toHaveLength(1);
    });

    it('can adopt a final non-composing input after compositionend', async () => {
        const host = document.createElement('div');
        host.setAttribute('contenteditable', 'true');
        document.body.append(host);
        host.focus();
        const searchFunction = vi.fn().mockResolvedValue([]);
        const instance = new MentionJS(host, { searchFunction });
        instances.push(instance);
        host.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
        host.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '@' }));
        host.textContent = '@';
        selectionAt(host.firstChild, 1);
        host.dispatchEvent(new InputEvent('input', {
            bubbles: true, inputType: 'insertCompositionText', data: '@', isComposing: false,
        }));
        await vi.waitFor(() => expect(searchFunction).toHaveBeenCalledExactlyOnceWith('', null));
        expect(host.querySelector('span.mention.active').textContent).toBe('@');
    });
});
