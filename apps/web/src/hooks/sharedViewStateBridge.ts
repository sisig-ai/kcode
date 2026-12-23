import type { ClientViewStateKey } from "@kcode/contracts";

type SharedViewStateChangeListener = (key: ClientViewStateKey) => void;
type SharedViewStateListener = () => void;

const listeners = new Set<SharedViewStateChangeListener>();
const viewStateListeners = new Set<SharedViewStateListener>();

let themeSelectionProvider: () => boolean = () => false;
let adoptedDefaultWriteProvider: () => boolean = () => false;

export function subscribeSharedViewStateChanges(
  listener: SharedViewStateChangeListener,
): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function notifySharedViewStateChanged(key: ClientViewStateKey): void {
  for (const listener of listeners) listener(key);
}

export function subscribeSharedViewState(listener: SharedViewStateListener): () => void {
  viewStateListeners.add(listener);
  return () => {
    viewStateListeners.delete(listener);
  };
}

export function emitSharedViewStateChange(): void {
  for (const listener of viewStateListeners) listener();
}

export function registerSharedViewStateQueries(input: {
  readonly hasThemeSelection: () => boolean;
  readonly shouldWriteAdoptedDefaultTheme: () => boolean;
}): void {
  themeSelectionProvider = input.hasThemeSelection;
  adoptedDefaultWriteProvider = input.shouldWriteAdoptedDefaultTheme;
}

export function hasSharedThemeSelection(): boolean {
  return themeSelectionProvider();
}

export function shouldWriteAdoptedDefaultTheme(): boolean {
  return adoptedDefaultWriteProvider();
}
