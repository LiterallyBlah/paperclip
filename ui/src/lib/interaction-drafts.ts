import { useCallback, useEffect, useRef, useState, type Dispatch, type SetStateAction } from "react";

/**
 * Half-typed answers on decision cards, kept per interaction id for the life
 * of the page. A card can be unmounted and mounted again by a list refresh (a
 * new query, an access change, a resolver swap); without this its answer form
 * would start empty. Drafts are cleared when the interaction is resolved, and
 * are never persisted outside memory. Question cards keep their answers in the
 * shared question-draft store instead; the id lookups and clears below cover it.
 */
const drafts = new Map<string, Map<string, unknown>>();

/** Another draft store keyed by interaction id. It registers itself, so this module stays free of imports. */
type LinkedDraftStore = { ids: () => string[]; clear: (interactionId: string) => void };
const linkedStores: LinkedDraftStore[] = [];
export function linkInteractionDraftStore(store: LinkedDraftStore) {
  linkedStores.push(store);
}
const linkedIds = () => linkedStores.flatMap((store) => store.ids());

function readDraft<T>(interactionId: string, field: string): { found: boolean; value?: T } {
  const fields = drafts.get(interactionId);
  if (!fields || !fields.has(field)) return { found: false };
  return { found: true, value: fields.get(field) as T };
}

function writeDraft(interactionId: string, field: string, value: unknown) {
  let fields = drafts.get(interactionId);
  if (!fields) {
    fields = new Map();
    drafts.set(interactionId, fields);
  }
  fields.set(field, value);
}

export function hasInteractionDraft(interactionId: string, field?: string): boolean {
  const fields = drafts.get(interactionId);
  if (!field && linkedIds().includes(interactionId)) return true;
  if (!fields) return false;
  return field ? fields.has(field) : fields.size > 0;
}

export function clearInteractionDrafts(interactionId: string) {
  drafts.delete(interactionId);
  for (const store of linkedStores) store.clear(interactionId);
}

/** Decisions-v1 cards share the store; prefix their ids so they never collide. */
export function decisionDraftKey(decisionId: string) {
  return `decision:${decisionId}`;
}

/** Ids (interaction ids and decision draft keys) that currently hold a draft. */
export function interactionDraftIds(): string[] {
  return [...new Set([...drafts.keys(), ...linkedIds()])];
}

export function clearAllInteractionDrafts() {
  drafts.clear();
  for (const store of linkedStores) store.ids().forEach(store.clear);
}

/**
 * `useState` whose value outlives a remount of the card. Pass `null` as the
 * interaction id to opt out (the hook then behaves like plain `useState`).
 */
export function useInteractionDraft<T>(
  interactionId: string | null | undefined,
  field: string,
  initial: T | (() => T),
): [T, Dispatch<SetStateAction<T>>] {
  const [value, setValue] = useState<T>(() => {
    if (interactionId) {
      const saved = readDraft<T>(interactionId, field);
      if (saved.found) return saved.value as T;
    }
    return typeof initial === "function" ? (initial as () => T)() : initial;
  });
  const idRef = useRef(interactionId);
  idRef.current = interactionId;
  const set = useCallback<Dispatch<SetStateAction<T>>>((action) => {
    setValue((previous) => {
      const next = typeof action === "function" ? (action as (prev: T) => T)(previous) : action;
      if (idRef.current) writeDraft(idRef.current, field, next);
      return next;
    });
  }, [field]);
  return [value, set];
}

/**
 * Run `effect` only when `key` changes after the first render. Card forms
 * reset their fields when the server-side interaction changes (a new status,
 * a recorded answer); doing that on mount would wipe a restored draft.
 */
export function useEffectOnChange(key: string, effect: () => void) {
  const previous = useRef(key);
  const effectRef = useRef(effect);
  effectRef.current = effect;
  useEffect(() => {
    if (previous.current === key) return;
    previous.current = key;
    effectRef.current();
  }, [key]);
}
