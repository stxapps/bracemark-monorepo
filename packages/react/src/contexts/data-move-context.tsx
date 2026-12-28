'use client';

import { createContext, useContext } from 'react';

import type { DataMove } from '../hooks/use-data-move-runner';

// The one copy a device shows and runs, for every place that draws it: the notice over the
// links and Settings, and the first-sync gate. Each app's DataMoveProvider fills it.
export const DataMoveContext = createContext<DataMove | null>(null);

export function useDataMove(): DataMove {
  const move = useContext(DataMoveContext);
  if (!move) throw new Error('useDataMove must be used within <DataMoveProvider>');
  return move;
}
