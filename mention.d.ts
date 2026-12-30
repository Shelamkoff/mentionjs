/**
 * MentionJS v2.0.0
 * Lightweight @-mention autocomplete for textarea and contenteditable
 */

declare namespace MentionJS {
    /** Required suggestion fields shared by custom domain records. */
    interface MentionData {
        id: string | number;
        name: string;
        avatar?: string;
        details?: string;
    }

    /** Legacy untyped suggestion record; additional fields remain unknown. */
    interface MentionItem extends MentionData {
        [key: string]: unknown;
    }

    interface SearchResult<TItem extends MentionData = MentionItem> {
        items: TItem[];
        nextPageUrl?: string | null;
    }

    interface SearchContext {
        signal?: AbortSignal;
    }

    /** Invoked without a receiver. Bind receiver-dependent methods first. */
    type SearchFunction<TItem extends MentionData = MentionItem> = (
        this: void,
        query: string,
        nextPageUrl?: string | null,
        context?: SearchContext
    ) => Promise<SearchResult<TItem> | TItem[]>;

    type RenderItemFunction<TItem extends MentionData = MentionItem> = (
        data: TItem & Record<string, unknown>,
        index: number,
        isActive: boolean
    ) => HTMLElement | null | undefined;

    type RenderNoResultsFunction = (
        noResultsText: string
    ) => HTMLElement | null | undefined;

    type RenderLoadingFunction = () => HTMLElement | null | undefined;

    interface MentionJSOptions<TItem extends MentionData = MentionItem> {
        /** Exactly one non-whitespace Unicode grapheme. */
        trigger?: string;
        searchFunction?: SearchFunction<TItem> | null;
        /** Pass the search context even if the callback declares fewer than 3 parameters. */
        provideSearchContext?: boolean;
        /** Notify native input listeners after push() and clear(). Disabled for legacy compatibility. */
        emitInputOnProgrammaticChange?: boolean;
        /** Allow multi-word searches with spaces and NBSP. Defaults to true for contenteditable and false for textarea (v1 behavior). */
        allowSpacesInQuery?: boolean;
        /** Non-negative finite delay in milliseconds. */
        debounceDelay?: number;
        noResultsText?: string;
        dropdownClass?: string;
        onMentionSelect?: ((data: { id: string | number; name: string }) => void) | null;
        renderItem?: RenderItemFunction<TItem> | null;
        renderNoResults?: RenderNoResultsFunction | null;
        renderLoading?: RenderLoadingFunction | null;
    }

    interface TextareaMention {
        id: string | number;
        name: string;
        start: number;
        end: number;
    }

    interface ContentEditableMention {
        id: string;
        name: string;
    }
}

declare class MentionJS<TItem extends MentionJS.MentionData = MentionJS.MentionItem> {
    constructor(element: HTMLElement, options?: MentionJS.MentionJSOptions<TItem>);

    /** Returns all committed mentions. */
    getMentions(): MentionJS.TextareaMention[] | MentionJS.ContentEditableMention[];

    /** Insert a mention at the focused cursor/selection, or append when the host is not focused. */
    push(data: { id: string | number; name: string }): void;

    /** Clear all content and committed mentions. */
    clear(): void;

    /** Tear down all event listeners and remove the dropdown. Idempotent. */
    destroy(): void;

    static create<TItem extends MentionJS.MentionData = MentionJS.MentionItem>(
        element: HTMLElement,
        options?: MentionJS.MentionJSOptions<TItem>
    ): MentionJS<TItem>;
}

export = MentionJS;
