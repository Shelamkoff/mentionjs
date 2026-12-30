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
