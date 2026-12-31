import { spawn } from 'node:child_process';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';

const DRIVER_URL = 'http://127.0.0.1:9515';
const ELEMENT_KEY = 'element-6066-11e4-a52e-4f735466cecf';
const BROWSER = process.env.BROWSER || 'chrome';
const BUNDLE = process.env.BUNDLE || 'source';

if (!['chrome', 'firefox'].includes(BROWSER)) {
    throw new Error(`Unsupported browser: ${BROWSER}`);
}
if (!['source', 'dist'].includes(BUNDLE)) {
    throw new Error(`Unsupported browser fixture: ${BUNDLE}`);
}

function assert(condition, message) {
    if (!condition) throw new Error(message);
}

async function sleep(ms) {
    await new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

async function request(path, method = 'GET', body = undefined) {
    const response = await fetch(DRIVER_URL + path, {
        method,
        headers: body ? { 'content-type': 'application/json' } : undefined,
        body: body ? JSON.stringify(body) : undefined,
    });

    const payload = await response.json();
    if (!response.ok || payload.value?.error) {
        throw new Error(
            `WebDriver ${method} ${path} failed: ${JSON.stringify(payload)}`
        );
    }
    return payload.value;
}

async function waitForDriver(timeoutMs = 10000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        try {
            const status = await request('/status');
            if (status.ready) return;
        } catch (_) {}
        await sleep(100);
    }
    throw new Error('ChromeDriver did not become ready');
}

async function waitFor(exec, predicate, message, timeoutMs = 5000) {
    const deadline = Date.now() + timeoutMs;
    let last;
    while (Date.now() < deadline) {
        last = await exec();
        if (predicate(last)) return last;
        await sleep(50);
    }
    throw new Error(`${message}; last value: ${JSON.stringify(last)}`);
}

const driver = BROWSER === 'firefox'
    ? spawn('geckodriver', ['--port', '9515'], {
        stdio: ['ignore', 'pipe', 'pipe'],
    })
    : spawn('chromedriver', ['--port=9515'], {
        stdio: ['ignore', 'pipe', 'pipe'],
    });

let driverOutput = '';
driver.stdout.on('data', (chunk) => { driverOutput += chunk.toString(); });
driver.stderr.on('data', (chunk) => { driverOutput += chunk.toString(); });

let sessionId = null;

try {
    await waitForDriver();

    const alwaysMatch = BROWSER === 'firefox'
        ? {
            browserName: 'firefox',
            'moz:firefoxOptions': {
                args: ['-headless'],
            },
        }
        : {
            browserName: 'chrome',
            'goog:chromeOptions': {
                args: [
                    '--headless=new',
                    '--no-sandbox',
                    '--disable-gpu',
                    '--disable-dev-shm-usage',
                    '--allow-file-access-from-files',
                ],
            },
        };

    const session = await request('/session', 'POST', {
        capabilities: { alwaysMatch },
    });
    sessionId = session.sessionId;

    const base = `/session/${sessionId}`;
    const execute = async (script, args = []) => request(
        base + '/execute/sync',
        'POST',
        { script, args }
    );
    const activeElement = async () => {
        const element = await request(base + '/element/active');
        return element[ELEMENT_KEY];
    };
    const sendKeys = async (text) => {
        const elementId = await activeElement();
        await request(
            `${base}/element/${encodeURIComponent(elementId)}/value`,
            'POST',
            { text, value: Array.from(text) }
        );
    };

    const fixtureUrl = pathToFileURL(
        resolve(process.cwd(), BUNDLE === 'dist'
            ? 'tests/browser-smoke-dist.html'
            : 'tests/browser-smoke.html')
    ).href;
    await request(base + '/url', 'POST', { url: fixtureUrl });

    await waitFor(
        () => execute('return typeof window.MentionJS'),
        (value) => value === 'function',
        'MentionJS did not load in Chrome'
    );

    // 1. Real textarea key events: trigger -> query -> Enter commit -> caret.
    await execute(`
        window.__instance?.destroy();
        window.__calls = [];
        const textarea = document.getElementById('textarea');
        textarea.value = '';
        textarea.focus();
        window.__instance = new MentionJS(textarea, {
            debounceDelay: 0,
            searchFunction: async (query) => {
                window.__calls.push(query);
                return [{ id: 1, name: 'Alice' }];
            },
        });
    `);
    await sendKeys('@a');

    await waitFor(
        () => execute(`
            return {
                calls: window.__calls,
                dropdown: !!document.querySelector('.mention-dropdown.active'),
            };
        `),
        (value) => value.dropdown && value.calls.includes('a'),
        'Textarea search did not open for native key input'
    );

    await sendKeys('\uE007'); // Enter
    const textareaCommit = await execute(`
        const textarea = document.getElementById('textarea');
        return {
            value: textarea.value,
            start: textarea.selectionStart,
            end: textarea.selectionEnd,
            mentions: window.__instance.getMentions(),
        };
    `);
    assert(textareaCommit.value === '@Alice ', 'Textarea commit text mismatch');
    assert(textareaCommit.start === 7 && textareaCommit.end === 7,
        'Textarea caret was not placed after committed mention');
    assert(textareaCommit.mentions.length === 1 && textareaCommit.mentions[0].id === 1,
        'Textarea committed mention metadata mismatch');

    // 2. Real contenteditable key events: trigger -> query -> Enter commit.
    await execute(`
        window.__instance.destroy();
        window.__calls = [];
        const editor = document.getElementById('editor');
        editor.innerHTML = '';
        editor.focus();
        const range = document.createRange();
        range.selectNodeContents(editor);
        range.collapse(false);
        const selection = window.getSelection();
        selection.removeAllRanges();
        selection.addRange(range);
        window.__instance = new MentionJS(editor, {
            debounceDelay: 0,
            searchFunction: async (query) => {
                window.__calls.push(query);
                return [{ id: 2, name: 'Bob' }];
            },
        });
    `);
    await sendKeys('@b');

    await waitFor(
        () => execute(`
            return {
                calls: window.__calls,
                dropdown: !!document.querySelector('.mention-dropdown.active'),
            };
        `),
        (value) => value.dropdown && value.calls.includes('b'),
        'Contenteditable search did not open for native key input'
    );

    await sendKeys('\uE007');
    const editableCommit = await execute(`
        const editor = document.getElementById('editor');
        const span = editor.querySelector('span.mention');
        const selection = window.getSelection();
        return {
            text: editor.textContent,
            id: span?.dataset.mentionId ?? null,
            name: span?.dataset.mentionName ?? null,
            active: span?.classList.contains('active') ?? null,
            caretText: selection.anchorNode?.textContent ?? null,
            caretOffset: selection.anchorOffset,
        };
    `);
    assert(editableCommit.id === '2' && editableCommit.name === 'Bob',
        'Contenteditable committed mention metadata mismatch');
    assert(editableCommit.active === false,
        'Contenteditable committed mention stayed active');
    assert(editableCommit.caretText === '\u00A0' && editableCommit.caretOffset === 1,
        'Contenteditable caret was not placed after trailing separator');

    // An empty page with a continuation is not the end of keyboard pagination.
    for (const id of ['textarea', 'editor']) {
        await execute(`
            window.__instance.destroy();
            const host = document.getElementById(arguments[0]);
            if (host.tagName === 'TEXTAREA') host.value = '';
            else host.replaceChildren();
            host.focus();
            if (host.tagName === 'TEXTAREA') host.setSelectionRange(0, 0);
            else window.getSelection().collapse(host, 0);
            window.__instance = new MentionJS(host, {
                debounceDelay: 0,
                searchFunction: async (query, page) => page
                    ? { items: [{ id: 8, name: 'Page result' }], nextPageUrl: null }
                    : { items: [], nextPageUrl: '/next' },
            });
        `, [id]);
        await sendKeys('@');
        await waitFor(
            () => execute("return !!document.querySelector('.mention-dropdown.active .mention-no-results')"),
            Boolean, 'Empty initial page did not open'
        );
        await sendKeys('\uE015'); // ArrowDown
        await waitFor(
            () => execute(`
                const host = document.getElementById(arguments[0]);
                const rows = document.querySelectorAll('.mention-dropdown.active [role=option]');
                return rows.length === 1 &&
                    rows[0].querySelector('.mention-name')?.textContent === 'Page result' &&
                    rows[0].id === host.getAttribute('aria-activedescendant') &&
                    rows[0].getAttribute('aria-selected') === 'true';
            `, [id]),
            Boolean, 'Empty-page keyboard pagination did not expose a selectable continuation'
        );
        await sendKeys('\uE007'); // Enter
        const mentions = await execute('return window.__instance.getMentions()');
        assert(mentions.length === 1 && mentions[0].name === 'Page result',
            'First non-empty page did not commit its selection in ' + id);
    }

    // Short pages have no native scroll event. A deliberate downward wheel
    // must be able to request their continuation, without consuming the event.
    // Where a WebDriver does not implement wheel actions, exercise the wheel
    // handler as a controlled DOM event and keep native scrolling separate.
    let nativePaginationWheel = true;
    const paginationWheel = async (deltaY) => {
        if (nativePaginationWheel) {
            const point = await execute(`
                const rect = document.querySelector('.mention-dropdown.active').getBoundingClientRect();
                return { x: Math.round(rect.left + rect.width / 2), y: Math.round(rect.top + rect.height / 2) };
            `);
            try {
                await request(base + '/actions', 'POST', { actions: [{ type: 'wheel', id: 'mention-wheel',
                    actions: [{ type: 'scroll', origin: 'viewport', duration: 0,
                        x: point.x, y: point.y, deltaX: 0, deltaY }] }] });
                return;
            } catch (error) {
                if (BROWSER !== 'firefox' || !/unsupported operation|unknown variant [`"' ]*wheel|wheel[^.]*not (supported|implemented)/i.test(error.message)) throw error;
                nativePaginationWheel = false;
                console.log('Firefox WebDriver wheel action unsupported; using controlled DOM wheel and native scroll.');
            }
        }
        await execute(`
            const list = document.querySelector('.mention-dropdown.active');
            list.dispatchEvent(new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: arguments[0] }));
        `, [deltaY]);
    };
    for (const id of ['textarea', 'editor']) for (const count of [0, 1, 7]) {
        await execute(`
            window.__instance.destroy();
            const host = document.getElementById(arguments[0]);
            const count = arguments[1];
            if (host.tagName === 'TEXTAREA') host.value = '';
            else host.replaceChildren();
            host.focus();
            if (host.tagName === 'TEXTAREA') host.setSelectionRange(0, 0);
            else window.getSelection().collapse(host, 0);
            window.__wheelPages = [];
            window.__wheelEvents = [];
            window.__instance = new MentionJS(host, {
                debounceDelay: 0,
                searchFunction: async (query, next) => {
                    window.__wheelPages.push(next ?? null);
                    return next ? { items: [{ id: 90, name: 'Wheel result' }], nextPageUrl: null }
                        : { items: Array.from({ length: count }, (_, i) => ({ id: i, name: 'First ' + i })), nextPageUrl: '/next' };
                },
            });
        `, [id, count]);
        await sendKeys('@');
        const initial = await waitFor(() => execute(`
            const list = document.querySelector('.mention-dropdown.active');
            if (!list || getComputedStyle(list).opacity !== '1') return null;
            return { client: list.clientHeight, scroll: list.scrollHeight, rows: list.querySelectorAll('.mention-item[data-index]').length,
                pages: window.__wheelPages.slice() };
        `), Boolean, 'Wheel pagination initial list not visible');
        assert(initial.rows === count && initial.pages.length === 1 &&
            (count === 7 ? initial.scroll > initial.client : initial.scroll === initial.client),
            'Wrong initial wheel pagination geometry: ' + JSON.stringify({ id, count, initial }));
        await execute(`
            const list = document.querySelector('.mention-dropdown.active');
            list.addEventListener('wheel', event => window.__wheelEvents.push({
                trusted: event.isTrusted, prevented: event.defaultPrevented, deltaY: event.deltaY,
            }));
            if (arguments[0] < 2) list.addEventListener('wheel', event => event.preventDefault(), { capture: true, once: true });
        `, [count]);
        if (count < 2) {
            await paginationWheel(500);
            const cancelled = await waitFor(() => execute('return window.__wheelEvents[0] ?? null'),
                Boolean, 'Cancelled wheel did not reach dropdown');
            assert(cancelled.trusted === nativePaginationWheel && cancelled.prevented === true && cancelled.deltaY > 0,
                'Host cancellation was not observed: ' + JSON.stringify(cancelled));
            assert(await execute('return window.__wheelPages.length') === 1,
                'Cancelled wheel requested another page');
        }
        await paginationWheel(500);
        if (!nativePaginationWheel && count === 7) {
            // The controlled WheelEvent does not perform native default scrolling.
            await execute("const list = document.querySelector('.mention-dropdown.active'); list.scrollTop = list.scrollHeight;");
        }
        const loaded = await waitFor(() => execute(`
            const list = document.querySelector('.mention-dropdown.active');
            if (!list) return null;
            return { pages: window.__wheelPages.slice(), last: window.__wheelEvents.at(-1),
                names: [...list.querySelectorAll('.mention-item[data-index] .mention-name')].map(e => e.textContent),
                top: list.scrollTop };
        `), value => value?.names.at(-1) === 'Wheel result', 'Wheel continuation did not load');
        assert(loaded.pages.length === 2 && loaded.pages[1] === '/next' &&
            loaded.last.trusted === nativePaginationWheel && loaded.last.prevented === false && loaded.last.deltaY > 0,
            'Wheel continuation duplicated or consumed the wheel: ' + JSON.stringify(loaded));
        if (count === 7) assert(loaded.top > 0, 'Overflowing list was not scrolled');
        else {
            if (count) await sendKeys('\uE015'); // ArrowDown to the appended result
            await sendKeys('\uE007'); // Enter
            const mentions = await execute('return window.__instance.getMentions()');
            assert(mentions.length === 1 && mentions[0].name === 'Wheel result',
                'Wheel continuation did not support ordinary keyboard commit');
        }
    }
    console.log(`PASS: ${nativePaginationWheel ? 'trusted native' : 'controlled DOM'} wheel pagination (6 cases)`);

    // A renderer may cache a distinct row per item across search queries.
    // Reordering the results must also clear the old visual selection.
    for (const id of ['textarea', 'editor']) {
        await execute(`
            window.__instance.destroy();
            const host = document.getElementById(arguments[0]);
            if (host.tagName === 'TEXTAREA') host.value = '';
            else host.replaceChildren();
            host.focus();
            if (host.tagName === 'TEXTAREA') host.setSelectionRange(0, 0);
            else window.getSelection().collapse(host, 0);
            const alice = { id: 1, name: 'Alice' }, bob = { id: 2, name: 'Bob' };
            window.__cachedRows = new Map();
            window.__instance = new MentionJS(host, {
                debounceDelay: 0,
                searchFunction: async query => query ? [bob, alice] : [alice, bob],
                renderItem(data) {
                    if (!window.__cachedRows.has(data.id)) {
                        const row = document.createElement('div');
                        row.textContent = data.name;
                        row.classList.add('custom-row');
                        window.__cachedRows.set(data.id, row);
                    }
                    return window.__cachedRows.get(data.id);
                },
            });
        `, [id]);
        await sendKeys('@');
        await waitFor(
            () => execute("return document.querySelector('.mention-dropdown.active .mention-active')?.textContent"),
            (value) => value === 'Alice', 'Initial cached row was not selected'
        );
        await sendKeys('a');
        const result = await waitFor(
            () => execute(`
                const host = document.getElementById(arguments[0]);
                const rows = [...document.querySelectorAll('.mention-dropdown.active [role=option]')];
                if (rows.length !== 2 || rows[0] !== window.__cachedRows.get(2)) return null;
                return {
                    identities: rows[1] === window.__cachedRows.get(1),
                    active: rows.filter(row => row.classList.contains('mention-active')).map(row => row.textContent),
                    selected: rows.filter(row => row.getAttribute('aria-selected') === 'true').map(row => row.textContent),
                    customClass: rows.every(row => row.classList.contains('custom-row')),
                    descendant: document.getElementById(host.getAttribute('aria-activedescendant')) === rows[0],
                };
            `, [id]),
            Boolean, 'Reordered cached custom rows did not appear'
        );
        assert(result.identities && result.customClass && result.descendant &&
            result.active.join(',') === 'Bob' && result.selected.join(',') === 'Bob',
            'Cached custom row selection was inconsistent: ' + JSON.stringify(result));
        await sendKeys('\uE007'); // Enter
        const mentions = await execute('return window.__instance.getMentions()');
        assert(mentions.length === 1 && mentions[0].name === 'Bob',
            'Cached custom row did not commit its updated selection in ' + id);
    }
    console.log('PASS: cached custom rows retain identity and exactly one active selection');

    // A custom result can contain a locally indexed item (e.g. a badge).
    // Only the result root owns suggestion selection and pointer commits.
    for (const id of ['textarea', 'editor']) {
        await execute(`
            window.__instance.destroy();
            const host = document.getElementById(arguments[0]);
            if (host.tagName === 'TEXTAREA') host.value = '';
            else host.replaceChildren();
            host.focus();
            if (host.tagName === 'TEXTAREA') host.setSelectionRange(0, 0);
            else window.getSelection().collapse(host, 0);
            window.__optionPointer = { hovered: false, clicked: false, badges: [] };
            window.__instance = new MentionJS(host, {
                debounceDelay: 0,
                searchFunction: async () => [{ id: 1, name: 'Alice' }, { id: 2, name: 'Bob' }],
                renderItem(data) {
                    const row = document.createElement('div');
                    const badge = document.createElement('span');
                    badge.className = 'mention-item';
                    badge.dataset.index = '0';
                    badge.textContent = data.name;
                    badge.addEventListener('mousemove', event => { if (data.id === 2 && event.isTrusted) window.__optionPointer.hovered = true; });
                    badge.addEventListener('click', event => { if (data.id === 2 && event.isTrusted) window.__optionPointer.clicked = true; });
                    window.__optionPointer.badges.push(badge);
                    row.append(badge);
                    return row;
                },
            });
        `, [id]);
        await sendKeys('@');
        const point = await waitFor(() => execute(`
            const list = document.querySelector('.mention-dropdown.active');
            const badge = window.__optionPointer.badges[1];
            if (!list || !badge || getComputedStyle(list).opacity !== '1') return null;
            const r = badge.getBoundingClientRect();
            const point = { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
            return document.elementFromPoint(point.x, point.y) === badge ? point : null;
        `), Boolean, 'Custom Bob badge did not become a pointer target');
        await request(base + '/actions', 'POST', { actions: [{ type: 'pointer', id: 'mouse',
            parameters: { pointerType: 'mouse' }, actions: [
                { type: 'pointerMove', origin: 'viewport', duration: 100, ...point },
            ] }] });
        const hovered = await execute(`
            const rows = [...document.querySelectorAll('.mention-dropdown.active > [role=option]')];
            const host = document.getElementById(arguments[0]);
            const state = window.__optionPointer;
            return {
                trusted: state.hovered,
                active: rows.filter(row => row.classList.contains('mention-active')).map(row => row.textContent),
                selected: rows.filter(row => row.getAttribute('aria-selected') === 'true').map(row => row.textContent),
                descendant: rows[1]?.id === host.getAttribute('aria-activedescendant'),
                badgesIntact: rows.length === 2 && state.badges.length === 2 && state.badges.every((badge, index) =>
                    badge.parentElement === rows[index] && badge.dataset.index === '0' &&
                    badge.className === 'mention-item' && !badge.hasAttribute('aria-selected')),
            };
        `, [id]);
        assert(hovered.trusted && hovered.descendant && hovered.badgesIntact &&
            hovered.active.join(',') === 'Bob' && hovered.selected.join(',') === 'Bob',
            'Custom badge hover selected the wrong suggestion: ' + JSON.stringify({ id, hovered }));
        await request(base + '/actions', 'POST', { actions: [{ type: 'pointer', id: 'mouse',
            parameters: { pointerType: 'mouse' }, actions: [
                { type: 'pointerDown', button: 0 }, { type: 'pointerUp', button: 0 },
            ] }] });
        const committed = await execute(`
            const host = document.getElementById(arguments[0]);
            return {
                trusted: window.__optionPointer.clicked,
                text: host.tagName === 'TEXTAREA' ? host.value : host.textContent,
                mentions: window.__instance.getMentions(),
                closed: !document.querySelector('.mention-dropdown.active'),
            };
        `, [id]);
        const expected = id === 'textarea' ? { id: 2, name: 'Bob', start: 0, end: 4 } : { id: '2', name: 'Bob' };
        assert(committed.trusted && committed.closed && committed.text.replace(/\u00A0/g, ' ') === '@Bob ' &&
            isDeepStrictEqual(committed.mentions, [expected]),
            'Custom badge click committed the wrong suggestion: ' + JSON.stringify({ id, committed }));
        await execute('delete window.__optionPointer;');
    }
    console.log('PASS: trusted pointer selects the owning custom result (2 cases)');

    // A replacement query must reveal its newly selected first option.
    // The browser may also emit a scroll event when a shorter result set
    // clamps the previous scroll offset; only deliberate pagination is valid.
    for (const id of ['textarea', 'editor']) for (const mode of ['default-long', 'cached-long', 'short']) {
        await execute(`
            window.__instance.destroy();
            const host = document.getElementById(arguments[0]);
            const mode = arguments[1];
            if (host.tagName === 'TEXTAREA') host.value = '';
            else host.replaceChildren();
            host.focus();
            if (host.tagName === 'TEXTAREA') host.setSelectionRange(0, 0);
            else window.getSelection().collapse(host, 0);
            const state = window.__queryScroll = { calls: [], rows: new Map(), resolveRetired: null };
            window.__instance = new MentionJS(host, {
                debounceDelay: 0,
                async searchFunction(query, next) {
                    state.calls.push([query, next]);
                    if (next) return { items: [{ id: 90, name: 'Later' }], nextPageUrl: null };
                    if (query === 'a') return new Promise(resolve => { state.resolveRetired = resolve; });
                    const count = query === 'ab' && mode === 'short' ? 1 : 20;
                    return { items: Array.from({ length: count }, (_, id) => ({ id, name: query + ' Name ' + id })),
                        nextPageUrl: query === 'ab' && mode === 'short' ? '/more' : null };
                },
                renderItem: mode === 'cached-long' ? (item => {
                    let row = state.rows.get(item.id);
                    if (!row) {
                        row = document.createElement('div');
                        row.style.height = '40px';
                        state.rows.set(item.id, row);
                    }
                    row.textContent = item.name;
                    return row;
                }) : null,
            });
        `, [id, mode]);
        await sendKeys('@');
        await waitFor(() => execute(`
            const list = document.querySelector('.mention-dropdown.active');
            return list?.querySelectorAll('[data-index]').length === 20 && getComputedStyle(list).opacity === '1' &&
                list.scrollHeight - list.clientHeight > 500;
        `), Boolean, 'Scroll-query initial long list missing');
        await paginationWheel(400);
        if (!nativePaginationWheel) {
            // Firefox WebDriver lacks wheel action; controlled wheel and
            // actual native scroll are already qualified above.
            await execute("document.querySelector('.mention-dropdown.active').scrollTop = 400;");
        }
        await waitFor(() => execute("return document.querySelector('.mention-dropdown.active').scrollTop"),
            top => top > 100, 'Old result list did not actually scroll');
        const hostScroll = await execute('return [scrollX, scrollY];');
        await sendKeys('a');
        await waitFor(() => execute('return typeof window.__queryScroll.resolveRetired'), value => value === 'function',
            'Pending retired query did not start');
        await sendKeys('b');
        const current = await waitFor(() => execute(`
            const host = document.getElementById(arguments[0]);
            const list = document.querySelector('.mention-dropdown.active');
            const row = list?.querySelector('[data-index="0"]');
            if (!row?.textContent.includes('ab Name 0') || getComputedStyle(list).opacity !== '1') return null;
            const r = row.getBoundingClientRect(), l = list.getBoundingClientRect();
            return { top: list.scrollTop, visible: r.top >= l.top && r.bottom <= l.bottom,
                selected: row.getAttribute('aria-selected') === 'true',
                descendant: host.getAttribute('aria-activedescendant') === row.id,
                focus: document.activeElement === host, hostScroll: [scrollX, scrollY] };
        `, [id]), Boolean, 'Fresh query results did not render');
        assert(current.top === 0 && current.visible && current.selected && current.descendant &&
            current.focus && isDeepStrictEqual(current.hostScroll, hostScroll),
            'Fresh query did not reveal its first selection: ' + JSON.stringify({ id, mode, current }));
        await execute("window.__queryScroll.resolveRetired([{ id: 99, name: 'Retired' }]);");
        // Wait for pending scroll events and retired search microtasks to
        // settle through two visible animation frames, not a fixed delay.
        await request(base + '/execute/async', 'POST', {
            script: 'const done = arguments[arguments.length - 1]; requestAnimationFrame(() => requestAnimationFrame(() => done(true)));',
            args: [],
        });
        const after = await execute(`
            const list = document.querySelector('.mention-dropdown.active');
            return { calls: window.__queryScroll.calls, top: list.scrollTop, text: list.textContent };
        `);
        assert(isDeepStrictEqual(after.calls, [['', null], ['a', null], ['ab', null]]) &&
            after.top === 0 && !after.text.includes('Retired'),
            'Retired query or scroll clamp requested another page: ' + JSON.stringify({ id, mode, after }));
        if (mode === 'short') {
            await paginationWheel(400);
            await waitFor(() => execute(`return document.querySelector('.mention-dropdown.active [data-index="1"]')?.textContent`),
                value => value?.includes('Later'), 'Explicit short-page wheel continuation did not render');
            await sendKeys('\uE015'); // ArrowDown
        }
        await sendKeys('\uE007'); // Enter: commit the actually visible option.
        const mentions = await execute('return window.__instance.getMentions()');
        assert(mentions.length === 1 && mentions[0].name === (mode === 'short' ? 'Later' : 'ab Name 0'),
            'Fresh query committed the wrong option: ' + JSON.stringify({ id, mode, mentions }));
    }
    console.log('PASS: new query resets scroll, ignores retired results and preserves deliberate pagination (6 cases)');

    // 3. Escape must cancel a pending search before its response arrives.
    await execute(`
        window.__instance.destroy();
        const editor = document.getElementById('editor');
        editor.innerHTML = '';
        editor.focus();
        const range = document.createRange();
        range.selectNodeContents(editor);
        range.collapse(false);
        const selection = window.getSelection();
        selection.removeAllRanges();
        selection.addRange(range);
        window.__pendingResolve = null;
        window.__instance = new MentionJS(editor, {
            searchFunction: () => new Promise((resolve) => {
                window.__pendingResolve = resolve;
            }),
        });
    `);
    await sendKeys('@');

    await waitFor(
        () => execute('return typeof window.__pendingResolve'),
        (value) => value === 'function',
        'Pending contenteditable search was not started'
    );

    await sendKeys('\uE00C'); // Escape
    await execute(`
        window.__pendingResolve([{ id: 3, name: 'Carol' }]);
    `);
    await sleep(100);

    const pendingEscape = await execute(`
        const editor = document.getElementById('editor');
        return {
            text: editor.textContent,
            mention: !!editor.querySelector('span.mention'),
            dropdown: !!document.querySelector('.mention-dropdown'),
        };
    `);
    assert(pendingEscape.text === '@', 'Escape changed pending trigger text');
    assert(!pendingEscape.mention, 'Escape left a pending mention token');
    assert(!pendingEscape.dropdown, 'Late pending response reopened dropdown after Escape');

    // 4. Native Backspace must remove a trigger-only token completely.
    await execute(`
        window.__instance.destroy();
        const editor = document.getElementById('editor');
        editor.innerHTML = '';
        editor.focus();
        const range = document.createRange();
        range.selectNodeContents(editor);
        range.collapse(false);
        const selection = window.getSelection();
        selection.removeAllRanges();
        selection.addRange(range);
        window.__instance = new MentionJS(editor, {
            searchFunction: async () => [],
        });
    `);
    await sendKeys('@');
    await waitFor(
        () => execute("return !!document.querySelector('#editor span.mention')"),
        Boolean,
        'Trigger-only mention token was not created'
    );
    await sendKeys('\uE003'); // Backspace
    const backspace = await execute(`
        const editor = document.getElementById('editor');
        return {
            text: editor.textContent,
            span: !!editor.querySelector('span'),
        };
    `);
    assert(backspace.text === '' && !backspace.span,
        'Backspace did not remove trigger-only token cleanly');

    // Removing the trigger ends the old search; typing a new trigger must
    // start a clean independent search with the caret inside a new span.
    await sendKeys('@x');
    await waitFor(
        () => execute("return document.querySelector('#editor span.mention.active')?.textContent === '@x' && !!document.querySelector('.mention-dropdown.active')"),
        Boolean,
        'Search did not restart after deleting and retyping the trigger'
    );
    await sendKeys('\uE00C');
    const cancelledRestart = await execute(`
        const editor = document.getElementById('editor');
        return {
            text: editor.textContent,
            pending: !!editor.querySelector('span.mention'),
            dropdown: !!document.querySelector('.mention-dropdown'),
        };
    `);
    assert(cancelledRestart.text === '@x' &&
        !cancelledRestart.pending && !cancelledRestart.dropdown,
        'Escape after restarting a deleted trigger left broken markup');

    // 5. Native undo/redo must never leave mention metadata detached from text.
    await execute(`
        window.__instance?.destroy();
        const textarea = document.getElementById('textarea');
        textarea.value = '';
        textarea.focus();
        window.__instance = new MentionJS(textarea, {
            debounceDelay: 0,
            searchFunction: async () => [{ id: 10, name: 'Alice' }],
        });
    `);
    await sendKeys('@a');
    await waitFor(
        () => execute("return !!document.querySelector('.mention-dropdown.active')"),
        Boolean,
        'Textarea dropdown did not open before undo/redo check'
    );
    await sendKeys('\uE007');

    const assertTextareaMentionConsistency = async (label) => {
        const state = await execute(`
            const textarea = document.getElementById('textarea');
            return {
                value: textarea.value,
                mentions: window.__instance.getMentions(),
            };
        `);

        for (const mention of state.mentions) {
            assert(
                state.value.slice(mention.start, mention.end) === '@' + mention.name,
                label + ': textarea mention metadata is stale'
            );
        }
    };

    await sendKeys('\uE009z\uE000'); // Control+Z
    await sleep(100);
    await assertTextareaMentionConsistency('undo');

    await sendKeys('\uE009\uE008z\uE000'); // Control+Shift+Z
    await sleep(100);
    await assertTextareaMentionConsistency('redo');

    // A later host beforeinput listener can redirect a native deletion.
    // Equal-looking mentions must never inherit the deleted token's ID.
    // A different literal separator proves unambiguous survivors separately.
    for (const [key, inputType, capturedFirst] of [
        ['\uE017', 'deleteContentForward', true],
        ['\uE003', 'deleteContentBackward', false],
    ]) for (const redirected of [false, true]) for (const earlyRead of [false, true]) {
        for (const identical of [false, true]) {
            const start = capturedFirst ? 0 : identical ? 7 : 9;
            const target = capturedFirst ? (identical ? 7 : 9) : 0;
            await execute(`
                const [start, target, redirected, earlyRead, identical] = arguments;
                window.__instance?.destroy();
                const host = document.createElement('textarea');
                document.body.append(host);
                host.focus();
                const events = [], inspected = [];
                host.addEventListener('input', event => {
                    events.push({ event:'input', type:event.inputType, trusted:event.isTrusted,
                        start:host.selectionStart, end:host.selectionEnd, value:host.value });
                    if (earlyRead) inspected.push(window.__instance.getMentions());
                }, {once:true});
                window.__instance = new MentionJS(host);
                window.__instance.push({id:'first',name:'Alice'});
                if (!identical) {
                    host.value += '| ';
                    host.setSelectionRange(host.value.length, host.value.length);
                }
                window.__instance.push({id:'second',name:identical?'Alice':'Carol'});
                host.setSelectionRange(start, start + 7);
                host.addEventListener('beforeinput', event => {
                    events.push({ event:'beforeinput',type:event.inputType,trusted:event.isTrusted,
                        start:host.selectionStart,end:host.selectionEnd });
                    if (redirected) {
                        host.setSelectionRange(target, target + 7);
                        events.push({event:'redirect',start:host.selectionStart,end:host.selectionEnd});
                    }
                }, {once:true});
                window.__textareaRedirectFixture = {host,events,inspected};
            `, [start, target, redirected, earlyRead, identical]);
            await sendKeys(key);
            const state = await execute(`
                const {host,events,inspected} = window.__textareaRedirectFixture;
                const result = {value:host.value,mentions:window.__instance.getMentions(),events,inspected};
                window.__instance.destroy();
                host.remove();
                delete window.__textareaRedirectFixture;
                return result;
            `);
            const before = state.events[0], after = state.events.at(-1);
            const label = JSON.stringify({inputType, redirected, earlyRead, identical, state});
            assert(before.event === 'beforeinput' && before.trusted && before.type === inputType &&
                before.start === start && before.end === start + 7 &&
                after.event === 'input' && after.trusted && after.type === inputType && after.start === after.end,
                'Unexpected native textarea deletion observation: ' + label);
            if (redirected) {
                const redirect = state.events[1];
                assert(redirect.event === 'redirect' && redirect.start === target && redirect.end === target + 7 &&
                    [start, target].includes(after.start), 'Host did not redirect the selected range: ' + label);
            } else assert(after.start === start, 'Native deletion left its selected range: ' + label);

            // The input caret is not used to invent a replacement identity.
            // A conflicting range is ambiguous for equal tokens; the literal
            // separator makes the other test's surviving token unambiguous.
            const keep = after.start === 0 ? 'second' : 'first';
            const name = keep === 'second' && !identical ? 'Carol' : 'Alice';
            const survivorStart = keep === 'second' && !identical ? 2 : 0;
            const expected = identical && after.start !== start
                ? [] : [{id:keep,name,start:survivorStart,end:survivorStart + 6}];
            const expectedValue = identical ? '@Alice ' : keep === 'second' ? '| @Carol ' : '@Alice | ';
            // WebDriver can serialize object properties in a different
            // order; compare every own field and the ordered record count.
            const sameMentions = actual => Array.isArray(actual) && actual.length === expected.length &&
                actual.every((mention, index) => Object.keys(mention).length === 4 &&
                    ['id', 'name', 'start', 'end'].every(field => mention[field] === expected[index][field]));
            assert(state.value === expectedValue && sameMentions(state.mentions),
                'Native deletion misattributed a committed ID: ' + label);
            assert(!earlyRead || (state.inspected.length === 1 && sameMentions(state.inspected[0])),
                'Early host read exposed an incorrect ID: ' + label);
        }
    }
    console.log('PASS: trusted textarea redirected deletion identity (16 cases, including early reads)');


    await execute(`
        window.__instance.destroy();
        const editor = document.getElementById('editor');
        editor.innerHTML = '';
        editor.focus();
        const range = document.createRange();
        range.selectNodeContents(editor);
        range.collapse(false);
        const selection = window.getSelection();
        selection.removeAllRanges();
        selection.addRange(range);
        window.__instance = new MentionJS(editor, {
            debounceDelay: 0,
            searchFunction: async () => [{ id: 11, name: 'Bob' }],
        });
    `);
    await sendKeys('@b');
    await waitFor(
        () => execute("return !!document.querySelector('.mention-dropdown.active')"),
        Boolean,
        'Contenteditable dropdown did not open before undo/redo check'
    );
    await sendKeys('\uE007');

    const assertEditableMentionConsistency = async (label) => {
        const state = await execute(`
            const editor = document.getElementById('editor');
            return Array.from(
                editor.querySelectorAll('span[data-mention-id][data-mention-name]')
            ).map((span) => ({
                text: span.textContent,
                name: span.dataset.mentionName,
                active: span.classList.contains('active'),
            }));
        `);

        for (const mention of state) {
            assert(
                mention.text === '@' + mention.name && !mention.active,
                label + ': contenteditable mention metadata is stale'
            );
        }
    };

    await sendKeys('\uE009z\uE000'); // Control+Z
    await sleep(100);
    await assertEditableMentionConsistency('undo');

    await sendKeys('\uE009\uE008z\uE000'); // Control+Shift+Z
    await sleep(100);
    await assertEditableMentionConsistency('redo');

    // 6. A caret inside a token must replace its entire suffix, while
    // preserving the comma that follows the name.
    await execute(`
        window.__instance.destroy();
        window.__queries = [];
        const textarea = document.getElementById('textarea');
        textarea.value = '@alice, world';
        textarea.focus();
        textarea.setSelectionRange(3, 3);
        window.__instance = new MentionJS(textarea, {
            debounceDelay: 0,
            searchFunction: async (query) => {
                window.__queries.push(query);
                return [{ id: 22, name: 'Bob' }];
            },
        });
        textarea.dispatchEvent(new Event('input', { bubbles: true }));
    `);
    await waitFor(
        () => execute(`
            return {
                query: window.__queries.at(-1),
                dropdown: !!document.querySelector('.mention-dropdown.active'),
            };
        `),
        (value) => value.dropdown && value.query === 'al',
        'Mid-token query failed in the native browser'
    );
    await sendKeys('\uE007');
    const middleCommit = await execute(`
        const textarea = document.getElementById('textarea');
        return {
            value: textarea.value,
            caret: textarea.selectionStart,
            mentions: window.__instance.getMentions(),
        };
    `);
    assert(middleCommit.value === '@Bob, world',
        'A mid-token commit lost punctuation or kept the old token suffix');
    assert(middleCommit.caret === 4, 'Caret after a mid-token mention is wrong');
    assert(middleCommit.mentions.length === 1 &&
        middleCommit.mentions[0].id === 22,
        'Mid-token commit did not retain the selected identity');

    // 7. External .value changes without input must invalidate stale
    // autocomplete results before a keyboard commit.
    await execute(`
        const textarea = document.getElementById('textarea');
        textarea.value = '@';
        textarea.setSelectionRange(1, 1);
        textarea.dispatchEvent(new Event('input', { bubbles: true }));
    `);
    await waitFor(
        () => execute("return !!document.querySelector('.mention-dropdown.active')"),
        Boolean,
        'Dropdown did not open before stale-input regression'
    );
    await execute(`
        const textarea = document.getElementById('textarea');
        textarea.value = 'plain text';
        textarea.setSelectionRange(10, 10);
    `);
    await sendKeys('\uE007');
    const staleCommit = await execute(`
        const textarea = document.getElementById('textarea');
        return {
            value: textarea.value,
            mentions: window.__instance.getMentions(),
            dropdown: !!document.querySelector('.mention-dropdown'),
        };
    `);
    // If selectionchange closes the dropdown before Enter, a textarea may
    // accept Enter as an ordinary newline. What must never happen is
    // committing the stale mention or reopening its suggestion list.
    assert(/^plain text(?:\r?\n)?$/u.test(staleCommit.value) &&
        staleCommit.mentions.length === 0 && !staleCommit.dropdown,
        'Stale result after silent host edit: ' + JSON.stringify(staleCommit));

    // 8. Real browser selection must survive cancellation of an active
    // contenteditable mention, including backwards anchor/focus direction.
    await execute(`
        window.__instance.destroy();
        const editor = document.getElementById('editor');
        editor.innerHTML = '';
        editor.focus();
        const range = document.createRange();
        range.selectNodeContents(editor);
        range.collapse(false);
        const selection = window.getSelection();
        selection.removeAllRanges();
        selection.addRange(range);
        window.__instance = new MentionJS(editor, {
            debounceDelay: 0,
            searchFunction: async () => [],
        });
    `);
    await sendKeys('@al');
    await waitFor(
        () => execute(`
            const span = document.querySelector('#editor span.mention.active');
            return !!span && span.textContent === '@al' &&
                !!document.querySelector('.mention-dropdown.active');
        `),
        Boolean,
        'Active rich-text mention did not initialize for selection test'
    );
    const backwardSelection = await execute(`
        const editor = document.getElementById('editor');
        const span = editor.querySelector('span.mention.active');
        const tail = document.createTextNode(' tail');
        editor.appendChild(tail);
        const selection = window.getSelection();
        selection.setBaseAndExtent(tail, 3, span.firstChild, 1);
        document.dispatchEvent(new Event('selectionchange'));
        return {
            hasSpan: !!editor.querySelector('span.mention'),
            text: editor.textContent,
            selected: selection.toString(),
            anchorIsTail: selection.anchorNode === tail,
            anchorOffset: selection.anchorOffset,
            focusIsText: selection.focusNode === editor.firstChild,
            focusOffset: selection.focusOffset,
        };
    `);
    assert(!backwardSelection.hasSpan &&
        backwardSelection.text === '@al tail' &&
        backwardSelection.selected === 'al ta' &&
        backwardSelection.anchorIsTail &&
        backwardSelection.anchorOffset === 3 &&
        backwardSelection.focusIsText &&
        backwardSelection.focusOffset === 1,
        'Backward selection was not preserved after cancelling a mention: ' +
        JSON.stringify(backwardSelection));


    // 9. Exercise the interactive demo, not just the isolated library fixture.
    const siteUrl = pathToFileURL(resolve(process.cwd(), 'index.html')).href;
    await request(base + '/url', 'POST', { url: siteUrl });
    await waitFor(
        () => execute("return document.documentElement.dataset.demoReady === 'true' && typeof window.MentionJS === 'function';"),
        Boolean, 'Interactive demo did not initialize'
    );
    const readyDemo = await execute(
        "return { title: document.title, editor: !!document.getElementById('editor'), textarea: !!document.getElementById('textarea'), previews: document.querySelectorAll('.mention-preview').length };"
    );
    assert(readyDemo.title.includes('MentionJS') &&
        readyDemo.editor && readyDemo.textarea && readyDemo.previews === 2,
        'Demo is missing an interactive editor or metadata preview');

    await execute("document.getElementById('textarea').focus();");
    await sendKeys('@');
    await waitFor(
        () => execute("return document.querySelectorAll('.mention-dropdown.active .mention-item[data-index]').length;"),
        (value) => value === 5, 'Demo did not show the first result page'
    );
    await execute(
        "const list = document.querySelector('.mention-dropdown'); list.scrollTop = list.scrollHeight; list.dispatchEvent(new Event('scroll'));"
    );
    await waitFor(
        () => execute("return document.querySelectorAll('.mention-dropdown.active .mention-item[data-index]').length;"),
        (value) => value === 10, 'Demo did not load the second result page'
    );

    await sendKeys('\uE007');
    const demoCommit = await execute(
        "return { value: document.getElementById('textarea').value, mentions: JSON.parse(document.getElementById('mentions-textarea').textContent), feedback: document.getElementById('status-textarea').textContent };"
    );
    assert(demoCommit.value.startsWith('@Anna Ivanova') &&
        demoCommit.mentions.length === 1 && demoCommit.mentions[0].id === 1 &&
        demoCommit.feedback.includes('Selected'),
        'Demo did not show committed textarea mention metadata');

    const demoApi = await execute(
        "pushMention('textarea'); const pushed = JSON.parse(document.getElementById('mentions-textarea').textContent); " +
        "clearField('textarea'); const cleared = JSON.parse(document.getElementById('mentions-textarea').textContent); " +
        "pushMention('editor'); const editorPushed = JSON.parse(document.getElementById('mentions-editor').textContent); " +
        "clearField('editor'); const editorCleared = JSON.parse(document.getElementById('mentions-editor').textContent); " +
        "return { pushed: pushed.length, cleared: cleared.length, editorPushed, editorCleared: editorCleared.length, textarea: document.getElementById('textarea').value, editorText: document.getElementById('editor').textContent };"
    );
    assert(demoApi.pushed === 2 && demoApi.cleared === 0 &&
        demoApi.editorPushed.length === 1 && demoApi.editorPushed[0].id === '7' &&
        demoApi.editorCleared === 0 && demoApi.textarea === '' && demoApi.editorText === '',
        'Demo public API controls did not keep metadata in sync');


    // 10. Long native contenteditable typing must not silently unwrap the active
    // mention before the user chooses a suggestion, even with no match.
    await request(base + '/url', 'POST', { url: fixtureUrl });
    await execute(`
        const editor = document.getElementById('editor');
        editor.innerHTML = '';
        editor.focus();
        const range = document.createRange();
        range.selectNodeContents(editor);
        range.collapse(true);
        const selection = window.getSelection();
        selection.removeAllRanges();
        selection.addRange(range);
        window.__typingTrace = [];
        const snapshot = (type, event) => {
            const span = editor.querySelector('span.mention');
            const sel = window.getSelection();
            window.__typingTrace.push({
                type,
                inputType: event?.inputType || null,
                data: event?.data || null,
                text: editor.textContent,
                span: span?.textContent || null,
                active: !!span?.classList.contains('active'),
                node: sel.anchorNode?.nodeName || null,
                parent: sel.anchorNode?.parentElement?.tagName || null,
                offset: sel.anchorOffset,
            });
        };
        editor.addEventListener('beforeinput', (event) => snapshot('beforeinput', event), true);
        editor.addEventListener('input', (event) => snapshot('input', event));
        document.addEventListener('selectionchange', () => snapshot('selectionchange'));
        window.__instance = new MentionJS(editor, {
            debounceDelay: 30,
            // Unconfigured contenteditable must keep v1 multi-word search.
            searchFunction: async (query) => {
                await new Promise(resolve => setTimeout(resolve, 85));
                return query.toLowerCase().startsWith('anna')
                    ? [{ id: 100, name: 'Anna Ivanova' }]
                    : [];
            },
        });
    `);
    await sendKeys('@Anna Ivanod');
    await sleep(450);
    const typingState = await execute(`
        const editor = document.getElementById('editor');
        return {
            text: editor.textContent,
            span: editor.querySelector('span.mention')?.outerHTML || null,
            active: !!editor.querySelector('span.mention.active'),
            expanded: editor.getAttribute('aria-expanded'),
            dropdown: !!document.querySelector('.mention-dropdown.active'),
            trace: window.__typingTrace.slice(-35),
        };
    `);
    assert(typingState.text === '@Anna Ivanod' &&
        typingState.active && typingState.dropdown,
        'Long native contenteditable query lost its active token: ' +
        JSON.stringify(typingState));

    // Editing a committed mention must retain the editable token while
    // the trigger still exists, without silently converting it to plain text.
    await execute(`
        window.__instance.destroy();
        const editor = document.getElementById('editor');
        editor.innerHTML = '';
        editor.focus();
        const range = document.createRange();
        range.selectNodeContents(editor);
        range.collapse(true);
        const selection = window.getSelection();
        selection.removeAllRanges();
        selection.addRange(range);
        window.__instance = new MentionJS(editor, {
            debounceDelay: 0,
            allowSpacesInQuery: true,
            searchFunction: async () => [{ id: 1, name: 'Anna Ivanova' }],
        });
    `);
    await sendKeys('@a');
    await waitFor(
        () => execute("return !!document.querySelector('.mention-dropdown.active')"),
        Boolean, 'No suggestions before edit-committed case'
    );
    await sendKeys('\uE007');
    await execute(`
        const span = document.querySelector('#editor span[data-mention-id]');
        const range = document.createRange();
        range.setStart(span.firstChild, span.textContent.length - 1);
        range.collapse(true);
        const sel = window.getSelection();
        sel.removeAllRanges();
        sel.addRange(range);
        document.getElementById('editor').focus();
    `);
    await sendKeys('\uE003');
    await sleep(120);
    const reedit = await execute(`
        const el = document.getElementById('editor');
        const span = el.querySelector('span.mention');
        return {
            text: el.textContent,
            active: !!span?.classList.contains('active'),
            span: span?.outerHTML || null,
            dropdown: !!document.querySelector('.mention-dropdown.active'),
            mentions: window.__instance.getMentions(),
        };
    `);
    assert(reedit.active && reedit.dropdown &&
        reedit.mentions.length === 0,
        'Editing a committed mention did not retain an active span: ' + JSON.stringify(reedit));


    // 10b. After editing a committed mention with Backspace, subsequent
    // native typing must keep the same active span and resume suggestions.
    await sendKeys('xy');
    await waitFor(
        () => execute("return !!document.querySelector('#editor span.mention.active') && !!document.querySelector('.mention-dropdown.active')"),
        Boolean,
        'Typing after deleting inside a mention dropped the editable span'
    );
    const afterReeditTyping = await execute(`
        const editor = document.getElementById('editor');
        const active = editor.querySelector('span.mention.active');
        const selection = window.getSelection();
        return {
            html: editor.innerHTML,
            text: editor.textContent,
            token: active?.textContent ?? null,
            committed: window.__instance.getMentions(),
            focused: document.activeElement?.id ?? null,
            caretParent: selection.anchorNode?.parentElement?.tagName ?? null,
            caretOffset: selection.anchorOffset,
            trace: window.__typingTrace.slice(-28),
        };
    `);
    assert(afterReeditTyping.token.includes('xy') &&
        afterReeditTyping.committed.length === 0 &&
        afterReeditTyping.focused === 'editor' &&
        afterReeditTyping.caretParent === 'SPAN',
        'Native typing after Backspace broke rich-text mention: ' +
        JSON.stringify(afterReeditTyping));
    await sendKeys('\uE007');
    const recommitted = await execute(`
        return {
            mentions: window.__instance.getMentions(),
            span: document.querySelector('#editor span[data-mention-id]')?.outerHTML ?? null,
        };
    `);
    assert(recommitted.mentions.length === 1 &&
        recommitted.mentions[0].id === '1',
        'Edited mention could not be selected a second time: ' +
        JSON.stringify(recommitted));


    // 10c. Verify boundary editing in the native browser. These are important
    // because a DOM text-node caret may be retargeted to the host after edit.
    for (const scenario of [
        { name: 'Backspace at the end of a committed mention', offset: 'end', key: '\uE003', insert: 'Z' },
        { name: 'Delete in the middle of a committed mention', offset: 'middle', key: '\uE017', insert: 'Q' },
    ]) {
        await execute(`
            window.__instance.destroy();
            const editor = document.getElementById('editor');
            editor.innerHTML = '';
            editor.focus();
            const sel = window.getSelection();
            const range = document.createRange();
            range.selectNodeContents(editor);
            range.collapse(true);
            sel.removeAllRanges();
            sel.addRange(range);
            window.__instance = new MentionJS(editor, {
                debounceDelay: 0,
                allowSpacesInQuery: true,
                searchFunction: async () => [{ id: 1, name: 'Anna Ivanova' }],
            });
        `);
        await sendKeys('@a');
        await waitFor(
            () => execute("return !!document.querySelector('.mention-dropdown.active')"),
            Boolean, 'No dropdown before ' + scenario.name
        );
        await sendKeys('\uE007');
        await execute(`
            const editor = document.getElementById('editor');
            const span = editor.querySelector('span[data-mention-id]');
            const range = document.createRange();
            const offset = arguments[0] === 'end'
                ? span.firstChild.textContent.length
                : Math.floor(span.firstChild.textContent.length / 2);
            range.setStart(span.firstChild, offset);
            range.collapse(true);
            const sel = window.getSelection();
            sel.removeAllRanges();
            sel.addRange(range);
            editor.focus();
        `, [scenario.offset]);
        await sendKeys(scenario.key);
        await waitFor(
            () => execute("return !!document.querySelector('#editor span.mention.active')"),
            Boolean, scenario.name + ' did not activate mention edit'
        );
        await sendKeys(scenario.insert);
        const result = await waitFor(
            () => execute(`
                const editor = document.getElementById('editor');
                const span = editor.querySelector('span.mention.active');
                const sel = window.getSelection();
                return {
                    text: editor.textContent,
                    active: !!span,
                    span: span?.textContent ?? null,
                    dropdown: !!document.querySelector('.mention-dropdown.active'),
                    committed: window.__instance.getMentions(),
                    focused: document.activeElement?.id,
                    caretNode: sel.anchorNode?.nodeName,
                    caretParent: sel.anchorNode?.parentElement?.tagName,
                    html: editor.innerHTML,
                    trace: window.__typingTrace.slice(-14),
                };
            `),
            (v) => v.active && v.dropdown && v.span.includes(scenario.insert),
            scenario.name + ' caused mention to unwrap after typing'
        );
        assert(result.committed.length === 0,
            scenario.name + ' kept invalid committed ID');
    }

    // 10d. Delete characters in an uncommitted token, then keep typing.
    await execute(`
        window.__instance.destroy();
        const editor = document.getElementById('editor');
        editor.innerHTML = '';
        editor.focus();
        const sel = window.getSelection(), range = document.createRange();
        range.selectNodeContents(editor);
        range.collapse(true);
        sel.removeAllRanges();
        sel.addRange(range);
        window.__instance = new MentionJS(editor, {
            debounceDelay: 0,
            allowSpacesInQuery: true,
            searchFunction: async () => [{ id: 1, name: 'Anna Ivanova' }],
        });
    `);
    await sendKeys('@abc');
    await sendKeys('\uE003\uE003');
    await sendKeys('x');
    const continuing = await waitFor(
        () => execute(`
            const editor = document.getElementById('editor');
            return {
                text: editor.textContent,
                span: editor.querySelector('span.mention.active')?.textContent ?? null,
                dropdown: !!document.querySelector('.mention-dropdown.active'),
            };
        `),
        (v) => v.span === '@ax' && v.dropdown,
        'Continuing to type after deleting uncommitted mention characters failed'
    );


    // 10e. Deleting from the default post-commit caret should not cause
    // subsequent typing to discard the existing mention span.
    for (const backspaceCount of [1, 2]) {
        await execute(`
            window.__instance.destroy();
            const editor = document.getElementById('editor');
            editor.innerHTML = '';
            editor.focus();
            const range = document.createRange();
            range.selectNodeContents(editor);
            range.collapse(true);
            const sel = window.getSelection();
            sel.removeAllRanges();
            sel.addRange(range);
            window.__instance = new MentionJS(editor, {
                debounceDelay: 0,
                allowSpacesInQuery: true,
                searchFunction: async () => [{ id: 1, name: 'Anna Ivanova' }],
            });
        `);
        await sendKeys('@a');
        await waitFor(
            () => execute("return !!document.querySelector('.mention-dropdown.active')"),
            Boolean, 'Could not select mention for trailing-caret Backspace test'
        );
        await sendKeys('\uE007');
        await sendKeys('\uE003'.repeat(backspaceCount));
        await sendKeys('X');
        const state = await execute(`
            const editor = document.getElementById('editor');
            const sel = window.getSelection();
            const span = editor.querySelector('span.mention');
            return {
                text: editor.textContent,
                html: editor.innerHTML,
                span: span?.outerHTML ?? null,
                committed: window.__instance.getMentions(),
                caretNode: sel.anchorNode?.nodeName,
                caretParent: sel.anchorNode?.parentElement?.tagName,
                caretOffset: sel.anchorOffset,
                focused: document.activeElement?.id,
                trace: window.__typingTrace.slice(-20),
            };
        `);
        assert(state.text.includes('X') && state.span && state.focused === 'editor',
            backspaceCount + ' Backspace key(s) after commit dropped the span: ' +
            JSON.stringify(state));
    }

    // 11. The published demo opts in to multi-word queries in both editors.
    await request(base + '/url', 'POST', { url: siteUrl });
    await waitFor(
        () => execute("return document.documentElement.dataset.demoReady === 'true'"),
        Boolean, 'Demo not ready for full-name queries'
    );
    await execute("document.getElementById('editor').focus();");
    await sendKeys('@Anna Iv');
    await waitFor(
        () => execute("return !!document.querySelector('#editor span.mention.active') && !!document.querySelector('.mention-dropdown.active')"),
        Boolean, 'Demo rich-text full-name search stopped at a space'
    );
    const editorMultiwordQuery = await execute(`
        return {
            token: document.querySelector('#editor span.mention.active')?.textContent,
            feedback: document.querySelector('#search-editor')?.textContent,
        };
    `);
    assert(editorMultiwordQuery.token.replace(/\u00A0/g, ' ') === '@Anna Iv' &&
        editorMultiwordQuery.feedback.includes('1 result'),
        'Demo rich-text search failed after whitespace: ' + JSON.stringify(editorMultiwordQuery));

    await execute("document.getElementById('textarea').focus();");
    await sendKeys('@Anna Iv');
    await waitFor(
        () => execute(`return {
            value: document.getElementById('textarea').value,
            focused: document.activeElement?.id,
            dropdown: !!document.querySelector('.mention-dropdown.active'),
            controls: document.getElementById('textarea').getAttribute('aria-controls'),
            searchStatus: document.getElementById('search-textarea').textContent,
            selection: [document.getElementById('textarea').selectionStart, document.getElementById('textarea').selectionEnd],
        };`),
        (state) => state.dropdown && state.value === '@Anna Iv',
        'Demo textarea full-name search stopped at a space'
    );
    await sendKeys('\uE007');
    const textareaMultiwordCommit = await execute(`
        return {
            mentions: JSON.parse(document.getElementById('mentions-textarea').textContent),
            value: document.getElementById('textarea').value,
        };
    `);
    assert(textareaMultiwordCommit.mentions.length === 1 &&
        textareaMultiwordCommit.mentions[0].name === 'Anna Ivanova' &&
        textareaMultiwordCommit.value.startsWith('@Anna Ivanova'),
        'Demo did not commit the selected full-name result: ' + JSON.stringify(textareaMultiwordCommit));


    // Editing the selected token revokes its previous identity, so the demo
    // should not continue to display an outdated "Selected ..." message.
    await execute(`
        const textarea = document.getElementById('textarea');
        textarea.focus();
        textarea.setSelectionRange(3, 3);
    `);
    await sendKeys('X');
    const invalidated = await waitFor(
        () => execute(`
            return {
                mentions: JSON.parse(document.getElementById('mentions-textarea').textContent),
                status: document.getElementById('status-textarea').textContent,
                value: document.getElementById('textarea').value,
            };
        `),
        (state) => state.mentions.length === 0 && state.status === '' &&
            state.value.includes('@AnXna'),
        'Demo did not clear stale selection feedback after editing a committed ID'
    );


    // Native cursor-before-trigger identity regression: typing a space and
    // then another character must not silently decommit a saved mention.
    await request(base + '/url', 'POST', { url: fixtureUrl });
    const beforeTriggerCases = [];
    for (const caretKind of ['text-start', 'span-start', 'editor-before']) {
        await execute(`
            const editor = document.getElementById('editor');
            window.__instance?.destroy();
            editor.innerHTML = '';
            editor.focus();
            const caret = document.createRange();
            caret.selectNodeContents(editor);
            caret.collapse(true);
            const selection = window.getSelection();
            selection.removeAllRanges();
            selection.addRange(caret);
            window.__instance = new MentionJS(editor, {
                searchFunction: async () => [{ id: 1, name: 'Anna Ivanova' }],
            });
            window.__instance.push({ id: 1, name: 'Anna Ivanova' });
            const span = editor.querySelector('span.mention');
            const start = document.createRange();
            if (arguments[0] === 'text-start') {
                start.setStart(span.firstChild, 0);
            } else if (arguments[0] === 'span-start') {
                start.setStart(span, 0);
            } else {
                start.setStart(editor, 0);
            }
            start.collapse(true);
            selection.removeAllRanges();
            selection.addRange(start);
        `, [caretKind]);
        const initial = await execute(`
            const editor = document.getElementById('editor');
            const sel = window.getSelection();
            return {
                mentions: window.__instance.getMentions(),
                html: editor.innerHTML,
                caret: { node: sel.anchorNode?.nodeName, offset: sel.anchorOffset },
            };
        `);
        await sendKeys(' ');
        const afterSpace = await execute(`
            const editor = document.getElementById('editor');
            const sel = window.getSelection();
            return {
                mentions: window.__instance.getMentions(),
                html: editor.innerHTML,
                text: editor.textContent,
                caret: { node: sel.anchorNode?.nodeName, offset: sel.anchorOffset },
            };
        `);
        await sendKeys('x');
        const afterTyping = await execute(`
            const editor = document.getElementById('editor');
            const sel = window.getSelection();
            const span = editor.querySelector('span.mention[data-mention-id]');
            return {
                mentions: window.__instance.getMentions(),
                html: editor.innerHTML,
                text: editor.textContent,
                savedId: span?.dataset.mentionId ?? null,
                savedName: span?.dataset.mentionName ?? null,
                spanText: span?.textContent ?? null,
                caret: { node: sel.anchorNode?.nodeName, offset: sel.anchorOffset },
                focus: document.activeElement?.id,
            };
        `);
        beforeTriggerCases.push({ caretKind, initial, afterSpace, afterTyping });
    }
    assert(beforeTriggerCases.every((c) =>
        c.afterSpace.mentions.length === 1 &&
        c.afterSpace.mentions[0].id === '1'
    ), 'Inserting a space before a committed mention loses the mention: ' +
        JSON.stringify(beforeTriggerCases));
    assert(beforeTriggerCases.every((c) =>
        c.afterTyping.mentions.length === 1 &&
        c.afterTyping.mentions[0].id === '1' &&
        c.afterTyping.savedId === '1' &&
        c.afterTyping.savedName === 'Anna Ivanova' &&
        c.afterTyping.spanText === '@Anna Ivanova' &&
        /^[\s\u00A0]x@Anna Ivanova/u.test(c.afterTyping.text)
    ), 'Typing before the trigger invalidates the committed mention: ' +
        JSON.stringify(beforeTriggerCases));


    // Adjacent committed mentions, selected prefixes, and formatted paste:
    // mutating surrounding text must not invalidate unrelated IDs.
    const adjacencyCases = [];
    for (const scenario of ['between-mentions', 'replace-prefix-selection', 'external-html-insert', 'before-mention-enter']) {
        await request(base + '/url', 'POST', { url: fixtureUrl });
        const initial = await execute(`
            const editor = document.getElementById('editor');
            editor.focus();
            window.__boundaryEvents = [];
            for (const eventName of ['beforeinput', 'input', 'paste', 'compositionstart']) {
                editor.addEventListener(eventName, (event) => {
                    const selection = window.getSelection();
                    const range = selection?.rangeCount ? selection.getRangeAt(0) : null;
                    window.__boundaryEvents.push({
                        name: eventName,
                        type: event.inputType || null,
                        data: event.data || null,
                        cancelable: event.cancelable,
                        container: range?.startContainer?.nodeName ?? null,
                        offset: range?.startOffset ?? null,
                        html: editor.innerHTML,
                    });
                }, { capture: true });
            }
            window.__instance = new MentionJS(editor);
            if (arguments[0] === 'between-mentions') {
                window.__instance.push({ id: 'left', name: 'Alice' });
                window.__instance.push({ id: 'right', name: 'Bob' });
                const first = editor.querySelector('span.mention');
                const second = editor.querySelectorAll('span.mention')[1];
                const sel = window.getSelection(), range = document.createRange();
                range.setStartBefore(second);
                range.collapse(true);
                sel.removeAllRanges();
                sel.addRange(range);
            } else {
                window.__instance.push({ id: 'right', name: 'Bob' });
                const span = editor.querySelector('span.mention');
                if (arguments[0] === 'replace-prefix-selection') {
                    span.before(document.createTextNode('hello'));
                    const range = document.createRange();
                    range.setStart(span.previousSibling, 2);
                    range.setEnd(span.previousSibling, 5);
                    const sel = window.getSelection();
                    sel.removeAllRanges();
                    sel.addRange(range);
                } else {
                    const sel = window.getSelection(), range = document.createRange();
                    range.setStart(editor, 0);
                    range.collapse(true);
                    sel.removeAllRanges();
                    sel.addRange(range);
                }
            }
            return { html: editor.innerHTML, selection: window.getSelection().toString() };
        `, [scenario]);
        if (scenario === 'between-mentions') {
            await sendKeys('xy');
        } else if (scenario === 'replace-prefix-selection') {
            await sendKeys('z');
        } else if (scenario === 'before-mention-enter') {
            await sendKeys('\uE007'); // Enter at caret before mention
        } else {
            // An external editor can insert formatted content using the
            // standard Range API, then notify its host with an input event.
            // No deprecated editing command or fake "native paste" claim.
            await execute(`
                const editor = document.getElementById('editor');
                const selection = window.getSelection();
                const range = selection.getRangeAt(0).cloneRange();
                range.collapse(true);
                const em = document.createElement('em');
                em.textContent = 'hello';
                range.insertNode(em);
                range.setStartAfter(em);
                range.collapse(true);
                selection.removeAllRanges();
                selection.addRange(range);
                editor.dispatchEvent(new InputEvent('input', {
                    bubbles: true,
                    inputType: 'insertFromPaste',
                    data: 'hello',
                }));
            `);
        }
        const result = await execute(`
            const editor = document.getElementById('editor');
            const spans = [...editor.querySelectorAll('span.mention[data-mention-id]')];
            return {
                html: editor.innerHTML,
                text: editor.textContent,
                mentions: window.__instance.getMentions(),
                spans: spans.map(span => ({
                    id: span.dataset.mentionId,
                    name: span.dataset.mentionName,
                    text: span.textContent,
                })),
                selectionText: window.getSelection().toString(),
                events: window.__boundaryEvents,
            };
        `);
        adjacencyCases.push({ scenario, initial, result });
    }
    assert(adjacencyCases.every(({ scenario, skipped, result }) => {
        if (skipped) return true;
        if (scenario === 'external-html-insert') {
            return result.mentions.length === 1 &&
                result.spans.length === 1 &&
                result.spans[0].id === 'right' &&
                result.spans[0].text === '@Bob' &&
                result.html.includes('<em>hello</em>');
        }
        return result.mentions.length === (scenario === 'between-mentions' ? 2 : 1) &&
            result.spans.every(s => s.text === '@' + s.name) &&
            result.spans.length === (scenario === 'between-mentions' ? 2 : 1) &&
            result.mentions.some(s => s.id === 'right' && s.name === 'Bob') &&
            (scenario !== 'between-mentions' ||
                result.mentions.some(s => s.id === 'left' && s.name === 'Alice')) &&
            (scenario !== 'before-mention-enter' || result.html.includes('<br>'));
    }), 'Editing adjacent to saved mentions corrupted identity: ' + JSON.stringify(adjacencyCases));


    // Pending search must be canceled on caret movement even before the first
    // dropdown mounts. Input host remains focused throughout this scenario.
    await request(base + '/url', 'POST', { url: fixtureUrl });
    await execute(`
        const editor = document.getElementById('editor');
        editor.textContent = 'tail';
        editor.focus();
        const sel = window.getSelection(), range = document.createRange();
        range.setStart(editor.firstChild, 0);
        range.collapse(true);
        sel.removeAllRanges();
        sel.addRange(range);
        window.__pendingSearchResolve = null;
        window.__pendingSearchSignal = null;
        window.__instance = new MentionJS(editor, {
            provideSearchContext: true,
            searchFunction(query, page, context) {
                window.__pendingSearchSignal = context.signal;
                return new Promise(resolve => window.__pendingSearchResolve = resolve);
            },
        });
    `);
    await sendKeys('@');
    await waitFor(
        () => execute("return typeof window.__pendingSearchResolve === 'function'"),
        Boolean, 'Pending search not started before caret movement'
    );
    await execute(`
        const editor = document.getElementById('editor');
        const tail = editor.lastChild;
        const sel = window.getSelection(), range = document.createRange();
        range.setStart(tail, tail.textContent.length);
        range.collapse(true);
        sel.removeAllRanges();
        sel.addRange(range);
        document.dispatchEvent(new Event('selectionchange'));
    `);
    const abortedOnCaretMove = await execute(`
        return {
            aborted: window.__pendingSearchSignal.aborted,
            active: !!document.querySelector('#editor span.mention.active'),
            dropdown: !!document.querySelector('.mention-dropdown'),
        };
    `);
    await execute("window.__pendingSearchResolve([{ id: 55, name: 'Stale' }]);");
    await sleep(250);
    const staleCaretResults = await execute(`
        const editor = document.getElementById('editor');
        return {
            text: editor.textContent,
            active: !!editor.querySelector('span.mention.active'),
            dropdown: !!document.querySelector('.mention-dropdown'),
            focused: document.activeElement?.id,
            aborted: window.__pendingSearchSignal.aborted,
        };
    `);
    assert(abortedOnCaretMove.aborted && !staleCaretResults.active &&
        !staleCaretResults.dropdown && staleCaretResults.focused === 'editor',
        'Pending search outlived its caret: ' + JSON.stringify({
            abortedOnCaretMove, staleCaretResults,
        }));


    // A replacement query hides the old popup while its new results are
    // pending. The mere presence of that retired DOM must not consume a
    // native textarea newline, unlike a visible settled result list.
    for (const previous of [false, true]) {
        for (const [action, key] of [
            ['Enter', '\uE007'], ['Shift+Enter', '\uE008\uE007\uE000'],
            ['Tab', '\uE004'], ['Shift+Tab', '\uE008\uE004\uE000'], ['Escape', '\uE00C'],
        ]) {
            await request(base + '/url', 'POST', {url: fixtureUrl});
            await execute(`
                const previous = arguments[0];
                const host = document.getElementById('textarea');
                const before = document.createElement('button');
                before.id = 'pending-before';
                before.textContent = 'Previous';
                const after = document.createElement('button');
                after.id = 'pending-after';
                after.textContent = 'Next';
                host.before(before);
                host.after(after);
                host.value = '';
                host.focus();
                window.__pendingRequests = [];
                window.__pendingKeys = [];
                window.__pendingInputs = [];
                window.__pendingSelections = [];
                window.__instance = new MentionJS(host, {
                    debounceDelay: 0, provideSearchContext: true,
                    searchFunction(query, page, {signal}) {
                        if (previous && query === '') return Promise.resolve([{id: 1, name: 'Alice'}]);
                        return new Promise(resolve => window.__pendingRequests.push({query, signal, resolve}));
                    },
                    onMentionSelect(data) { window.__pendingSelections.push(data); },
                });
                host.addEventListener('keydown', event => {
                    if (['Enter', 'Tab', 'Escape'].includes(event.key)) {
                        window.__pendingKeys.push({key: event.key, prevented: event.defaultPrevented, trusted: event.isTrusted});
                    }
                });
                host.addEventListener('input', event => {
                    window.__pendingInputs.push({type: event.inputType, trusted: event.isTrusted});
                });
            `, [previous]);
            await sendKeys('@');
            await waitFor(
                () => execute(previous
                    ? "return !!document.querySelector('.mention-dropdown.active')"
                    : "return window.__pendingRequests.some(r => r.query === '')"),
                Boolean, 'Initial pending Enter control not ready'
            );
            await sendKeys('a');
            await waitFor(
                () => execute("return window.__pendingRequests.some(r => r.query === 'a')"),
                Boolean, 'Replacement query did not start'
            );
            const context = await execute(`
                const host = document.getElementById('textarea');
                return {
                    value: host.value, mounted: !!document.querySelector('.mention-dropdown'),
                    visible: !!document.querySelector('.mention-dropdown.active'),
                    controlled: host.hasAttribute('aria-controls'),
                };
            `);
            assert(context.value === '@a' && context.mounted === previous && !context.visible && !context.controlled,
                'Invalid pending textarea keyboard context: ' + JSON.stringify(context));
            await sendKeys(key);
            await waitFor(
                () => execute("return window.__pendingRequests.find(r => r.query === 'a').signal.aborted"),
                Boolean, 'Pending search was not cancelled by ' + action
            );
            await execute("for (const request of window.__pendingRequests) request.resolve([{id: 2, name: 'Stale'}]);");
            await sleep(100);
            const result = await execute(`
                const host = document.getElementById('textarea');
                return {
                    value: host.value, focused: document.activeElement.id,
                    keys: window.__pendingKeys, inputs: window.__pendingInputs,
                    selected: window.__pendingSelections,
                    mentions: window.__instance.getMentions(),
                    dropdown: !!document.querySelector('.mention-dropdown'),
                };
            `);
            const newline = action.endsWith('Enter');
            const focus = action === 'Tab' ? 'pending-after' : action === 'Shift+Tab' ? 'pending-before' : 'textarea';
            assert(result.value === (newline ? '@a\n' : '@a') && result.focused === focus &&
                result.keys.length === 1 && result.keys[0].trusted && result.keys[0].prevented === (action === 'Escape') &&
                (!newline || result.inputs.some(event => event.trusted && ['insertLineBreak', 'insertParagraph'].includes(event.type))) &&
                !result.selected.length && !result.mentions.length && !result.dropdown,
                'Pending textarea key did not preserve native behavior (' + previous + ', ' + action + '): ' + JSON.stringify(result));
        }
    }

    // A pending rich-text token must allow the native linebreak intent,
    // including the host's cancellation, rather than consuming Enter.
    // Compare the subsequent text with the same edit in plain native CE.
    // Firefox serializes a BR followed by block markup differently from
    // native paragraphs in innerText, even when both occupy the same lines.
    const richLineReceipt = `
        const editor = window.__pendingRich.editor;
        const origin = editor.getBoundingClientRect();
        const range = document.createRange();
        const walker = document.createTreeWalker(editor, NodeFilter.SHOW_TEXT);
        const glyphs = [];
        for (let node = walker.nextNode(); node; node = walker.nextNode()) {
            for (let i = 0; i < node.length; i++) {
                const char = node.data[i];
                if (/\\s/.test(char)) continue;
                range.setStart(node, i); range.setEnd(node, i + 1);
                const rect = range.getBoundingClientRect();
                glyphs.push({char, x: rect.x - origin.x, y: rect.y - origin.y, width: rect.width, height: rect.height});
            }
        }
        const selection = getSelection();
        const caret = selection.getRangeAt(0).getBoundingClientRect();
        return {text: editor.innerText, glyphs, lineHeight: parseFloat(getComputedStyle(editor).lineHeight),
            caret: {collapsed: selection.isCollapsed, x: caret.x - origin.x, y: caret.y - origin.y}};
    `;
    const sameTwoRenderedLines = (actual, native) => {
        const near = (a, b) => Number.isFinite(a) && Number.isFinite(b) && Math.abs(a - b) <= .125;
        const twoLineBreaks = receipt => {
            const trigger = receipt.glyphs.find(g => g.char === '@');
            const tail = receipt.glyphs.find(g => g.char === 'z');
            return trigger && tail && near(receipt.lineHeight, 24) && near(tail.y - trigger.y, 48);
        };
        return actual.text.replace(/[\r\n]/g, '') === native.text.replace(/[\r\n]/g, '') &&
            twoLineBreaks(actual) && twoLineBreaks(native) && actual.glyphs.length === native.glyphs.length &&
            actual.glyphs.every((glyph, i) => glyph.char === native.glyphs[i].char &&
                ['x', 'y', 'width', 'height'].every(key => near(glyph[key], native.glyphs[i][key]))) &&
            actual.caret.collapsed && native.caret.collapsed &&
            near(actual.caret.x, native.caret.x) && near(actual.caret.y, native.caret.y);
    };
    for (const previous of [false, true]) {
        for (const [action, key] of [['Enter', '\uE007'], ['Shift+Enter', '\uE008\uE007\uE000']]) {
            for (const mode of ['terminal', 'following', 'existing-br', 'formatted', 'formatted-terminal', 'repeat', 'cancel']) {
                const initialize = `
                    const [previous, mode, plain] = arguments;
                    const editor = document.getElementById('editor');
                    editor.style.whiteSpace = 'pre-wrap';
                    editor.style.font = '16px/24px Arial';
                    const prefix = plain ? 'prefix @a' : 'prefix ';
                    if (mode.startsWith('formatted')) editor.innerHTML = '<strong>' + prefix + '</strong>' + (mode === 'formatted' ? 'tail' : '');
                    else if (mode === 'existing-br') editor.innerHTML = prefix + '<br>tail';
                    else editor.textContent = prefix + (mode === 'following' ? 'tail' : '');
                    const node = mode.startsWith('formatted') ? editor.querySelector('strong').firstChild : editor.firstChild;
                    editor.focus();
                    const range = document.createRange();
                    range.setStart(node, prefix.length); range.collapse(true);
                    getSelection().removeAllRanges(); getSelection().addRange(range);
                    const state = window.__pendingRich = {editor, requests: [], events: [], selected: []};
                    if (mode === 'cancel') editor.addEventListener('beforeinput', event => {
                        if (['insertParagraph', 'insertLineBreak'].includes(event.inputType)) event.preventDefault();
                    });
                    if (!plain) state.instance = new MentionJS(editor, {
                        debounceDelay: 0, provideSearchContext: true,
                        searchFunction(query, page, {signal}) {
                            if (previous && query === '') return Promise.resolve([{id: 1, name: 'Alice'}]);
                            return new Promise(resolve => state.requests.push({query, signal, resolve}));
                        },
                        onMentionSelect(data) { state.selected.push(data); },
                    });
                    editor.addEventListener('keydown', event => {
                        if (event.key === 'Enter') state.events.push({kind: 'key', trusted: event.isTrusted, prevented: event.defaultPrevented});
                    });
                    for (const kind of ['beforeinput', 'input']) editor.addEventListener(kind, event => {
                        if (['insertParagraph', 'insertLineBreak'].includes(event.inputType)) {
                            state.events.push({kind, trusted: event.isTrusted, type: event.inputType});
                        }
                    });
                `;
                await request(base + '/url', 'POST', {url: fixtureUrl});
                await execute(initialize, [previous, mode, false]);
                await sendKeys('@');
                if (previous) await waitFor(() => execute("return !!document.querySelector('.mention-dropdown.active')"), Boolean, 'First rich mention did not open');
                await sendKeys('a');
                await waitFor(() => execute("return window.__pendingRich.requests.some(r => r.query === 'a' && !r.signal.aborted)"),
                    Boolean, 'Pending rich query did not start');
                const original = await execute("return window.__pendingRich.editor.innerHTML");
                await sendKeys(key);
                const result = await execute(`
                    const s = window.__pendingRich;
                    return {html: s.editor.innerHTML, events: s.events, aborted: s.requests.at(-1).signal.aborted,
                        selected: s.selected, mentions: s.instance.getMentions()};
                `);
                const label = JSON.stringify({previous, action, mode, result});
                assert(result.events[0]?.kind === 'key' && result.events[0].trusted && !result.events[0].prevented &&
                    result.events.some(e => e.kind === 'beforeinput' && e.trusted) && !result.selected.length && !result.mentions.length,
                    'Pending contenteditable Enter did not reach native beforeinput: ' + label);
                if (mode === 'cancel') {
                    assert(result.html === original && !result.aborted && !result.events.some(e => e.kind === 'input'),
                        'Host cancellation retired pending rich token: ' + label);
                    await execute("for (const r of window.__pendingRich.requests) r.resolve([{id: 2, name: 'Late'}]);");
                    await waitFor(() => execute("return !!document.querySelector('.mention-dropdown.active')"), Boolean, 'Canceled edit lost its live request');
                    continue;
                }
                assert(result.aborted && result.events.filter(e => e.kind === 'input').length === 1,
                    'Pending rich linebreak did not retire exactly once: ' + label);
                if (mode === 'repeat') await sendKeys(key);
                await sendKeys('z');
                await execute("for (const r of window.__pendingRich.requests) r.resolve([{id: 2, name: 'Late'}]);");
                const actual = await execute(`
                    const s = window.__pendingRich;
                    return {text: s.editor.innerText, dropdown: !!document.querySelector('.mention-dropdown'),
                        mentions: s.instance.getMentions(), selected: s.selected};
                `);
                assert(!actual.dropdown && !actual.mentions.length && !actual.selected.length,
                    'Late rich results reopened the released token: ' + JSON.stringify(actual));
                const rendered = mode === 'repeat' ? await execute(richLineReceipt) : null;
                await request(base + '/url', 'POST', {url: fixtureUrl});
                await execute(initialize, [previous, mode, true]);
                await sendKeys(key);
                if (mode === 'repeat') await sendKeys(key);
                await sendKeys('z');
                const native = await execute("return window.__pendingRich.editor.innerText");
                if (mode !== 'repeat') {
                    assert(actual.text === native, 'Pending rich linebreak changed subsequent native typing: ' +
                        JSON.stringify({previous, action, mode, actual, native}));
                    continue;
                }
                const nativeRendered = await execute(richLineReceipt);
                assert(sameTwoRenderedLines(rendered, nativeRendered), 'Pending rich repeat changed actual rendered lines: ' +
                    JSON.stringify({previous, action, mode, rendered, nativeRendered}));
                if (action !== 'Enter') assert(actual.text === native, 'Pending rich soft breaks changed native text: ' +
                    JSON.stringify({previous, action, mode, actual, native}));
                if (!previous && action === 'Enter') {
                    // Genuine native controls with a missing or extra line
                    // must fail the geometry oracle, regardless of innerText.
                    for (const count of [1, 3]) {
                        await request(base + '/url', 'POST', {url: fixtureUrl});
                        await execute(initialize, [previous, mode, true]);
                        for (let i = 0; i < count; i++) await sendKeys(key);
                        await sendKeys('z');
                        const wrong = await execute(richLineReceipt);
                        assert(!sameTwoRenderedLines(rendered, wrong), 'Rendered line oracle accepted ' + count + ' native linebreaks: ' +
                            JSON.stringify({rendered, wrong}));
                    }
                }
            }
        }
    }

    // Escape dismisses the specific trigger, not whichever @ later occupies
    // its original offset. Native edits can shift, overwrite or undo it.
    for (const scenario of ['shift-prefix', 'new-earlier-token', 'replace-trigger', 'retain', 'delete-retype', 'prefix-undo', 'caret-return']) {
        await request(base + '/url', 'POST', { url: fixtureUrl });
        await execute(`
            const host = document.getElementById('textarea');
            host.value = ['shift-prefix', 'prefix-undo'].includes(arguments[0]) ? 'prefix @al' : arguments[0] === 'caret-return' ? '@al @bo' : '@al';
            host.focus(); const position = arguments[0] === 'caret-return' ? 3 : host.value.length;
            host.setSelectionRange(position, position);
            const state = window.__dismissed = { host, queries: [], inputs: [] };
            state.instance = new MentionJS(host, { debounceDelay: 0,
                searchFunction: async query => { state.queries.push(query); return [{ id: 1, name: 'Alice' }]; } });
            for (const type of ['beforeinput', 'input']) host.addEventListener(type, event =>
                state.inputs.push({ type, trusted: event.isTrusted, kind: event.inputType,
                    value: host.value, start: host.selectionStart, end: host.selectionEnd }));
            host.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: 'l' }));
        `, [scenario]);
        try {
            await waitFor(() => execute("return !!document.querySelector('.mention-dropdown.active')"), Boolean, 'Dismissed trigger fixture did not open');
            await sendKeys('\uE00C'); // Escape
            await execute('window.__dismissed.queries.length = 0; window.__dismissed.inputs.length = 0;');
            let expectedQuery = null, expectedValue;
            if (scenario === 'shift-prefix') {
                await sendKeys('\uE011X\uE010i'); // Home, X, End, i
                expectedValue = 'Xprefix @ali';
            } else if (scenario === 'new-earlier-token') {
                await sendKeys('\uE011@new ');
                await sendKeys('\uE011\uE014\uE014\uE014\uE014x');
                expectedQuery = 'newx'; expectedValue = '@newx @al';
            } else if (scenario === 'replace-trigger') {
                await sendKeys('\uE011\uE008\uE014\uE000@');
                expectedQuery = ''; expectedValue = '@al';
            } else if (scenario === 'retain') {
                await sendKeys('i'); expectedValue = '@ali';
            } else if (scenario === 'delete-retype') {
                await sendKeys('\uE011\uE017@'); // Home, Delete, @
                expectedQuery = ''; expectedValue = '@al';
            } else if (scenario === 'caret-return') {
                await sendKeys('\uE010b');
                await waitFor(() => execute("return window.__dismissed.queries.at(-1) === 'bob' && !!document.querySelector('.mention-dropdown.active')"), Boolean, 'Other token did not open');
                await execute('window.__dismissed.queries.length = 0; window.__dismissed.host.setSelectionRange(3, 3);');
                expectedValue = '@al @bob';
            } else {
                await sendKeys('\uE011X');
                await sendKeys('\uE009z\uE000'); // Control+Z
                await sendKeys('\uE010i'); expectedValue = 'prefix @ali';
            }
            const read = () => execute(`
                const s = window.__dismissed;
                return { value: s.host.value, queries: s.queries.slice(), inputs: s.inputs.slice(),
                    active: !!document.querySelector('.mention-dropdown.active'), mentions: s.instance.getMentions() };
            `);
            if (expectedQuery !== null) {
                await waitFor(read, state => state.active && state.queries.at(-1) === expectedQuery,
                    'New trigger was suppressed (' + scenario + ')');
            } else {
                // Allow the zero-delay search task to run, if the retired
                // token was incorrectly reopened.
                await sleep(120);
                const state = await read();
                assert(!state.queries.length && !state.active, 'Dismissed trigger restarted: ' + JSON.stringify({ scenario, state }));
            }
            const state = await read();
            assert(state.value === expectedValue && state.inputs.some(event => event.trusted && event.type === 'input') && !state.mentions.length,
                'Native trigger identity edit did not match the fixture: ' + JSON.stringify({ scenario, state }));
        } finally { await execute('window.__dismissed.instance.destroy(); delete window.__dismissed;'); }
    }

    // Native Undo/Redo is exercised with actual browser keyboard input,
    // not with a deprecated editing command or a monkey-patched method.
    await request(base + '/url', 'POST', { url: fixtureUrl });
    await execute(`
        const editor = document.getElementById('editor');
        editor.focus();
        window.__instance = new MentionJS(editor);
        window.__instance.push({ id: 'persist', name: 'Bob' });
        const range = document.createRange();
        range.setStart(editor, 0);
        range.collapse(true);
        const selection = window.getSelection();
        selection.removeAllRanges();
        selection.addRange(range);
    `);
    const boundaryState = () => execute(`
        const editor = document.getElementById('editor');
        return {
            text: editor.textContent,
            html: editor.innerHTML,
            mentions: window.__instance.getMentions(),
        };
    `);
    await sendKeys('x');
    const inserted = await boundaryState();
    await sendKeys('\uE009z\uE000');
    const undone = await boundaryState();
    await sendKeys('\uE009\uE008z\uE000');
    const redone = await boundaryState();

    assert(inserted.text.startsWith('x@Bob') &&
        inserted.mentions.length === 1 &&
        !undone.text.startsWith('x@Bob') &&
        undone.mentions.length === 1 &&
        redone.text.startsWith('x@Bob') &&
        redone.mentions.length === 1,
        'Native undo/redo after typing before mention is broken: ' +
        JSON.stringify({ inserted, undone, redone }));

    // Long and Unicode input at the saved-mention boundary must leave no
    // transient marker behind and must preserve the original mention ID.
    const nativeBoundaryTyping = [];
    for (const typing of ['hello', '😊', ' @']) {
        await request(base + '/url', 'POST', { url: fixtureUrl });
        await execute(`
            const editor = document.getElementById('editor');
            editor.focus();
            window.__instance = new MentionJS(editor, {
                searchFunction: async () => [{ id: 'new', name: 'New Person' }],
            });
            window.__instance.push({ id: 'saved', name: 'Bob' });
            const sel = window.getSelection(), range = document.createRange();
            range.setStart(editor, 0);
            range.collapse(true);
            sel.removeAllRanges();
            sel.addRange(range);
        `);
        await sendKeys(typing);
        const snapshot = await execute(`
            const editor = document.getElementById('editor');
            return {
                html: editor.innerHTML,
                text: editor.textContent,
                saved: window.__instance.getMentions(),
                original: [...editor.querySelectorAll('span[data-mention-id]')]
                    .find(span => span.dataset.mentionId === 'saved')?.textContent ?? null,
                focus: document.activeElement?.id ?? null,
            };
        `);
        nativeBoundaryTyping.push({ typing, snapshot });
    }
    assert(nativeBoundaryTyping.every(({ typing, snapshot }) =>
        snapshot.original === '@Bob' &&
        snapshot.saved.some(m => m.id === 'saved' && m.name === 'Bob') &&
        !snapshot.text.includes('\u200B') &&
        snapshot.focus === 'editor' &&
        snapshot.text.replace(/\u00A0/gu, ' ').startsWith(typing + '@Bob')
    ), 'Long/Unicode input before saved mention invalidated metadata: ' +
        JSON.stringify(nativeBoundaryTyping));


    // A canceled native edit must not supply the range for a later
    // programmatic assignment that preserves the committed mention.
    await request(base + '/url', 'POST', { url: fixtureUrl });
    await execute(`
        const textarea = document.getElementById('textarea');
        textarea.focus();
        window.__instance = new MentionJS(textarea);
        window.__instance.push({ id: 42, name: 'Alice' });
        textarea.setSelectionRange(0, 6);
        window.__cancelledEdit = null;
        textarea.addEventListener('beforeinput', event => {
            window.__cancelledEdit = {
                start: textarea.selectionStart,
                end: textarea.selectionEnd,
            };
            event.preventDefault();
        }, { once: true });
    `);
    await sendKeys('x');
    const cancelledTextarea = await execute(`
        const textarea = document.getElementById('textarea');
        const unchanged = textarea.value === '@Alice ';
        textarea.value = '@Alice hello ';
        return {
            edit: window.__cancelledEdit,
            unchanged,
            mentions: window.__instance.getMentions(),
        };
    `);
    assert(cancelledTextarea.edit?.start === 0 && cancelledTextarea.edit?.end === 6 &&
        cancelledTextarea.unchanged && cancelledTextarea.mentions.length === 1 &&
        cancelledTextarea.mentions[0].id === 42 &&
        cancelledTextarea.mentions[0].start === 0 && cancelledTextarea.mentions[0].end === 6,
        'Canceled textarea edit invalidated a preserved mention: ' + JSON.stringify(cancelledTextarea));


    // A later host listener can cancel native edits made inside a saved
    // mention. Beforeinput alone must not change its ID or start a search.
    for (const [start, end, key, edited, query] of [
        [2, 2, 'x', '@Axlice', 'Axlice'],
        [2, 4, 'x', '@Axce', 'Axce'],
        [2, 4, '\uE003', '@Ace', 'Ace'],
        [2, 3, 'l', '@Alice', 'Alice'],
    ]) {
        for (const cancel of [true, false]) {
            await request(base + '/url', 'POST', { url: fixtureUrl });
            await execute(`
                const [start, end, cancel] = arguments;
                const editor = document.getElementById('editor');
                editor.focus();
                window.__queries = [];
                window.__editEvents = { before: 0, input: 0 };
                window.__instance = new MentionJS(editor, {
                    debounceDelay: 0,
                    searchFunction: async query => {
                        window.__queries.push(query);
                        return [{ id: 2, name: 'Result' }];
                    },
                });
                window.__instance.push({ id: 42, name: 'Alice' });
                const span = editor.querySelector('span.mention');
                const selection = window.getSelection();
                selection.setBaseAndExtent(span.firstChild, start, span.firstChild, end);
                editor.addEventListener('beforeinput', event => {
                    window.__editEvents.before++;
                    if (cancel) event.preventDefault();
                    window.__editEvents.cancelled = event.defaultPrevented;
                }, { once: true });
                editor.addEventListener('input', () => window.__editEvents.input++, { once: true });
            `, [start, end, cancel]);
            await sendKeys(key);
            const inspect = () => execute(`
                const editor = document.getElementById('editor');
                return {
                    text: editor.textContent.trim(),
                    mentions: window.__instance.getMentions(),
                    queries: window.__queries,
                    events: window.__editEvents,
                    active: !!editor.querySelector('span.mention.active'),
                };
            `);
            const initial = await inspect();
            // Some engines may treat an identical replacement as a native
            // no-op. No input event means no committed edit to invalidate.
            const identicalNoOp = !cancel && edited === '@Alice' && initial.events.input === 0;
            const unchanged = cancel || identicalNoOp;
            const result = unchanged ? initial : await waitFor(inspect,
                result => result.queries.includes(query), 'Native mention edit was not reconciled');
            assert(result.events.before === 1 && result.events.input === (unchanged ? 0 : 1) &&
                result.events.cancelled === cancel && result.text === (unchanged ? '@Alice' : edited) &&
                (unchanged ? result.mentions.length === 1 && result.mentions[0].id === '42' &&
                    result.queries.length === 0 && !result.active :
                    result.mentions.length === 0 && result.queries.length === 1 && result.queries[0] === query),
                'Native mention edit ownership: ' + JSON.stringify({ start, end, key, cancel, result }));
        }
    }

    // A later listener may also redirect rather than cancel native input.
    // Engines can retain the original range or follow the new selection.
    for (const selected of [false, true]) {
        await request(base + '/url', 'POST', { url: fixtureUrl });
        await execute(`
            const selected = arguments[0];
            const editor = document.getElementById('editor');
            editor.textContent = 'prefix ';
            editor.focus();
            const prefix = editor.firstChild;
            const selection = window.getSelection();
            selection.collapse(prefix, prefix.length);
            window.__queries = [];
            window.__instance = new MentionJS(editor, {
                debounceDelay: 0,
                searchFunction: async query => {
                    window.__queries.push(query);
                    return [{ id: 2, name: 'Result' }];
                },
            });
            window.__instance.push({ id: 42, name: 'Alice' });
            const span = editor.querySelector('span.mention');
            selection.setBaseAndExtent(span.firstChild, 2, span.firstChild, selected ? 4 : 2);
            editor.addEventListener('beforeinput', () => selection.collapse(prefix, 2), { once: true });
        `, [selected]);
        await sendKeys('x');
        const result = await execute(`
            const editor = document.getElementById('editor');
            return { text: editor.textContent.trim(), mentions: window.__instance.getMentions(), queries: window.__queries };
        `);
        assert(result.text === 'prxefix @Alice' ?
            result.mentions.length === 1 && result.mentions[0].id === '42' && result.queries.length === 0 :
            result.text === (selected ? 'prefix @Axce' : 'prefix @Axlice') && result.mentions.length === 0,
            'Redirected native mention edit: ' + JSON.stringify({ selected, result }));
    }

    // Browser-level regression: a composing Enter must not select a mention.
    for (const kind of ['textarea', 'editor']) {
        await request(base + '/url', 'POST', { url: fixtureUrl });
        await execute(`
            const host = document.getElementById(arguments[0]);
            host.focus();
            window.__instance = new MentionJS(host, {
                debounceDelay: 0,
                searchFunction: async () => [{ id: 1, name: 'Alice' }],
            });
            if (host.tagName === 'TEXTAREA') {
                host.value = '@';
                host.setSelectionRange(1, 1);
                host.dispatchEvent(new Event('input', { bubbles: true }));
            } else {
                const sel = window.getSelection(), range = document.createRange();
                range.setStart(host, 0);
                range.collapse(true);
                sel.removeAllRanges();
                sel.addRange(range);
                host.dispatchEvent(new InputEvent('beforeinput', {
                    inputType: 'insertText', data: '@',
                    cancelable: true, bubbles: true,
                }));
            }
        `, [kind]);
        await waitFor(
            () => execute("return !!document.querySelector('.mention-dropdown.active')"),
            Boolean, 'IME fixture did not open a dropdown'
        );
        const state = await execute(`
            const host = document.getElementById(arguments[0]);
            const composing = new KeyboardEvent('keydown', {
                key: 'Enter', bubbles: true, cancelable: true, isComposing: true,
            });
            host.dispatchEvent(composing);
            host.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
            const fallback = new KeyboardEvent('keydown', {
                key: 'Enter', bubbles: true, cancelable: true,
            });
            host.dispatchEvent(fallback);
            const before = window.__instance.getMentions().length;
            host.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));
            const ordinary = new KeyboardEvent('keydown', {
                key: 'Enter', bubbles: true, cancelable: true,
            });
            host.dispatchEvent(ordinary);
            return {
                composingPrevented: composing.defaultPrevented,
                fallbackPrevented: fallback.defaultPrevented,
                before,
                ordinaryPrevented: ordinary.defaultPrevented,
                after: window.__instance.getMentions().length,
            };
        `, [kind]);
        assert(!state.composingPrevented && !state.fallbackPrevented &&
            state.before === 0 && state.ordinaryPrevented && state.after === 1,
            'IME Enter regression in ' + kind + ': ' + JSON.stringify(state));
    }

    // Nested formatted mentions keep identity on Backspace and Forward Delete.
    for (const direction of ['backward', 'forward']) {
        await request(base + '/url', 'POST', { url: fixtureUrl });
        const state = await execute(`
            const editor = document.getElementById('editor');
            const fmt = '<strong><span class="mention" data-mention-id="a" data-mention-name="Alice">@Alice</span></strong>';
            const bob = '<span class="mention" data-mention-id="b" data-mention-name="Bob">@Bob</span>';
            editor.innerHTML = arguments[0] === 'backward' ? fmt + bob : bob + fmt;
            editor.focus();
            window.__instance = new MentionJS(editor, {
                debounceDelay: 0, searchFunction: async () => [],
            });
            const node = editor.querySelector('[data-mention-id="b"]').firstChild;
            const sel = window.getSelection(), range = document.createRange();
            range.setStart(node, arguments[0] === 'backward' ? 0 : node.length);
            range.collapse(true);
            sel.removeAllRanges();
            sel.addRange(range);
            const event = new InputEvent('beforeinput', {
                inputType: arguments[0] === 'backward'
                    ? 'deleteContentBackward' : 'deleteContentForward',
                cancelable: true, bubbles: true,
            });
            editor.dispatchEvent(event);
            if (arguments[0] === 'backward') {
                editor.dispatchEvent(new KeyboardEvent('keydown', {
                    key: 'Escape', bubbles: true, cancelable: true,
                }));
            }
            return {
                prevented: event.defaultPrevented,
                alice: editor.querySelector('[data-mention-id="a"]')?.textContent,
                bob: editor.querySelector('[data-mention-id="b"]')?.textContent,
                count: window.__instance.getMentions().length,
            };
        `, [direction]);
        assert(state.prevented && state.bob === '@Bob' &&
            (direction === 'backward'
                ? state.alice === '@Alice' && state.count === 2
                : state.alice == null && state.count === 1),
            'Formatted boundary regression: ' + JSON.stringify({ direction, state }));
    }


    // Actual Backspace/Delete inside formatted mention text must remove exactly
    // one grapheme, preserve surrounding inline nodes and search the edited text.
    for (const scenario of [
        { name: 'Alice', html: '@A<b>li</b>ce', offset: 3, key: '\uE003', text: '@Aice', caret: 2, format: ['i'] },
        { name: 'Alice', html: '@A<b>li</b>ce', offset: 3, key: '\uE017', text: '@Alce', caret: 3, format: ['l'] },
        { name: 'Ae\u0301ce', html: '@A<b>e</b><i>\u0301</i>ce', offset: 4, key: '\uE003', text: '@Ace', caret: 2, format: ['', ''] },
        { name: 'Ae\u0301ce', html: '@A<b>e</b><i>\u0301</i>ce', offset: 2, key: '\uE017', text: '@Ace', caret: 2, format: ['', ''] },
    ]) {
        for (const formatted of [false, true]) {
            await request(base + '/url', 'POST', { url: fixtureUrl });
            await execute(`
                const [scenario, formatted] = arguments;
                const editor = document.getElementById('editor');
                editor.innerHTML = '<span class="mention" data-mention-id="one" data-mention-name="' +
                    scenario.name + '">' + (formatted ? scenario.html : '@' + scenario.name) + '</span> tail';
                const span = editor.firstElementChild;
                const formats = Array.from(span.querySelectorAll('b, i'));
                window.__deletion = { span, formats, queries: [], inputs: 0 };
                editor.addEventListener('input', () => { window.__deletion.inputs++; });
                editor.focus();
                window.__instance = new MentionJS(editor, {
                    debounceDelay: 0,
                    searchFunction: async query => {
                        window.__deletion.queries.push(query);
                        return [{ id: 'two', name: 'Suggestion' }];
                    },
                });
                let offset = scenario.offset;
                const walker = document.createTreeWalker(span, NodeFilter.SHOW_TEXT);
                for (let node = walker.nextNode(); node; node = walker.nextNode()) {
                    if (offset <= node.length) {
                        window.getSelection().collapse(node, offset);
                        break;
                    }
                    offset -= node.length;
                }
            `, [scenario, formatted]);
            await sendKeys(scenario.key);
            const state = await waitFor(() => execute(`
                const editor = document.getElementById('editor'), s = window.getSelection();
                if (!window.__deletion.queries.length) return null;
                const prefix = document.createRange();
                prefix.selectNodeContents(editor);
                prefix.setEnd(s.anchorNode, s.anchorOffset);
                const { span, formats, queries, inputs } = window.__deletion;
                return {
                    text: editor.textContent, caret: prefix.toString().length,
                    collapsed: s.isCollapsed, mentions: window.__instance.getMentions(),
                    format: formats.map(node => node.textContent),
                    sameNodes: formats.every(node => span.contains(node)) && span.isConnected,
                    inputs, queries, dropdown: !!document.querySelector('.mention-dropdown.active'),
                };
            `), state => state !== null && state.dropdown, 'Formatted deletion did not retain the current search');
            assert(state.text === scenario.text + ' tail' && state.caret === scenario.caret &&
                state.collapsed && state.mentions.length === 0 && state.sameNodes &&
                JSON.stringify(state.format) === JSON.stringify(formatted ? scenario.format : []) &&
                state.inputs === 1 && JSON.stringify(state.queries) === JSON.stringify([scenario.text.slice(1)]),
                'Formatted grapheme deletion mismatch: ' + JSON.stringify({ scenario, formatted, state }));
        }
    }

    // Equal text offsets in plain and inline-formatted committed mentions
    // must produce the same programmatic insertion order without splitting them.
    for (const scenario of [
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
    ]) {
        await request(base + '/url', 'POST', { url: fixtureUrl });
        const state = await execute(`
            const scenario = arguments[0];
            const editor = document.getElementById('editor');
            editor.innerHTML = '<span class="mention" data-mention-id="one" data-mention-name="Alice">' +
                scenario.html + '</span> tail';
            editor.focus();
            const instance = new MentionJS(editor);
            const original = editor.firstElementChild;
            const formats = Array.from(original.querySelectorAll('b, i'));
            const nodeAt = path => path.reduce((node, index) => node.childNodes[index], original);
            const selection = window.getSelection();
            selection.collapse(nodeAt(scenario.path), scenario.offset);
            if (scenario.end) selection.extend(nodeAt(scenario.end), scenario.endOffset);
            instance.push({ id: 'two', name: 'Bob' });
            const prefix = document.createRange();
            prefix.selectNodeContents(editor);
            prefix.setEnd(selection.anchorNode, selection.anchorOffset);
            return {
                text: editor.textContent, caretPrefix: prefix.toString(),
                collapsed: selection.isCollapsed, mentions: instance.getMentions(),
                nested: !!editor.querySelector('span.mention span.mention'),
                originalRetained: original.isConnected,
                originalHtml: original.innerHTML,
                sameNodes: formats.every(node => original.contains(node)),
            };
        `, [scenario]);
        const before = scenario.placement === 'before', replacing = scenario.placement === 'replace';
        const alice = { id: 'one', name: 'Alice' }, bob = { id: 'two', name: 'Bob' };
        const expectedText = before ? '@Bob\u00A0@Alice tail' : replacing ? '@Bob tail' : '@Alice @Bob\u00A0tail';
        const expectedCaret = before ? '@Bob\u00A0' : replacing ? '@Bob ' : '@Alice @Bob\u00A0';
        assert(state.text === expectedText && state.caretPrefix === expectedCaret && state.collapsed &&
            JSON.stringify(state.mentions) === JSON.stringify(before ? [bob, alice] : replacing ? [bob] : [alice, bob]) &&
            !state.nested && state.originalRetained === !replacing &&
            (replacing || (state.originalHtml === scenario.html && state.sameNodes)),
            'Formatted programmatic insertion mismatch: ' + JSON.stringify({ scenario, state }));
    }

    // Verify the updated public-API controls in the actual HTML demo.
    await request(base + '/url', 'POST', { url: siteUrl });
    await waitFor(
        () => execute("return document.documentElement.dataset.demoReady === 'true'"),
        Boolean, 'Updated demo did not initialize'
    );
    const punctuation = await execute(`
        showPunctuationExample('editor');
        const editorText = document.getElementById('editor').textContent;
        const editorIds = JSON.parse(document.getElementById('mentions-editor').textContent);
        showPunctuationExample('textarea');
        return {
            editorText,
            editorIds,
            textareaText: document.getElementById('textarea').value,
            textareaIds: JSON.parse(document.getElementById('mentions-textarea').textContent),
            buttonCount: document.querySelectorAll('[onclick^="showPunctuationExample"]').length,
        };
    `);
    assert(punctuation.buttonCount === 2 &&
        punctuation.editorText === '@Alice Walker, following text' &&
        punctuation.textareaText === '@Alice Walker, following text' &&
        punctuation.editorIds.length === 1 && punctuation.editorIds[0].id === '3' &&
        punctuation.textareaIds.length === 1 && punctuation.textareaIds[0].id === 3,
        'Updated punctuation demo failed: ' + JSON.stringify(punctuation));


    // Confirm that insertion and selection use existing whitespace or punctuation
    // even when the following visible text is nested in inline formatting.
    for (const mode of ['push', 'commit']) {
        for (const following of [',tail', ' rest']) {
            await request(base + '/url', 'POST', { url: fixtureUrl });
            const state = await execute(`
                const editor = document.getElementById('editor');
                const mode = arguments[0];
                const following = arguments[1];
                const suffix = '<em><strong>' + following + '</strong></em>';
                editor.innerHTML = (mode === 'commit'
                    ? '<span class="mention active" data-mentionjs-token="true">@a</span>'
                    : '') + suffix;
                editor.focus();
                window.__instance = new MentionJS(editor);
                const sel = window.getSelection(), range = document.createRange();
                if (mode === 'push') {
                    range.setStart(editor, 0);
                    range.collapse(true);
                    sel.removeAllRanges();
                    sel.addRange(range);
                    window.__instance.push({ id: 1, name: 'Alice' });
                } else {
                    const span = editor.querySelector('span.mention.active');
                    range.setStart(span.firstChild, 2);
                    range.collapse(true);
                    sel.removeAllRanges();
                    sel.addRange(range);
                    window.__instance._mentionSpan = span;
                    window.__instance._commitSpanMention({ id: 1, name: 'Alice' });
                }
                return {
                    text: editor.textContent,
                    committed: window.__instance.getMentions(),
                    caretText: sel.anchorNode?.textContent,
                    caretOffset: sel.anchorOffset,
                    caretParent: sel.anchorNode?.parentElement?.tagName,
                };
            `, [mode, following]);
            assert(state.text === '@Alice' + following &&
                state.committed.length === 1 &&
                state.committed[0].id === '1' &&
                state.caretText === following &&
                state.caretParent === 'STRONG' &&
                state.caretOffset === (following[0] === ',' ? 0 : 1),
                'Formatted separator regression in ' + mode + ': ' +
                JSON.stringify({ following, state }));
        }
    }


    // Native typing at the outside caret immediately before punctuation must
    // not become a native edit of the already committed mention.
    for (const mode of ['push', 'select']) {
        for (const [markup, punctuation] of [
            [',tail', ','], [';tail', ';'], ['!tail', '!'], ['?tail', '?'],
            ['<em><strong>,tail</strong></em>', ','],
        ]) {
            await request(base + '/url', 'POST', { url: fixtureUrl });
            await execute(`
                const editor = document.getElementById('editor');
                const [mode, markup] = arguments;
                editor.innerHTML = markup;
                editor.focus();
                window.getSelection().collapse(editor, 0);
                window.__instance = new MentionJS(editor, {
                    debounceDelay: 0,
                    searchFunction: async () => [{ id: 1, name: 'Alice' }],
                });
                if (mode === 'push') window.__instance.push({ id: 1, name: 'Alice' });
            `, [mode, markup]);
            if (mode === 'select') {
                await sendKeys('@a');
                await waitFor(() => execute(
                    "return !!document.querySelector('.mention-dropdown.active [data-index=\"0\"]');"
                ), Boolean, 'Punctuation continuation dropdown did not open');
                await sendKeys('\uE007');
            }
            const before = await execute(`
                const editor = document.getElementById('editor');
                const span = editor.querySelector('span.mention');
                const sel = window.getSelection();
                // An explicit host-owned editable attribute must survive the native edit.
                if (editor.textContent.endsWith(';tail')) span.setAttribute('contenteditable', 'true');
                window.__punctuationMention = span;
                window.__punctuationSuffix = editor.querySelector('strong');
                window.__punctuationInput = [];
                editor.addEventListener('input', event => {
                    window.__punctuationInput.push({ trusted: event.isTrusted, data: event.data });
                });
                return { text: editor.textContent, mention: window.__instance.getMentions(),
                    caret: !span.contains(sel.anchorNode) && sel.anchorOffset === 0 && sel.isCollapsed,
                    caretText: sel.anchorNode?.textContent, editable: span.getAttribute('contenteditable') };
            `);
            assert(before.caret && before.caretText === punctuation + 'tail' &&
                before.text === '@Alice' + punctuation + 'tail' &&
                JSON.stringify(before.mention) === JSON.stringify([{ id: '1', name: 'Alice' }]),
                'Expected a committed token and an outside punctuation caret: ' + JSON.stringify(before));
            const state = () => execute(`
                const editor = document.getElementById('editor');
                const span = window.__punctuationMention;
                const suffix = window.__punctuationSuffix;
                const sel = window.getSelection();
                return { text: editor.textContent, mentionText: span.textContent,
                    sameMention: span.isConnected, mention: window.__instance.getMentions(),
                    formatted: suffix ? suffix.textContent : null, sameFormatting: !suffix || suffix.isConnected,
                    outside: !span.contains(sel.anchorNode),
                    editable: span.getAttribute('contenteditable'),
                    caretText: sel.anchorNode?.textContent, caretOffset: sel.anchorOffset,
                    noSearch: !document.querySelector('.mention-dropdown.active'),
                    inputs: window.__punctuationInput.slice() };
            `);
            // A late host cancellation must leave the token, punctuation,
            // caret and all marker text unchanged before a later real edit.
            if (punctuation === ',') {
                await execute(`
                    document.getElementById('editor').addEventListener('beforeinput', event => {
                        if (event.data === 'X') event.preventDefault();
                    }, { once: true });
                `);
                await sendKeys('X');
                const canceled = await waitFor(state, value => value.editable === before.editable,
                    'Canceled punctuation edit did not release its temporary native boundary');
                assert(canceled.text === before.text && canceled.mentionText === '@Alice' &&
                    canceled.sameMention && canceled.outside && canceled.noSearch &&
                    canceled.editable === before.editable && canceled.caretText === before.caretText && canceled.caretOffset === 0 &&
                    canceled.inputs.length === 0 &&
                    JSON.stringify(canceled.mention) === JSON.stringify(before.mention),
                    'Canceled punctuation edit changed the token or left a marker: ' + JSON.stringify(canceled));
            }
            await sendKeys('X');
            const typed = await state();
            assert(typed.text === '@AliceX' + punctuation + 'tail' && typed.mentionText === '@Alice' &&
                typed.sameMention && typed.outside && typed.noSearch && typed.sameFormatting && typed.editable === before.editable &&
                (typed.formatted === null || typed.formatted === 'X' + punctuation + 'tail') &&
                typed.inputs.some(event => event.trusted && event.data === 'X') &&
                JSON.stringify(typed.mention) === JSON.stringify(before.mention),
                'Native outside punctuation edit invalidated a mention: ' + JSON.stringify({ mode, markup, typed }));
            if (mode === 'push' && punctuation === ',') {
                await sendKeys('\uE009z\uE000');
                const undone = await state();
                await sendKeys('\uE009\uE008z\uE000');
                const redone = await state();
                assert(undone.text === before.text && undone.mentionText === '@Alice' && undone.sameMention &&
                    JSON.stringify(undone.mention) === JSON.stringify(before.mention) &&
                    redone.text === typed.text && redone.mentionText === '@Alice' && redone.sameMention &&
                    undone.editable === before.editable && redone.editable === before.editable &&
                    JSON.stringify(redone.mention) === JSON.stringify(before.mention) &&
                    (undone.formatted === null || undone.formatted === punctuation + 'tail') &&
                    (redone.formatted === null || redone.formatted === 'X' + punctuation + 'tail'),
                    'Native punctuation undo/redo changed saved text or identity: ' + JSON.stringify({ undone, redone }));
            }
        }
    }

    // A formatted suffix can start with a line break or another editing
    // boundary. Neither public insertion nor keyboard acceptance may place
    // the caret on the opposite side of that boundary.
    for (const mode of ['push', 'select']) {
        for (const markup of [
            '<br>,tail',
            '<em><br>,tail</em>',
            '<em><strong><br> tail</strong></em>',
            '<div>,tail</div>',
            '<div> tail</div>',
            '<em><span contenteditable="false">badge</span>,tail</em>',
        ]) {
            await execute(`
                window.__instance?.destroy();
                const editor = document.getElementById('editor');
                const [mode, markup] = arguments;
                editor.innerHTML = markup;
                window.__separatorSuffix = editor.firstChild;
                editor.focus();
                window.getSelection().collapse(editor, 0);
                window.__instance = new MentionJS(editor, {
                    debounceDelay: 0,
                    searchFunction: async () => [{ id: 1, name: 'Alice' }],
                });
                if (mode === 'push') window.__instance.push({ id: 1, name: 'Alice' });
            `, [mode, markup]);
            if (mode === 'select') {
                await sendKeys('@');
                await waitFor(() => execute(
                    "return !!document.querySelector('.mention-dropdown.active [data-index=\"0\"]');"
                ), Boolean, 'Boundary fixture dropdown did not open');
                await sendKeys('\uE007'); // Enter
            }
            const before = await execute(`
                const span = document.getElementById('editor').querySelector('span.mention');
                const separator = span.nextSibling;
                const sel = window.getSelection();
                return {
                    separator: separator.nodeType === Node.TEXT_NODE ? separator.data : null,
                    adjacent: separator.nextSibling === window.__separatorSuffix,
                    suffix: window.__separatorSuffix.outerHTML,
                    caret: sel.anchorNode === separator && sel.anchorOffset === 1 && sel.isCollapsed,
                    mention: window.__instance.getMentions(),
                };
            `);
            assert(before.separator === '\u00A0' && before.adjacent && before.caret &&
                JSON.stringify(before.mention) === JSON.stringify([{ id: '1', name: 'Alice' }]),
                'Insertion crossed editing boundary: ' + JSON.stringify({ mode, markup, before }));
            // Native continuation must edit the insertion line, not the
            // following block, readonly badge, or line after a nested BR.
            await sendKeys('X');
            const after = await execute(`
                const span = document.getElementById('editor').querySelector('span.mention');
                const suffix = window.__separatorSuffix;
                const range = document.createRange();
                range.setStartAfter(span);
                range.setEndBefore(suffix);
                return { prefix: range.toString(), suffix: suffix.outerHTML,
                    mention: window.__instance.getMentions(), sameSuffix: suffix.isConnected };
            `);
            assert((after.prefix === '\u00A0X' || after.prefix === ' X') && after.sameSuffix &&
                after.suffix === before.suffix &&
                JSON.stringify(after.mention) === JSON.stringify(before.mention),
                'Native continuation crossed editing boundary: ' + JSON.stringify({ mode, markup, after }));
        }
    }

    // A blur without compositionend must not leave keyboard selection disabled.
    for (const kind of ['textarea', 'editor']) {
        await request(base + '/url', 'POST', { url: fixtureUrl });
        await execute(`
            const host = document.getElementById(arguments[0]);
            host.focus();
            window.__instance = new MentionJS(host, {
                debounceDelay: 0,
                searchFunction: async () => [{ id: 1, name: 'Alice' }],
            });
            if (host.tagName === 'TEXTAREA') {
                host.value = '@';
                host.setSelectionRange(1, 1);
                host.dispatchEvent(new Event('input', { bubbles: true }));
            } else {
                const sel = window.getSelection(), range = document.createRange();
                range.setStart(host, 0);
                range.collapse(true);
                sel.removeAllRanges();
                sel.addRange(range);
                host.dispatchEvent(new InputEvent('beforeinput', {
                    inputType: 'insertText', data: '@', bubbles: true, cancelable: true,
                }));
            }
        `, [kind]);
        await waitFor(
            () => execute("return !!document.querySelector('.mention-dropdown.active')"),
            Boolean, 'Abandoned IME fixture did not open suggestions'
        );
        const afterBlur = await execute(`
            const host = document.getElementById(arguments[0]);
            host.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
            host.dispatchEvent(new Event('blur'));
            const composing = window.__instance._isComposing;
            host.focus();
            if (host.tagName === 'TEXTAREA') {
                host.dispatchEvent(new Event('input', { bubbles: true }));
            } else {
                host.textContent = '';
                const sel = window.getSelection(), range = document.createRange();
                range.setStart(host, 0);
                range.collapse(true);
                sel.removeAllRanges();
                sel.addRange(range);
                host.dispatchEvent(new InputEvent('beforeinput', {
                    inputType: 'insertText', data: '@', bubbles: true, cancelable: true,
                }));
            }
            return { composing };
        `, [kind]);
        assert(afterBlur.composing === false,
            'IME composition state persisted after blur in ' + kind);
        await waitFor(
            () => execute("return !!document.querySelector('.mention-dropdown.active')"),
            Boolean, 'Search did not reopen after abandoned IME in ' + kind
        );
        const selection = await execute(`
            const host = document.getElementById(arguments[0]);
            const enter = new KeyboardEvent('keydown', {
                key: 'Enter', bubbles: true, cancelable: true,
            });
            host.dispatchEvent(enter);
            return {
                prevented: enter.defaultPrevented,
                mentions: window.__instance.getMentions(),
            };
        `, [kind]);
        assert(selection.prevented && selection.mentions.length === 1 &&
            selection.mentions[0].name === 'Alice',
            'Keyboard selection did not recover from IME blur in ' +
            kind + ': ' + JSON.stringify(selection));
    }


    // Native keys at nested formatting boundaries must treat BR as the nearest
    // editable unit, not corrupt an adjacent saved mention.
    for (const direction of ['backward', 'forward']) {
        await request(base + '/url', 'POST', { url: fixtureUrl });
        await execute(`
            const editor = document.getElementById('editor');
            const alice = '<span class="mention" data-mention-id="alice" data-mention-name="Alice">@Alice</span>';
            const bob = '<span class="mention" data-mention-id="bob" data-mention-name="Bob">@Bob</span>';
            editor.innerHTML = arguments[0] === 'backward'
                ? '<strong>' + alice + '<br></strong>' + bob
                : bob + '<em><br>' + alice + '</em>';
            editor.focus();
            window.__instance = new MentionJS(editor);
            const node = editor.querySelector('[data-mention-id="bob"]').firstChild;
            const selection = window.getSelection();
            const range = document.createRange();
            range.setStart(node, arguments[0] === 'backward' ? 0 : node.length);
            range.collapse(true);
            selection.removeAllRanges();
            selection.addRange(range);
        `, [direction]);
        await sendKeys(direction === 'backward' ? '\uE003' : '\uE017');
        const result = await execute(`
            const editor = document.getElementById('editor');
            return {
                html: editor.innerHTML,
                br: !!editor.querySelector('br'),
                alice: editor.querySelector('[data-mention-id="alice"]')?.textContent,
                bob: editor.querySelector('[data-mention-id="bob"]')?.textContent,
                mentions: window.__instance.getMentions(),
            };
        `);
        assert(!result.br && result.alice === '@Alice' && result.bob === '@Bob' &&
            result.mentions.length === 2,
            'Native ' + direction + ' across nested BR damaged a mention: ' +
            JSON.stringify(result));
    }

    // An inline-formatted line break is a valid boundary for a new mention.
    await request(base + '/url', 'POST', { url: fixtureUrl });
    await execute(`
        const editor = document.getElementById('editor');
        editor.innerHTML = '<strong>word<br></strong>';
        editor.focus();
        window.__instance = new MentionJS(editor, {
            debounceDelay: 0,
            searchFunction: async () => [{ id: 7, name: 'Alice' }],
        });
        const selection = window.getSelection(), range = document.createRange();
        range.setStart(editor, 1);
        range.collapse(true);
        selection.removeAllRanges();
        selection.addRange(range);
    `);
    await sendKeys('@');
    await waitFor(
        () => execute(`
            const editor = document.getElementById('editor');
            return {
                span: editor.querySelector('.mention.active')?.textContent ?? null,
                br: !!editor.querySelector('strong br'),
            };
        `),
        (result) => result.span === '@' && result.br,
        'Native trigger after nested BR was not recognized'
    );

    // Shift+Tab leaves the editor by moving to the previous focus target.
    for (const kind of ['textarea', 'editor']) {
        await request(base + '/url', 'POST', { url: fixtureUrl });
        await execute(`
            const host = document.getElementById(arguments[0]);
            const previous = document.createElement('button');
            previous.id = 'previous';
            previous.textContent = 'Previous field';
            host.before(previous);
            host.focus();
            if (host.tagName !== 'TEXTAREA') window.getSelection().collapse(host, 0);
            window.__instance = new MentionJS(host, {
                searchFunction: async () => [{ id: 1, name: 'Alice' }],
            });
        `, [kind]);
        await sendKeys('@');
        await waitFor(
            () => execute("return !!document.querySelector('.mention-dropdown.active')"),
            Boolean, 'Shift+Tab fixture did not open a dropdown for ' + kind
        );
        await sendKeys('\uE008\uE004\uE000'); // Shift+Tab
        const result = await execute(`
            return {
                focused: document.activeElement.id,
                mentions: window.__instance.getMentions(),
                dropdown: !!document.querySelector('.mention-dropdown'),
            };
        `);
        assert(result.focused === 'previous' && result.mentions.length === 0 && !result.dropdown,
            'Shift+Tab selected a mention or trapped focus in ' + kind + ': ' + JSON.stringify(result));
    }

    if (BROWSER === 'chrome') {
        // A provisional IME value containing a space is not the final query.
        await request(base + '/url', 'POST', { url: fixtureUrl });
        await execute(`
            const editor = document.getElementById('editor');
            editor.focus();
            window.getSelection().collapse(editor, 0);
            window.__queries = [];
            window.__instance = new MentionJS(editor, {
                debounceDelay: 0,
                allowSpacesInQuery: false,
                searchFunction: async (query) => {
                    window.__queries.push(query);
                    return [{ id: 'ishi', name: '石井' }];
                },
            });
        `);
        await sendKeys('@');
        await waitFor(
            () => execute("return !!document.querySelector('.mention-dropdown.active')"),
            Boolean, 'Native IME fixture did not open a dropdown'
        );
        const cdp = (cmd, params) => request(base + '/goog/cdp/execute', 'POST', { cmd, params });
        for (const text of ['shi ', '石']) {
            await cdp('Input.imeSetComposition', {
                text, selectionStart: text.length, selectionEnd: text.length,
            });
        }
        await cdp('Input.insertText', { text: '石' });
        const ime = await waitFor(
            () => execute(`
                const editor = document.getElementById('editor');
                return {
                    text: editor.textContent,
                    query: window.__queries.at(-1),
                    dropdown: !!document.querySelector('.mention-dropdown.active'),
                };
            `),
            (state) => state.query === '石' && state.dropdown,
            'Final IME query did not recover from provisional whitespace'
        );
        assert(ime.text === '@石', 'Provisional IME text was left in the editor: ' + JSON.stringify(ime));

        for (const boundary of ['start', 'end']) {
            await request(base + '/url', 'POST', { url: fixtureUrl });
            await execute(`
                const editor = document.getElementById('editor');
                editor.focus();
                window.__instance = new MentionJS(editor);
                window.__instance.push({ id: 1, name: 'Alice' });
                const mention = editor.querySelector('span.mention');
                const node = mention.firstChild;
                mention.nextSibling.remove();
                window.getSelection().collapse(node, arguments[0] === 'start' ? 0 : node.length);
            `, [boundary]);
            for (const text of ['shi', '石']) {
                await cdp('Input.imeSetComposition', {
                    text, selectionStart: text.length, selectionEnd: text.length,
                });
            }
            await cdp('Input.insertText', { text: '石' });
            const result = await execute(`
                const editor = document.getElementById('editor');
                return { text: editor.textContent, mentions: window.__instance.getMentions() };
            `);
            const expected = boundary === 'start' ? '石@Alice' : '@Alice石';
            assert(result.text === expected && result.mentions.length === 1 && result.mentions[0].id === '1',
                'Native IME damaged the saved mention at its ' + boundary + ': ' + JSON.stringify(result));
        }

        // Built-in rendering and clear() work without a Trusted Types policy.
        await request(base + '/url', 'POST', { url: fixtureUrl });
        const enforced = await execute(`
            const policy = document.createElement('meta');
            policy.httpEquiv = 'Content-Security-Policy';
            policy.content = "require-trusted-types-for 'script'; trusted-types 'none'";
            document.head.append(policy);
            const editor = document.getElementById('editor');
            editor.focus();
            window.getSelection().collapse(editor, 0);
            window.__instance = new MentionJS(editor, {
                debounceDelay: 0,
                noResultsText: 'No <b>matches</b>',
                searchFunction: async (query, page) => {
                    if (page) return new Promise(resolve => { window.__resolvePage = resolve; });
                    return query ? { items: [{ id: 1, name: 'Alice' }], nextPageUrl: '/next' } : [];
                },
            });
            try {
                document.createElement('div').innerHTML = 'Trusted Types control';
                return false;
            } catch (error) {
                return error.name === 'TypeError';
            }
        `);
        assert(enforced, 'Chromium did not enforce the Trusted Types test policy');
        await sendKeys('@');
        const blank = await waitFor(
            () => execute(`
                const row = document.querySelector('.mention-dropdown.active .mention-no-results .mention-name');
                return row && { text: row.textContent, markup: !!row.firstElementChild };
            `),
            Boolean, 'Default no-results row failed under Trusted Types'
        );
        assert(blank.text === 'No <b>matches</b>' && !blank.markup,
            'No-results text did not render literally under Trusted Types');
        await sendKeys('a');
        await waitFor(
            () => execute("return !!document.querySelector('.mention-dropdown.active [role=option]')"),
            Boolean, 'Default option failed under Trusted Types'
        );
        await sendKeys('\uE015'); // ArrowDown
        await waitFor(
            () => execute("return !!document.querySelector('.mention-loading') && typeof window.__resolvePage === 'function'"),
            Boolean, 'Default pagination loader failed under Trusted Types'
        );
        await execute(`
            window.__resolvePage([{ id: 2, name: 'Bob' }]);
        `);
        await waitFor(
            () => execute("return document.querySelectorAll('.mention-dropdown [role=option]').length"),
            (count) => count === 2, 'Pagination did not append results under Trusted Types'
        );
        const cleared = await execute(`
            window.__instance.clear();
            return !document.getElementById('editor').hasChildNodes() &&
                !document.querySelector('.mention-dropdown');
        `);
        assert(cleared, 'clear() failed under Trusted Types');
    }

    // A real iframe provides small layout viewports even when the browser's
    // top-level window has a minimum width. Use the same source/dist assets.
    await request(base + '/url', 'POST', { url: fixtureUrl });
    for (const kind of ['textarea', 'editor']) {
        for (const [width, height, y, count, above] of [
            [220, 280, 90, 9, false],
            [360, 200, 40, 9, false],
            [360, 200, 120, 9, true],
            [800, 600, 520, 3, true],
            [800, 600, 80, 3, false],
        ]) {
            const frame = await execute(`
                const [kind, width, height, y] = arguments;
                const frame = document.createElement('iframe');
                frame.style.cssText = 'display:block;border:0;width:' + width + 'px;height:' + height + 'px';
                const host = kind === 'textarea' ? '<textarea id="host"></textarea>'
                    : '<div id="host" contenteditable="true"></div>';
                frame.srcdoc = '<html><head><link rel="stylesheet" href="' +
                    document.querySelector('link').href + '"></head><body style="margin:0">' +
                    '<style>#host{position:absolute;box-sizing:border-box;left:15px;top:' + y +
                    'px;width:180px;height:40px;font:16px/20px sans-serif;padding:0;border:1px solid black}</style>' +
                    host + '<script src="' + document.querySelector('script[src]').src + '"><\/script></body></html>';
                document.body.append(frame);
                return frame;
            `, [kind, width, height, y]);
            await request(base + '/frame', 'POST', { id: frame });
            try {
                await waitFor(() => execute('return typeof window.MentionJS'),
                    value => value === 'function', 'Position fixture did not load');
                await execute(`
                    const host = document.getElementById('host');
                    host.focus();
                    window.__instance = new MentionJS(host, {
                        debounceDelay: 0,
                        searchFunction: async () => Array.from({length: arguments[0]}, (_, i) =>
                            ({id: i + 1, name: 'Alice ' + (i + 1)})),
                    });
                `, [count]);
                await sendKeys('@a');
                const readGeometry = () => execute(`
                    const list = document.querySelector('.mention-dropdown.active');
                    if (!list || getComputedStyle(list).opacity !== '1') return null;
                    const rect = list.getBoundingClientRect();
                    const host = document.getElementById('host').getBoundingClientRect();
                    return { width: innerWidth, height: innerHeight, left: rect.left, right: rect.right,
                        top: rect.top, bottom: rect.bottom, listHeight: rect.height,
                        clientHeight: list.clientHeight, scrollHeight: list.scrollHeight,
                        hostTop: host.top, hostBottom: host.bottom,
                        count: list.querySelectorAll('[role=option]').length };
                `);
                const before = await waitFor(readGeometry, Boolean, 'Dropdown did not become visible');
                const label = kind + ' ' + width + 'x' + height + ' at ' + y;
                assert(before.width === width && before.height === height, 'Unexpected viewport: ' + JSON.stringify(before));
                assert(before.left >= 9 && before.right <= width - 9 &&
                    before.top >= 9 && before.bottom <= height - 9,
                    'Dropdown escaped its viewport (' + label + '): ' + JSON.stringify(before));
                assert((above ? before.bottom <= before.hostTop + 3 : before.top >= before.hostTop + 15),
                    'Incorrect dropdown side (' + label + '): ' + JSON.stringify(before));
                assert(before.count === count, 'Dropdown lost options: ' + JSON.stringify(before));
                if (count === 9) {
                    assert(before.scrollHeight > before.clientHeight,
                        'Constrained dropdown is not scrollable: ' + JSON.stringify(before));
                } else {
                    assert(before.scrollHeight === before.clientHeight,
                        'Unconstrained dropdown gained a scrollbar: ' + JSON.stringify(before));
                }
                if (width === 220) {
                    // Grow the small viewport without closing the list; its default 240px limit returns.
                    await execute("window.frameElement.style.height = '600px';");
                    const grown = await waitFor(readGeometry, state => state?.height === 600 &&
                        state.listHeight >= 239 && state.listHeight <= 241,
                        'Dropdown retained an obsolete viewport height limit');
                    assert(grown.bottom <= 590, 'Resized dropdown escaped viewport: ' + JSON.stringify(grown));
                    for (let i = 1; i < count; i++) await sendKeys('\uE015'); // ArrowDown
                    const selected = await waitFor(() => execute(`
                        const list = document.querySelector('.mention-dropdown.active');
                        const item = list.querySelector('[aria-selected=true]');
                        const row = item?.getBoundingClientRect(), box = list.getBoundingClientRect();
                        return { index: item?.dataset.index, scrollTop: list.scrollTop,
                            visible: !!row && row.top >= box.top - 1 && row.bottom <= box.bottom + 1 };
                    `), state => state.index === '8' && state.scrollTop > 0 && state.visible,
                    'Keyboard could not reach the last option in a constrained dropdown');
                    assert(selected.visible, 'Selected option is clipped');
                    await sendKeys('\uE007'); // Enter
                    const mentions = await execute('return window.__instance.getMentions()');
                    assert(mentions.length === 1 && String(mentions[0].id) === '9',
                        'Constrained dropdown committed the wrong option: ' + JSON.stringify(mentions));
                }
            } finally {
                await request(base + '/frame', 'POST', { id: null });
                await execute('arguments[0].remove();', [frame]);
            }
        }
    }

    // An absolutely positioned list is attached to body, but the document
    // coordinates of the rendered trigger are not body-padding coordinates.
    await request(base + '/url', 'POST', { url: fixtureUrl });
    const bodyAnchorCases = [
        { label: 'static body margin', body: 'margin:35px 48px;border:7px solid transparent', x:90, y:80 },
        { label: 'positioned body', body: 'position:relative;margin:35px 48px;border:7px solid transparent', x:90, y:80 },
        { label: 'offset and scrolled body', body: 'position:relative;margin:35px 48px;border:7px solid transparent;left:25px;top:15px', x:570, y:690, scroll:200, above:true },
        { label: 'positioned document root', html: 'position:relative;margin:20px;border:6px solid transparent',
            body: 'margin:35px 48px;border:7px solid transparent', x:610, y:690, scroll:200, above:true },
        { label: 'positioned document root without edge clamping', html: 'position:relative;margin:20px;border:6px solid transparent',
            body: 'margin:35px 48px;border:7px solid transparent', x:90, y:350, scroll:200 },
        { label: 'locally scrollable positioned body', html: 'overflow:hidden',
            body: 'position:relative;margin:35px 48px;border:7px solid transparent;height:500px;overflow:auto', x:90, y:350, localScroll:150 },
        { label: 'scaled editor in positioned body', body: 'position:relative;margin:35px 48px;border:7px solid transparent',
            x:90, y:80, scale:'0.7,1.3' },
    ];
    for (const kind of ['textarea', 'editor']) {
        for (const scenario of bodyAnchorCases) {
            const frame = await execute(`
                const [kind, scenario] = arguments;
                const frame = document.createElement('iframe');
                frame.style.cssText = 'display:block;border:0;width:800px;height:600px';
                const host = kind === 'textarea' ? '<textarea id="host"></textarea>'
                    : '<div id="host" contenteditable="true"></div>';
                frame.srcdoc = '<!doctype html><html style="' + (scenario.html || '') + '"><head><meta charset="utf-8"><link rel="stylesheet" href="' +
                    document.querySelector('link').href + '"></head><body style="height:1400px;' + scenario.body + '">' +
                    '<style>#host{position:absolute;box-sizing:border-box;left:' + scenario.x + 'px;top:' + scenario.y +
                    'px;width:120px;height:40px;font:20px/30px monospace;padding:0;border:0;margin:0;resize:none;overflow:hidden;' +
                    (scenario.scale ? 'transform:scale(' + scenario.scale + ');transform-origin:top left;' : '') + '}</style>' +
                    (scenario.localScroll ? '<div style="height:1500px"></div>' : '') + host + '<script src="' + document.querySelector('script[src]').src + '"><\/script></body></html>';
                document.body.append(frame);
                return frame;
            `, [kind, scenario]);
            await request(base + '/frame', 'POST', { id: frame });
            try {
                await waitFor(() => execute('return typeof window.MentionJS'),
                    value => value === 'function', 'Positioned body fixture did not load');
                await execute(`
                    const host = document.getElementById('host');
                    host.focus({preventScroll:true});
                    window.scrollTo(0, arguments[0]);
                    document.body.scrollTop = arguments[1];
                    window.__instance = new MentionJS(host, { debounceDelay: 0,
                        searchFunction: async () => [{id:1,name:'Alice'}, {id:2,name:'Bob'}, {id:3,name:'Carol'}] });
                `, [scenario.scroll || 0, scenario.localScroll || 0]);
                await sendKeys('@');
                const geometry = await waitFor(() => execute(`
                    const list = document.querySelector('.mention-dropdown.active');
                    if (!list || getComputedStyle(list).opacity !== '1') return null;
                    const host = document.getElementById('host'), box = host.getBoundingClientRect();
                    let anchor;
                    if (host.tagName === 'TEXTAREA') {
                        // Independent native glyph measurement at the textarea's rendered origin.
                        const ref = document.createElement('span');
                        ref.style.cssText = 'position:fixed;left:' + box.left + 'px;top:' + box.top +
                            'px;font:20px/30px monospace;visibility:hidden;' +
                            (arguments[0] ? 'transform:scale(' + arguments[0] + ');transform-origin:top left;' : '');
                        ref.textContent = '@'; document.body.append(ref);
                        const range = document.createRange(); range.selectNodeContents(ref);
                        anchor = range.getBoundingClientRect(); ref.remove();
                    } else anchor = host.querySelector('span.mention.active').getBoundingClientRect();
                    const rect = list.getBoundingClientRect();
                    // Capture the engine's actual absolute positioning origin
                    // independently of the library's coordinate conversion.
                    const probe = document.createElement('span');
                    probe.style.cssText = 'position:absolute;display:block;left:0;top:0;width:0;height:0;' +
                        'margin:0;padding:0;border:0;visibility:hidden;pointer-events:none';
                    document.body.append(probe);
                    const origin = probe.getBoundingClientRect();
                    probe.remove();
                    const blockGeometry = node => {
                        const bounds = node.getBoundingClientRect(), style = getComputedStyle(node);
                        return { position:style.position, borderLeft:style.borderLeftWidth, borderTop:style.borderTopWidth,
                            left:bounds.left, top:bounds.top, clientLeft:node.clientLeft, clientTop:node.clientTop,
                            scrollLeft:node.scrollLeft, scrollTop:node.scrollTop };
                    };
                    const containingBlock = { zero:{left:origin.left, top:origin.top},
                        body:blockGeometry(document.body), root:blockGeometry(document.documentElement),
                        scrollingElement:document.scrollingElement?.tagName, scrollX, scrollY };
                    return { left:rect.left, right:rect.right, top:rect.top, bottom:rect.bottom, width:rect.width,
                        anchorLeft:anchor.left, anchorTop:anchor.top, anchorBottom:anchor.bottom,
                        viewportWidth:innerWidth, viewportHeight:innerHeight, scroll:scrollY, localScroll:document.body.scrollTop,
                        containingBlock };
                `, [scenario.scale || '']), Boolean, 'Positioned body dropdown did not become visible');
                const label = kind + ' ' + scenario.label;
                const expectedLeft = Math.max(10, Math.min(geometry.anchorLeft, geometry.viewportWidth - 10 - geometry.width));
                assert(Math.abs(geometry.left - expectedLeft) < 3 &&
                    Math.abs((scenario.above ? geometry.bottom - geometry.anchorTop : geometry.top - geometry.anchorBottom)) < 3,
                    'Dropdown escaped its rendered trigger (' + label + '): ' + JSON.stringify(geometry));
                assert(geometry.left >= 9 && geometry.right <= geometry.viewportWidth - 9 &&
                    geometry.top >= 9 && geometry.bottom <= geometry.viewportHeight - 9,
                    'Positioned body dropdown escaped its viewport (' + label + '): ' + JSON.stringify(geometry));
                assert(!scenario.scroll || geometry.scroll >= scenario.scroll - 1,
                    'Positioned body fixture did not scroll (' + label + '): ' + JSON.stringify(geometry));
                assert(!scenario.localScroll || geometry.localScroll >= scenario.localScroll - 1,
                    'Positioned body fixture did not locally scroll (' + label + '): ' + JSON.stringify(geometry));
                await sendKeys('\uE007'); // Enter: selection works after repositioning.
                const committed = await execute("return window.__instance.getMentions()");
                assert(committed.length === 1 && String(committed[0].id) === '1',
                    'Positioned body changed mention selection (' + label + ')');
            } finally {
                await execute('window.__instance?.destroy()');
                await request(base + '/frame', 'POST', { id: null });
                await execute('arguments[0].remove();', [frame]);
            }
        }
    }

    // Loading and appending another page changes the height of an existing
    // dropdown. It must remain anchored or flip to the side that now fits.
    await request(base + '/url', 'POST', { url: fixtureUrl });
    for (const kind of ['textarea', 'editor']) {
        for (const { y, initialAbove, grownAbove, fail } of [
            { y: 330, initialAbove: true, grownAbove: true, fail: false },
            { y: 30, initialAbove: false, grownAbove: false, fail: false },
            { y: 220, initialAbove: false, grownAbove: true, fail: false },
            { y: 330, initialAbove: true, grownAbove: true, fail: true },
        ]) {
            const frame = await execute(`
                const [kind, y] = arguments;
                const frame = document.createElement('iframe');
                frame.style.cssText = 'display:block;border:0;width:500px;height:400px';
                const host = kind === 'textarea' ? '<textarea id="host"></textarea>'
                    : '<div id="host" contenteditable="true"></div>';
                frame.srcdoc = '<html><head><link rel="stylesheet" href="' +
                    document.querySelector('link').href + '"></head><body style="margin:0">' +
                    '<style>#host{position:absolute;box-sizing:border-box;left:40px;top:' + y +
                    'px;width:300px;height:40px;font:16px/24px Arial;padding:4px;border:1px solid black;resize:none}</style>' +
                    host + '<script src="' + document.querySelector('script[src]').src + '"><\/script></body></html>';
                document.body.append(frame);
                return frame;
            `, [kind, y]);
            await request(base + '/frame', 'POST', { id: frame });
            try {
                await waitFor(() => execute('return typeof window.MentionJS'),
                    value => value === 'function', 'Pagination position fixture did not load');
                await execute(`
                    const host = document.getElementById('host');
                    host.focus();
                    window.__calls = [];
                    const fail = arguments[0];
                    window.__instance = new MentionJS(host, {
                        debounceDelay: 0,
                        searchFunction(query, next) {
                            window.__calls.push([query, next]);
                            if (next) return new Promise((resolve, reject) => {
                                window.__finishPage = () => fail ? reject(new Error('Page unavailable'))
                                    : resolve({items: Array.from({length: 6}, (_, i) =>
                                        ({id: i + 3, name: 'Person ' + (i + 3)})), nextPageUrl: null});
                            });
                            return Promise.resolve({items: [{id: 1, name: 'First'}, {id: 2, name: 'Second'}], nextPageUrl: '/next'});
                        },
                        ...(fail ? {renderLoading() {
                            const row = document.createElement('div');
                            row.style.height = '80px';
                            row.textContent = 'Loading';
                            return row;
                        }} : {}),
                    });
                `, [fail]);
                await sendKeys('@');
                const readGeometry = () => execute(`
                    const list = document.querySelector('.mention-dropdown.active');
                    if (!list || getComputedStyle(list).opacity !== '1') return null;
                    const rect = list.getBoundingClientRect();
                    const host = document.getElementById('host');
                    const hostRect = host.getBoundingClientRect();
                    const selected = document.getElementById(host.getAttribute('aria-activedescendant'));
                    const row = selected?.getBoundingClientRect();
                    return {top: rect.top, bottom: rect.bottom, height: rect.height,
                        hostTop: hostRect.top, viewport: innerHeight, count: list.querySelectorAll('[data-index]').length,
                        loading: !!list.querySelector('.mention-loading'), selected: selected?.dataset.index,
                        selectedVisible: !!row && row.top >= rect.top - 1 && row.bottom <= rect.bottom + 1,
                        focused: document.activeElement === host, calls: window.__calls};
                `);
                const fits = (state, above) => state && state.top >= 9 && state.bottom <= state.viewport - 9 &&
                    (above ? state.bottom >= state.hostTop - 2 && state.bottom <= state.hostTop + 10
                        : state.top >= state.hostTop + 15 && state.top <= state.hostTop + 35);
                const before = await waitFor(readGeometry, state => fits(state, initialAbove) &&
                    state.count === 2 && state.selected === '0', 'Initial pagination dropdown not anchored');
                await sendKeys('\uE015'); // ArrowDown requests the next page.
                const loading = await waitFor(readGeometry, state => fits(state, grownAbove) &&
                    state.loading && state.selected === '1', 'Growing loading row escaped its anchor');
                assert(loading.calls.length === 2 && loading.focused && loading.selectedVisible,
                    'Loading reposition interfered with selection: ' + JSON.stringify(loading));
                await execute('window.__finishPage()');
                const after = await waitFor(readGeometry, state => fits(state, fail ? initialAbove : grownAbove) &&
                    !state.loading && state.count === (fail ? 2 : 8) &&
                    state.selected === '1' && (!fail ||
                        (Math.abs(state.top - before.top) < 2 && Math.abs(state.bottom - before.bottom) < 2)),
                    'Settled page escaped its anchor');
                assert(after.calls.length === 2 && after.focused && after.selectedVisible,
                    'Page reposition interfered with selection: ' + JSON.stringify(after));
                if (fail) {
                    assert(Math.abs(after.top - before.top) < 2 && Math.abs(after.bottom - before.bottom) < 2,
                        'Failed page did not restore original geometry: ' + JSON.stringify({before, after}));
                } else {
                    for (let i = 0; i < 6; i++) await sendKeys('\uE015');
                    await waitFor(readGeometry, state => state?.selected === '7' && state.selectedVisible,
                        'Appended options could not be reached by keyboard');
                }
                await sendKeys('\uE007'); // Enter
                const mentions = await execute('return window.__instance.getMentions()');
                assert(mentions.length === 1 && String(mentions[0].id) === (fail ? '2' : '8'),
                    'Pagination reposition committed the wrong option: ' + JSON.stringify(mentions));
            } finally {
                await request(base + '/frame', 'POST', { id: null });
                await execute('arguments[0].remove();', [frame]);
            }
        }
    }

    // The full token participates in wrapping and bidi layout. Compare the
    // dropdown with a native full-text Range, and first verify that the actual
    // textarea's native pointer hit at that glyph identifies its trigger.
    await request(base + '/url', 'POST', { url: fixtureUrl });
    const textareaAnchorCases = [
        { label: 'plain control', width: 260, sizing: 'content-box', border: 2 },
        { label: 'thick border-box', width: 260, sizing: 'border-box', border: 12 },
        { label: 'wrap whole token', width: 180, sizing: 'content-box', border: 2 },
        { label: 'border-box wrap', width: 232, sizing: 'border-box', border: 12 },
        { label: 'scaled ancestor', width: 260, sizing: 'content-box', border: 2, scale: '.65,1.3' },
        { label: 'zoomed ancestor', width: 260, sizing: 'content-box', border: 2, zoom: '.8' },
        { label: 'RTL mixed text', width: 260, sizing: 'content-box', border: 6, direction: 'rtl' },
        { label: 'nowrap horizontal scroll', width: 160, sizing: 'content-box', border: 3, nowrap: true },
        { label: 'wrapped vertical scroll', width: 180, sizing: 'content-box', border: 3, verticalScroll: true },
    ];
    for (const scenario of textareaAnchorCases) {
        const anchor = await execute(`
            const scenario = arguments[0];
            const wrapper = document.createElement('div');
            wrapper.style.cssText = 'position:absolute;left:100px;top:80px;transform-origin:top left';
            if (scenario.scale) wrapper.style.transform = 'scale(' + scenario.scale + ')';
            if (scenario.zoom) wrapper.style.zoom = scenario.zoom;
            const host = document.createElement('textarea');
            const reference = document.createElement('div');
            const css = 'display:block;position:absolute;left:0;top:0;width:' + scenario.width +
                'px;height:' + (scenario.verticalScroll ? 90 : 150) + 'px;box-sizing:' + scenario.sizing +
                ';font:20px/32px monospace;letter-spacing:0;word-spacing:0;padding:13px 15px;border:' +
                scenario.border + 'px solid black;margin:0;text-align:start;direction:' +
                (scenario.direction || 'ltr') + ';resize:none;white-space:' + (scenario.nowrap ? 'pre' : 'pre-wrap') +
                ';overflow-wrap:break-word;overflow:' + (scenario.nowrap || scenario.verticalScroll ? 'auto' : 'hidden');
            host.style.cssText = css;
            reference.style.cssText = css + ';visibility:hidden;pointer-events:none';
            if (scenario.nowrap) host.wrap = 'off';
            const value = scenario.direction === 'rtl' ? 'אאאאאאאאאא @alice' : scenario.nowrap
                ? 'abcdefghij abcdefghij @alice' : scenario.verticalScroll
                    ? ['first line', 'second line', 'third line', 'abcdefghij @alice'].join(String.fromCharCode(10)) : 'abcdefghij @alice';
            host.value = reference.textContent = value;
            wrapper.append(host, reference);
            document.body.append(wrapper);
            if (scenario.nowrap) host.scrollLeft = host.scrollWidth - host.clientWidth;
            if (scenario.verticalScroll) host.scrollTop = host.scrollHeight - host.clientHeight;
            const offset = value.indexOf('@');
            const readAnchor = () => {
                // Match the native scroll position before reading the independently laid out glyph.
                reference.scrollLeft = host.scrollLeft;
                reference.scrollTop = host.scrollTop;
                const range = document.createRange();
                range.setStart(reference.firstChild, offset);
                range.setEnd(reference.firstChild, offset + 1);
                const glyph = range.getBoundingClientRect();
                return { left: glyph.left, top: glyph.top, right: glyph.right, bottom: glyph.bottom,
                    offset, scrollLeft: host.scrollLeft, scrollTop: host.scrollTop,
                    hostWidth: host.clientWidth, referenceWidth: reference.clientWidth };
            };
            window.__anchorFixture = { wrapper, host, readAnchor };
            return readAnchor();
        `, [scenario]);
        try {
            assert(Math.abs(anchor.hostWidth - anchor.referenceWidth) <= 1,
                'Independent textarea reference width differs: ' + JSON.stringify({ scenario, anchor }));
            assert(!scenario.nowrap || anchor.scrollLeft > 0, 'Horizontal scroll fixture did not scroll');
            assert(!scenario.verticalScroll || anchor.scrollTop > 0, 'Vertical scroll fixture did not scroll');
            const x = Math.round(anchor.left + (anchor.right - anchor.left) * .2);
            const y = Math.round((anchor.top + anchor.bottom) / 2);
            await request(base + '/actions', 'POST', { actions: [{ type: 'pointer', id: 'mouse',
                parameters: { pointerType: 'mouse' }, actions: [
                    { type: 'pointerMove', origin: 'viewport', duration: 0, x, y },
                    { type: 'pointerDown', button: 0 }, { type: 'pointerUp', button: 0 },
                ] }] });
            const native = await execute('return window.__anchorFixture.host.selectionStart;');
            assert(native === anchor.offset || native === anchor.offset + 1,
                'Native textarea click did not identify trigger: ' + JSON.stringify({ scenario, anchor, native }));
            await execute(`
                const { host } = window.__anchorFixture;
                host.focus();
                host.setSelectionRange(host.value.length, host.value.length);
                host.scrollLeft = arguments[0];
                host.scrollTop = arguments[1];
                window.__instance = new MentionJS(host, { debounceDelay: 0,
                    searchFunction: async () => [{ id: 1, name: 'Alice' }] });
                host.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: 'e' }));
            `, [anchor.scrollLeft, anchor.scrollTop]);
            const geometry = await waitFor(() => execute(`
                const list = document.querySelector('.mention-dropdown.active');
                if (!list || getComputedStyle(list).opacity !== '1') return null;
                const rect = list.getBoundingClientRect();
                return { left: rect.left, top: rect.top, anchor: window.__anchorFixture.readAnchor() };
            `), Boolean, 'Textarea anchor dropdown did not open: ' + scenario.label);
            assert(Math.abs(geometry.left - geometry.anchor.left) < 3 &&
                Math.abs(geometry.top - geometry.anchor.bottom) < 3,
                'Textarea dropdown is not at the rendered trigger (' + scenario.label + '): ' + JSON.stringify(geometry));
        } finally {
            await execute(`
                window.__instance?.destroy();
                window.__anchorFixture.wrapper.remove();
                delete window.__anchorFixture;
            `);
        }
    }

    // A resize of the editing host can wrap the trigger without a scroll,
    // window resize, input or selection change. Measure the live glyph and
    // use the actual textarea resize grip in both directions.
    for (const sizing of ['content-box', 'border-box']) {
        await execute(`
            const sizing = arguments[0];
            const host = document.createElement('textarea');
            host.style.cssText = 'display:block;position:absolute;left:40px;top:80px;width:180px;height:120px;' +
                'font:20px/26px monospace;white-space:pre-wrap;overflow-wrap:break-word;padding:4px;' +
                'border:2px solid black;resize:both;overflow:auto;box-sizing:' + sizing;
            document.body.append(host);
            host.value = 'abcdefghijk @alice';
            host.focus(); host.setSelectionRange(host.value.length, host.value.length);
            const state = window.__resizeAnchor = { host, queries: [] };
            state.instance = new MentionJS(host, { debounceDelay: 0,
                searchFunction: async query => { state.queries.push(query); return [{ id: 1, name: 'Alice' }]; } });
            state.read = () => {
                const rect = host.getBoundingClientRect();
                const reference = document.createElement('div');
                reference.style.cssText = 'position:fixed;visibility:hidden;left:' + rect.left + 'px;top:' + rect.top +
                    'px;width:' + (host.clientWidth - 8) + 'px;box-sizing:content-box;font:20px/26px monospace;' +
                    'white-space:pre-wrap;overflow-wrap:break-word;padding:4px;border:2px solid transparent';
                reference.textContent = host.value;
                document.body.append(reference);
                const range = document.createRange(), start = host.value.indexOf('@');
                range.setStart(reference.firstChild, start); range.setEnd(reference.firstChild, start + 1);
                const glyph = range.getBoundingClientRect(); reference.remove();
                const list = document.querySelector('.mention-dropdown.active');
                const dropdown = list?.getBoundingClientRect();
                return { width: rect.width, right: rect.right, bottom: rect.bottom, glyphLeft: glyph.left,
                    glyphBottom: glyph.bottom, listLeft: dropdown?.left, listTop: dropdown?.top,
                    selection: [host.selectionStart, host.selectionEnd], queries: state.queries.slice(),
                    focus: document.activeElement === host };
            };
            host.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: 'e' }));
        `, [sizing]);
        const measure = () => execute('return window.__resizeAnchor.read()');
        const aligned = state => Math.abs(state.glyphLeft - state.listLeft) < 3 && Math.abs(state.glyphBottom - state.listTop) < 3;
        try {
            const before = await waitFor(measure, aligned, 'Initial resize fixture was not anchored');
            const dragGrip = async (position, delta) => {
                const x = Math.round(position.right - 4), y = Math.round(position.bottom - 4);
                await request(base + '/actions', 'POST', { actions: [{ type: 'pointer', id: 'mouse',
                    parameters: { pointerType: 'mouse' }, actions: [
                        { type: 'pointerMove', origin: 'viewport', duration: 0, x, y },
                        { type: 'pointerDown', button: 0 },
                        { type: 'pointerMove', origin: 'viewport', duration: 200, x: x + delta, y },
                        { type: 'pointerUp', button: 0 },
                    ] }] });
            };
            await dragGrip(before, 154);
            const widened = await waitFor(measure, state => state.width > before.width + 100 && aligned(state),
                'Textarea dropdown did not follow native widening (' + sizing + ')');
            assert(widened.glyphBottom < before.glyphBottom - 15 && widened.glyphLeft > before.glyphLeft + 100,
                'Native resizing fixture did not change the rendered line of the trigger');
            await dragGrip(widened, -154);
            const narrowed = await waitFor(measure, state => state.width < widened.width - 100 && aligned(state),
                'Textarea dropdown did not follow native narrowing (' + sizing + ')');
            assert(narrowed.glyphBottom > widened.glyphBottom + 15 && narrowed.focus &&
                JSON.stringify(narrowed.selection) === JSON.stringify(before.selection) &&
                JSON.stringify(narrowed.queries) === JSON.stringify(before.queries),
                'Resizing changed the token or performed a new search: ' + JSON.stringify(narrowed));
            await sendKeys('\uE007');
            assert((await execute('return window.__resizeAnchor.instance.getMentions()')).length === 1,
                'Resizing changed the selected mention');
        } finally {
            await execute('window.__resizeAnchor.instance.destroy(); window.__resizeAnchor.host.remove(); delete window.__resizeAnchor;');
        }
    }

    // The rich editor uses the same owned resize notification, but its
    // anchor is the live active mention span instead of a text mirror.
    await execute(`
        const host = document.createElement('div'); host.contentEditable = 'true';
        host.style.cssText = 'position:absolute;left:40px;top:80px;width:180px;height:120px;' +
            'font:20px/26px monospace;white-space:pre-wrap;overflow-wrap:break-word;padding:4px;border:2px solid black';
        host.textContent = 'abcdefghijk '; document.body.append(host); host.focus();
        window.getSelection().collapse(host.firstChild, host.firstChild.length);
        const state = window.__resizeRich = { host, queries: [] };
        state.instance = new MentionJS(host, { debounceDelay: 0,
            searchFunction: async query => { state.queries.push(query); return [{ id: 1, name: 'Alice' }]; } });
    `);
    try {
        await sendKeys('@alice');
        const measure = () => execute(`
            const state = window.__resizeRich, span = state.host.querySelector('span.mention.active');
            const list = document.querySelector('.mention-dropdown.active');
            if (!span || !list) return null;
            const anchor = span.getBoundingClientRect(), dropdown = list.getBoundingClientRect();
            const selection = window.getSelection();
            return { left: anchor.left, bottom: anchor.bottom, listLeft: dropdown.left, listTop: dropdown.top,
                width: state.host.getBoundingClientRect().width, queries: state.queries.slice(),
                text: state.host.textContent, offset: selection.anchorOffset, focus: document.activeElement === state.host };
        `);
        const aligned = state => state && Math.abs(state.left - state.listLeft) < 3 && Math.abs(state.bottom - state.listTop) < 3;
        const before = await waitFor(measure, state => aligned(state) && state.queries.at(-1) === 'alice', 'Rich resize fixture did not open');
        await execute("window.__resizeRich.host.style.width = '330px'");
        const after = await waitFor(measure, state => aligned(state) && state.width > before.width + 100, 'Rich dropdown did not follow host resizing');
        assert(after.left > before.left + 100 && after.bottom < before.bottom - 15 && after.focus &&
            after.text === before.text && after.offset === before.offset && JSON.stringify(after.queries) === JSON.stringify(before.queries),
            'Rich resizing changed the active selection or search: ' + JSON.stringify({ before, after }));
        await sendKeys('\uE007');
        assert((await execute('return window.__resizeRich.instance.getMentions()')).length === 1, 'Rich resizing changed selection');
    } finally {
        await execute('window.__resizeRich.instance.destroy(); window.__resizeRich.host.remove(); delete window.__resizeRich;');
    }

    // A native selection or programmatic input callback may replace the
    // instance on the same host. Retired cleanup must not reconcile the
    // replacement's tokens; live callbacks still invalidate edited tokens.
    for (const replacementTrigger of ['#', '@', null]) {
        for (const phase of ['selection-callback', 'selection-input', 'programmatic-input']) {
            await execute(`
                window.__instance?.destroy();
                const editor = document.getElementById('editor');
                editor.replaceChildren();
                editor.focus();
                window.getSelection().collapse(editor, 0);
                const replacementTrigger = arguments[0], phase = arguments[1];
                const state = window.__retiredEditor = { editor, inputs: 0, selections: [], replacement: null };
                const edit = () => {
                    if (replacementTrigger === null) {
                        editor.querySelector('[data-mention-id="1"]').textContent = '@Edited';
                        return;
                    }
                    if (state.replacement) return;
                    state.old.destroy();
                    editor.replaceChildren();
                    state.replacement = new MentionJS(editor, { trigger: replacementTrigger });
                    state.replacement.push({ id: 2, name: 'Bob' });
                    state.span = editor.querySelector('span.mention');
                    state.before = state.replacement.getMentions();
                };
                state.inputListener = () => {
                    if (!editor.querySelector('[data-mention-id="1"]')) return;
                    state.inputs++;
                    if (phase !== 'selection-callback') edit();
                };
                state.old = window.__instance = new MentionJS(editor, {
                    debounceDelay: 0,
                    searchFunction: async () => [{ id: 1, name: 'Alice' }],
                    emitInputOnProgrammaticChange: phase === 'programmatic-input',
                    onMentionSelect(data) {
                        state.selections.push(data);
                        if (phase === 'selection-callback') edit();
                    },
                });
                editor.addEventListener('input', state.inputListener);
                if (phase === 'programmatic-input') state.old.push({ id: 1, name: 'Alice' });
            `, [replacementTrigger, phase]);
            try {
                if (phase !== 'programmatic-input') {
                    await sendKeys('@');
                    await waitFor(() => execute('return document.querySelector(".mention-dropdown.active [role=option]")?.textContent'),
                        value => value?.includes('Alice'), 'Retired editor fixture did not open a suggestion');
                    await sendKeys('\uE007');
                }
                const result = await execute(`
                    const s = window.__retiredEditor;
                    return { inputs: s.inputs, selections: s.selections, before: s.before,
                        mentions: (s.replacement || s.old).getMentions(),
                        sameSpan: !!s.span && s.editor.querySelector('span.mention') === s.span,
                        spanText: s.editor.querySelector('span.mention')?.textContent ?? null,
                        text: s.editor.textContent };
                `);
                const label = String(replacementTrigger) + ' ' + phase;
                assert(result.inputs === 1, 'Committed input count changed (' + label + '): ' + JSON.stringify(result));
                assert(JSON.stringify(result.selections) === JSON.stringify(phase === 'programmatic-input' ? [] : [{ id: 1, name: 'Alice' }]),
                    'Selection callback delivery changed (' + label + '): ' + JSON.stringify(result));
                if (replacementTrigger === null) {
                    assert(result.mentions.length === 0 && result.spanText === null && result.text === '@Edited\u00A0',
                        'Live editor failed to reconcile an edited mention (' + label + '): ' + JSON.stringify(result));
                } else {
                    const expected = JSON.stringify([{ id: '2', name: 'Bob' }]);
                    assert(JSON.stringify(result.before) === expected && JSON.stringify(result.mentions) === expected &&
                        result.sameSpan && result.spanText === replacementTrigger + 'Bob',
                        'Retired editor corrupted a replacement token (' + label + '): ' + JSON.stringify(result));
                }
            } finally {
                await execute(`
                    const s = window.__retiredEditor;
                    s.editor.removeEventListener('input', s.inputListener);
                    s.replacement?.destroy();
                    s.old.destroy();
                    window.__instance = null;
                    delete window.__retiredEditor;
                `);
            }
        }
    }

    // Native textarea line endings define UTF-16 ranges, not the
    // provider's spelling of CR/LF. A real unrelated edit must keep the ID.
    for (const name of ['A😀 B', 'A😀\nB', 'A😀\rB', 'A😀\r\nB']) {
        for (const mode of ['push', 'select']) {
            const prefix = '😀 ', suffix = ', tail';
            const token = '@' + name.replace(/\r\n?/g, '\n');
            const record = { id: 'original', name, start: prefix.length, end: prefix.length + token.length };
            await execute(`
                const [name, mode, prefix, suffix] = arguments;
                const host = document.createElement('textarea');
                document.body.append(host);
                host.value = prefix + suffix;
                host.focus(); host.setSelectionRange(prefix.length, prefix.length);
                const state = window.__lineEndings = { host, selected: [], trusted: [] };
                const m = state.instance = new MentionJS(host, {
                    debounceDelay: 0,
                    searchFunction: async () => [{ id: 'original', name }],
                    onMentionSelect: value => state.selected.push(value),
                });
                host.addEventListener('input', event => { if (event.isTrusted) state.trusted.push(event.inputType); });
                if (mode === 'push') m.push({ id: 'original', name });
            `, [name, mode, prefix, suffix]);
            try {
                if (mode === 'select') {
                    await sendKeys('@');
                    await waitFor(() => execute('return !!document.querySelector(".mention-dropdown.active [data-index]")'),
                        Boolean, 'Textarea line-ending fixture did not open a suggestion');
                    await sendKeys('\uE007');
                }
                const committed = await execute(`
                    const s = window.__lineEndings, { host } = s;
                    const rows = s.instance.getMentions();
                    return { text: host.value, start: host.selectionStart, end: host.selectionEnd,
                        rows, selected: s.selected, slices: rows.map(r => host.value.slice(r.start, r.end)) };
                `);
                assert(committed.text === prefix + token + suffix &&
                    committed.start === record.end && committed.end === record.end &&
                    isDeepStrictEqual(committed.rows, [record]) &&
                    isDeepStrictEqual(committed.slices, [token]) &&
                    isDeepStrictEqual(committed.selected, mode === 'push' ? [] : [{ id: 'original', name }]),
                    'Textarea line-ending range/callback mismatch: ' + JSON.stringify({ mode, name, committed }));
                await execute(`
                    const { host } = window.__lineEndings;
                    host.setSelectionRange(host.value.length, host.value.length);
                `);
                await sendKeys('!');
                const next = await execute(`
                    const s = window.__lineEndings, { host } = s;
                    const afterEdit = s.instance.getMentions(), start = host.value.length;
                    s.instance.push({ id: 'next', name: 'Next' });
                    return { afterEdit, final: s.instance.getMentions(), text: host.value, start, trusted: s.trusted };
                `);
                assert(next.trusted.includes('insertText') &&
                    isDeepStrictEqual(next.afterEdit, [record]) &&
                    isDeepStrictEqual(next.final, [record,
                        { id: 'next', name: 'Next', start: next.start, end: next.start + 5 }]) &&
                    next.text.slice(record.start, record.end) === token,
                    'Textarea line-ending identity did not survive native edit and push: ' + JSON.stringify({ mode, name, next }));
            } finally {
                await execute(`
                    const s = window.__lineEndings; s.instance.destroy(); s.host.remove();
                    delete window.__lineEndings;
                `);
            }
        }
    }

    // A native edit next to a saved mention must not reactivate its old
    // trigger or cause Enter to overwrite following ordinary text.
    for (const [mode, spaces, punctuation] of [
        ['push', true, false], ['select', true, false], ['push', false, false],
        ['push', false, true], ['push', true, true], ['rich', true, false],
    ]) {
        await execute(`
            const [mode, spaces, punctuation] = arguments;
            const host = document.createElement(mode === 'rich' ? 'div' : 'textarea');
            if (mode === 'rich') host.contentEditable = 'true';
            else if (punctuation) host.value = ', tail';
            document.body.append(host); host.focus();
            if (mode !== 'rich') host.setSelectionRange(0, 0);
            const state = window.__committedQuery = { host, calls: [], selected: [], trusted: [] };
            const instance = state.instance = new MentionJS(host, {
                allowSpacesInQuery: spaces, debounceDelay: 0,
                searchFunction: async query => {
                    state.calls.push(query);
                    return [query === '' ? { id: 'saved', name: 'Alice' } : { id: 'new', name: 'New Person' }];
                },
                onMentionSelect: value => state.selected.push(value),
            });
            host.addEventListener('keydown', event => { if (event.isTrusted && event.key === 'Enter') state.trusted.push(event.defaultPrevented); });
            if (mode !== 'select') instance.push({ id: 'saved', name: 'Alice' });
        `, [mode, spaces, punctuation]);
        try {
            if (mode === 'select') {
                await sendKeys('@');
                await waitFor(() => execute('return !!document.querySelector(".mention-dropdown.active [data-index]")'),
                    Boolean, 'Committed-query fixture did not open initial suggestion');
                await sendKeys('\uE007');
            }
            await execute('window.__committedQuery.calls.length = 0; window.__committedQuery.selected.length = 0; window.__committedQuery.trusted.length = 0;');
            await sendKeys(punctuation ? 'x' : 'hello');
            await sleep(100);
            const before = await execute(`
                const s = window.__committedQuery, { host } = s;
                return { text: host.value ?? host.textContent, records: s.instance.getMentions(),
                    calls: s.calls.slice(), open: !!document.querySelector('.mention-dropdown.active') };
            `);
            const oldRecord = mode === 'rich' ? { id: 'saved', name: 'Alice' } : { id: 'saved', name: 'Alice', start: 0, end: 6 };
            assert(before.calls.length === 0 && !before.open && isDeepStrictEqual(before.records, [oldRecord]) &&
                before.text.replace(/\u00A0/g, ' ') === (punctuation ? '@Alicex, tail' : '@Alice hello'),
                'A committed trigger restarted search: ' + JSON.stringify({ mode, spaces, punctuation, before }));
            await sendKeys('\uE007');
            const after = await execute(`
                const s = window.__committedQuery, { host } = s;
                return { text: host.value ?? host.textContent, records: s.instance.getMentions(),
                    calls: s.calls.slice(), selected: s.selected.slice(), trusted: s.trusted.slice() };
            `);
            assert(after.calls.length === 0 && after.selected.length === 0 &&
                isDeepStrictEqual(after.records, [oldRecord]) &&
                isDeepStrictEqual(after.trusted, [false]) &&
                (mode === 'rich' ? after.text.replace(/\u00A0/g, ' ').startsWith('@Alice hello') :
                    after.text === (punctuation ? '@Alicex\n, tail' : '@Alice hello\n')),
                'Native Enter was consumed by a saved trigger: ' + JSON.stringify({ mode, spaces, punctuation, after }));
        } finally {
            await execute(`
                const s = window.__committedQuery; s.instance.destroy(); s.host.remove();
                delete window.__committedQuery;
            `);
        }
    }

    // Only the still-committed trigger is excluded. Both actual interior
    // mutation and a separate explicit trigger retain ordinary selection.
    for (const interior of [false, true]) {
        await execute(`
            const host = document.createElement('textarea'); document.body.append(host); host.focus();
            const state = window.__committedQuery = { host, calls: [] };
            state.instance = new MentionJS(host, {
                allowSpacesInQuery: true, debounceDelay: 0,
                searchFunction: async query => {
                    state.calls.push(query);
                    return [{ id: 'new', name: 'New Person' }];
                },
            });
            state.instance.push({ id: 'saved', name: 'Alice' });
            if (arguments[0]) host.setSelectionRange(3, 3);
        `, [interior]);
        try {
            await sendKeys(interior ? 'x' : '@N');
            await waitFor(() => execute('return !!document.querySelector(".mention-dropdown.active [data-index]")'),
                Boolean, 'Eligible mention query did not open after edit/new trigger');
            await sendKeys('\uE007');
            const accepted = await execute(`
                const s = window.__committedQuery;
                return { calls: s.calls, records: s.instance.getMentions() };
            `);
            const expected = interior ? [{ id: 'new', name: 'New Person', start: 0, end: 11 }] :
                [{ id: 'saved', name: 'Alice', start: 0, end: 6 }, { id: 'new', name: 'New Person', start: 7, end: 18 }];
            assert(accepted.calls.at(-1) === (interior ? 'Alx' : 'N') && isDeepStrictEqual(accepted.records, expected),
                'Valid query lost after committed-trigger guard: ' + JSON.stringify({ interior, accepted }));
        } finally {
            await execute(`
                const s = window.__committedQuery; s.instance.destroy(); s.host.remove();
                delete window.__committedQuery;
            `);
        }
    }

    // push() uses only an actively focused host selection. Clicking an
    // external action may leave a dormant editor range in the browser.
    for (const kind of ['textarea', 'rich']) for (const focused of [false, true]) for (const selected of [false, true]) {
        await execute(`
            const [kind, selected] = arguments;
            const host = document.createElement(kind === 'textarea' ? 'textarea' : 'div');
            host.style.cssText = 'display:block;width:300px;min-height:44px';
            if (kind === 'textarea') host.value = 'prefix tail';
            else { host.contentEditable = 'true'; host.textContent = 'prefix tail'; }
            const button = document.createElement('button'); button.textContent = 'Insert mention';
            const wrapper = document.createElement('section');
            wrapper.style.cssText = 'position:fixed;left:10px;top:10px;z-index:10000;background:white';
            wrapper.append(host, button); document.body.append(wrapper);
            const instance = new MentionJS(host);
            const state = window.__pushFocus = { host, button, wrapper, instance };
            const selectionOffsets = () => {
                if (kind === 'textarea') return [host.selectionStart, host.selectionEnd];
                const sel = window.getSelection();
                if (!sel.rangeCount) return null;
                const range = sel.getRangeAt(0);
                if (!host.contains(range.startContainer) || !host.contains(range.endContainer)) return null;
                const prefix = document.createRange(); prefix.selectNodeContents(host);
                prefix.setEnd(range.startContainer, range.startOffset);
                const start = prefix.toString().length;
                prefix.setEnd(range.endContainer, range.endOffset);
                return [start, prefix.toString().length];
            };
            state.read = () => ({ text: kind === 'textarea' ? host.value : host.textContent,
                hostFocused: document.activeElement === host, buttonFocused: document.activeElement === button,
                offsets: selectionOffsets(), mentions: instance.getMentions() });
            state.insert = event => {
                state.before = { ...state.read(), trusted: event?.isTrusted ?? false };
                instance.push({ id: 7, name: 'Alice' });
            };
            button.addEventListener('click', state.insert);
            host.focus();
            if (kind === 'textarea') host.setSelectionRange(0, selected ? 6 : 0);
            else {
                const range = document.createRange(); range.setStart(host.firstChild, 0); range.setEnd(host.firstChild, selected ? 6 : 0);
                const sel = window.getSelection(); sel.removeAllRanges(); sel.addRange(range);
            }
        `, [kind, selected]);
        try {
            const initial = await execute('return window.__pushFocus.read()');
            assert(initial.hostFocused && isDeepStrictEqual(initial.offsets, [0, selected ? 6 : 0]),
                'push focus fixture did not establish the active range: ' + JSON.stringify({ kind, focused, selected, initial }));
            if (focused) await execute('window.__pushFocus.insert()');
            else {
                const point = await execute(`
                    const r = window.__pushFocus.button.getBoundingClientRect();
                    return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
                `);
                await request(base + '/actions', 'POST', { actions: [{ type: 'pointer', id: 'mouse',
                    parameters: { pointerType: 'mouse' }, actions: [
                        { type: 'pointerMove', origin: 'viewport', duration: 0, ...point },
                        { type: 'pointerDown', button: 0 }, { type: 'pointerUp', button: 0 },
                    ] }] });
            }
            const observed = await execute('return { before: window.__pushFocus.before, after: window.__pushFocus.read() }');
            const { before, after } = observed;
            const expected = focused ? (selected ? '@Alice tail' : '@Alice prefix tail') : 'prefix tail@Alice ';
            const position = focused ? 7 : expected.length;
            const start = focused ? 0 : 'prefix tail'.length;
            const record = kind === 'textarea' ? { id: 7, name: 'Alice', start, end: start + 6 } : { id: '7', name: 'Alice' };
            assert(before.text === 'prefix tail' && before.hostFocused === focused && before.buttonFocused === !focused &&
                before.trusted === !focused && isDeepStrictEqual(before.offsets, [0, selected ? 6 : 0]),
                'push fixture did not retain the expected selection/focus: ' + JSON.stringify({ kind, focused, selected, before }));
            assert(after.text.replace(/\u00A0/g, ' ') === expected && after.hostFocused &&
                isDeepStrictEqual(after.offsets, [position, position]) && isDeepStrictEqual(after.mentions, [record]),
                'push used the wrong selection: ' + JSON.stringify({ kind, focused, selected, observed }));
        } finally {
            await execute('const s = window.__pushFocus; s.instance.destroy(); s.wrapper.remove(); delete window.__pushFocus;');
        }
    }
    console.log(`MentionJS ${BROWSER} ${BUNDLE} push focus: 8 native cases passed`);

    // A native readonly textarea can retain focus and the old caret.
    // Neither keyboard nor pointer selection may bypass its editability.
    for (const action of ['Enter', 'click']) {
        await execute(`
            const host = document.createElement('textarea');
            host.style.cssText = 'position:fixed;top:10px;left:10px;width:300px;min-height:44px;background:white';
            document.body.append(host);
            const state = window.__readonlyMention = { host, selected: [] };
            state.instance = new MentionJS(host, {
                debounceDelay: 0,
                searchFunction: async () => [{ id: 8, name: 'Alice' }],
                onMentionSelect: data => state.selected.push(data),
            });
            host.focus();
        `);
        try {
            await sendKeys('@');
            await waitFor(() => execute('return !!document.querySelector(".mention-dropdown.active [data-index]")'),
                Boolean, 'Readonly transition fixture did not open a dropdown');
            const retained = await execute(`
                const s = window.__readonlyMention; s.host.readOnly = true;
                return document.activeElement === s.host;
            `);
            assert(retained, 'Readonly textarea lost focus before the regression action');
            if (action === 'Enter') {
                await sendKeys('\uE007');
            } else {
                const point = await execute(`
                    const { x, y, width, height } = document.querySelector('.mention-dropdown [data-index]').getBoundingClientRect();
                    return { x: Math.round(x + width / 2), y: Math.round(y + height / 2) };
                `);
                await request(base + '/actions', 'POST', { actions: [{ type: 'pointer', id: 'mouse',
                    parameters: { pointerType: 'mouse' }, actions: [
                        { type: 'pointerMove', origin: 'viewport', duration: 0, ...point },
                        { type: 'pointerDown', button: 0 }, { type: 'pointerUp', button: 0 },
                    ] }] });
            }
            const result = await execute(`
                const s = window.__readonlyMention;
                return { value: s.host.value, mentions: s.instance.getMentions(), selected: s.selected,
                    dropdown: !!document.querySelector('.mention-dropdown') };
            `);
            assert(isDeepStrictEqual(result, { value: '@', mentions: [], selected: [], dropdown: false }),
                'Readonly suggestion changed the field: ' + JSON.stringify({ action, result }));
            await execute('const s = window.__readonlyMention; s.host.readOnly = false; s.host.focus(); s.host.setSelectionRange(1,1);');
            await sendKeys('A');
            await waitFor(() => execute('return !!document.querySelector(".mention-dropdown.active [data-index]")'),
                Boolean, 'Writable textarea did not recover autocomplete');
            await sendKeys('\uE007');
            assert(await execute('return window.__readonlyMention.host.value') === '@Alice ',
                'Writable textarea did not recover selection');
        } finally {
            await execute('const s = window.__readonlyMention; s.instance.destroy(); s.host.remove(); delete window.__readonlyMention;');
        }
    }
    console.log(`MentionJS ${BROWSER} ${BUNDLE} textarea editability: 2 native cases passed`);

    // A trigger-only token at the edge of inline formatting must leave
    // the same caret as an ordinary edit at its original DOM boundary.
    for (const [markup, prefix] of [
        ['<b>prefix </b>', 'prefix '],
        ['<strong><b>prefix </b></strong> tail', 'prefix '],
        ['before <strong></strong> tail', 'before '],
    ]) for (const key of ['\uE003', '\uE017']) {
        await execute(`
            const editor = document.createElement('div');
            editor.contentEditable = 'true';
            editor.style.cssText = 'position:fixed;top:10px;left:10px;width:300px;min-height:44px;background:white';
            document.body.append(editor);
            const state = window.__triggerDeleteCaret = { editor };
            state.reset = () => {
                editor.innerHTML = arguments[0];
                editor.focus();
                const parent = editor.querySelector('strong') || editor;
                const range = document.createRange();
                range.setStart(parent, parent.childNodes.length); range.collapse(true);
                const selection = window.getSelection();
                selection.removeAllRanges(); selection.addRange(range);
            };
            state.reset();
        `, [markup]);
        try {
            // Use a real native edit as the independent oracle, including
            // each engine's own whitespace/inline normalization on typing.
            await sendKeys('X');
            const baseline = await execute('return window.__triggerDeleteCaret.editor.innerHTML');
            await execute(`
                const s = window.__triggerDeleteCaret;
                s.reset();
                s.instance = new MentionJS(s.editor, { debounceDelay: 0, searchFunction: async () => [] });
            `);
            await sendKeys('@');
            await waitFor(() => execute('return !!window.__triggerDeleteCaret.editor.querySelector("span.mention.active")'),
                Boolean, 'Trigger-delete fixture did not create an active span');
            if (key === '\uE017') await execute(`
                const token = window.__triggerDeleteCaret.editor.querySelector('span.mention');
                const range = document.createRange(); range.setStart(token.firstChild, 0); range.collapse(true);
                const selection = window.getSelection(); selection.removeAllRanges(); selection.addRange(range);
            `);
            await sendKeys(key);
            const removed = await execute(`
                const s = window.__triggerDeleteCaret, selection = window.getSelection();
                const prefix = document.createRange(); prefix.selectNodeContents(s.editor);
                prefix.setEnd(selection.anchorNode, selection.anchorOffset);
                return { html: s.editor.innerHTML, prefix: prefix.toString(),
                    collapsed: selection.isCollapsed, mentions: s.instance.getMentions() };
            `);
            assert(isDeepStrictEqual(removed, { html: markup, prefix, collapsed: true, mentions: [] }),
                'Trigger removal changed its caret: ' + JSON.stringify({ markup, prefix, key, removed }));
            await sendKeys('X');
            const typed = await execute('return window.__triggerDeleteCaret.editor.innerHTML');
            assert(typed === baseline,
                'Typing after trigger deletion diverged from native editing: ' + JSON.stringify({ markup, key, baseline, typed }));
        } finally {
            await execute('const s = window.__triggerDeleteCaret; s.instance?.destroy(); s.editor.remove(); delete window.__triggerDeleteCaret;');
        }
    }
    console.log(`MentionJS ${BROWSER} ${BUNDLE} trigger deletion caret: 6 native cases passed`);

    // A selected portion of a saved mention is an ordinary native edit.
    // The host can cancel beforeinput; successful edits must retain native
    // paragraph/BR structure and retire only the selected mention identity.
    for (const [key, inputType] of [['\uE007', 'insertParagraph'], ['\uE008\uE007\uE000', 'insertLineBreak']])
    for (const cancel of [false, true]) {
        const original = '<span class="mention" data-mention-id="same" data-mention-name="Alice">@Alice</span> tail <span class="mention" data-mention-id="same" data-mention-name="Alice">@Alice</span>';
        await execute(`
            const editor = document.createElement('div');
            editor.contentEditable = 'true';
            editor.style.cssText = 'position:fixed;top:10px;left:10px;width:300px;min-height:44px;background:white';
            editor.innerHTML = arguments[0];
            document.body.append(editor);
            const state = window.__selectedLineBreak = { editor, events: [] };
            state.instance = new MentionJS(editor);
            const cancel = arguments[1];
            editor.addEventListener('beforeinput', event => {
                state.events.push(['before', event.inputType, event.defaultPrevented, event.isTrusted]);
                if (cancel) event.preventDefault();
            });
            editor.addEventListener('input', event => state.events.push(['input', event.inputType, event.isTrusted]));
            editor.focus();
            const text = editor.querySelector('span.mention').firstChild;
            const selection = window.getSelection(), range = document.createRange();
            range.setStart(text, 2); range.setEnd(text, 4);
            selection.removeAllRanges(); selection.addRange(range);
        `, [original, cancel]);
        try {
            await sendKeys(key);
            const actual = await execute(`
                const s = window.__selectedLineBreak;
                return { html: s.editor.innerHTML, text: s.editor.textContent,
                    mentions: s.instance.getMentions(), stamps: s.editor.querySelectorAll('[data-mention-id]').length,
                    breaks: s.editor.querySelectorAll('br').length, events: s.events,
                    selection: window.getSelection().toString() };
            `);
            const expectedEvents = [['before', inputType, false, true]];
            if (!cancel) expectedEvents.push(['input', inputType, true]);
            assert(isDeepStrictEqual(actual.events, expectedEvents),
                'Selected line break did not follow native cancellation/input: ' + JSON.stringify({ inputType, cancel, actual }));
            if (cancel) {
                assert(actual.html === original && actual.stamps === 2 && actual.selection === 'li',
                    'Canceled selected line break changed the saved mentions: ' + JSON.stringify(actual));
            } else {
                assert(actual.text === '@Ace tail @Alice' && actual.stamps === 1 &&
                    isDeepStrictEqual(actual.mentions, [{ id: 'same', name: 'Alice' }]) &&
                    (inputType !== 'insertLineBreak' || actual.breaks > 0),
                    'Selected line break damaged text, layout, or another mention: ' + JSON.stringify(actual));
            }
        } finally {
            await execute('const s = window.__selectedLineBreak; s.instance.destroy(); s.editor.remove(); delete window.__selectedLineBreak;');
        }
    }
    console.log(`MentionJS ${BROWSER} ${BUNDLE} selected native line breaks: 4 cases passed`);

    // Silent value assignments and native form resets precede the next
    // real beforeinput. Retyping removed text must never resurrect its ID.
    for (const mode of ['assignment', 'form-reset', 'untouched-prefix']) {
        await execute(`
            const form = document.createElement('form'), editor = document.createElement('textarea');
            form.style.cssText = 'position:fixed;top:10px;left:10px;background:white';
            editor.style.cssText = 'width:300px;min-height:44px';
            editor.defaultValue = '@Alic @Bob ';
            form.append(editor); document.body.append(form);
            const state = window.__silentBase = { form, editor, events: [] };
            state.instance = new MentionJS(editor);
            editor.focus(); editor.setSelectionRange(0, editor.value.length);
            state.instance.push({ id: 1, name: 'Alice' });
            state.instance.push({ id: 2, name: 'Bob' });
            if (arguments[0] === 'assignment') editor.value = '@Alic @Bob ';
            else if (arguments[0] === 'form-reset') form.reset();
            else editor.value = 'new @Alice @Bob ';
            if (arguments[0] === 'untouched-prefix') editor.setSelectionRange(0, 4);
            else editor.setSelectionRange(5, 5);
            // Do not call getMentions() until after the native edit.
            editor.addEventListener('beforeinput', event => state.events.push([event.inputType, event.isTrusted]));
        `, [mode]);
        try {
            await sendKeys(mode === 'untouched-prefix' ? '\uE003' : 'e');
            const actual = await execute(`
                const s = window.__silentBase;
                return { value: s.editor.value, mentions: s.instance.getMentions(), events: s.events };
            `);
            const bob = { id: 2, name: 'Bob', start: 7, end: 11 };
            const records = mode === 'untouched-prefix'
                ? [{ id: 1, name: 'Alice', start: 0, end: 6 }, bob] : [bob];
            const type = mode === 'untouched-prefix' ? 'deleteContentBackward' : 'insertText';
            assert(isDeepStrictEqual(actual, { value: '@Alice @Bob ', mentions: records, events: [[type, true]] }),
                'Silent host edit restored the wrong mention identity: ' + JSON.stringify({ mode, actual }));
        } finally {
            await execute('const s = window.__silentBase; s.instance.destroy(); s.form.remove(); delete window.__silentBase;');
        }
    }
    console.log(`MentionJS ${BROWSER} ${BUNDLE} silent textarea baseline: 3 native cases passed`);

    if (BROWSER === 'chrome') {
        // A custom grapheme trigger can itself be entered using an IME.
        // Begin search only after the actual composition has committed.
        const cdp = (cmd, params) => request(base + '/goog/cdp/execute', 'POST', { cmd, params });
        for (const kind of ['textarea', 'rich']) for (const [trigger, scenario] of [
            ['@', 'commit'], ['石', 'commit'], ['💬', 'commit'],
            ['@', 'mid-word'], ['@', 'cancel'],
        ]) {
            await execute(`
                const [kind, trigger, scenario] = arguments;
                const host = document.createElement(kind === 'textarea' ? 'textarea' : 'div');
                if (kind === 'rich') host.contentEditable = 'true';
                host.style.cssText = 'position:fixed;top:10px;left:10px;width:300px;min-height:44px;background:white';
                document.body.append(host);
                const state = window.__initialImeTrigger = { host, queries: [], events: [] };
                state.instance = new MentionJS(host, {
                    trigger, debounceDelay: 0,
                    searchFunction: async query => { state.queries.push(query); return [{ id: 1, name: 'Alice' }]; },
                });
                host.addEventListener('input', event => state.events.push([event.inputType, event.isComposing, event.isTrusted]));
                host.focus();
                if (scenario === 'mid-word') {
                    if (kind === 'textarea') { host.value = 'word'; host.setSelectionRange(4,4); }
                    else { host.textContent = 'word'; window.getSelection().collapse(host.firstChild, 4); }
                }
            `, [kind, trigger, scenario]);
            try {
                await cdp('Input.imeSetComposition', {
                    text: trigger, selectionStart: trigger.length, selectionEnd: trigger.length,
                });
                await sleep(50);
                const draft = await execute(`
                    const s = window.__initialImeTrigger;
                    return { queries: s.queries, dropdown: !!document.querySelector('.mention-dropdown') };
                `);
                assert(!draft.dropdown && draft.queries.length === 0,
                    'Provisional initial trigger opened a search: ' + JSON.stringify({ kind, trigger, draft }));
                if (scenario === 'cancel') {
                    await cdp('Input.imeSetComposition', { text: '', selectionStart: 0, selectionEnd: 0 });
                } else await cdp('Input.insertText', { text: trigger });

                if (scenario === 'commit') {
                    await waitFor(() => execute('return !!document.querySelector(".mention-dropdown.active [data-index]")'),
                        Boolean, 'Committed initial IME trigger did not open suggestions');
                    const query = await execute('return window.__initialImeTrigger.queries');
                    assert(isDeepStrictEqual(query, ['']), 'Committed trigger searched more than once: ' + JSON.stringify(query));
                    await sendKeys('\uE007');
                    const accepted = await execute('return window.__initialImeTrigger.instance.getMentions()');
                    assert(accepted.length === 1 && accepted[0].name === 'Alice',
                        'Committed IME trigger did not produce the chosen mention');
                } else {
                    await sleep(50);
                    const result = await execute(`
                        const s = window.__initialImeTrigger;
                        return { queries: s.queries, dropdown: !!document.querySelector('.mention-dropdown'),
                            mentions: s.instance.getMentions() };
                    `);
                    assert(isDeepStrictEqual(result, { queries: [], dropdown: false, mentions: [] }),
                        'Canceled or mid-word trigger opened suggestions: ' + JSON.stringify({ kind, trigger, scenario, result }));
                }
                const events = await execute('return window.__initialImeTrigger.events');
                assert(events.some(([type, composing, trusted]) => type === 'insertCompositionText' && composing && trusted),
                    'IME initial trigger did not exercise a native composition input');
            } finally {
                await execute('const s = window.__initialImeTrigger; s.instance.destroy(); s.host.remove(); delete window.__initialImeTrigger;');
            }
        }
        console.log(`MentionJS ${BROWSER} ${BUNDLE} initial IME trigger: 10 native cases passed`);
    }

    // Root zoom/axis scaling changes the absolute coordinate space of
    // both the textarea mirror and the body-attached dropdown.
    const scaledRootCases = [
        { body: 'position:relative;margin:30px;zoom:.8', width:960,height:720,x:100,y:80 },
        { body: 'position:relative;margin:30px;zoom:1.25', width:960,height:720,x:100,y:80 },
        { body: 'margin:30px;transform:scale(.8);transform-origin:top left', width:960,height:720,x:100,y:80 },
        { body: 'margin:30px;transform:scale(1.25,.8);transform-origin:top left', width:960,height:720,x:100,y:80 },
        { html: 'zoom:.8',body:'position:relative;margin:30px',width:960,height:720,x:100,y:80 },
        { html: 'zoom:1.25',body:'position:relative;margin:30px',width:960,height:720,x:100,y:80 },
        { body: 'position:relative;margin:10px;zoom:1.5',width:280,height:260,x:90,y:130,above:true },
        { body: 'margin:10px;transform:scale(1.25,1.3);transform-origin:top left',width:280,height:260,x:110,y:150,above:true },
        { body: 'position:relative;margin:25px;zoom:1.25',width:480,height:360,x:120,y:350,scroll:220,above:true },
        { body: 'margin:25px;transform:scale(.8,1.2);transform-origin:top left',width:480,height:360,x:120,y:350,scroll:220,above:true },
        { html:'zoom:.8',body:'position:relative;margin:30px',width:640,height:480,x:100,y:80,host:'transform:scale(.9,1.2);transform-origin:top left' },
        { body:'margin:30px;transform:scale(1.25,.8);transform-origin:top left',width:640,height:480,x:100,y:80,host:'transform:scale(.9,1.2);transform-origin:top left' },
    ];
    let rootGeometryChecks = 0;
    for (const kind of ['textarea', 'rich']) for (const scenario of scaledRootCases) {
        const supported = await execute('return CSS.supports("zoom", ".8")');
        if (!supported && ((scenario.html || '').includes('zoom:') || scenario.body.includes('zoom:'))) continue;
        const frame = await execute(`
            const [kind, scenario] = arguments;
            const frame = document.createElement('iframe');
            frame.style.cssText = 'display:block;border:0;width:' + scenario.width + 'px;height:' + scenario.height + 'px';
            const host = kind === 'textarea' ? '<textarea id="host"></textarea>'
                : '<div id="host" contenteditable="true">prefix </div>';
            frame.srcdoc = '<!doctype html><html style="' + (scenario.html || '') + '"><head><meta charset="utf-8"><link rel="stylesheet" href="' +
                document.querySelector('link').href + '"></head><body style="height:1200px;' + scenario.body + '">' +
                '<style>#host,#reference{position:absolute;box-sizing:border-box;left:' + scenario.x + 'px;top:' + scenario.y +
                'px;width:200px;height:40px;font:20px/30px monospace;padding:0;border:0;margin:0;resize:none;overflow:hidden;white-space:pre-wrap;' +
                (scenario.host || '') + '}</style>' + host + '<div id="reference" style="visibility:hidden">prefix @</div>' +
                '<script src="' + document.querySelector('script[src]').src + '"><\/script></body></html>';
            document.body.append(frame);
            return frame;
        `, [kind, scenario]);
        await request(base + '/frame', 'POST', { id: frame });
        try {
            await waitFor(() => execute('return typeof window.MentionJS'),
                value => value === 'function', 'Scaled root fixture did not load');
            await execute(`
                const host = document.getElementById('host');
                host.focus({preventScroll:true});
                if (host.tagName === 'TEXTAREA') {
                    host.value = 'prefix '; host.setSelectionRange(7,7);
                } else window.getSelection().collapse(host.firstChild,7);
                window.scrollTo(0, arguments[0]);
                window.__instance = new MentionJS(host, { debounceDelay: 0,
                    searchFunction: async () => Array.from({length:10}, (_,i) => ({id:i,name:'Alice '+i})) });
            `, [scenario.scroll || 0]);
            await sendKeys('@');
            const geometry = await waitFor(() => execute(`
                const list = document.querySelector('.mention-dropdown.active');
                if (!list || getComputedStyle(list).opacity !== '1') return null;
                const host = document.getElementById('host');
                let anchor;
                if (host.tagName === 'TEXTAREA') {
                    // Independent inline glyph reference with identical
                    // authored layout dimensions and ancestor transforms.
                    const range = document.createRange(), reference = document.getElementById('reference');
                    range.setStart(reference.firstChild,7); range.setEnd(reference.firstChild,8);
                    anchor = range.getBoundingClientRect();
                } else anchor = host.querySelector('span.mention').getBoundingClientRect();
                const box = list.getBoundingClientRect();
                return { anchor: {left:anchor.left,top:anchor.top,bottom:anchor.bottom},
                    box: {left:box.left,top:box.top,right:box.right,bottom:box.bottom,width:box.width},
                    width:innerWidth,height:innerHeight };
            `), Boolean, 'Scaled root suggestions did not become visible');
            const { anchor, box, width, height } = geometry;
            const x = Math.max(10, Math.min(anchor.left, width - 10 - box.width));
            const alignedY = scenario.above ? Math.abs(box.bottom - anchor.top) : Math.abs(box.top - anchor.bottom);
            assert(Math.abs(box.left - x) < 3 && alignedY < 3 &&
                box.left >= 9 && box.right <= width - 9 && box.top >= 9 && box.bottom <= height - 9,
                'Scaled root anchor/clamp mismatch: ' + JSON.stringify({kind,scenario,geometry}));
            rootGeometryChecks++;
            await execute('window.__instance.destroy()');
        } finally {
            await request(base + '/frame', 'POST', { id: null });
            await execute('arguments[0].remove();', [frame]);
        }
    }
    console.log(`MentionJS ${BROWSER} ${BUNDLE} scaled root anchor: ${rootGeometryChecks} native cases passed`);

    // Equivalent collapsed caret representations immediately before a
    // committed mention must place the same new line before that mention.
    let savedBoundaryChecks = 0;
    for (const boundary of ['outside', 'span', 'text'])
    for (const [key, inputType] of [['\uE007', 'insertParagraph'], ['\uE008\uE007\uE000', 'insertLineBreak']])
    for (const cancel of [false, true]) {
        await request(base + '/url', 'POST', { url: fixtureUrl });
        const initial = await execute(`
            const editor = document.getElementById('editor');
            editor.style.cssText = 'width:400px;line-height:24px;font-size:16px';
            const state = window.__savedBoundary = {editor, events:[]};
            state.instance = new MentionJS(editor);
            editor.focus();
            state.instance.push({id:'preserved',name:'Bob'});
            const span = editor.querySelector('span.mention');
            state.span = span;
            editor.addEventListener('beforeinput', event => {
                state.events.push(['before',event.inputType,event.isTrusted]);
                if (arguments[1]) event.preventDefault();
            }, {capture:true});
            editor.addEventListener('input', event => state.events.push(['input',event.inputType]));
            const range = document.createRange(), selection = window.getSelection();
            if (arguments[0] === 'outside') range.setStartBefore(span);
            else range.setStart(arguments[0] === 'span' ? span : span.firstChild,0);
            range.collapse(true); selection.removeAllRanges(); selection.addRange(range);
            return {html:editor.innerHTML, top:span.getBoundingClientRect().top};
        `, [boundary,cancel]);
        await sendKeys(key);
        const actual = await execute(`
            const {editor,span,instance,events} = window.__savedBoundary;
            const selection = window.getSelection();
            return {html:editor.innerHTML, top:span.getBoundingClientRect().top,
                before:span.previousSibling?.nodeName ?? null, same:editor.querySelector('span.mention') === span,
                collapsed:selection.isCollapsed, mentions:instance.getMentions(), events};
        `);
        const expectedEvents = [['before', inputType, true]];
        if (!cancel) expectedEvents.push(['input', inputType]);
        assert(actual.same && actual.collapsed &&
            isDeepStrictEqual(actual.mentions,[{id:'preserved',name:'Bob'}]) &&
            isDeepStrictEqual(actual.events,expectedEvents) &&
            (cancel ? actual.html === initial.html && actual.top === initial.top :
                actual.before === 'BR' && Math.abs(actual.top-initial.top-24) < 1),
            'Saved mention start line-break boundary mismatch: ' + JSON.stringify({boundary,inputType,cancel,initial,actual}));
        await execute('window.__savedBoundary.instance.destroy()');
        savedBoundaryChecks++;
    }
    console.log(`MentionJS ${BROWSER} ${BUNDLE} saved mention start line breaks: ${savedBoundaryChecks} native cases passed`);

    // A tabindex keeps a rich host focused when contenteditable is switched
    // off. Native autocomplete must not bypass that editability transition.
    let richEditabilityChecks = 0;
    for (const stage of ['Enter', 'click', 'pending', 'render', 'pagination']) {
        await request(base + '/url', 'POST', { url: fixtureUrl });
        await execute(`
            const host = document.getElementById('editor');
            host.tabIndex = 0;
            host.style.cssText = 'width:300px;min-height:44px;background:white';
            const s = window.__richEditable = {host, selected:[], calls:0, stage:arguments[0], recovered:false};
            const result = () => ({items:[{id:'bob',name:'Bob'}],nextPageUrl:'next'});
            s.instance = new MentionJS(host, {
                debounceDelay:0,
                searchFunction: () => {
                    s.calls++;
                    if (s.stage === 'pending' && !s.recovered) return new Promise(resolve => {s.resolve = () => resolve(result());});
                    return Promise.resolve(result());
                },
                renderItem: s.stage === 'render' ? () => {
                    if (!s.recovered) host.contentEditable = 'false';
                    const row = document.createElement('div'); row.textContent = 'Bob'; return row;
                } : null,
                onMentionSelect: data => s.selected.push(data),
            });
            host.focus();
        `, [stage]);
        await sendKeys('@');
        if (stage === 'pending') {
            await waitFor(() => execute('return typeof window.__richEditable.resolve === "function"'), Boolean, 'Rich pending search missing');
            await execute('const s = window.__richEditable; s.host.contentEditable = "false"; s.resolve();');
            await sleep(100);
        } else if (stage === 'render') {
            await waitFor(() => execute('return window.__richEditable.host.contentEditable === "false"'), Boolean, 'Rich custom renderer did not change editability');
        } else {
            await waitFor(() => execute('return !!document.querySelector(".mention-dropdown.active [data-index]")'), Boolean, 'Rich editor did not open suggestions');
            await execute('window.__richEditable.host.contentEditable = "false"');
        }
        assert(await execute('return document.activeElement === window.__richEditable.host'),
            'Focusable rich host unexpectedly blurred, not the retained-caret scenario');
        if (stage === 'Enter' || stage === 'pagination') {
            await sendKeys(stage === 'Enter' ? '\uE007' : '\uE015');
        } else if (stage === 'click') {
            const point = await execute(`
                const row = document.querySelector('.mention-dropdown [data-index]');
                if (!row) return null;
                const {x,y,width,height} = row.getBoundingClientRect();
                return {x:Math.round(x+width/2),y:Math.round(y+height/2)};
            `);
            if (point) await request(base + '/actions', 'POST', { actions: [{ type:'pointer', id:'mouse',
                parameters:{pointerType:'mouse'}, actions:[{type:'pointerMove',origin:'viewport',duration:0,...point},
                    {type:'pointerDown',button:0},{type:'pointerUp',button:0}] }] });
        }
        const result = await execute(`
            const s = window.__richEditable;
            return {text:s.host.textContent, mentions:s.instance.getMentions(), selected:s.selected,
                calls:s.calls, dropdown:!!document.querySelector('.mention-dropdown'), editable:s.host.isContentEditable};
        `);
        assert(isDeepStrictEqual(result, {text:'@',mentions:[],selected:[],calls:1,dropdown:false,editable:false}),
            'Non-editable rich host got autocomplete results or edits: ' + JSON.stringify({stage,result}));
        await execute(`
            const s = window.__richEditable;
            s.instance.clear(); s.recovered = true;
            s.host.contentEditable = 'true'; s.host.focus();
            const range = document.createRange(), selection = window.getSelection();
            range.setStart(s.host,0); range.collapse(true); selection.removeAllRanges(); selection.addRange(range);
        `);
        await sendKeys('@');
        await waitFor(() => execute('return !!document.querySelector(".mention-dropdown.active [data-index]")'), Boolean, 'Re-enabled rich editor did not recover suggestions');
        await sendKeys('\uE007');
        assert(isDeepStrictEqual(await execute('return window.__richEditable.instance.getMentions()'), [{id:'bob',name:'Bob'}]),
            'Re-enabled rich editor did not recover selection');
        await execute('window.__richEditable.instance.destroy()');
        richEditabilityChecks++;
    }
    console.log(`MentionJS ${BROWSER} ${BUNDLE} rich editability: ${richEditabilityChecks} native cases passed`);

    // Actual keyboard clipboard operations on synthetic local fixture text.
    // Chromium can target an inline descendant for native beforeinput even
    // when the collapsed Range sits outside a committed span. Keep native
    // formatting, cancellation and Undo/Redo, never absorb the pasted text.
    // This trusted clipboard transport is locally qualified on Chrome only.
    if (BROWSER === 'chrome') {
        let adjacentPasteChecks = 0;
        for (const boundary of ['outside-before','inside-start','after-before-space','inside-end','between-two','wrapped-before','wrapped-after'])
        for (const format of ['plain','rich'])
        for (const cancel of [false,true]) {
            await request(base + '/url', 'POST', {url:fixtureUrl});
            const initial = await execute(`
                const [boundary,format,cancel] = arguments;
                const host = document.getElementById('editor');
                host.style.cssText = 'width:500px;min-height:60px;font-size:16px';
                const state = window.__adjacentPaste = {host,events:[]};
                state.instance = new MentionJS(host,{debounceDelay:0,searchFunction:async()=>[]});
                host.focus(); state.instance.push({id:'b',name:'Bob'});
                const span = state.span = host.querySelector('span.mention');
                if (boundary === 'between-two') {
                    const second = document.createElement('span'); second.className = 'mention';
                    second.dataset.mentionId = 'a'; second.dataset.mentionName = 'Alice'; second.textContent = '@Alice';
                    span.after(second);
                } else if (boundary.startsWith('wrapped')) {
                    const wrapper = document.createElement('em'); span.before(wrapper); wrapper.append(span);
                }
                const original = {text:host.textContent,html:host.innerHTML,mentions:state.instance.getMentions()};
                for (const name of ['paste','beforeinput','input']) host.addEventListener(name,event=>{
                    state.events.push([name,event.inputType || null,event.isTrusted]);
                    if (cancel && name === 'beforeinput' && event.inputType === 'insertFromPaste') event.preventDefault();
                },{capture:true});
                const donor = document.createElement(format === 'plain' ? 'textarea' : 'div');
                document.body.append(donor);
                if (format === 'plain') {donor.value = 'X'; donor.focus(); donor.select();}
                else {donor.contentEditable = 'true'; donor.innerHTML = '<b>X</b>'; donor.focus(); window.getSelection().selectAllChildren(donor);}
                return original;
            `,[boundary,format,cancel]);
            await sendKeys('\uE009c\uE000');
            await execute(`
                const {host,span} = window.__adjacentPaste;
                host.focus(); const range = document.createRange(), selection = window.getSelection();
                switch (arguments[0]) {
                    case 'outside-before': range.setStartBefore(span); break;
                    case 'inside-start': range.setStart(span.firstChild,0); break;
                    case 'inside-end': range.setStart(span.firstChild,span.textContent.length); break;
                    case 'wrapped-before': range.setStartBefore(span.parentNode); break;
                    case 'wrapped-after': range.setStartAfter(span.parentNode); break;
                    default: range.setStartAfter(span);
                }
                range.collapse(true); selection.removeAllRanges(); selection.addRange(range);
            `,[boundary]);
            await sendKeys('\uE009v\uE000');
            const snapshot = () => execute(`
                const {host,span,instance,events} = window.__adjacentPaste;
                return {text:host.textContent,html:host.innerHTML,mentions:instance.getMentions(),events,
                    same:host.querySelector('span.mention') === span,
                    locked:host.querySelectorAll('span.mention[contenteditable="FALSE"]').length,
                    formatted:!!host.querySelector('b')};
            `);
            const actual = await waitFor(snapshot, value=>value.events.some(e=>e[0] === 'beforeinput') && value.locked===0,
                'Native clipboard paste did not settle');
            const expected = cancel ? initial.text : ['outside-before','inside-start','wrapped-before'].includes(boundary)
                ? 'X'+initial.text : initial.text.slice(0,4)+'X'+initial.text.slice(4);
            const expectedEvents = [['paste',null,true],['beforeinput','insertFromPaste',true]];
            if (!cancel) expectedEvents.push(['input','insertFromPaste',true]);
            assert(actual.same && actual.text === expected && isDeepStrictEqual(actual.mentions,initial.mentions) &&
                isDeepStrictEqual(actual.events,expectedEvents) &&
                (cancel ? actual.html === initial.html : format === 'plain' || actual.formatted),
                'Native adjacent paste changed an untouched mention, formatting or cancellation: ' + JSON.stringify({boundary,format,cancel,initial,actual}));
            if (!cancel) {
                await sendKeys('\uE009z\uE000');
                const undone = await snapshot();
                await sendKeys('\uE009\uE008z\uE000');
                const redone = await snapshot();
                assert(undone.text === initial.text && undone.locked === 0 && undone.same &&
                    redone.text === expected && redone.locked === 0 && redone.same &&
                    isDeepStrictEqual(undone.mentions,initial.mentions) && isDeepStrictEqual(redone.mentions,initial.mentions) &&
                    (format === 'plain' || redone.formatted),
                    'Native adjacent paste Undo/Redo changed committed mention identity: ' + JSON.stringify({boundary,format,undone,redone}));
            }
            await execute('window.__adjacentPaste.instance.destroy()');
            adjacentPasteChecks++;
        }
        console.log(`MentionJS ${BROWSER} ${BUNDLE} adjacent native paste: ${adjacentPasteChecks} cases passed`);
    }


    // A native Promise has already assimilated a provider's result. Forward
    // valid settled arrays and page objects through the cancellation/debounce
    // bridge without probing their nonthenable accessor a second time.
    let settledProviderChecks = 0;
    for (const editor of ['textarea', 'editor'])
    for (const shape of ['array', 'object'])
    for (const phase of ['initial', 'nonempty', 'continuation']) {
        await request(base + '/url', 'POST', {url:fixtureUrl});
        await execute(`
            const [editor,shape,phase] = arguments;
            const host = document.getElementById(editor);
            host.focus();
            const s = window.__settledProvider = {host,reads:0,calls:[],selected:[],warnings:[]};
            console.warn = (...args) => s.warnings.push(String(args[0]));
            s.instance = new MentionJS(host,{
                debounceDelay:0,
                searchFunction(query,page) {
                    s.calls.push([query,page]);
                    const guarded = phase === 'initial' ||
                        (phase === 'nonempty' && query === 'b') ||
                        (phase === 'continuation' && page === 'next');
                    if (!guarded) return Promise.resolve({
                        items:[{id:'alice',name:'Alice'}],
                        nextPageUrl:phase === 'continuation' ? 'next' : null,
                    });
                    const items = [{id:'bob',name:'Bob'}];
                    const result = shape === 'array' ? items : {items,nextPageUrl:null};
                    Object.defineProperty(result,'then',{get(){
                        if (++s.reads === 1) return undefined;
                        throw new Error('fulfilled search result re-inspected');
                    }});
                    return Promise.resolve(result);
                },
                onMentionSelect:item => s.selected.push(item),
            });
        `,[editor,shape,phase]);
        await sendKeys('@');
        if (phase !== 'initial') {
            await waitFor(() => execute('return document.querySelector(".mention-dropdown.active [role=option]")?.textContent'),
                value => value?.includes('Alice'), 'Initial provider row did not appear');
            await sendKeys(phase === 'nonempty' ? 'b' : '\uE015');
        }
        await waitFor(() => execute('return [...document.querySelectorAll(".mention-dropdown.active [role=option]")].some(row=>row.textContent.includes("Bob"))'),
            Boolean,'Already fulfilled provider data was not rendered');
        if (phase === 'continuation') await sendKeys('\uE015');
        await sendKeys('\uE007');
        const result = await execute(`
            const s = window.__settledProvider;
            return {reads:s.reads,calls:s.calls,selected:s.selected,warnings:s.warnings,
                text:s.host.value ?? s.host.textContent, mentions:s.instance.getMentions()};
        `);
        const calls = phase === 'initial' ? [['',null]] : phase === 'nonempty' ? [['',null],['b',null]] : [['',null],['','next']];
        const saved = editor === 'textarea' ? {id:'bob',name:'Bob',start:0,end:4} : {id:'bob',name:'Bob'};
        assert(result.reads === 1 && result.warnings.length === 0 &&
            isDeepStrictEqual(result.calls,calls) && isDeepStrictEqual(result.selected,[{id:'bob',name:'Bob'}]) &&
            isDeepStrictEqual(result.mentions,[saved]) && result.text.replaceAll('\u00a0',' ') === '@Bob ',
            'Settled provider result was not forwarded unchanged: ' + JSON.stringify({editor,shape,phase,result}));
        await execute('window.__settledProvider.instance.destroy()');
        settledProviderChecks++;
    }
    console.log(`MentionJS ${BROWSER} ${BUNDLE} settled provider data: ${settledProviderChecks} native cases passed`);

    // Selection callbacks have no meaningful fulfilled value. Observe a
    // rejection without forwarding a successful result through another Promise.
    let settledSelectionChecks = 0;
    for (const editor of ['textarea', 'editor'])
    for (const kind of ['promise', 'thenable', 'foreign', 'foreign-rejected']) {
        await request(base + '/url', 'POST', {url:fixtureUrl});
        await execute(`
            const [editor,kind] = arguments;
            const host = document.getElementById(editor);
            host.focus();
            const s = window.__settledSelection = {host,reads:0,selected:[],warnings:[],unhandled:[]};
            window.addEventListener('unhandledrejection', event => {
                s.unhandled.push(String(event.reason));
                event.preventDefault();
            });
            console.warn = (...args) => s.warnings.push(String(args[0]));
            let PromiseClass = Promise;
            if (kind.startsWith('foreign')) {
                const frame = document.createElement('iframe');
                frame.style.display = 'none';
                document.body.appendChild(frame);
                PromiseClass = frame.contentWindow.Promise;
                if (PromiseClass === Promise) throw new Error('Second Promise realm not available');
                frame.contentWindow.addEventListener('unhandledrejection', event => {
                    s.unhandled.push(String(event.reason));
                    event.preventDefault();
                });
            }
            s.instance = new MentionJS(host,{
                debounceDelay:0,
                searchFunction:async () => [{id:'bob',name:'Bob'}],
                onMentionSelect(item) {
                    s.selected.push(item);
                    if (kind === 'foreign-rejected') return PromiseClass.reject(new Error('selection persistence unavailable'));
                    const value = {saved:true};
                    Object.defineProperty(value,'then',{get(){
                        if (++s.reads === 1) return undefined;
                        throw new Error('fulfilled selection callback re-inspected');
                    }});
                    return kind === 'thenable' ? {then(resolve){resolve(value)}} : PromiseClass.resolve(value);
                },
            });
        `,[editor,kind]);
        await sendKeys('@');
        await waitFor(() => execute('return !!document.querySelector(".mention-dropdown.active [role=option]")'),
            Boolean,'Selection callback fixture did not render');
        await sendKeys('\uE007');
        await sleep(100);
        const result = await execute(`
            const s = window.__settledSelection;
            return {reads:s.reads,selected:s.selected,warnings:s.warnings,unhandled:s.unhandled,
                text:s.host.value ?? s.host.textContent,mentions:s.instance.getMentions()};
        `);
        const saved = editor === 'textarea' ? {id:'bob',name:'Bob',start:0,end:4} : {id:'bob',name:'Bob'};
        const rejected = kind === 'foreign-rejected';
        const warnings = rejected ? ['MentionJS: onMentionSelect failed'] : [];
        assert(result.reads === (rejected ? 0 : 1) && isDeepStrictEqual(result.warnings,warnings) &&
            result.unhandled.length === 0 &&
            isDeepStrictEqual(result.selected,[{id:'bob',name:'Bob'}]) &&
            isDeepStrictEqual(result.mentions,[saved]) && result.text.replaceAll('\u00a0',' ') === '@Bob ',
            'Selection callback fulfillment escaped its observation boundary: ' + JSON.stringify({editor,kind,result}));
        await execute('window.__settledSelection.instance.destroy()');
        settledSelectionChecks++;
    }
    console.log(`MentionJS ${BROWSER} ${BUNDLE} settled selection callback: ${settledSelectionChecks} native cases passed`);

    // Host warning hooks may return a Promise. Discard both settlements
    // without forwarding successful logging data into another Promise.
    let settledWarningChecks = 0;
    for (const editor of ['textarea', 'editor'])
    for (const source of ['provider', 'renderer'])
    for (const kind of ['promise', 'thenable']) {
        await request(base + '/url', 'POST', {url:fixtureUrl});
        await execute(`
            const [editor,source,kind] = arguments;
            const host = document.getElementById(editor);
            host.focus();
            const s = window.__settledWarning = {host,reads:0,selected:[],warnings:[],unhandled:[]};
            window.addEventListener('unhandledrejection', event => {
                s.unhandled.push(String(event.reason));
                event.preventDefault();
            });
            console.warn = (...args) => {
                s.warnings.push(String(args[0]));
                const value = {accepted:true};
                Object.defineProperty(value,'then',{get(){
                    if (++s.reads === 1) return undefined;
                    throw new Error('fulfilled logger result re-inspected');
                }});
                return kind === 'promise' ? Promise.resolve(value) : {then(resolve){resolve(value)}};
            };
            let first = true;
            s.instance = new MentionJS(host,{
                debounceDelay:0,
                searchFunction:async () => {
                    if (source === 'provider' && first) { first = false; throw new Error('provider offline'); }
                    return [{id:'bob',name:'Bob'}];
                },
                renderItem:source === 'renderer' ? () => {
                    if (first) { first = false; throw new Error('renderer unavailable'); }
                    return null;
                } : null,
                onMentionSelect:item => s.selected.push(item),
            });
        `,[editor,source,kind]);
        await sendKeys('@');
        await waitFor(() => execute('return window.__settledWarning.warnings.length'), n=>n===1,'Warning was not reported');
        await sleep(100);
        if (source === 'provider') {
            assert(!await execute('return !!document.querySelector(".mention-dropdown.active")'),
                'Failed provider left its dropdown open');
            await execute('window.__settledWarning.instance.clear()');
            await sendKeys('@b');
        }
        await waitFor(() => execute('return !!document.querySelector(".mention-dropdown.active [role=option]")'),
            Boolean,'Healthy suggestion or default rendering did not recover');
        await sendKeys('\uE007');
        const result = await execute(`
            const s = window.__settledWarning;
            return {reads:s.reads,selected:s.selected,warnings:s.warnings,unhandled:s.unhandled,
                text:s.host.value ?? s.host.textContent,mentions:s.instance.getMentions()};
        `);
        const saved = editor === 'textarea' ? {id:'bob',name:'Bob',start:0,end:4} : {id:'bob',name:'Bob'};
        const expected = source === 'provider' ? 'MentionJS: search failed' : 'MentionJS: renderItem failed';
        assert(result.reads === 1 && isDeepStrictEqual(result.warnings,[expected]) && result.unhandled.length === 0 &&
            isDeepStrictEqual(result.selected,[{id:'bob',name:'Bob'}]) &&
            isDeepStrictEqual(result.mentions,[saved]) && result.text.replaceAll('\u00a0',' ') === '@Bob ',
            'Logger fulfillment escaped its observation boundary: ' + JSON.stringify({editor,source,kind,result}));
        await execute('window.__settledWarning.instance.destroy()');
        settledWarningChecks++;
    }
    console.log(`MentionJS ${BROWSER} ${BUNDLE} settled warning callback: ${settledWarningChecks} native cases passed`);

    // Native internal drag combines two disjoint edits into one history
    // transaction. Preserve untouched textarea mentions on Undo/Redo.
    if (BROWSER === 'chrome') {
        let dragHistoryChecks = 0;
        for (const word of ['alpha','middle','omega']) {
            await request(base + '/url','POST',{url:fixtureUrl});
            const points = await execute(`
                const word = arguments[0], host = document.getElementById('textarea');
                document.getElementById('editor').style.display = 'none';
                host.style.cssText = 'display:block;width:480px;height:80px;font:20px/32px monospace;padding:10px;border:1px solid;white-space:pre-wrap;';
                host.value = 'alpha middle omega';
                host.focus();
                host.setSelectionRange(6,6);
                const s = window.__dragHistory = {host,events:[]};
                s.instance = new MentionJS(host,{debounceDelay:0,searchFunction:async()=>[]});
                s.instance.push({id:'bob',name:'Bob'});
                const next = host.value.indexOf('omega');
                host.setSelectionRange(next,next);
                s.instance.push({id:'eve',name:'Eve'});
                for(const type of ['dragstart','drop','dragend','input'])host.addEventListener(type,event=>
                    s.events.push({type:event.type,input:event.inputType??null,trusted:event.isTrusted}));
                const pos = host.value.indexOf(word);
                host.setSelectionRange(pos,pos+word.length);
                const rect=host.getBoundingClientRect(),style=getComputedStyle(host);
                const canvas=document.createElement('canvas'),ctx=canvas.getContext('2d');
                ctx.font=style.font;
                const left=rect.left+host.clientLeft+parseFloat(style.paddingLeft);
                const y=Math.round(rect.top+host.clientTop+parseFloat(style.paddingTop)+16);
                return {from:{x:Math.round(left+ctx.measureText(host.value.slice(0,pos+2)).width),y},
                    to:{x:Math.round(word==='omega'?left+1:left+ctx.measureText(host.value).width+8),y}};
            `,[word]);
            const dx = points.to.x > points.from.x ? 20 : -20;
            await request(base + '/actions','POST',{actions:[{type:'pointer',id:'mouse',
                parameters:{pointerType:'mouse'},actions:[
                    {type:'pointerMove',origin:'viewport',duration:0,...points.from},
                    {type:'pointerDown',button:0},
                    {type:'pointerMove',origin:'viewport',duration:80,x:points.from.x+dx,y:points.from.y},
                    {type:'pause',duration:80},
                    {type:'pointerMove',origin:'viewport',duration:150,...points.to},
                    {type:'pause',duration:80},
                    {type:'pointerUp',button:0},
                ]}]});
            const read = () => execute(`
                const s=window.__dragHistory;
                return {text:s.host.value,mentions:s.instance.getMentions(),events:s.events};
            `);
            const before = 'alpha @Bob middle @Eve omega';
            const after = {alpha:' @Bob middle @Eve omegaalpha',middle:'alpha @Bob  @Eve omegamiddle',
                omega:'omegaalpha @Bob middle @Eve '}[word];
            const valid = state => isDeepStrictEqual(state.mentions,['Bob','Eve'].map(name=>({
                id:name.toLowerCase(),name,start:state.text.indexOf('@'+name),end:state.text.indexOf('@'+name)+name.length+1,
            })));
            const moved = await waitFor(read,state=>state.text===after && state.events.some(e=>e.type==='dragend'&&e.trusted),
                'Native selected text did not move');
            assert(valid(moved),'Internal move discarded unrelated saved mentions: '+JSON.stringify(moved));
            await sendKeys('\uE009z\uE000');
            const undone = await waitFor(read,state=>state.text===before,'Native drag undo did not restore original text');
            await sendKeys('\uE009\uE008z\uE000');
            const redone = await waitFor(read,state=>state.text===after,'Native drag redo did not restore moved text');
            const inputTypes=redone.events.filter(e=>e.type==='input'&&e.trusted).map(e=>e.input);
            assert(valid(undone)&&valid(redone)&&
                isDeepStrictEqual(inputTypes,['deleteByDrag','insertFromDrop','historyUndo','historyRedo']),
                'Native drag history discarded unaffected mentions: '+JSON.stringify({word,moved,undone,redone}));
            await execute('window.__dragHistory.instance.destroy()');
            dragHistoryChecks++;
        }
        console.log(`MentionJS ${BROWSER} ${BUNDLE} native drag history: ${dragHistoryChecks} cases passed`);
    }

    // A native insertion at the boundary of a hyperlink may escape the
    // anchor. Autocomplete must follow that caret rather than splitting the
    // trigger and query across the link. Mid-link insertions remain linked.
    if (BROWSER === 'chrome') {
        let linkBoundaryChecks = 0;
        for (const position of ['leading','trailing','nested-leading','nested-trailing','empty-leading','empty-trailing','element-leading','element-trailing','middle','parent']) {
            for (const commit of ['keyboard','pointer']) {
                const initialize = async library => {
                    await request(base + '/url','POST',{url:fixtureUrl});
                    await execute(`
                        const position=arguments[0], library=arguments[1], host=document.getElementById('editor');
                        document.getElementById('textarea').style.display='none';
                        host.style.cssText='display:block;width:550px;min-height:180px;font:20px/32px monospace;white-space:pre-wrap;';
                        const text=position==='middle'?'hello ,tail':'hello ';
                        const markup=position.startsWith('nested')?'<strong>'+text+'</strong>':text;
                        host.innerHTML='<span><span class="mention" data-mention-id="bob" data-mention-name="Bob">@Bob</span> </span>'+
                            '<a id="link" href="#local" title="keep">'+markup+'</a>'+
                            '<span> after <span class="mention" data-mention-id="dana" data-mention-name="Dana">@Dana</span></span>';
                        host.focus();
                        const link=host.querySelector('a');
                        const textNode=position.startsWith('nested')?link.firstChild.firstChild:link.firstChild;
                        if(position.startsWith('empty')||position.startsWith('element'))
                            link.insertBefore(document.createTextNode(''),position.endsWith('leading')?textNode:null);
                        getSelection().collapse(position==='parent'?host:position.startsWith('element')?link:textNode,
                            position==='parent'?2:position.startsWith('element')?1:position.endsWith('leading')?0:6);
                        const s=window.__linkBoundary={host,link,queries:[],selected:[],events:[]};
                        host.addEventListener('beforeinput',e=>s.events.push({data:e.data,trusted:e.isTrusted}));
                        if(library)s.instance=new MentionJS(host,{debounceDelay:0,
                            searchFunction:async query=>{s.queries.push(query);return [{id:'carl',name:'Carl'}]},
                            onMentionSelect:data=>s.selected.push(data)});
                    `,[position,library]);
                };
                const read=()=>execute(`
                    const s=window.__linkBoundary,sel=getSelection(),prefix=document.createRange();
                    prefix.selectNodeContents(s.host);prefix.setEnd(sel.anchorNode,sel.anchorOffset);
                    return {text:s.host.textContent,link:s.link.textContent,href:s.link.getAttribute('href'),
                        title:s.link.title,prefix:prefix.toString(),queries:s.queries,selected:s.selected,
                        mentions:s.instance?.getMentions()??[],events:s.events,focused:document.activeElement===s.host};
                `);
                const normalize=text=>text.replaceAll('\u00a0',' ');
                await initialize(false);
                await sendKeys('@Ca');
                const native=await read();
                await initialize(true);
                await sendKeys('@Ca');
                const typed=await waitFor(read,state=>state.queries.includes('Ca'),
                    'Native hyperlink boundary lost the active query: '+position);
                await waitFor(()=>execute('return !!document.querySelector(".mention-dropdown.active [data-index]")'),
                    Boolean,'Hyperlink boundary suggestions unavailable');
                assert(['text','link','prefix'].every(key=>normalize(typed[key])===normalize(native[key])) &&
                    typed.events.some(e=>e.data==='@'&&e.trusted),
                    'Trigger did not follow native hyperlink placement: '+JSON.stringify({position,native,typed}));
                if(commit==='keyboard')await sendKeys('\uE007');
                else {
                    const point=await execute(`
                        const {x,y,width,height}=document.querySelector('.mention-dropdown.active [data-index]').getBoundingClientRect();
                        return {x:Math.round(x+width/2),y:Math.round(y+height/2)};
                    `);
                    await request(base+'/actions','POST',{actions:[{type:'pointer',id:'mouse',parameters:{pointerType:'mouse'},
                        actions:[{type:'pointerMove',origin:'viewport',duration:0,...point},
                            {type:'pointerDown',button:0},{type:'pointerUp',button:0}]}]});
                }
                const saved=await waitFor(read,state=>state.selected.length===1,'Hyperlink mention did not commit');
                const mentions=[{id:'bob',name:'Bob'},{id:'carl',name:'Carl'},{id:'dana',name:'Dana'}];
                const expected=normalize(native.text).replace('@Ca','@Carl');
                assert(isDeepStrictEqual(saved.mentions,mentions)&&isDeepStrictEqual(saved.selected,[mentions[1]])&&
                    saved.focused&&saved.href==='#local'&&saved.title==='keep'&&
                    normalize(saved.link)===normalize(native.link).replace('@Ca','@Carl')&&
                    [expected,expected.replace('@Carlhello','@Carl hello')].includes(normalize(saved.text)),
                    'Hyperlink commit changed surrounding content: '+JSON.stringify({position,commit,native,saved}));
                await sendKeys('X');
                const after=await read(),before=normalize(saved.text),i=normalize(saved.prefix).length;
                assert(normalize(after.text)===before.slice(0,i)+'X'+before.slice(i)&&
                    isDeepStrictEqual(after.mentions,mentions)&&after.href==='#local',
                    'Subsequent native edit lost hyperlink or mention metadata: '+JSON.stringify(after));
                await execute('window.__linkBoundary.instance.destroy()');
                linkBoundaryChecks++;
            }
        }
        console.log(`MentionJS ${BROWSER} ${BUNDLE} native hyperlink boundaries: ${linkBoundaryChecks} cases passed`);
    }

    // A native undo of a precisely selected deletion can reinsert visible
    // text identical to a remaining mention. Preserve only the untouched ID.
    if (BROWSER === 'chrome') {
        let selectionDeleteHistoryChecks=0;
        for(const target of ['first','second']){
            for(const key of ['\uE003','\uE017']){
                await request(base+'/url','POST',{url:fixtureUrl});
                await execute(`
                    const host=document.getElementById('textarea'), start=arguments[0]==='first'?0:7;
                    host.focus();
                    const s=window.__selectionDeleteHistory={host,events:[]};
                    s.instance=new MentionJS(host,{debounceDelay:0,searchFunction:async()=>[]});
                    s.instance.push({id:'first',name:'Alice'});
                    s.instance.push({id:'second',name:'Alice'});
                    host.setSelectionRange(start,start+7);
                    host.addEventListener('input',event=>s.events.push({type:event.inputType,trusted:event.isTrusted}));
                `,[target]);
                const read=()=>execute(`
                    const s=window.__selectionDeleteHistory;
                    return {text:s.host.value,mentions:s.instance.getMentions(),events:s.events,
                        selection:[s.host.selectionStart,s.host.selectionEnd]};
                `);
                await sendKeys(key);
                const deleted=await waitFor(read,s=>s.text==='@Alice ','Selected duplicate token deletion did not occur');
                const survivor=target==='first'?'second':'first',start=target==='first'?0:7;
                const mention=offset=>({id:survivor,name:'Alice',start:offset,end:offset+6});
                assert(isDeepStrictEqual(deleted.mentions,[mention(0)]),'Selected deletion lost untouched ID: '+JSON.stringify(deleted));
                for(let round=0;round<2;round++){
                    await sendKeys('\uE009z\uE000');
                    const undone=await waitFor(read,s=>s.text==='@Alice @Alice ','Native selection undo did not restore original text');
                    await sendKeys('\uE009\uE008z\uE000');
                    const redone=await waitFor(read,s=>s.text==='@Alice ','Native selection redo did not restore deletion');
                    assert(isDeepStrictEqual(undone.selection,[start,start+7])&&isDeepStrictEqual(redone.selection,[start,start])&&
                        isDeepStrictEqual(undone.mentions,[mention(target==='first'?7:0)])&&
                        isDeepStrictEqual(redone.mentions,[mention(0)])&&
                        isDeepStrictEqual(redone.events.filter(e=>e.trusted).slice(-2).map(e=>e.type),['historyUndo','historyRedo']),
                        'Selected deletion history retired or reassigned untouched ID: '+JSON.stringify({target,round,undone,redone}));
                }
                await execute('window.__selectionDeleteHistory.instance.destroy()');
                selectionDeleteHistoryChecks++;
            }
        }
        console.log(`MentionJS ${BROWSER} ${BUNDLE} native selected deletion history: ${selectionDeleteHistoryChecks} cases passed`);
    }

    // A custom row's native image can gain intrinsic dimensions after the
    // popup is already positioned. Resize the visible box without displacing
    // its caret anchor or leaving its selected row inaccessible.
    if (BROWSER==='chrome') {
        // The capped case needs more room above the caret than the 250px
        // reserved below it. Headless Chrome can default to a 437px viewport.
        await request(base+'/window/rect','POST',{width:1000,height:800});
        let lateRowChecks=0;
        for(const editor of ['textarea','editor']){
            for(const position of ['above','below','capped','right']){
                await request(base+'/url','POST',{url:fixtureUrl});
                await execute(`
                    const [editor,position]=arguments,host=document.getElementById(editor);
                    document.getElementById(editor==='textarea'?'editor':'textarea').style.display='none';
                    const top=position==='above'?innerHeight-55:position==='capped'?innerHeight-250:70;
                    const left=position==='right'?innerWidth-55:15;
                    host.style.cssText='position:absolute;display:block;box-sizing:border-box;font:18px/22px monospace;white-space:pre-wrap;padding:4px;border:1px solid;top:'+top+'px;left:'+left+'px;height:40px;width:'+(position==='right'?50:360)+'px';
                    host.focus();
                    const s=window.__lateRow={host,load:[],calls:[],selected:[],resizeErrors:[]};
                    window.addEventListener('error',e=>{if(e.message.includes('ResizeObserver'))s.resizeErrors.push(e.message)});
                    s.instance=new MentionJS(host,{debounceDelay:0,
                        searchFunction:async query=>{s.calls.push(query);return query==='Ca'?[{id:'carl',name:'Carl'}]:[]},
                        renderItem(data){
                            const row=document.createElement('div'),label=document.createElement('span'),img=document.createElement('img');
                            label.textContent=data.name;img.alt='';img.style.cssText='flex-shrink:0;max-width:'+(position==='right'?320:140)+'px';
                            if(position==='capped'){
                                const bottom=editor==='textarea'?host.getBoundingClientRect().top+26:
                                    host.querySelector('span.mention.active').getBoundingClientRect().bottom;
                                row.style.cssText='box-sizing:border-box;min-height:'+Math.max(0,Math.floor(innerHeight-10-bottom-4)-1)+'px';
                            }
                            img.addEventListener('load',event=>s.load.push({trusted:event.isTrusted,width:img.naturalWidth,height:img.naturalHeight}));
                            row.append(label,img);return row;
                        },
                        onMentionSelect:data=>s.selected.push(data),
                    });
                `,[editor,position]);
                await sendKeys('@Ca');
                const read=()=>execute(`
                    const s=window.__lateRow,list=document.querySelector('.mention-dropdown.active'),rect=list?.getBoundingClientRect(),host=s.host.getBoundingClientRect(),img=list?.querySelector('[data-index] img');
                    return {rect:rect&&{top:rect.top,bottom:rect.bottom,left:rect.left,right:rect.right,height:rect.height,width:rect.width},
                        opacity:list&&getComputedStyle(list).opacity,hostTop:host.top,viewportHeight:innerHeight,viewportWidth:innerWidth,
                        active:s.host.getAttribute('aria-activedescendant'),load:s.load,calls:s.calls,selected:s.selected,resizeErrors:s.resizeErrors,
                        mentions:s.instance.getMentions(),natural:img?.naturalHeight,focused:document.activeElement===s.host};
                `);
                const initial=await waitFor(read,r=>r?.rect&&r.opacity==='1'&&r.active,'Initial custom row unavailable');
                const aligned=(r,above)=>r.rect.top>=9&&r.rect.bottom<=r.viewportHeight-9&&r.rect.left>=9&&r.rect.right<=r.viewportWidth-9&&
                    (above?r.rect.bottom<=r.hostTop+10:r.rect.top>=r.hostTop+15);
                assert(aligned(initial,position==='above'),'Initial dynamic row not anchored: '+JSON.stringify(initial));
                if(position==='capped')assert(Math.abs(initial.rect.bottom-(initial.viewportHeight-10))<2,'Initial row did not fill below cap');
                const [width,height]=position==='right'?[320,80]:position==='capped'?[140,300]:[140,190];
                await execute(`
                    const [width,height]=arguments,img=document.querySelector('.mention-dropdown.active [data-index] img');
                    img.src='data:image/svg+xml,'+encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="'+width+'" height="'+height+'"><rect width="100%" height="100%" fill="#4285f4"/></svg>');
                `,[width,height]);
                const grown=await waitFor(read,r=>r.natural===height&&r.load.length===1&&aligned(r,['above','capped'].includes(position))&&r.rect.height>initial.rect.height,
                    'Late custom image escaped anchored popup: '+position);
                assert(grown.load[0].trusted&&grown.active===initial.active&&isDeepStrictEqual(grown.calls,initial.calls)&&grown.resizeErrors.length===0,
                    'Late resize restarted query or changed the selected row: '+JSON.stringify(grown));
                if(position==='right')assert(grown.rect.width>initial.rect.width&&grown.rect.left<initial.rect.left,'Late width growth did not clamp');
                if(position==='above'||position==='below'){
                    await execute('document.querySelector(".mention-dropdown.active [data-index] img").remove()');
                    const shrunk=await waitFor(read,r=>r.rect&&Math.abs(r.rect.height-initial.rect.height)<1&&
                        Math.abs(r.rect.top-initial.rect.top)<1&&aligned(r,position==='above'),'Shrunk custom row did not re-anchor');
                    assert(shrunk.active===initial.active&&shrunk.resizeErrors.length===0,'Shrinking row retired selection');
                    await sendKeys('\uE007');
                } else {
                    const point=await execute(`
                        const list=document.querySelector('.mention-dropdown.active'),r=list.querySelector('[data-index]').getBoundingClientRect(),box=list.getBoundingClientRect();
                        return {x:Math.round(Math.max(r.left,box.left)+20),y:Math.round(Math.max(r.top,box.top)+20)};
                    `);
                    await request(base+'/actions','POST',{actions:[{type:'pointer',id:'mouse',parameters:{pointerType:'mouse'},
                        actions:[{type:'pointerMove',origin:'viewport',duration:0,...point},
                            {type:'pointerDown',button:0},{type:'pointerUp',button:0}]}]});
                }
                const committed=await waitFor(read,r=>r.selected.length===1,'Resized row could not be selected');
                assert(isDeepStrictEqual(committed.selected,[{id:'carl',name:'Carl'}])&&committed.mentions[0]?.id==='carl'&&
                    committed.focused&&!committed.rect&&committed.resizeErrors.length===0,'Resized row committed wrong mention');
                await execute('window.__lateRow.instance.destroy()');
                lateRowChecks++;
            }
        }
        console.log(`MentionJS ${BROWSER} ${BUNDLE} late native custom row dimensions: ${lateRowChecks} cases passed`);
    }

    // Chromium can shrink and pan the actual visual viewport without
    // changing innerWidth/innerHeight or dispatching a window resize.
    if (BROWSER==='chrome') {
        const cdp=(cmd,params)=>request(base+'/goog/cdp/execute','POST',{cmd,params});
        let visualViewportChecks=0;
        try {
            await cdp('Emulation.setDeviceMetricsOverride',{width:390,height:800,deviceScaleFactor:1,mobile:false});
            for(const editor of ['textarea','editor']){
                for(const scenario of ['live-zoom','offset-open','live-pan']){
                    await request(base+'/url','POST',{url:fixtureUrl});
                    await cdp('Emulation.setPageScaleFactor',{pageScaleFactor:1});
                    await execute(`
                        const [editor,scenario]=arguments,host=document.getElementById(editor);
                        document.getElementById(editor==='textarea'?'editor':'textarea').style.display='none';
                        document.body.style.cssText='margin:0;min-height:800px';
                        const left=scenario==='offset-open'?260:scenario==='live-pan'?100:15,top=scenario==='offset-open'?680:345;
                        host.style.cssText='position:absolute;display:block;box-sizing:border-box;font:18px/22px monospace;white-space:pre-wrap;padding:4px;border:1px solid;top:'+top+'px;left:'+left+'px;height:40px;width:'+(scenario==='live-zoom'?160:100)+'px';
                        if(scenario==='live-pan'){
                            const marker=document.createElement('span');marker.id='pan-marker';
                            marker.style.cssText='position:absolute;left:245px;top:510px;width:1px;height:1px;';document.body.append(marker);
                        }
                        host.focus();
                        const s=window.__visualViewport={host,calls:[],selected:[],events:[]};
                        visualViewport.addEventListener('resize',()=>s.events.push('visual.resize'));
                        visualViewport.addEventListener('scroll',()=>s.events.push('visual.scroll'));
                        window.addEventListener('resize',()=>s.events.push('window.resize'));
                        s.instance=new MentionJS(host,{debounceDelay:0,
                            searchFunction:async query=>{s.calls.push(query);return Array.from({length:5},(_,i)=>({id:'carl-'+i,name:'Carl '+i}))},
                            onMentionSelect:data=>s.selected.push(data),
                        });
                    `,[editor,scenario]);
                    const read=()=>execute(`
                        const s=window.__visualViewport,host=s.host.getBoundingClientRect(),list=document.querySelector('.mention-dropdown.active'),rect=list?.getBoundingClientRect(),v=visualViewport;
                        return {layout:[innerWidth,innerHeight],visual:{left:v.offsetLeft,top:v.offsetTop,right:v.offsetLeft+v.width,bottom:v.offsetTop+v.height,width:v.width,height:v.height,scale:v.scale},
                            host:{left:host.left,top:host.top,right:host.right,bottom:host.bottom},
                            rect:rect&&{left:rect.left,top:rect.top,right:rect.right,bottom:rect.bottom,width:rect.width,height:rect.height},
                            opacity:list&&getComputedStyle(list).opacity,scrollHeight:list?.scrollHeight,clientHeight:list?.clientHeight,
                            calls:s.calls,selected:s.selected,events:s.events,active:s.host.getAttribute('aria-activedescendant'),focused:document.activeElement===s.host};
                    `);
                    const fitted=r=>r.rect&&r.rect.left>=r.visual.left+9&&r.rect.right<=r.visual.right-9&&
                        r.rect.top>=r.visual.top+9&&r.rect.bottom<=r.visual.bottom-9;
                    await waitFor(read,r=>r.layout[0]===390&&r.layout[1]===800&&r.visual.scale===1,'Layout viewport override unavailable');
                    if(scenario!=='live-zoom'){
                        await cdp('Emulation.setPageScaleFactor',{pageScaleFactor:2});
                        await waitFor(read,r=>r.visual.scale===2&&r.visual.width<r.layout[0]&&r.visual.height<r.layout[1],'Real visual viewport did not shrink');
                        if(scenario==='offset-open'){
                            await execute('window.__visualViewport.host.scrollIntoView({block:"end",inline:"end"})');
                            await waitFor(read,r=>r.visual.left>0&&r.visual.top>0,'Visual viewport did not pan to editor');
                        }
                    }
                    await sendKeys('@Ca');
                    const initial=await waitFor(read,r=>r.opacity==='1'&&r.calls.includes('Ca')&&fitted(r),'Initial popup not in visible viewport');
                    let current=initial;
                    if(scenario==='live-zoom'){
                        await execute('window.__visualViewport.events.length=0');
                        await cdp('Emulation.setPageScaleFactor',{pageScaleFactor:2});
                        current=await waitFor(read,r=>r.visual.scale===2&&fitted(r),'Live zoom left the popup outside visual viewport');
                        assert(current.events.includes('visual.resize')&&!current.events.includes('window.resize'),'Visual zoom was not independent of layout viewport');
                    } else if(scenario==='live-pan'){
                        await execute('window.__visualViewport.events.length=0;document.getElementById("pan-marker").scrollIntoView({block:"end",inline:"end"})');
                        current=await waitFor(read,r=>r.visual.left>0&&r.visual.top>0&&fitted(r),'Live visual pan left popup outside viewport');
                        assert(current.events.includes('visual.scroll'),'Visual pan did not deliver the native viewport event');
                    }
                    assert(current.visual.width===195&&current.visual.height===400&&current.layout[0]===390&&current.layout[1]===800&&
                        current.active===initial.active&&isDeepStrictEqual(current.calls,initial.calls)&&current.focused&&
                        current.scrollHeight>current.clientHeight,
                        'Visual viewport resize restarted query or lost capped scrolling: '+JSON.stringify(current));
                    await cdp('Emulation.setPageScaleFactor',{pageScaleFactor:1});
                    const restored=await waitFor(read,r=>r.visual.scale===1&&fitted(r)&&r.rect.width>=219,'Restoring scale left stale visual width');
                    assert(restored.active===initial.active&&isDeepStrictEqual(restored.calls,initial.calls),'Scale restoration changed selection/query');
                    await sendKeys('\uE007');
                    await waitFor(read,r=>r.selected.length===1,'Zoomed popup lost its selection');
                    assert((await read()).selected[0].id==='carl-0','Zoomed popup committed wrong suggestion');
                    await execute('window.__visualViewport.instance.destroy()');
                    visualViewportChecks++;
                }
            }
        } finally {
            await cdp('Emulation.setPageScaleFactor',{pageScaleFactor:1});
            await cdp('Emulation.clearDeviceMetricsOverride',{});
        }
        console.log(`MentionJS ${BROWSER} ${BUNDLE} actual visual viewport resize and pan: ${visualViewportChecks} cases passed`);
    }

    await execute('window.__browserSmokePassed = true; return true;');
    console.log(`MentionJS ${BROWSER} ${BUNDLE} smoke tests passed`);
} catch (error) {
    console.error(error);
    console.error(driverOutput);
    process.exitCode = 1;
} finally {
    if (sessionId) {
        try {
            await request(`/session/${sessionId}`, 'DELETE');
        } catch (_) {}
    }
    driver.kill('SIGTERM');
}
