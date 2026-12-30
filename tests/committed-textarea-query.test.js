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

describe('Textarea native move history preserves unrelated committed metadata', () => {
    function fixture() {
        const {editor,instance} = setup(false);
        editor.value = 'alpha middle omega';
        editor.setSelectionRange(6, 6);
        instance.push({id:'bob',name:'Bob'});
        const next = editor.value.indexOf('omega');
        editor.setSelectionRange(next, next);
        instance.push({id:'eve',name:'Eve'});
        const input = (type, start, end, replacement) => {
            editor.setSelectionRange(start, end);
            const event = new InputEvent('beforeinput', {bubbles:true,cancelable:true,inputType:type,data:replacement});
            editor.dispatchEvent(event);
            if (!event.defaultPrevented) {
                editor.setRangeText(replacement, start, end, 'end');
                editor.dispatchEvent(new InputEvent('input',{bubbles:true,inputType:type,data:replacement}));
            }
        };
        const move = (start, end, destination) => {
            const moved = editor.value.slice(start, end);
            editor.setSelectionRange(start, end);
            editor.dispatchEvent(new Event('dragstart', {bubbles:true,cancelable:true}));
            editor.dispatchEvent(new Event('drop', {bubbles:true,cancelable:true}));
            input('deleteByDrag',start,end,'');
            input('insertFromDrop',destination,destination,moved);
            editor.dispatchEvent(new Event('dragend',{bubbles:true}));
        };
        const history = (type, value, selection) => {
            editor.dispatchEvent(new InputEvent('beforeinput',{bubbles:true,cancelable:true,inputType:type}));
            editor.value = value;
            if (selection) editor.setSelectionRange(...selection);
            editor.dispatchEvent(new InputEvent('input',{bubbles:true,inputType:type}));
        };
        const expectSaved = (names=['Bob','Eve']) => expect(instance.getMentions()).toEqual(
            names.map(name=>({
                id:name.toLowerCase(),name,
                start:editor.value.indexOf('@'+name),end:editor.value.indexOf('@'+name)+name.length+1,
            }))
        );
        return {editor,instance,input,move,history,expectSaved};
    }

    it.each(['alpha','middle','omega'])('preserves both IDs through native history after moving %s', word => {
        const {editor,instance,move,history,expectSaved} = fixture();
        try {
            const before = editor.value;
            const start = before.indexOf(word);
            move(start,start+word.length,word==='omega'?0:before.length-word.length);
            const after = editor.value;
            expect(after).not.toBe(before);
            expectSaved();
            history('historyUndo',before);
            expectSaved();
            history('historyRedo',after);
            expectSaved();
        } finally { instance.destroy(); }
    });

    it('replays multiple moves across ordinary history and repeated round trips', () => {
        const {editor,instance,input,move,history,expectSaved} = fixture();
        try {
            const first = editor.value;
            move(0,5,first.length-5);
            const second = editor.value;
            const start = second.indexOf('middle');
            move(start,start+6,0);
            const third = editor.value;
            input('insertText',third.length,third.length,'!');
            const fourth = editor.value;
            expectSaved();
            for (const value of [third,second,first]) {
                history('historyUndo',value);
                expectSaved();
            }
            for (const value of [second,third,fourth]) {
                history('historyRedo',value);
                expectSaved();
            }
            for (const value of [third,second,first]) {
                history('historyUndo',value);
                expectSaved();
            }
        } finally { instance.destroy(); }
    });

    it('replays a selected deletion and an older drag move in native history order', () => {
        const {editor,instance,input,move,history,expectSaved} = fixture();
        try {
            const original=editor.value;
            move(0,5,original.length-5);
            const moved=editor.value;
            const start=moved.indexOf('@Bob');
            input('deleteContentBackward',start,start+5,'');
            const removed=editor.value;
            expectSaved(['Eve']);
            history('historyUndo',moved,[start,start+5]);
            expectSaved(['Eve']);
            history('historyUndo',original);
            expectSaved(['Eve']);
            history('historyRedo',moved);
            expectSaved(['Eve']);
            history('historyRedo',removed,[start,start]);
            expectSaved(['Eve']);
        } finally { instance.destroy(); }
    });

    it('never restores an ID discarded when the selected token itself was moved', () => {
        const {editor,instance,move,history,expectSaved} = fixture();
        try {
            const before = editor.value;
            const start = before.indexOf('@Bob');
            move(start,start+4,before.length-4);
            const after = editor.value;
            expectSaved(['Eve']);
            history('historyUndo',before);
            expectSaved(['Eve']);
            history('historyRedo',after);
            expectSaved(['Eve']);
        } finally { instance.destroy(); }
    });

    it('does not use move history to infer identity after silent assignment', () => {
        const {editor,instance,move,history,expectSaved} = fixture();
        try {
            const before = editor.value;
            move(0,5,before.length-5);
            const after = editor.value;
            expectSaved();
            editor.value = before; // no native history evidence
            expect(instance.getMentions()).toEqual([]);
            history('historyRedo',after);
            expect(instance.getMentions()).toEqual([]);
        } finally { instance.destroy(); }
    });

    it('leaves ordinary external drop and its native history unchanged', () => {
        const {editor,instance,input,history,expectSaved} = fixture();
        try {
            const before = editor.value;
            editor.dispatchEvent(new Event('drop',{bubbles:true,cancelable:true}));
            input('insertFromDrop',0,0,'outside ');
            const after = editor.value;
            expectSaved();
            history('historyUndo',before);
            expectSaved();
            history('historyRedo',after);
            expectSaved();
        } finally { instance.destroy(); }
    });

    it('removes its drag lifecycle listeners when destroyed', () => {
        const {editor,instance} = fixture();
        const remove = vi.spyOn(editor,'removeEventListener');
        instance.destroy();
        expect(remove.mock.calls.map(args=>args[0])).toEqual(expect.arrayContaining(['dragstart','drop','dragend']));
    });
});

describe('Textarea native selected deletion history preserves untouched IDs', () => {
    function fixture(count = 2) {
        const {editor,instance} = setup(false);
        for (let i=0; i<count; i++) instance.push({id:String(i),name:'Alice'});
        const input = (type,start,end,replacement='') => {
            editor.setSelectionRange(start,end);
            const event = new InputEvent('beforeinput',{bubbles:true,cancelable:true,inputType:type,data:replacement});
            editor.dispatchEvent(event);
            if (!event.defaultPrevented) {
                editor.setRangeText(replacement,start,end,'end');
                editor.dispatchEvent(new InputEvent('input',{bubbles:true,inputType:type,data:replacement}));
            }
        };
        const history = (type,value,start,end) => {
            editor.dispatchEvent(new InputEvent('beforeinput',{bubbles:true,cancelable:true,inputType:type}));
            editor.value = value;
            editor.setSelectionRange(start,end);
            editor.dispatchEvent(new InputEvent('input',{bubbles:true,inputType:type}));
        };
        const saved = (id,start) => ({id:String(id),name:'Alice',start,end:start+6});
        return {editor,instance,input,history,saved};
    }

    it.each([['deleteContentBackward',0],['deleteContentBackward',7],
        ['deleteContentForward',0],['deleteContentForward',7]])(
        'retains only the untouched ID through %s at %s and repeated history', (type,start) => {
            const {editor,instance,input,history,saved} = fixture();
            try {
                input(type,start,start+7);
                expect(editor.value).toBe('@Alice ');
                const survivor=start===0?1:0;
                expect(instance.getMentions()).toEqual([saved(survivor,0)]);
                for(let i=0;i<2;i++){
                    history('historyUndo','@Alice @Alice ',start,start+7);
                    expect(instance.getMentions()).toEqual([saved(survivor,start===0?7:0)]);
                    history('historyRedo','@Alice ',start,start);
                    expect(instance.getMentions()).toEqual([saved(survivor,0)]);
                }
            } finally { instance.destroy(); }
        }
    );

    it('replays two selected deletions without restoring removed IDs', () => {
        const {editor,instance,input,history,saved} = fixture(3);
        try {
            input('deleteContentBackward',0,7);
            expect(instance.getMentions()).toEqual([saved(1,0),saved(2,7)]);
            input('deleteContentForward',7,14);
            expect(instance.getMentions()).toEqual([saved(1,0)]);
            history('historyUndo','@Alice @Alice ',7,14);
            expect(instance.getMentions()).toEqual([saved(1,0)]);
            history('historyUndo','@Alice @Alice @Alice ',0,7);
            expect(instance.getMentions()).toEqual([saved(1,7)]);
            history('historyRedo','@Alice @Alice ',0,0);
            expect(instance.getMentions()).toEqual([saved(1,0)]);
            history('historyRedo','@Alice ',7,7);
            expect(instance.getMentions()).toEqual([saved(1,0)]);
        } finally { instance.destroy(); }
    });

    it('retains the conservative ambiguity rule after silent assignment', () => {
        const {editor,instance,input,history} = fixture();
        try {
            input('deleteContentBackward',0,7);
            editor.value='@Alice @Alice ';
            expect(instance.getMentions()).toEqual([]);
            editor.setSelectionRange(0,7);
            history('historyRedo','@Alice ',0,0);
            expect(instance.getMentions()).toEqual([]);
        } finally { instance.destroy(); }
    });

    it('does not assign a surviving ID when undo does not restore the recorded range', () => {
        const {instance,input,history} = fixture();
        try {
            input('deleteContentBackward',0,7);
            history('historyUndo','@Alice @Alice ',7,14);
            expect(instance.getMentions()).toEqual([]);
        } finally { instance.destroy(); }
    });

    it('does not treat a canceled selected deletion as history evidence', () => {
        const {editor,instance,input,history} = fixture();
        try {
            editor.addEventListener('beforeinput',event=>event.preventDefault(),{once:true});
            input('deleteContentBackward',0,7);
            editor.value='@Alice ';
            expect(instance.getMentions()).toEqual([]);
            history('historyUndo','@Alice @Alice ',0,7);
            expect(instance.getMentions()).toEqual([]);
        } finally { instance.destroy(); }
    });
});
