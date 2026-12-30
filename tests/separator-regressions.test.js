// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import MentionModule from '../mention.js';

const MentionJS = MentionModule?.default ?? MentionModule;
const instances = [];
afterEach(() => {
    for (const instance of instances.splice(0)) instance.destroy();
    document.body.innerHTML = '';
});

function setCaret(node, offset) {
    const sel = window.getSelection();
    const range = document.createRange();
    range.setStart(node, offset);
    range.collapse(true);
    sel.removeAllRanges();
    sel.addRange(range);
}

function makeEditor(content) {
    const editor = document.createElement('div');
    editor.setAttribute('contenteditable', 'true');
    editor.textContent = content;
    document.body.appendChild(editor);
    editor.focus();
    const instance = new MentionJS(editor);
    instances.push(instance);
    setCaret(editor.firstChild, 0);
    return { editor, instance };
}

describe('separator contract is consistent between editor modes', () => {
    for (const punctuation of [',', ';', '!', '?']) {
        it(`contenteditable push leaves ${punctuation} directly after a committed mention`, () => {
            const { editor, instance } = makeEditor(punctuation + 'tail');
            instance.push({ id: 7, name: 'Alice' });
            expect(editor.textContent).toBe('@Alice' + punctuation + 'tail');
            expect(instance.getMentions()).toEqual([{ id: '7', name: 'Alice' }]);
            const selection = window.getSelection();
            expect(selection.anchorNode.textContent).toBe(punctuation + 'tail');
            expect(selection.anchorOffset).toBe(0);
        });

        it(`contenteditable suggestion commit leaves ${punctuation} adjacent`, () => {
            const { editor, instance } = makeEditor(punctuation + 'tail');
            const span = document.createElement('span');
            span.className = 'mention active';
            span.dataset.mentionjsToken = 'true';
            span.textContent = '@a';
            editor.insertBefore(span, editor.firstChild);
            instance._mentionSpan = span;
            setCaret(span.firstChild, 2);
            instance._commitSpanMention({ id: 7, name: 'Alice' });
            expect(editor.textContent).toBe('@Alice' + punctuation + 'tail');
            expect(instance.getMentions()).toEqual([{ id: '7', name: 'Alice' }]);
            const selection = window.getSelection();
            expect(selection.anchorNode.textContent).toBe(punctuation + 'tail');
            expect(selection.anchorOffset).toBe(0);
        });

        it(`textarea push also omits redundant space before ${punctuation}`, () => {
            const field = document.createElement('textarea');
            field.value = punctuation + 'tail';
            document.body.appendChild(field);
            const instance = new MentionJS(field);
            instances.push(instance);
            field.focus();
            field.setSelectionRange(0, 0);
            instance.push({ id: 7, name: 'Alice' });
            expect(field.value).toBe('@Alice' + punctuation + 'tail');
            expect(instance.getMentions()).toEqual([
                { id: 7, name: 'Alice', start: 0, end: 6 },
            ]);
            expect(field.selectionStart).toBe(6);
        });
    }

    it('retains existing whitespace and places the caret after it', () => {
        const { editor, instance } = makeEditor(' rest');
        instance.push({ id: 7, name: 'Alice' });
        expect(editor.textContent).toBe('@Alice rest');
        expect(window.getSelection().anchorOffset).toBe(1);
    });

    it('keeps the legacy space after a mention inserted before plain text', () => {
        const { editor, instance } = makeEditor('hello');
        instance.push({ id: 7, name: 'Alice' });
        expect(editor.textContent).toBe('@Alice\u00A0hello');
        expect(window.getSelection().anchorOffset).toBe(1);
    });
});

describe('formatted content immediately after a committed mention', () => {
    function formattedEditor(markup) {
        const editor = document.createElement('div');
        editor.setAttribute('contenteditable', 'true');
        editor.innerHTML = markup;
        document.body.appendChild(editor);
        editor.focus();
        const instance = new MentionJS(editor);
        instances.push(instance);
        return { editor, instance };
    }

    for (const punctuation of [',', ';', '!', '?']) {
        it(`push() does not insert a space before formatted ${punctuation}`, () => {
            const { editor, instance } = formattedEditor(
                `<em><strong>${punctuation}tail</strong></em>`
            );
            setCaret(editor, 0);
            instance.push({ id: 1, name: 'Alice' });

            expect(editor.textContent).toBe('@Alice' + punctuation + 'tail');
            expect(instance.getMentions()).toEqual([{ id: '1', name: 'Alice' }]);
            const selection = window.getSelection();
            expect(selection.anchorNode).toBe(editor.querySelector('strong').firstChild);
            expect(selection.anchorOffset).toBe(0);
        });

        it(`suggestion commit does not insert a space before formatted ${punctuation}`, () => {
            const { editor, instance } = formattedEditor(
                `<span class="mention active" data-mentionjs-token="true">@a</span><em>${punctuation}tail</em>`
            );
            const span = editor.querySelector('.mention');
            instance._mentionSpan = span;
            setCaret(span.firstChild, 2);
            instance._commitSpanMention({ id: 1, name: 'Alice' });

            expect(editor.textContent).toBe('@Alice' + punctuation + 'tail');
            expect(instance.getMentions()).toEqual([{ id: '1', name: 'Alice' }]);
            expect(window.getSelection().anchorNode).toBe(editor.querySelector('em').firstChild);
            expect(window.getSelection().anchorOffset).toBe(0);
        });
    }

    it('reuses whitespace nested in formatting rather than inserting an extra NBSP', () => {
        const { editor, instance } = formattedEditor('<em> rest</em>');
        setCaret(editor, 0);
        instance.push({ id: 1, name: 'Alice' });
        expect(editor.textContent).toBe('@Alice rest');
        expect(instance.getMentions()).toEqual([{ id: '1', name: 'Alice' }]);
        expect(window.getSelection().anchorNode).toBe(editor.querySelector('em').firstChild);
        expect(window.getSelection().anchorOffset).toBe(1);
    });

    it('ignores empty boundary text nodes before formatted punctuation', () => {
        const { editor, instance } = formattedEditor('<em>,tail</em>');
        editor.querySelector('em').insertBefore(document.createTextNode(''), editor.querySelector('em').firstChild);
        setCaret(editor, 0);
        instance.push({ id: 1, name: 'Alice' });
        expect(editor.textContent).toBe('@Alice,tail');
        expect(window.getSelection().anchorNode.textContent).toBe(',tail');
        expect(window.getSelection().anchorOffset).toBe(0);
    });

    it('keeps the existing NBSP behavior before formatted ordinary text', () => {
        const { editor, instance } = formattedEditor('<em>hello</em>');
        setCaret(editor, 0);
        instance.push({ id: 1, name: 'Alice' });
        expect(editor.textContent).toBe('@Alice\u00A0hello');
        expect(instance.getMentions()).toEqual([{ id: '1', name: 'Alice' }]);
    });
});

describe('separator lookup respects editing boundaries', () => {
    it.each(['push', 'select'].flatMap(mode => [
        '<br>,tail',
        '<em><br>,tail</em>',
        '<em><img alt="badge">,tail</em>',
        '<em><strong><br> tail</strong></em>',
        '<div>,tail</div>',
        '<div> tail</div>',
        '<em><span contenteditable="false">badge</span>,tail</em>',
    ].map(markup => [mode, markup])))('%s keeps the insertion caret before %s', async (mode, markup) => {
        const editor = document.createElement('div');
        editor.setAttribute('contenteditable', 'true');
        editor.innerHTML = markup;
        const suffix = editor.firstChild;
        document.body.appendChild(editor);
        editor.focus();
        const instance = new MentionJS(editor, {
            debounceDelay: 0,
            searchFunction: async () => [{ id: 1, name: 'Alice' }],
        });
        instances.push(instance);
        setCaret(editor, 0);

        if (mode === 'push') {
            instance.push({ id: 1, name: 'Alice' });
        } else {
            editor.dispatchEvent(new InputEvent('beforeinput', {
                bubbles: true, cancelable: true, inputType: 'insertText', data: '@',
            }));
            await vi.waitFor(() => {
                expect(document.querySelector('.mention-dropdown.active [data-index="0"]')).not.toBeNull();
            });
            editor.dispatchEvent(new KeyboardEvent('keydown', {
                key: 'Enter', bubbles: true, cancelable: true,
            }));
        }

        const mention = editor.querySelector('span.mention');
        const separator = mention.nextSibling;
        expect(separator.nodeType).toBe(Node.TEXT_NODE);
        expect(separator.data).toBe('\u00A0');
        expect(separator.nextSibling).toBe(suffix);
        expect(window.getSelection().anchorNode).toBe(separator);
        expect(window.getSelection().anchorOffset).toBe(1);
        expect(instance.getMentions()).toEqual([{ id: '1', name: 'Alice' }]);
    });
});

describe('temporary native punctuation boundary ownership', () => {
    const begin = editor => editor.dispatchEvent(new InputEvent('beforeinput', {
        bubbles: true, cancelable: true, inputType: 'insertText', data: 'X',
    }));

    it.each([null, 'true', 'plaintext-only'])('restores host editable attribute %s after canceled input', async original => {
        const { editor, instance } = makeEditor(',tail');
        instance.push({ id: 1, name: 'Alice' });
        const mention = editor.querySelector('span.mention');
        const suffix = mention.nextSibling;
        if (original !== null) mention.setAttribute('contenteditable', original);
        editor.addEventListener('beforeinput', event => event.preventDefault(), { once: true });
        begin(editor);
        // jsdom models event ownership only; actual browser native insertion
        // and Undo/Redo are verified by the browser smoke fixture.
        expect(mention.getAttribute('contenteditable')?.toLowerCase()).toBe('false');
        await vi.waitFor(() => expect(mention.getAttribute('contenteditable')).toBe(original));
        expect(editor.textContent).toBe('@Alice,tail');
        expect(window.getSelection().anchorNode).toBe(suffix);
        expect(window.getSelection().anchorOffset).toBe(0);
        expect(instance.getMentions()).toEqual([{ id: '1', name: 'Alice' }]);
    });

    it('does not overwrite a later host read-only edit while clearing the native boundary', async () => {
        const { editor, instance } = makeEditor(',tail');
        instance.push({ id: 1, name: 'Alice' });
        const mention = editor.querySelector('span.mention');
        editor.addEventListener('beforeinput', event => {
            mention.setAttribute('contenteditable', 'false');
            event.preventDefault();
        }, { once: true });
        begin(editor);
        await new Promise(resolve => setTimeout(resolve, 10));
        expect(mention.getAttribute('contenteditable')).toBe('false');
        expect(editor.textContent).toBe('@Alice,tail');
        expect(instance.getMentions()).toEqual([{ id: '1', name: 'Alice' }]);
    });

    it.each(['blur', 'compositionstart', 'next beforeinput'])('releases the boundary on %s', operation => {
        const { editor, instance } = makeEditor(',tail');
        instance.push({ id: 1, name: 'Alice' });
        const mention = editor.querySelector('span.mention');
        begin(editor);
        expect(mention.getAttribute('contenteditable')?.toLowerCase()).toBe('false');
        if (operation === 'blur') {
            const other = document.createElement('button');
            document.body.appendChild(other);
            other.focus();
            expect(document.activeElement).toBe(other);
        } else if (operation === 'compositionstart') {
            editor.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
            // The previous insertion is retired, and a new active composition
            // owns the same isolated punctuation boundary until its end.
            expect(mention.getAttribute('contenteditable')?.toLowerCase()).toBe('false');
            editor.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '' }));
        } else {
            editor.dispatchEvent(new InputEvent('beforeinput', {
                bubbles: true, cancelable: true, inputType: 'deleteContentBackward',
            }));
        }
        expect(mention.getAttribute('contenteditable')).toBeNull();
        expect(editor.textContent).toBe('@Alice,tail');
        expect(instance.getMentions()).toEqual([{ id: '1', name: 'Alice' }]);
    });

    it.each(['commit', 'cancel', 'blur', 'destroy'])('keeps composition ownership until %s', async operation => {
        const { editor, instance } = makeEditor(',tail');
        instance.push({ id: 1, name: 'Alice' });
        const mention = editor.querySelector('span.mention');
        const suffix = mention.nextSibling;
        editor.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
        expect(mention.getAttribute('contenteditable')?.toLowerCase()).toBe('false');
        await new Promise(resolve => setTimeout(resolve, 10));
        expect(mention.getAttribute('contenteditable')?.toLowerCase()).toBe('false');
        if (operation === 'commit') {
            suffix.data = '東京,tail';
            setCaret(suffix, 2);
            editor.dispatchEvent(new InputEvent('input', {
                bubbles: true, isComposing: true, inputType: 'insertCompositionText', data: '東京',
            }));
            expect(mention.getAttribute('contenteditable')?.toLowerCase()).toBe('false');
            editor.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '東京' }));
        } else if (operation === 'cancel') {
            editor.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '' }));
        } else if (operation === 'blur') {
            const other = document.createElement('button');
            document.body.appendChild(other);
            other.focus();
            expect(document.activeElement).toBe(other);
        } else {
            instance.destroy();
        }
        expect(mention.getAttribute('contenteditable')).toBeNull();
        expect(editor.textContent).toBe(operation === 'commit' ? '@Alice東京,tail' : '@Alice,tail');
        if (operation !== 'destroy') expect(instance.getMentions()).toEqual([{ id: '1', name: 'Alice' }]);
    });

    it('restores the original attribute when disposed before native input', () => {
        const { editor, instance } = makeEditor(',tail');
        instance.push({ id: 1, name: 'Alice' });
        const mention = editor.querySelector('span.mention');
        begin(editor);
        expect(mention.getAttribute('contenteditable')?.toLowerCase()).toBe('false');
        instance.destroy();
        expect(mention.getAttribute('contenteditable')).toBeNull();
        expect(editor.textContent).toBe('@Alice,tail');
    });
});

describe('separator across the end of inline formatting', () => {
    it.each(['push', 'select'].flatMap(mode => [',tail', ' tail'].map(text => [mode, text])))(
        '%s preserves existing separator in %j', async (mode, text) => {
            const editor = document.createElement('div');
            editor.setAttribute('contenteditable', 'true');
            editor.innerHTML = '<strong>prefix </strong><em></em>';
            const suffix = document.createTextNode(text);
            editor.lastChild.append(suffix);
            document.body.append(editor);
            const instance = new MentionJS(editor, {
                searchFunction: async () => [{ id: 7, name: 'Alice' }],
            });
            instances.push(instance);
            editor.focus();
            const prefix = editor.firstChild.firstChild;
            setCaret(prefix, prefix.length);
            if (mode === 'push') {
                instance.push({ id: 7, name: 'Alice' });
            } else {
                editor.dispatchEvent(new InputEvent('beforeinput', {
                    bubbles: true, cancelable: true, inputType: 'insertText', data: '@',
                }));
                await vi.waitFor(() => {
                    expect(document.querySelector('[role="option"]')).not.toBeNull();
                });
                editor.dispatchEvent(new KeyboardEvent('keydown', {
                    key: 'Enter', bubbles: true, cancelable: true,
                }));
            }
            expect(editor.textContent).toBe('prefix @Alice' + text);
            expect(instance.getMentions()).toEqual([{ id: '7', name: 'Alice' }]);
            expect(window.getSelection().anchorNode).toBe(suffix);
            expect(window.getSelection().anchorOffset).toBe(text.startsWith(' ') ? 1 : 0);
        }
    );
});
