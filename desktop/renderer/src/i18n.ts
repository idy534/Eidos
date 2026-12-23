import { createElement, Fragment, useSyncExternalStore, type ReactNode } from "react";
import type { EidosRuntimeAPI } from "../../shared/ipc-api.js";
import { getLanguage, setLanguage, subscribeLanguage, type Language } from "../../shared/i18n/index.js";

/** Re-renders the caller when the interface language changes. Memoized components need it. */
export function useLanguage(): Language {
  return useSyncExternalStore(subscribeLanguage, getLanguage, getLanguage);
}

/** Puts elements into a translated sentence at its `<name/>` marks, so each language keeps its own word order. */
export function withElements(sentence: string, elements: Record<string, ReactNode>): ReactNode[] {
  return sentence.split(/<(\w+)\/>/).map((part, index) => createElement(Fragment, { key: index }, index % 2 ? elements[part] : part));
}

type LanguageSource = Partial<Pick<EidosRuntimeAPI, "initialLanguage" | "readLanguageSettings" | "onLanguageChange">>;

/** Follows the interface language Main owns. Call once, before the first render. */
export function followInterfaceLanguage(api: LanguageSource | undefined): void {
  const applyDocumentLanguage = () => { document.documentElement.lang = getLanguage(); };
  subscribeLanguage(applyDocumentLanguage);
  setLanguage(api?.initialLanguage ?? "zh-CN");
  applyDocumentLanguage();
  api?.onLanguageChange?.(setLanguage);
  // The initial value dates from window creation; after a reload only Main has the current one.
  void api?.readLanguageSettings?.().then(({ language }) => setLanguage(language), () => undefined);
}
