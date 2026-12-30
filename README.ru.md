# MentionJS

[English](README.md)

@-mention автокомплит для `<textarea>` и `contenteditable`.
Без зависимостей времени выполнения. Типы TypeScript в комплекте.

**[Демо](https://shelamkoff.github.io/mentionjs/)**

## Возможности

- Работает с `<textarea>` и `contenteditable` элементами
- Асинхронная функция поиска с debounce и защитой от устаревших запросов
- Пагинация по скроллу и клавиатуре через `nextPageUrl`
- Стрелки перемещают выбор, Enter и Tab подтверждают, Escape закрывает список, Shift+Tab переводит фокус назад
- Программный API: `push()`, `getMentions()`, `clear()`, `destroy()`
- Аватары (URL изображения или автоматическая буква-заглушка)
- Позиционирование дропдауна с учётом viewport (переворачивается вверх у нижнего края)
- Анимация появления дропдауна (CSS-переход)
- Связь поля со списком подсказок и сохранение нативной многострочной роли `textarea`
- UMD-модуль (глобальная переменная, CommonJS, AMD)

## Быстрый старт

```html
<link rel="stylesheet" href="mention.css">
<script src="mention.js"></script>

<div id="editor" contenteditable="true" aria-label="Комментарий"></div>

<script>
const mention = new MentionJS(document.getElementById('editor'), {
    trigger: '@',
    debounceDelay: 300,
    noResultsText: 'Никого не найдено',
    provideSearchContext: true,
    searchFunction: async (query, nextPageUrl, context = {}) => {
        const url = nextPageUrl || `/api/users?q=${encodeURIComponent(query)}`;
        const res = await fetch(url, { signal: context.signal });
        if (!res.ok) throw new Error(`Search failed (${res.status})`);
        return res.json(); // { items: [{ id, name, avatar?, details? }], nextPageUrl }
    },
    onMentionSelect(data) {
        console.log('Выбран:', data.id, data.name);
    },
});
</script>
```

В примере включён `provideSearchContext`: у третьего параметра функции есть значение по умолчанию, поэтому для получения `AbortSignal` нужен явный opt-in. Для пагинации библиотека передаёт `nextPageUrl` вашей функции поиска, но не загружает этот URL самостоятельно.

## Установка

```bash
npm install @shelamkoff/mentionjs
```

```js
// CommonJS
const MentionJS = require('@shelamkoff/mentionjs');
```

```js
// ES Module (с бандлером)
import MentionJS from '@shelamkoff/mentionjs';
import '@shelamkoff/mentionjs/dist/mention.min.css';
```

**CDN:**

```html
<link rel="stylesheet" href="https://cdn.jsdelivr.net/npm/@shelamkoff/mentionjs/dist/mention.min.css">
<script src="https://cdn.jsdelivr.net/npm/@shelamkoff/mentionjs/dist/mention.min.js"></script>
```

**Вручную:**

```html
<link rel="stylesheet" href="mention.css">
<script src="mention.js"></script>
```

## Конструктор

```js
const m = new MentionJS(element, options);
```

Передайте `<textarea>` или элемент с `contenteditable="true"` из обычного DOM документа, загрузившего MentionJS. Для редактора внутри iframe подключите библиотеку в самом iframe. У каждого редактора один активный экземпляр.

В `textarea` список привязан к отрисованному триггеру с учётом переносов
строк, границ, прокрутки, положительного масштабирования по осям и CSS zoom
редактора или его контейнера. Поворот и наклон редактора не поддерживаются.
Пока список открыт, изменение размера редактора также обновляет его позицию
при наличии `ResizeObserver`; в остальных браузерах остаётся обработка прокрутки
и изменения размера окна.


## Опции

| Опция | Тип | По умолчанию | Описание |
|-------|-----|-------------|----------|
| `trigger` | `string` | `'@'` | Ровно одна непробельная Unicode-графема, открывающая дропдаун |
| `searchFunction` | `SearchFunction` | `null` | Асинхронная функция поиска (см. ниже) |
| `provideSearchContext` | `boolean` | `false` | Передавать третий аргумент поиска для функций с параметрами по умолчанию или rest |
| `emitInputOnProgrammaticChange` | `boolean` | `false` | Отправлять событие `input` после `push()` и `clear()` |
| `allowSpacesInQuery` | `boolean` | `true` для contenteditable, `false` для textarea | Разрешать пробелы в запросе, например `@Анна Иванова` |
| `debounceDelay` | `number` | `300` | Конечная неотрицательная задержка в мс для непустых запросов |
| `noResultsText` | `string` | `'No results found'` | Текст при пустом результате поиска |
| `dropdownClass` | `string` | `''` | Дополнительный CSS-класс для контейнера дропдауна |
| `onMentionSelect` | `(data: { id, name }) => void` | `null` | Колбэк при фиксации упоминания |
| `renderItem` | `(data, index, isActive) => HTMLElement` | `null` | Кастомный рендер элемента дропдауна |
| `renderNoResults` | `(noResultsText) => HTMLElement` | `null` | Кастомный рендер строки «нет результатов» |
| `renderLoading` | `() => HTMLElement` | `null` | Кастомный рендер индикатора загрузки |

### searchFunction

```ts
type SearchFunction = (
    this: void,
    query: string,
    nextPageUrl?: string | null,
    context?: { signal?: AbortSignal }
) => Promise<SearchResult | MentionItem[]>;
```

Функция поиска вызывается без объекта-получателя; методы, использующие `this`, нужно предварительно привязать через `bind`.

Должна вернуть Promise, который резолвится в:

```js
{
    items: [
        { id: 1, name: 'Анна Иванова', avatar: '/img/anna.jpg', details: 'Frontend Developer' },
        { id: 2, name: 'Алексей Петров', details: 'Backend Developer' },
    ],
    nextPageUrl: '/api/users?q=а&page=2'  // null — больше нет страниц
}
```

- `items[].id` — уникальный идентификатор (string или number)
- `items[].name` — отображаемое имя (обязательно)
- `items[].avatar` — URL изображения (необязательно; при отсутствии генерируется буква-заглушка)
- `items[].details` — вторая строка текста (необязательно)
- `nextPageUrl` — URL следующей страницы; `null` — страниц больше нет

Можно также вернуть простой массив items (без пагинации).

В TypeScript интерфейс предметной области можно использовать напрямую, без строковой индексной сигнатуры. Конструктор и `create()` выводят его поля из функции поиска, поэтому пользовательский рендер сохраняет их типы.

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

Параметр типа необязателен: `SearchResult<TItem>`, `SearchFunction<TItem>`, `RenderItemFunction<TItem>`, `MentionJSOptions<TItem>` и `MentionJS<TItem>` по умолчанию используют прежний тип `MentionItem`. Пользовательские записи должны соответствовать `MentionData` (идентификатор, имя и необязательные строковые поля отображения). Необъявленные дополнительные поля в рендере имеют тип `unknown`; сохранённые упоминания и callback выбора по-прежнему возвращают только прежние поля.

Если текущая страница слишком короткая для прокрутки, явное движение колеса мыши вниз может запросить следующую страницу; автоматически дополнительные страницы не загружаются.

Пустые запросы (`query === ''`) выполняются без debounce, чтобы сразу показать список при вводе триггер-символа.

При редактировании `textarea` Escape скрывает подсказки для исходного триггера, пока изменения сохраняют именно этот триггер. Удаление или замена триггера позволяет начать новый поиск.

Ввод текста после сохранённого упоминания в textarea не запускает поиск заново от его триггера, в том числе при разрешённых многословных запросах. Правка внутри упоминания отменяет его сохранённый диапазон и может начать подходящий запрос; новый триггер после упоминания работает как обычно.

По умолчанию `contenteditable` допускает пробелы в запросе, а для `textarea` пробел завершает поиск. Переопределите это через `allowSpacesInQuery`. Неразрывные пробелы из `contenteditable` передаются функции поиска как обычные пробелы. Перевод строки и табуляция завершают запрос.

`context.signal` отменяет выполняющийся запрос при смене запроса, закрытии списка или уничтожении экземпляра. Объявите все три параметра функции поиска или включите `provideSearchContext`, чтобы получить сигнал с параметрами по умолчанию или rest.

### Render-функции

Все render-функции необязательны и должны возвращать `HTMLElement`. При falsy-результате или исключении используется стандартный рендер; исключение регистрируется как предупреждение и не блокирует dropdown или пагинацию.

**renderItem(data, index, isActive)**

Кастомный рендер элемента дропдауна. Возвращённый элемент автоматически получает класс `mention-item` и атрибут `data-index`.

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

Кастомный рендер состояния «нет результатов».

```js
renderNoResults(text) {
    const el = document.createElement('div');
    el.className = 'mention-item mention-no-results';
    el.textContent = text;
    return el;
}
```

**renderLoading()**

Кастомный рендер индикатора загрузки при пагинации. Возвращённый элемент автоматически получает класс `mention-loading`.

```js
renderLoading() {
    const el = document.createElement('div');
    el.textContent = 'Загрузка…';
    return el;
}
```

## Методы

### `getMentions()`

Возвращает массив всех зафиксированных упоминаний.

**Textarea** — объекты со смещениями в кодовых единицах UTF-16 (как `textarea.selectionStart` и `selectionEnd`, а не число Unicode-графем):

```js
[{ id: 1, name: 'Анна Иванова', start: 0, end: 13 }]
```

В textarea последовательности CRLF и одиночные CR в отображаемом имени приводятся к LF согласно нативному API. Смещения относятся к отображаемому тексту; возвращаемое имя и колбэк выбора сохраняют исходную строку поставщика.

**ContentEditable** — только id и name:

```js
[{ id: '1', name: 'Анна Иванова' }]
```

### `push({ id, name })`

Программно вставляет упоминание в позицию курсора или заменяет выделение, пока textarea или contenteditable находится в фокусе. Если поле не в фокусе, упоминание добавляется в конец поля независимо от сохранённого выделения. После вставки поле получает фокус.

```js
m.push({ id: 1, name: 'Анна Иванова' });
```

### `clear()`

Очищает содержимое и все зафиксированные упоминания.

Включите `emitInputOnProgrammaticChange`, чтобы `push()` и `clear()` отправляли событие `input`. Выбор упоминания из списка всегда отправляет `input`.

### `destroy()`

Удаляет все обработчики событий и элемент дропдауна. Вызывайте перед удалением элемента из DOM.

### `MentionJS.create(element, options?)`

Статическая фабрика. Эквивалент `new MentionJS(element, options)`.

## CSS-классы

Подключите `mention.css` для стилей по умолчанию. Все классы можно переопределить:

| Класс | Описание |
|-------|----------|
| `.mention-dropdown` | Контейнер дропдауна (position: absolute, добавляется в `<body>`) |
| `.mention-dropdown.active` | Видимое состояние (opacity 1, pointer-events auto) |
| `.mention-item` | Строка элемента списка |
| `.mention-item.mention-active` | Выделенный элемент (клавиатура или hover) |
| `.mention-item.mention-no-results` | Строка «Нет результатов» |
| `.mention-avatar` | Элемент `<img>` аватара |
| `.mention-avatar-placeholder` | Буква-заглушка аватара (круг) |
| `.mention-info` | Контейнер текста (имя + детали) |
| `.mention-name` | Основной текст (имя) |
| `.mention-details` | Дополнительный текст |
| `.mention-loading` | Индикатор загрузки (пагинация) |
| `.mention` | Зафиксированный `<span>` упоминания внутри contenteditable |
| `.mention.active` | Активный (редактируемый) span упоминания |

## Редактирование

Подсказки не могут изменять `textarea` в состоянии readonly или disabled, в том числе внутри отключённого fieldset, или rich-редактор, в котором отключено редактирование. Отложенные результаты в таком состоянии игнорируются; явные программные вызовы `push()` и `clear()` остаются доступными.

Когда приложение присваивает `textarea.value`, методы `getMentions()` и `push()`, а также следующее нативное редактирование сверяют сохранённые диапазоны. Если одинаковый текст делает исходное упоминание неоднозначным, библиотека сбрасывает его ID.

В `contenteditable` упоминания представлены элементами `span` с атрибутами `data-mention-id` и `data-mention-name`. Правка текста внутри упоминания сбрасывает его ID. Отменённый браузерный `beforeinput` не сбрасывает ID и не запускает поиск. Ввод рядом с упоминанием, в том числе через IME, сохраняет ID. В обоих режимах вставка перед `,;!?` сохраняет интервал перед знаком препинания.

Введённый через IME триггер открывает подсказки только после подтверждения композиции, если курсор находится в допустимой позиции.

## Поддержка браузеров

Требуется поддержка `beforeinput`, Selection/Range и AbortController. Полная сегментация Unicode-графем использует `Intl.Segmenter`. Встроенная замена обрабатывает распространённые сочетания с диакритикой и последовательности эмодзи.

## Граница доверия

ID из существующей разметки упоминаний считаются метаданными приложения. Очищайте недоверенный HTML перед вставкой в редактор и проверяйте ID на сервере, если от них зависят привилегированные действия.

## Лицензия

MIT
