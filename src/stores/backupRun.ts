import { create } from "zustand";

import type { BackupProgress } from "@/lib/bindings";

/**
 * The backup progress the shell shows while a settings page may already be gone.
 *
 * The command runs in Rust and emits one event per phase; this store keeps only
 * the latest one. `start` clears the previous run (including its finished
 * badge), `finish` keeps a terminal badge until the reader closes it, and
 * `clear` on settle only drops the in-flight progress. The run id it remembers
 * is then ignored, so an event already in flight cannot revive the pill after
 * the work is over. A short list rather than one id because the previous run's
 * last event can arrive while the next one is already on screen.
 */
export interface BackupResult {
  tone: "success" | "error";
  title: string;
  detail: string;
}

interface BackupRunState {
  progress: BackupProgress | null;
  /** A completed run stays visible as a dismissible notice, like the other run pills. */
  result: BackupResult | null;
  collapsed: boolean;
  ignoredRunIds: string[];
  report: (progress: BackupProgress) => void;
  start: () => void;
  finish: (result: BackupResult) => void;
  clear: () => void;
  dismiss: () => void;
  setCollapsed: (collapsed: boolean) => void;
}

/** Four is plenty: runs are started one at a time, and an in-flight event is late by seconds. */
const REMEMBERED_RUNS = 4;

function rememberRun(ids: string[], progress: BackupProgress | null): string[] {
  return progress ? [...ids, progress.runId].slice(-REMEMBERED_RUNS) : ids;
}

export const useBackupRun = create<BackupRunState>()((set) => ({
  progress: null,
  result: null,
  collapsed: false,
  ignoredRunIds: [],

  report: (progress) =>
    set((state) => {
      if (state.ignoredRunIds.includes(progress.runId)) return state;
      return { progress, result: null };
    }),

  start: () => set({ progress: null, result: null, collapsed: false }),

  finish: (result) =>
    set((state) => ({
      progress: null,
      result,
      collapsed: false,
      ignoredRunIds: rememberRun(state.ignoredRunIds, state.progress),
    })),

  clear: () =>
    set((state) => ({
      progress: null,
      ignoredRunIds: rememberRun(state.ignoredRunIds, state.progress),
    })),

  dismiss: () => set({ progress: null, result: null, collapsed: false }),

  setCollapsed: (collapsed) => set({ collapsed }),
}));
