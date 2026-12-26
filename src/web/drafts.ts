import type { AnswerTarget } from "./api";
import { browserStorage, type StorageLike } from "./stateCache";

const MAX_SAVED_DRAFTS = 40;

/** Half-typed replies under one name, kept on this device. */
export interface DraftStore {
  read(): Record<string, string>;
  set(id: string, value: string): void;
  subscribe(changed: () => void): () => void;
}

export function createDraftStore(storageKey: string, storage: StorageLike | null = browserStorage()): DraftStore {
  let drafts: Record<string, string> = {};
  try {
    const saved = JSON.parse(storage?.getItem(storageKey) ?? "null") as unknown;
    if (saved && typeof saved === "object" && !Array.isArray(saved)) {
      drafts = Object.fromEntries(Object.entries(saved).filter(([, v]) => typeof v === "string" && v.length > 0));
    }
  } catch {
    // Nothing usable there
  }
  const listeners = new Set<() => void>();
  return {
    read: () => drafts,
    set(id, value) {
      const { [id]: _old, ...others } = drafts;
      const next = value.length > 0 ? { ...others, [id]: value } : others;
      drafts = Object.fromEntries(Object.entries(next).slice(-MAX_SAVED_DRAFTS));
      try {
        storage?.setItem(storageKey, JSON.stringify(drafts));
      } catch {
        // Private mode or no room: it lasts as long as the page
      }
      for (const changed of listeners) changed();
    },
    subscribe(changed) {
      listeners.add(changed);
      return () => void listeners.delete(changed);
    },
  };
}

const stores = new Map<string, DraftStore>();

/** One store for each name, so a list and whatever puts a draft back into it see the same thing. */
export function draftStore(storageKey: string): DraftStore {
  let store = stores.get(storageKey);
  if (!store) stores.set(storageKey, (store = createDraftStore(storageKey)));
  return store;
}

/** Drafts of answers, on a question card and on the task it becomes when it is saved for later. */
export const ANSWER_DRAFTS = "bodo:drafts:needs-you";

/** An answer that is on its way, from the tap on it or on Send until Bodo has it. */
export interface Outgoing {
  /** What Bodo knows it by, so it is kept once however often it is sent. */
  key: string;
  /** What it hides on the board while it can be undone. */
  id: string;
  text: string;
  /** Which question or task it is for, in case it can't be sent. */
  about: string;
  to: AnswerTarget;
  /** The draft it goes back to, if it was typed. */
  draftKey?: string;
  at: number;
  /** It couldn't be sent yet, and the board says so. */
  waiting?: true;
  /** Taken back while it waited, and only kept to learn whether it had arrived. */
  undone?: true;
}

export const OUTBOX_KEY = "bodo:outbox";
/** Later than this, sending it by itself would surprise you. It goes back in its box instead. */
const RESEND_MS = 60 * 60_000;

/** Whether something sent `at` that time is too old to send again without asking. */
export const isStale = (at: number, now: number, limit = RESEND_MS) => Math.abs(now - at) > limit;

export interface Outbox {
  all(): Outgoing[];
  add(entry: Outgoing): void;
  /** Whether it was still there to change. */
  update(key: string, change: Partial<Pick<Outgoing, "waiting" | "undone">>): boolean;
  /** Whether it was still there, so what is undone in one tab is not sent by another. */
  remove(key: string): boolean;
}

/** Read from storage each time, since other tabs use the same one. Kept in memory where storage fails. */
export function createOutbox(storage: StorageLike | null = browserStorage()): Outbox {
  let memory: Outgoing[] | null = null;
  const all = (): Outgoing[] => {
    if (memory) return memory;
    try {
      const saved = JSON.parse(storage?.getItem(OUTBOX_KEY) ?? "[]") as Outgoing[];
      return saved.filter((o) => o && [o.key, o.id, o.text, o.draftKey ?? ""].every((s) => typeof s === "string") && o.to);
    } catch {
      return [];
    }
  };
  const save = (entries: Outgoing[]) => {
    try {
      if (!storage) throw new Error("No storage");
      storage.setItem(OUTBOX_KEY, JSON.stringify(entries));
    } catch {
      memory = entries;
    }
  };
  return {
    all,
    add: (entry) => save([...all(), entry]),
    update(key, change) {
      const entries = all();
      if (!entries.some((o) => o.key === key)) return false;
      save(entries.map((o) => (o.key === key ? { ...o, ...change } : o)));
      return true;
    },
    remove(key) {
      const entries = all();
      const left = entries.filter((o) => o.key !== key);
      if (left.length === entries.length) return false;
      save(left);
      return true;
    },
  };
}

/** What a draft becomes when something sent comes back to it, after you may have typed more. */
export const putBack = (sent: string, since = "") =>
  !since.trim() || since.trim() === sent.trim() ? sent : `${sent}\n${since}`;
