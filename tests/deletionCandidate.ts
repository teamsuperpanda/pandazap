import { type DeletionCandidate } from '../src/sync/types';

/** A candidate for UI and plumbing tests that do not revalidate against Anki. */
export function deletionCandidate(
  existingCardId: number,
  notePath = 'mine.md',
  externallyEdited = false
): DeletionCandidate {
  return {
    card: { question: 'Removed question', answer: 'Removed answer' },
    deckName: 'Default',
    existingCardId,
    notePath,
    externallyEdited,
    snapshot: { endpoint: '', ownershipQuery: '', noteState: '' },
  };
}
