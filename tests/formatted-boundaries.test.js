// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import MentionModule from '../mention.js';

const MentionJS = MentionModule?.default ?? MentionModule;
const instances = [];
afterEach(() => {
    for (const instance of instances.splice(0)) instance.destroy();
    document.body.innerHTML = '';
    vi.restoreAllMocks();
});

function createEditor(markup) {
    const editor = document.createElement('div');
    editor.setAttribute('contenteditable', 'true');
    editor.innerHTML = markup;
    document.body.appendChild(editor);
    const instance = new MentionJS(editor, {
        debounceDelay: 0,
        searchFunction: async () => [],
    });
    instances.push(instance);
    editor.focus();
    return { editor, instance };
}

function setCaret(node, offset) {
    const selection = window.getSelection();
    const range = document.createRange();
    range.setStart(node, offset);
    range.collapse(true);
    selection.removeAllRanges();
    selection.addRange(range);
}

function edit(editor, inputType) {
    const event = new InputEvent('beforeinput', {
        bubbles: true, cancelable: true, inputType,
    });
    editor.dispatchEvent(event);
    return event;
}

const mention = (id, name) => `<span class="mention" data-mention-id="${id}" data-mention-name="${name}">@${name}</span>`;

describe('atomic mentions inside formatting wrappers', () => {
    it('Backspace before a mention never deletes a character inside the previous formatted mention', () => {
        const { editor, instance } = createEditor(
            `<strong>${mention('first', 'Alice')}</strong>${mention('second', 'Bob')}`
        );
        const alice = editor.querySelector('[data-mention-id="first"]');
        const bob = editor.querySelector('[data-mention-id="second"]');
        setCaret(bob.firstChild, 0);
        const event = edit(editor, 'deleteContentBackward');
        expect(event.defaultPrevented).toBe(true);
        expect(alice.textContent).toBe('@Alice');
        expect(alice.dataset.mentionId).toBe('first');
        expect(bob.textContent).toBe('@Bob');
        expect(bob.dataset.mentionId).toBe('second');

        // Cancel the newly active previous token as with a direct sibling.
        editor.dispatchEvent(new KeyboardEvent('keydown', {
            key: 'Escape', bubbles: true, cancelable: true,
        }));
        expect(instance.getMentions()).toEqual([
            { id: 'first', name: 'Alice' },
            { id: 'second', name: 'Bob' },
        ]);
    });

    it('Backspace at a formatted boundary removes normal trailing text, not earlier mention metadata', () => {
        const { editor, instance } = createEditor(
            `<strong>${mention('first', 'Alice')}tail</strong>${mention('second', 'Bob')}`
        );
        const bob = editor.querySelector('[data-mention-id="second"]');
        setCaret(bob.firstChild, 0);
        const event = edit(editor, 'deleteContentBackward');
        expect(event.defaultPrevented).toBe(true);
        expect(editor.querySelector('strong').textContent).toBe('@Alicetai');
        expect(instance.getMentions()).toEqual([
            { id: 'first', name: 'Alice' },
            { id: 'second', name: 'Bob' },
        ]);
    });

    it('Forward delete removes an adjacent committed mention atomically inside a wrapper', () => {
        const { editor, instance } = createEditor(
            `${mention('first', 'Bob')}<em>${mention('second', 'Alice')}</em>`
        );
        const bob = editor.querySelector('[data-mention-id="first"]');
        setCaret(bob.firstChild, bob.textContent.length);
        const event = edit(editor, 'deleteContentForward');
        expect(event.defaultPrevented).toBe(true);
        expect(editor.querySelector('[data-mention-id="second"]')).toBeNull();
        expect(instance.getMentions()).toEqual([{ id: 'first', name: 'Bob' }]);
        expect(editor.textContent).toBe('@Bob');
    });

    it('Forward delete removes ordinary formatted text normally when no mention is at the edge', () => {
        const { editor, instance } = createEditor(
            `${mention('first', 'Bob')}<em>hello${mention('second', 'Alice')}</em>`
        );
        const bob = editor.querySelector('[data-mention-id="first"]');
        setCaret(bob.firstChild, bob.textContent.length);
        const event = edit(editor, 'deleteContentForward');
        expect(event.defaultPrevented).toBe(true);
        expect(editor.querySelector('em').textContent).toBe('ello@Alice');
        expect(instance.getMentions()).toEqual([
            { id: 'first', name: 'Bob' },
            { id: 'second', name: 'Alice' },
        ]);
    });
});

describe('formatted line-break boundaries', () => {
    it('Backspace removes the trailing nested br rather than editing a preceding committed mention', () => {
        const { editor, instance } = createEditor(
            `<strong>${mention('first', 'Alice')}<br></strong>${mention('second', 'Bob')}`
        );
        const bob = editor.querySelector('[data-mention-id="second"]');
        setCaret(bob.firstChild, 0);
        const event = edit(editor, 'deleteContentBackward');

        expect(event.defaultPrevented).toBe(true);
        expect(editor.querySelector('strong br')).toBeNull();
        expect(editor.querySelector('[data-mention-id="first"]').textContent).toBe('@Alice');
        expect(instance.getMentions()).toEqual([
            { id: 'first', name: 'Alice' },
            { id: 'second', name: 'Bob' },
        ]);
    });

    it('Delete removes a leading nested br rather than the following committed mention', () => {
        const { editor, instance } = createEditor(
            `${mention('first', 'Bob')}<em><br>${mention('second', 'Alice')}</em>`
        );
        const bob = editor.querySelector('[data-mention-id="first"]');
        setCaret(bob.firstChild, bob.textContent.length);
        const event = edit(editor, 'deleteContentForward');

        expect(event.defaultPrevented).toBe(true);
        expect(editor.querySelector('em br')).toBeNull();
        expect(editor.querySelector('[data-mention-id="second"]').textContent).toBe('@Alice');
        expect(instance.getMentions()).toEqual([
            { id: 'first', name: 'Bob' },
            { id: 'second', name: 'Alice' },
        ]);
    });

    it('allows a mention trigger directly after a line break nested in inline formatting', () => {
        const { editor } = createEditor('<strong>word<br></strong>');
        setCaret(editor, 1);
        const event = new InputEvent('beforeinput', {
            bubbles: true,
            cancelable: true,
            inputType: 'insertText',
            data: '@',
        });
        editor.dispatchEvent(event);

        expect(event.defaultPrevented).toBe(true);
        expect(editor.querySelector('span.mention.active')?.textContent).toBe('@');
        expect(editor.querySelector('strong br')).not.toBeNull();
    });

    it('still treats a nested mention as atomic when no br separates it from the caret', () => {
        const { editor, instance } = createEditor(
            `<strong>${mention('first', 'Alice')}</strong>${mention('second', 'Bob')}`
        );
        const bob = editor.querySelector('[data-mention-id="second"]');
        setCaret(bob.firstChild, 0);
        const event = edit(editor, 'deleteContentBackward');

        expect(event.defaultPrevented).toBe(true);
        expect(editor.querySelector('[data-mention-id="first"]').textContent).toBe('@Alice');
        expect(instance.getMentions().some(item => item.id === 'second')).toBe(true);
    });
});

describe('grapheme deletion inside a formatted mention', () => {
    it.each([
        { name: 'Alice', html: '@A<b>li</b>ce', offset: 3, type: 'deleteContentBackward', text: '@Aice', caret: 2, format: ['i'] },
        { name: 'Alice', html: '@A<b>li</b>ce', offset: 3, type: 'deleteContentForward', text: '@Alce', caret: 3, format: ['l'] },
        { name: 'Alice', html: '<b>@A</b><i>li</i>ce', offset: 3, type: 'deleteContentBackward', text: '@Aice', caret: 2, format: ['@A', 'i'] },
        { name: 'Ae\u0301ce', html: '@A<b>e</b><i>\u0301</i>ce', offset: 4, type: 'deleteContentBackward', text: '@Ace', caret: 2, format: ['', ''] },
        { name: 'Ae\u0301ce', html: '@A<b>e</b><i>\u0301</i>ce', offset: 2, type: 'deleteContentForward', text: '@Ace', caret: 2, format: ['', ''] },
    ])('edits exactly one grapheme: $type, $html', async scenario => {
        const { editor, instance } = createEditor(
            `<span class="mention" data-mention-id="one" data-mention-name="${scenario.name}">${scenario.html}</span> tail`
        );
        const span = editor.firstElementChild;
        const formats = [...span.querySelectorAll('b, i')];
        let offset = scenario.offset;
        const walker = document.createTreeWalker(span, NodeFilter.SHOW_TEXT);
        for (let node = walker.nextNode(); node; node = walker.nextNode()) {
            if (offset <= node.length) { setCaret(node, offset); break; }
            offset -= node.length;
        }
        let inputs = 0;
        editor.addEventListener('input', () => { inputs++; });
        expect(instance.getMentions()).toEqual([{ id: 'one', name: scenario.name }]);
        expect(edit(editor, scenario.type).defaultPrevented).toBe(true);
        expect(editor.textContent).toBe(scenario.text + ' tail');
        expect([...span.querySelectorAll('b, i')]).toEqual(formats);
        expect(formats.map(node => node.textContent)).toEqual(scenario.format);
        expect(instance.getMentions()).toEqual([]);
        expect(inputs).toBe(1);
        const selection = window.getSelection(), prefix = document.createRange();
        prefix.selectNodeContents(editor);
        prefix.setEnd(selection.anchorNode, selection.anchorOffset);
        expect(selection.isCollapsed).toBe(true);
        expect(prefix.toString().length).toBe(scenario.caret);
        await vi.waitFor(() => expect(document.querySelector('.mention-dropdown.active')).not.toBeNull());
    });

    it('does not partially delete a grapheme across a non-editable child before a canceled native edit', () => {
        const { editor, instance } = createEditor(
            '<span class="mention" data-mention-id="one" data-mention-name="Ae\u0301ce">@A<b>e</b><i contenteditable="false">\u0301</i>ce</span>'
        );
        const span = editor.firstElementChild;
        setCaret(span.firstChild, 2);
        let inputs = 0;
        editor.addEventListener('input', () => { inputs++; });
        editor.addEventListener('beforeinput', event => event.preventDefault(), { once: true });
        edit(editor, 'deleteContentForward');
        expect(span.textContent).toBe('@Ae\u0301ce');
        expect(instance.getMentions()).toEqual([{ id: 'one', name: 'Ae\u0301ce' }]);
        expect(inputs).toBe(0);
    });
});

describe('programmatic insertion at a formatted committed mention caret', () => {
    it.each([
        { html: '@Alice', path: [0], offset: 0, placement: 'before' },
        { html: '@Alice', path: [0], offset: 1, placement: 'after' },
        { html: '<b>@A</b>lice', path: [0, 0], offset: 0, placement: 'before' },
        { html: '<b>@A</b>lice', path: [0], offset: 0, placement: 'before' },
        { html: '<b><i>@A</i></b>lice', path: [0, 0, 0], offset: 0, placement: 'before' },
        { html: '<b></b><i>@A</i>lice', path: [1, 0], offset: 0, placement: 'before' },
        { html: '<b>@A</b>lice', path: [0, 0], offset: 1, placement: 'after' },
        { html: '<b>@A</b>lice', path: [1], offset: 4, placement: 'after' },
        { html: '<b>@A</b>lice', path: [1], offset: 0, placement: 'after' },
        { html: '<b>@A</b>lice', path: [0, 0], offset: 1, end: [1], endOffset: 2, placement: 'replace' },
    ])('pushes $placement the committed mention at $html / $path:$offset', scenario => {
        const { editor, instance } = createEditor(
            `<span class="mention" data-mention-id="one" data-mention-name="Alice">${scenario.html}</span> tail`
        );
        const original = editor.firstElementChild;
        const formats = [...original.querySelectorAll('b, i')];
        const nodeAt = path => path.reduce((node, index) => node.childNodes[index], original);
        setCaret(nodeAt(scenario.path), scenario.offset);
        if (scenario.end) window.getSelection().extend(nodeAt(scenario.end), scenario.endOffset);

        instance.push({ id: 'two', name: 'Bob' });

        const alice = { id: 'one', name: 'Alice' }, bob = { id: 'two', name: 'Bob' };
        const before = scenario.placement === 'before', replacing = scenario.placement === 'replace';
        const expectedText = before ? '@Bob\u00A0@Alice tail' : replacing ? '@Bob tail' : '@Alice @Bob\u00A0tail';
        expect(editor.textContent).toBe(expectedText);
        expect(instance.getMentions()).toEqual(before ? [bob, alice] : replacing ? [bob] : [alice, bob]);
        expect(editor.querySelector('span.mention span.mention')).toBeNull();
        expect(original.isConnected).toBe(!replacing);
        if (!replacing) {
            expect(original.innerHTML).toBe(scenario.html);
            expect([...original.querySelectorAll('b, i')]).toEqual(formats);
        }
        const selection = window.getSelection(), prefix = document.createRange();
        prefix.selectNodeContents(editor);
        prefix.setEnd(selection.anchorNode, selection.anchorOffset);
        expect(selection.isCollapsed).toBe(true);
        expect(prefix.toString()).toBe(before ? '@Bob\u00A0' : replacing ? '@Bob ' : '@Alice @Bob\u00A0');
    });
});

describe('removing a trigger-only token keeps its former editing position', () => {
    it.each([
        { markup: '<b>prefix </b>', nested: false, prefix: 'prefix ' },
        { markup: '<strong><b>prefix </b></strong> tail', nested: true, prefix: 'prefix ' },
        { markup: 'before <strong></strong> tail', nested: true, prefix: 'before ' },
    ].flatMap(scenario => ['deleteContentBackward', 'deleteContentForward'].map(inputType => ({ ...scenario, inputType }))))(
        '$inputType at the token boundary in $markup',
        async ({ markup, nested, prefix, inputType }) => {
            const { editor, instance } = createEditor(markup);
            const parent = nested ? editor.querySelector('strong') : editor;
            setCaret(parent, parent.childNodes.length);
            editor.dispatchEvent(new InputEvent('beforeinput', {
                bubbles: true, cancelable: true, inputType: 'insertText', data: '@',
            }));
            const token = editor.querySelector('span.mention');
            expect(token.textContent).toBe('@');
            setCaret(token.firstChild, inputType === 'deleteContentBackward' ? 1 : 0);
            expect(edit(editor, inputType).defaultPrevented).toBe(true);
            expect(editor.innerHTML).toBe(markup);
            expect(instance.getMentions()).toEqual([]);
            const selection = window.getSelection(), range = document.createRange();
            expect(selection.isCollapsed).toBe(true);
            range.selectNodeContents(editor);
            range.setEnd(selection.anchorNode, selection.anchorOffset);
            expect(range.toString()).toBe(prefix);
        }
    );
});

describe('native line breaks replace a selection inside a saved mention', () => {
    it.each(['insertParagraph', 'insertLineBreak'].flatMap(inputType =>
        [false, true].map(cancel => ({ inputType, cancel }))))(
        'leaves $inputType to the browser and host cancellation (cancel=$cancel)',
        ({ inputType, cancel }) => {
            const { editor, instance } = createEditor(
                `${mention('same', 'Alice')} tail ${mention('same', 'Alice')}`
            );
            const [selected, other] = editor.querySelectorAll('span.mention');
            const selection = window.getSelection();
            selection.setBaseAndExtent(selected.firstChild, 2, selected.firstChild, 4);
            const key = new KeyboardEvent('keydown', {
                key: 'Enter', shiftKey: inputType === 'insertLineBreak', bubbles: true, cancelable: true,
            });
            editor.dispatchEvent(key);
            expect(key.defaultPrevented).toBe(false);
            expect(selection.toString()).toBe('li');
            if (cancel) editor.addEventListener('beforeinput', event => event.preventDefault(), { once: true });
            const event = edit(editor, inputType);
            expect(event.defaultPrevented).toBe(cancel);
            expect(selection.toString()).toBe('li');
            if (cancel) {
                expect(editor.querySelector('br')).toBeNull();
                expect(instance.getMentions()).toEqual([{ id: 'same', name: 'Alice' }, { id: 'same', name: 'Alice' }]);
                return;
            }

            // Model the two native structures independently of the library:
            // paragraph splits/clones inline markup, Shift+Enter inserts BR.
            selected.firstChild.data = '@A';
            if (inputType === 'insertLineBreak') {
                selected.append(document.createElement('br'), document.createTextNode('ce'));
                setCaret(selected.lastChild, 0);
            } else {
                const fragment = selected.cloneNode(false);
                fragment.textContent = 'ce';
                const block = document.createElement('div');
                selected.after(block);
                block.append(fragment, block.nextSibling);
                setCaret(fragment.firstChild, 0);
            }
            editor.dispatchEvent(new InputEvent('input', { bubbles: true, inputType }));
            expect(editor.textContent).toBe('@Ace tail @Alice');
            expect(instance.getMentions()).toEqual([{ id: 'same', name: 'Alice' }]);
            expect(editor.querySelectorAll('[data-mention-id]')).toHaveLength(1);
            expect(other.classList.contains('mention')).toBe(true);
            expect(selected.classList.contains('mention')).toBe(false);
            expect(editor.querySelectorAll('span.active')).toHaveLength(0);
            if (inputType === 'insertLineBreak') expect(selected.querySelector('br')).not.toBeNull();
            else expect(editor.querySelector(':scope > div > span').textContent).toBe('ce');
        }
    );
});

it('keeps new valid occurrences with the same identity during a native selected paragraph edit', () => {
    const { editor, instance } = createEditor(mention('same', 'Alice'));
    const selected = editor.firstElementChild, selection = window.getSelection();
    selection.setBaseAndExtent(selected.firstChild, 2, selected.firstChild, 4);
    expect(edit(editor, 'insertParagraph').defaultPrevented).toBe(false);

    const remainder = selected.cloneNode(false);
    remainder.textContent = 'ce';
    selected.firstChild.data = '@A';
    const block = document.createElement('div');
    selected.after(block);
    block.append(remainder);
    // A surrounding editor may also insert a valid mention while processing
    // the same native edit. Its ID is not a unique DOM-node identity.
    const hostInserted = document.createElement('span');
    hostInserted.className = 'mention';
    hostInserted.dataset.mentionId = 'same';
    hostInserted.dataset.mentionName = 'Alice';
    hostInserted.textContent = '@Alice';
    editor.append(hostInserted);
    setCaret(remainder.firstChild, 0);
    editor.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertParagraph' }));
    expect(instance.getMentions()).toEqual([{ id: 'same', name: 'Alice' }]);
    expect(hostInserted.classList.contains('mention')).toBe(true);
    expect(editor.querySelectorAll('[data-mention-id]')).toHaveLength(1);
});

it('does not retire the saved mention when a host redirects the selected line break outside it', () => {
    const { editor, instance } = createEditor(`${mention('kept', 'Alice')} tail`);
    const selected = editor.firstElementChild, selection = window.getSelection();
    selection.setBaseAndExtent(selected.firstChild, 2, selected.firstChild, 4);
    expect(edit(editor, 'insertLineBreak').defaultPrevented).toBe(false);
    const tail = editor.lastChild;
    const breakNode = document.createElement('br');
    tail.after(breakNode);
    const after = document.createTextNode('rest');
    breakNode.after(after);
    setCaret(after, 0);
    editor.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertLineBreak' }));
    expect(instance.getMentions()).toEqual([{ id: 'kept', name: 'Alice' }]);
    expect(selected.classList.contains('mention')).toBe(true);
});

it('retires clones of an edited, pending mention with no provisional ID after a selected paragraph', () => {
    const { editor, instance } = createEditor(mention('old', 'Alice'));
    const token = editor.firstElementChild, text = token.firstChild;
    setCaret(text, 2);
    editor.dispatchEvent(new InputEvent('beforeinput', {
        bubbles: true, cancelable: true, inputType: 'insertText', data: 'x',
    }));
    text.data = '@Axlice';
    setCaret(text, 3);
    editor.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: 'x' }));
    expect(token.classList.contains('active')).toBe(true);
    expect(token.id).toBe('');
    expect(token.dataset.mentionId).toBeUndefined();

    window.getSelection().setBaseAndExtent(text, 2, text, 4);
    expect(edit(editor, 'insertParagraph').defaultPrevented).toBe(false);
    const clone = token.cloneNode(false);
    clone.textContent = 'ice';
    token.firstChild.data = '@A';
    const block = document.createElement('div');
    token.after(block);
    block.append(clone);
    setCaret(clone.firstChild, 0);
    editor.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertParagraph' }));
    expect(editor.textContent).toBe('@Aice');
    expect(editor.querySelector('span.mention, span.active, [data-mentionjs-token]')).toBeNull();
    expect(instance.getMentions()).toEqual([]);
});

describe('native hyperlink trigger boundaries', () => {
    it.each(['leading', 'trailing', 'nested', 'empty-leading', 'empty-trailing', 'element-leading', 'element-trailing'])('adopts a trigger at the native %s link boundary', async position => {
        const { editor, instance } = createEditor(
            `<span>${mention('bob', 'Bob')} </span><a href="#local">${position === 'nested' ? '<strong>hello </strong>' : 'hello '}</a><span> after ${mention('dana', 'Dana')}</span>`
        );
        const link = editor.querySelector('a');
        const text = position === 'nested' ? link.firstChild.firstChild : link.firstChild;
        const leading = position.endsWith('leading');
        if (position.startsWith('empty') || position.startsWith('element')) {
            link.insertBefore(document.createTextNode(''), leading ? text : null);
        }
        if (position.startsWith('element')) setCaret(link, 1);
        else setCaret(text, leading ? 0 : text.length);
        const before = new InputEvent('beforeinput', {
            bubbles: true, cancelable: true, inputType: 'insertText', data: '@',
        });
        editor.dispatchEvent(before);
        expect(before.defaultPrevented).toBe(false);

        // Browsers can place the native insert outside a hyperlink at its edge.
        const native = document.createTextNode('@');
        link.parentNode.insertBefore(native, leading ? link : link.nextSibling);
        setCaret(native, 1);
        editor.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: '@' }));
        expect(editor.querySelector('.mention.active')?.textContent).toBe('@');
        expect(link.querySelector('.mention')).toBeNull();
        expect(link.textContent).toBe('hello ');
        expect(link.getAttribute('href')).toBe('#local');
        expect(instance.getMentions()).toEqual([{ id: 'bob', name: 'Bob' }, { id: 'dana', name: 'Dana' }]);
    });

    it.each(['middle', 'not-hyperlink'])('maintains direct trigger insertion for %s', position => {
        const { editor } = createEditor(position === 'middle' ?
            '<a href="#local">hello world</a>' : '<a>hello </a>');
        const link = editor.querySelector('a');
        setCaret(link.firstChild, 6);
        const before = new InputEvent('beforeinput', {
            bubbles: true, cancelable: true, inputType: 'insertText', data: '@',
        });
        editor.dispatchEvent(before);
        expect(before.defaultPrevented).toBe(true);
        expect(link.querySelector('.mention.active')?.textContent).toBe('@');
    });
});
