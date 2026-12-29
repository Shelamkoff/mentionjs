// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import MentionJS from '../mention.js';

if (!HTMLElement.prototype.scrollIntoView) HTMLElement.prototype.scrollIntoView = () => {};

afterEach(() => {
    document.body.replaceChildren();
    vi.restoreAllMocks();
});

const row = { id: 'saved', name: 'Alice', start: 0, end: 6 };
const result = { id: 'new', name: 'New Person' };
const active = () => document.querySelector('.mention-dropdown.active');
const tick = () => new Promise(resolve => setTimeout(resolve, 20));

function setup(allowSpacesInQuery, options={}) {
    const editor = document.createElement('textarea');
    document.body.append(editor);
    editor.focus();
    const search = vi.fn(async q => [q === '' ? { id: 'saved', name: 'Alice' } : result]);
    const selected = vi.fn();
    const instance = new MentionJS(editor, {
        debounceDelay: 0, allowSpacesInQuery, searchFunction: search, onMentionSelect: selected, ...options,
    });
    function insert(text) {
        const start = editor.selectionStart, end = editor.selectionEnd;
        const event = new InputEvent('beforeinput', { bubbles: true, cancelable: true, inputType: 'insertText', data: text });
        editor.dispatchEvent(event);
        if (!event.defaultPrevented) {
            editor.setRangeText(text, start, end, 'end');
            editor.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: text }));
        }
    }
    function enter() {
        const event = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, key: 'Enter' });
        editor.dispatchEvent(event);
        return event;
    }
    return { editor, instance, search, selected, insert, enter };
}

describe('Textarea queries distinguish a new trigger from committed metadata', () => {
    it.each(['push','select'])('unrelated typing after %s does not reopen a committed multi-word query', async mode => {
        const {editor,instance,search,selected,insert,enter} = setup(true);
        try {
            if (mode === 'push') instance.push({id:'saved',name:'Alice'});
            else {
                insert('@');
                await vi.waitFor(() => expect(active()).not.toBeNull());
                expect(enter().defaultPrevented).toBe(true);
                expect(selected).toHaveBeenCalledExactlyOnceWith({id:'saved',name:'Alice'});
            }
            search.mockClear();
            selected.mockClear();
            insert('hello');
            await tick();
            expect(search).not.toHaveBeenCalled();
            expect(active()).toBeNull();
            expect(instance.getMentions()).toEqual([row]);
            expect(enter().defaultPrevented).toBe(false);
            insert('\n');
            expect(editor.value).toBe('@Alice hello\n');
            expect(instance.getMentions()).toEqual([row]);
            expect(selected).not.toHaveBeenCalled();
        } finally { instance.destroy(); }
    });

    it.each([false,true])('typing at the saved punctuation boundary stays outside the mention (spaces=%j)', async allow => {
        const {editor,instance,search,insert,enter} = setup(allow);
        try {
            editor.value=', tail';editor.setSelectionRange(0,0);
            instance.push({id:'saved',name:'Alice'});
            insert('x');
            await tick();
            expect(editor.value).toBe('@Alicex, tail');
            expect(instance.getMentions()).toEqual([row]);
            expect(search).not.toHaveBeenCalled();
            expect(active()).toBeNull();
            expect(enter().defaultPrevented).toBe(false);
        } finally { instance.destroy(); }
    });

    it('does not interpret a trigger character within the saved display name as another query', async () => {
        const {instance,search,insert} = setup(true);
        try {
            instance.push({id:'saved',name:'Alice @Team'});
            insert('hello');
            await tick();
            expect(search).not.toHaveBeenCalled();
            expect(instance.getMentions()).toEqual([{id:'saved',name:'Alice @Team',start:0,end:12}]);
        } finally { instance.destroy(); }
    });

    it('still searches for a fresh trigger after a saved mention', async () => {
        const {editor,instance,search,insert,enter} = setup(true);
        try {
            instance.push({id:'saved',name:'Alice'});
            insert('@N');
            await vi.waitFor(() => expect(active()).not.toBeNull());
            expect(search).toHaveBeenCalledExactlyOnceWith('N', null);
            expect(enter().defaultPrevented).toBe(true);
            expect(editor.value).toBe('@Alice @New Person ');
            expect(instance.getMentions()).toEqual([row,{...result,start:7,end:18}]);
        } finally { instance.destroy(); }
    });

    it('still searches when an actual interior edit invalidates the saved mention', async () => {
        const {editor,instance,search,insert,enter} = setup(true);
        try {
            instance.push({id:'saved',name:'Alice'});
            editor.setSelectionRange(3,3);
            insert('x');
            await vi.waitFor(() => expect(active()).not.toBeNull());
            expect(instance.getMentions()).toEqual([]);
            expect(search).toHaveBeenCalledExactlyOnceWith('Alx', null);
            expect(enter().defaultPrevented).toBe(true);
            expect(instance.getMentions()).toEqual([{...result,start:0,end:11}]);
        } finally { instance.destroy(); }
    });

    it('reconciles an externally shifted committed trigger before evaluating a moved caret', async () => {
        const {editor,instance,search,insert} = setup(true);
        try {
            instance.push({id:'saved',name:'Alice'});
            insert('@N');
            await vi.waitFor(() => expect(active()).not.toBeNull());
            search.mockClear();
            editor.value = 'prefix ' + editor.value;
            // Shifted committed trigger is at 7; a live selection change
            // from the uncommitted second token must not restart that one.
            editor.setSelectionRange(14,14);
            document.dispatchEvent(new Event('selectionchange'));
            await tick();
            expect(search).not.toHaveBeenCalled();
            expect(active()).toBeNull();
            expect(instance.getMentions()).toEqual([{...row,start:7,end:13}]);
        } finally { instance.destroy(); }
    });
});
