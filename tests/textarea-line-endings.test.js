// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import MentionJS from '../mention.js';

if (!HTMLElement.prototype.scrollIntoView) HTMLElement.prototype.scrollIntoView = () => {};

afterEach(() => {
    document.body.replaceChildren();
    vi.restoreAllMocks();
});

const prefix = '😀 ';
const suffix = ', tail';
const names = ['A😀 B', 'A😀\nB', 'A😀\rB', 'A😀\r\nB'];

function expectRecord(editor, instance, name) {
    const rendered = '@' + name.replace(/\r\n?/g, '\n');
    const end = prefix.length + rendered.length;
    expect(editor.value).toBe(prefix + rendered + suffix);
    expect(editor.selectionStart).toBe(end);
    expect(editor.selectionEnd).toBe(end);
    const record = { id: 'original', name, start: prefix.length, end };
    expect(instance.getMentions()).toEqual([record]);
    expect(editor.value.slice(record.start, record.end)).toBe(rendered);
    expect(editor.value[record.end]).toBe(',');
    return record;
}

function checkFurtherEdits(editor, instance, record) {
    editor.setSelectionRange(editor.value.length, editor.value.length);
    editor.dispatchEvent(new InputEvent('beforeinput', { bubbles: true, cancelable: true, inputType: 'insertText', data: '!' }));
    editor.setRangeText('!', editor.value.length, editor.value.length, 'end');
    editor.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: '!' }));
    expect(instance.getMentions()).toEqual([record]);
    const start = editor.value.length;
    instance.push({ id: 2, name: 'Next' });
    expect(instance.getMentions()).toEqual([record, { id: 2, name: 'Next', start, end: start + 5 }]);
    expect(editor.value.slice(record.start, record.end)).toBe('@' + record.name.replace(/\r\n?/g, '\n'));
}

describe('Textarea native line-ending normalization', () => {
    it.each(names)('push preserves original name and normalized UTF-16 range for %j', name => {
        const editor = document.createElement('textarea');
        document.body.append(editor);
        editor.value = prefix + suffix;
        editor.focus();
        editor.setSelectionRange(prefix.length, prefix.length);
        const instance = new MentionJS(editor);
        try {
            instance.push({ id: 'original', name });
            const record = expectRecord(editor, instance, name);
            checkFurtherEdits(editor, instance, record);
        } finally { instance.destroy(); }
    });

    it.each(names)('selection preserves original name and normalized UTF-16 range for %j', async name => {
        const editor = document.createElement('textarea');
        document.body.append(editor);
        editor.value = prefix + '@' + suffix;
        editor.focus();
        editor.setSelectionRange(prefix.length + 1, prefix.length + 1);
        const selected = vi.fn();
        const instance = new MentionJS(editor, {
            debounceDelay: 0,
            searchFunction: async () => [{ id: 'original', name }],
            onMentionSelect: selected,
        });
        try {
            editor.dispatchEvent(new Event('input', { bubbles: true }));
            await vi.waitFor(() => expect(document.querySelector('.mention-dropdown.active [data-index="0"]')).not.toBeNull());
            editor.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
            expect(selected).toHaveBeenCalledExactlyOnceWith({ id: 'original', name });
            const record = expectRecord(editor, instance, name);
            checkFurtherEdits(editor, instance, record);
        } finally { instance.destroy(); }
    });

    it('shifts a later committed range by the displayed insertion length', () => {
        const editor = document.createElement('textarea');
        document.body.append(editor);
        const instance = new MentionJS(editor);
        try {
            instance.push({ id: 'later', name: 'Later' });
            editor.setSelectionRange(0, 0);
            const name = 'A😀\r\nB';
            instance.push({ id: 'first', name });
            const rendered = '@A😀\nB';
            expect(editor.value).toBe(rendered + ' @Later ');
            const rows = instance.getMentions();
            expect(rows).toEqual([
                { id: 'first', name, start: 0, end: rendered.length },
                { id: 'later', name: 'Later', start: rendered.length + 1, end: rendered.length + 7 },
            ]);
            expect(rows.map(r => editor.value.slice(r.start, r.end))).toEqual([rendered, '@Later']);
        } finally { instance.destroy(); }
    });

    it('does not normalize the literal contenteditable name or text', () => {
        const editor = document.createElement('div');
        editor.contentEditable = 'true';
        editor.setAttribute('contenteditable', 'true');
        document.body.append(editor);
        const instance = new MentionJS(editor);
        try {
            const name = 'A😀\r\nB';
            instance.push({ id: 'original', name });
            expect(editor.querySelector('span.mention').textContent).toBe('@' + name);
            expect(instance.getMentions()).toEqual([{ id: 'original', name }]);
        } finally { instance.destroy(); }
    });
});
