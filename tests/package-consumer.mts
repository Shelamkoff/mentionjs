import '@shelamkoff/mentionjs/mention.css';
import '@shelamkoff/mentionjs/dist/mention.min.css';
import MentionJS from '@shelamkoff/mentionjs';

const editor = document.createElement('textarea');
const options: MentionJS.MentionJSOptions = {
    trigger: '#',
    provideSearchContext: true,
    async searchFunction(query, nextPageUrl, context) {
        context?.signal?.throwIfAborted();
        return { items: [{ id: 1, name: query }], nextPageUrl: nextPageUrl ?? null };
    },
};
const mention = MentionJS.create(editor, options);
mention.push({ id: 1, name: 'Ada' });
const saved: MentionJS.TextareaMention[] | MentionJS.ContentEditableMention[] = mention.getMentions();
saved[0]?.name.toLowerCase();
mention.clear();
mention.destroy();

// @ts-expect-error a mention name is required
mention.push({ id: 1 });

// Search callbacks are invoked without a receiver. A method requiring a
// receiver must be bound before being provided to MentionJS.
const provider = {
    suffix: '!',
    async search(this: { suffix: string }, query: string) {
        return [{ id: 2, name: query + this.suffix }];
    },
};
const boundSearch: MentionJS.SearchFunction = provider.search.bind(provider);
// @ts-expect-error a detached search callback cannot require a receiver
const detachedSearch: MentionJS.SearchFunction = provider.search;
MentionJS.create(editor, { searchFunction: boundSearch });

// A domain interface should not need an artificial string index signature.
// Its provider and renderer share the same record type, whether inferred or explicit.
interface User {
    id: string;
    name: string;
    role: string;
    avatar?: string;
}
const users: User[] = [{ id: 'alice', name: 'Alice', role: 'Developer' }];

const inferred = new MentionJS(editor, {
    searchFunction: async () => users,
    renderItem(user, index, isActive) {
        const row = document.createElement('div');
        row.textContent = user.role.toUpperCase();
        const position: number = index;
        const active: boolean = isActive;
        // @ts-expect-error the provider's domain field retains its string type
        const wrongRole: number = user.role;
        return row;
    },
});
const inferredFactory = MentionJS.create(editor, {
    searchFunction: async () => ({ items: users, nextPageUrl: '/next' }),
    renderItem(user) {
        const row = document.createElement('div');
        row.textContent = user.role.toUpperCase();
        // @ts-expect-error id remains a string for this provider
        const wrongId: number = user.id;
        return row;
    },
});
const typedSearch: MentionJS.SearchFunction<User> = async () => users;
const typedResult: MentionJS.SearchResult<User> = { items: users, nextPageUrl: null };
const typedRenderer: MentionJS.RenderItemFunction<User> = (user) => {
    const row = document.createElement('div');
    row.textContent = user.role;
    return row;
};
const typedOptions: MentionJS.MentionJSOptions<User> = {
    searchFunction: typedSearch,
    renderItem: typedRenderer,
    onMentionSelect(data) {
        // @ts-expect-error committed callback remains the public id/name projection
        const role = data.role;
    },
};
const explicit: MentionJS<User> = new MentionJS<User>(editor, typedOptions);
const explicitFactory: MentionJS<User> = MentionJS.create<User>(editor, typedOptions);
const legacyInstance: MentionJS = inferred;
const legacyFactoryInstance: MentionJS = inferredFactory;
explicit.push({ id: 1, name: 'Ada' });

// Non-generic annotations and renderer-only dynamic fields remain compatible.
const legacySearch: MentionJS.SearchFunction = async () => [{ id: 1, name: 'Ada', role: 'Designer' }];
const legacyResult: MentionJS.SearchResult = { items: [{ id: 1, name: 'Ada', role: 'Designer' }] };
const legacyRenderer: MentionJS.RenderItemFunction = (item) => {
    const row = document.createElement('div');
    const role: unknown = item.role;
    // @ts-expect-error unspecified legacy extra fields remain unknown, not any
    const invalidRole: string = item.role;
    if (typeof role === 'string') row.textContent = role;
    return row;
};
new MentionJS(editor, { searchFunction: legacySearch, renderItem: legacyRenderer });
new MentionJS(editor, {
    searchFunction: async () => [{ id: 1, name: 'Ada' }],
    renderItem(item) {
        const row = document.createElement('div');
        if (typeof item.extra === 'string') row.textContent = item.extra;
        return row;
    },
});

// @ts-expect-error a provider must supply a name
new MentionJS(editor, { searchFunction: async () => [{ id: 'bad' }] });
// @ts-expect-error ids are strings or numbers
new MentionJS(editor, { searchFunction: async () => [{ id: true, name: 'bad' }] });
// @ts-expect-error optional avatar must be a string
MentionJS.create(editor, { searchFunction: async () => [{ id: 1, name: 'bad', avatar: 123 }] });
// @ts-expect-error optional details must be a string
MentionJS.create(editor, { searchFunction: async () => ({ items: [{ id: 1, name: 'bad', details: 123 }] }) });
// @ts-expect-error explicit domain providers cannot return records missing required fields
const missingRole: MentionJS.SearchFunction<User> = async () => [{ id: 'bad', name: 'Bad' }];

const domainProvider = {
    prefix: '',
    async search(this: { prefix: string }, query: string): Promise<User[]> {
        return [{ id: 'id', name: this.prefix + query, role: 'Developer' }];
    },
};
const boundDomain: MentionJS.SearchFunction<User> = domainProvider.search.bind(domainProvider);
// @ts-expect-error explicit generic callbacks still require a void receiver
const detachedDomain: MentionJS.SearchFunction<User> = domainProvider.search;
MentionJS.create(editor, { searchFunction: boundDomain, renderItem: typedRenderer });
