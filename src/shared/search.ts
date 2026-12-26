/** How much can be typed into a search. */
export const MAX_SEARCH = 500;

/** The words of a search. Each has to be somewhere in a post, in any order and in capitals or not. */
export const searchWords = (query: string): string[] => [
  ...new Set(query.toLowerCase().split(/\s+/).filter(Boolean)),
];
