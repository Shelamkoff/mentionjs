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
