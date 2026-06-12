/**
 * Shared MiniSearch configuration so build + load instantiate the index
 * with identical fields, tokenizer, and storage settings.
 */

export const BM25_FIELDS: string[] = [
  "name",
  "parent",
  "kind",
  "section_path",
  "description",
  "code",
  "signature"
];

export const BM25_STORE_FIELDS: string[] = ["kind", "name", "slug"];

export const BM25_OPTIONS = {
  storeFields: [...BM25_STORE_FIELDS],
  tokenize: (s: string): string[] =>
    s
      .replace(/[`*]/g, " ")
      .split(/[^A-Za-z0-9_:]+/)
      .filter((t) => t.length > 0),
  searchOptions: {
    boost: { name: 4, signature: 3, parent: 2, code: 1, description: 1 },
    fuzzy: 0.2,
    prefix: true
  }
};
