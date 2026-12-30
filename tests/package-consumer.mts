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
