import { removeSecrets, withoutSecrets } from "../secrets.js";
import type { AppendEngramInput } from "../ledger/store.js";
import type { RedactionSummary } from "../types.js";

export interface ScrubResult {
  scrubbed: string;
  summary: RedactionSummary;
}

/** The credential rule of `secrets.ts`, in the shape the ingest paths count with. */
export function scrubSecrets(input: string): ScrubResult {
  const { text, removed } = removeSecrets(input);
  return { scrubbed: text, summary: { secrets_scrubbed: removed.length, types: [...new Set(removed)].sort() } };
}

/** What is saved of a record: all of it but its keys. */
export function withoutKeys<T extends AppendEngramInput>(input: T) {
  const titleScrub = scrubSecrets(input.title);
  const bodyScrub = scrubSecrets(input.content);
  const types = [...new Set([...titleScrub.summary.types, ...bodyScrub.summary.types])].sort();
  const count = titleScrub.summary.secrets_scrubbed + bodyScrub.summary.secrets_scrubbed;
  return {
    ...input,
    tags: withoutSecrets(input.tags),
    project_slug: withoutSecrets(input.project_slug),
    source_app: withoutSecrets(input.source_app),
    source_conversation_id: withoutSecrets(input.source_conversation_id),
    title: titleScrub.scrubbed,
    content: bodyScrub.scrubbed,
    redaction_summary: { secrets_scrubbed: count, types },
  };
}
