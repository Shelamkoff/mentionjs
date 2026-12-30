# MentionJS

[Русская версия](README.ru.md)

Lightweight @-mention autocomplete for `<textarea>` and `contenteditable`.
No runtime dependencies. TypeScript definitions included.

**[Interactive demo](https://shelamkoff.github.io/mentionjs/)**

## Features

- Works with both `<textarea>` and `contenteditable` elements
- Async search function with debounce and stale-request guard
- Scroll-based and keyboard-based pagination via `nextPageUrl`
- Arrow keys move through suggestions. Enter and Tab select, Escape dismisses, and Shift+Tab moves focus back.
- Programmatic API: `push()`, `getMentions()`, `clear()`, `destroy()`
- Avatar support (image URL or auto-generated letter placeholder)
- Viewport-aware dropdown positioning (flips above cursor when near bottom)
- Animated dropdown appearance (CSS transition)
- Accessible suggestions linked to the active editor while preserving the native multiline textarea role
- UMD module format (browser global, CommonJS, AMD)

## Quick Start

```html
<link rel="stylesheet" href="mention.css">
<script src="mention.js"></script>

<div id="editor" contenteditable="true" aria-label="Comment"></div>

<script>
const mention = new MentionJS(document.getElementById('editor'), {
    trigger: '@',
    debounceDelay: 300,
    noResultsText: 'Not found',
    provideSearchContext: true,
    searchFunction: async (query, nextPageUrl, context = {}) => {
        const url = nextPageUrl || `/api/users?q=${encodeURIComponent(query)}`;
        const res = await fetch(url, { signal: context.signal });
        if (!res.ok) throw new Error(`Search failed (${res.status})`);
        return res.json(); // { items: [{ id, name, avatar?, details? }], nextPageUrl }
    },
    onMentionSelect(data) {
        console.log('Selected:', data.id, data.name);
    },
});
</script>
```

The example enables `provideSearchContext` because its callback declares a default third parameter. The request's `AbortSignal` is forwarded to `fetch`. The library passes `nextPageUrl` back to your callback for pagination, but does not fetch that URL itself.

## Installation

```bash
npm install @shelamkoff/mentionjs
```

```js
// CommonJS
const MentionJS = require('@shelamkoff/mentionjs');
```

```js
// ES Module (with bundler)
import MentionJS from '@shelamkoff/mentionjs';
import '@shelamkoff/mentionjs/dist/mention.min.css';
```

**CDN:**

```html
<link rel="stylesheet" href="https://cdn.jsdelivr.net/npm/@shelamkoff/mentionjs/dist/mention.min.css">
<script src="https://cdn.jsdelivr.net/npm/@shelamkoff/mentionjs/dist/mention.min.js"></script>
```

**Manual:**

```html
<link rel="stylesheet" href="mention.css">
<script src="mention.js"></script>
```

## Constructor

```js
const m = new MentionJS(element, options);
```

Use a `<textarea>` or `contenteditable="true"` element in the light DOM of the document that loaded MentionJS. Load the library inside an iframe to use it with an editor in that frame. Each editor has one active instance.

For textareas, the suggestions anchor to the rendered trigger, including text
wrapping, borders, scrolling and positive axis-aligned scaling or CSS zoom of
the editor or its host. Rotated or skewed editor layouts are not supported.
While suggestions are open, editor resizing also repositions the list when
`ResizeObserver` is available; scroll and window resize handling remain the fallback.


## Options

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `trigger` | `string` | `'@'` | Exactly one non-whitespace Unicode grapheme that opens the dropdown |
| `searchFunction` | `SearchFunction` | `null` | Async search function (see below) |
| `provideSearchContext` | `boolean` | `false` | Always pass the optional third search callback argument for callbacks with default/rest parameters |
| `emitInputOnProgrammaticChange` | `boolean` | `false` | Dispatch `input` after `push()` and `clear()` |
| `allowSpacesInQuery` | `boolean` | `true` in contenteditable; `false` in textarea | Keep an active search across spaces in names, e.g. `@Anna Ivanova`; line breaks and tabs still end the query |
| `debounceDelay` | `number` | `300` | Non-negative finite delay in milliseconds for non-empty queries |
| `noResultsText` | `string` | `'No results found'` | Text shown when search returns no items |
| `dropdownClass` | `string` | `''` | Additional CSS class for the dropdown container |
| `onMentionSelect` | `(data: { id, name }) => void` | `null` | Callback when a mention is committed |
| `renderItem` | `(data, index, isActive) => HTMLElement` | `null` | Custom render function for dropdown items |
| `renderNoResults` | `(noResultsText) => HTMLElement` | `null` | Custom render function for the "no results" row |
| `renderLoading` | `() => HTMLElement` | `null` | Custom render function for the loading indicator |

### searchFunction

```ts
type SearchFunction = (
    this: void,
    query: string,
    nextPageUrl?: string | null,
    context?: { signal?: AbortSignal }
) => Promise<SearchResult | MentionItem[]>;
```

The search function is invoked without a receiver; bind object methods that use `this` before passing them. It must return a Promise resolving to:

```js
{
    items: [
        { id: 1, name: 'Alice', avatar: '/img/alice.jpg', details: 'Developer' },
        { id: 2, name: 'Bob', details: 'Designer' },
    ],
    nextPageUrl: '/api/users?q=a&page=2'  // null when no more pages
}
```

- `items[].id` — unique identifier (string or number)
- `items[].name` — display name (required)
- `items[].avatar` — image URL (optional; letter placeholder is generated when absent)
- `items[].details` — secondary text line (optional)
- `nextPageUrl` — URL for the next page; `null` means no more pages

You may also return a plain array of items (without pagination).

In TypeScript, a domain interface may be used directly, without adding a string index signature. The constructor and `create()` infer its fields from the provider, so the custom renderer retains their types.

```ts
import MentionJS from '@shelamkoff/mentionjs';

interface User {
    id: string;
    name: string;
    role: string;
}

const users: User[] = [{ id: 'alice', name: 'Alice', role: 'Developer' }];

const searchFunction: MentionJS.SearchFunction<User> = async () => users;

const mention = MentionJS.create(document.createElement('textarea'), {
    searchFunction,
    renderItem(user) {
        const row = document.createElement('div');
        row.textContent = user.role.toUpperCase();
        return row;
    },
});
```

The generic argument is optional: `SearchResult<TItem>`, `SearchFunction<TItem>`, `RenderItemFunction<TItem>`, `MentionJSOptions<TItem>` and `MentionJS<TItem>` all default to the legacy `MentionItem` record. Custom records must still satisfy `MentionData` (the id, name and optional string display fields). Unspecified extra renderer fields remain `unknown`; the committed mention and selection callback still expose only their existing fields.

If the current page is too short to scroll, a deliberate downward mouse-wheel action can request its continuation; no additional page is fetched automatically.

Empty-string queries (`query === ''`) are executed immediately (no debounce) to show the initial list when the trigger character is typed.

During textarea editing, Escape dismisses the original trigger while edits preserve it. Removing or replacing that trigger allows a new eligible search.

Typing after a committed textarea mention does not reopen a search from its saved trigger, even with multi-word queries enabled. Editing within the mention invalidates its saved range and can start a new eligible query; a new trigger after the mention works normally.

Contenteditable searches accept spaces by default. Textarea searches end at whitespace. Set `allowSpacesInQuery` to override either default. The rich editor sends non-breaking spaces as ordinary spaces. Line breaks and tabs end the query.

`context.signal` is aborted when an in-flight request is superseded, the dropdown closes, or the instance is destroyed. Declare all three callback parameters or enable `provideSearchContext` to receive the signal with default or rest parameters.

### Render Functions

All render functions are optional and should return an `HTMLElement`. A falsy return value or a thrown error falls back to the default renderer; thrown errors are logged as warnings rather than interrupting the dropdown or pagination.

**renderItem(data, index, isActive)**

Custom rendering for each dropdown item. The returned element automatically gets `mention-item` class and `data-index` attribute.

```js
renderItem(data, index, isActive) {
    const el = document.createElement('div');
    el.className = 'mention-item' + (isActive ? ' mention-active' : '');

    if (data.avatar) {
        const img = document.createElement('img');
        img.src = data.avatar;
        img.alt = '';
        img.className = 'mention-avatar';
        el.appendChild(img);
    }

    const info = document.createElement('div');
    info.className = 'mention-info';

    const name = document.createElement('div');
    name.className = 'mention-name';
    name.textContent = data.name;
    info.appendChild(name);

    if (data.role) {
        const badge = document.createElement('span');
        badge.className = 'badge';
        badge.textContent = data.role;
        info.appendChild(badge);
    }

    el.appendChild(info);
    return el;
}
```

**renderNoResults(noResultsText)**

Custom rendering for the empty-results state.

```js
renderNoResults(text) {
    const el = document.createElement('div');
    el.className = 'mention-item mention-no-results';
    el.textContent = text;
    return el;
}
```

**renderLoading()**

Custom rendering for the pagination loading indicator. The returned element automatically gets `mention-loading` class.

```js
renderLoading() {
    const el = document.createElement('div');
    el.textContent = 'Loading…';
    return el;
}
```

## Methods

### `getMentions()`

Returns an array of all committed mentions.

**Textarea** returns UTF-16 code-unit offsets (as in `textarea.selectionStart` and `selectionEnd`, not Unicode grapheme counts):

```js
[{ id: 1, name: 'Alice', start: 0, end: 6 }]
```

Textarea renders CRLF and lone CR in a display name as LF, matching the native value API. Offsets refer to this displayed text; the returned name and selection callback retain the provider’s original string.

**ContentEditable** returns id and name only:

```js
[{ id: '1', name: 'Alice' }]
```

### `push({ id, name })`

Programmatically inserts a mention at the current cursor or replaces the selection while the textarea or contenteditable host is focused. If the host is not focused, it appends at the end of the field, ignoring any retained selection. The host is focused after insertion.

```js
m.push({ id: 1, name: 'Alice' });
```

### `clear()`

Clears all content and committed mentions.

Set `emitInputOnProgrammaticChange: true` to dispatch `input` from `push()` and `clear()`. A dropdown selection always emits `input`.

### `destroy()`

Removes all event listeners and the dropdown element. Call before removing the host element from the DOM.

### `MentionJS.create(element, options?)`

Static factory method. Equivalent to `new MentionJS(element, options)`.

## CSS Classes

Import `mention.css` for default styles. All classes are customizable:

| Class | Description |
|-------|-------------|
| `.mention-dropdown` | Dropdown container (positioned absolute, appended to `<body>`) |
| `.mention-dropdown.active` | Visible state (opacity 1, pointer-events auto) |
| `.mention-item` | Individual item row |
| `.mention-item.mention-active` | Highlighted item (keyboard or hover) |
| `.mention-item.mention-no-results` | "No results" row |
| `.mention-avatar` | Avatar `<img>` element |
| `.mention-avatar-placeholder` | Letter-circle fallback avatar |
| `.mention-info` | Text container (name + details) |
| `.mention-name` | Primary name text |
| `.mention-details` | Secondary details text |
| `.mention-loading` | Loading indicator row (pagination) |
| `.mention` | Committed mention `<span>` inside contenteditable |
| `.mention.active` | Active (being edited) mention span |

## Editing behavior

User-driven suggestions cannot edit a read-only or disabled textarea (including a disabled fieldset), or a rich host whose native editability has been turned off. Outstanding results are ignored when the field becomes unavailable; explicit programmatic `push()` and `clear()` remain available.

When application code assigns `textarea.value`, `getMentions()`, `push()`, and the next native edit reconcile the saved ranges. If identical text makes the original mention ambiguous, the library drops that ID.

Contenteditable mentions are spans with `data-mention-id` and `data-mention-name`. Editing the text inside a saved mention invalidates its ID. A canceled browser-managed `beforeinput` does not discard the ID or start a search. Typing next to a mention, including through an IME, preserves the ID. A trigger entered through an IME opens suggestions only when composition commits the trigger at an eligible caret. In both modes, inserting before `,;!?` preserves the existing punctuation spacing.

## Browser support

Requires modern `beforeinput`, Selection/Range, and AbortController support. Full Unicode grapheme segmentation uses `Intl.Segmenter`. The built-in fallback handles common combining marks and emoji sequences.

## Trust Boundary

IDs in pre-existing mention spans are application-supplied metadata. Sanitize HTML before inserting it into the editor and validate IDs on the server when your application uses them for privileged actions.

## License

MIT
