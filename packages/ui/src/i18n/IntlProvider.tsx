import { readSafeLocalStorage,writeSafeLocalStorage } from "@/lib/browserEnvironment.js";
import type { IBroadcastService,ISettingService } from "@orvlet/services";
import type { Locale,LocalePreference } from "@orvlet/shared";
import type { ReactNode } from "react";
import { createContext,useCallback,useContext,useEffect,useMemo } from "react";
import enUS from "./locales/en-US.js";

export interface IntlInstance {
  formatMessage(descriptor: { id: string }, values?: Record<string, string | number>): string;
}

const LOCALE_PREFERENCE_KEY = "orvlet-locale-preference";
const LEGACY_LOCALE_KEY = "orvlet-locale";
const STATE_LOCALE_CHANNEL = "state:locale";
const ENGLISH = "en-US" as const;
const messages: Record<string, string> = enUS;
// One pass keeps inserted names and paths literal, even when they look like placeholders.
const MESSAGE_TOKEN = /\{([\w.-]+)(?:, plural, one \{([^{}]*)\} other \{([^{}]*)\})?\}/gu;
const intl: IntlInstance = {
  formatMessage({ id }, values) {
    const message = messages[id] ?? id;
    if (!values) return message;
    return message.replace(MESSAGE_TOKEN, (token, key: string, one?: string, other?: string) => {
      if (!Object.hasOwn(values, key)) return token;
      const value = String(values[key]);
      if (one === undefined || other === undefined) return value;
      return (value === "1" ? one : other).replaceAll("#", () => value);
    });
  },
};

interface IntlContextValue {
  intl: IntlInstance;
  locale: Locale;
  localePreference: LocalePreference;
  setLocale: (locale: Locale) => void;
  setLocalePreference: (localePreference: LocalePreference) => void;
}

const IntlContext = createContext<IntlContextValue | null>(null);

function persistEnglishLocally(): void {
  for (const key of [LOCALE_PREFERENCE_KEY, LEGACY_LOCALE_KEY]) {
    if (readSafeLocalStorage(key) !== ENGLISH) writeSafeLocalStorage(key, ENGLISH);
  }
}

function isLegacyLocalePayload(payload: unknown): boolean {
  if (payload === "zh-CN" || payload === "system") return true;
  if (!payload || typeof payload !== "object") return false;
  const candidate = payload as { preference?: unknown; resolvedLocale?: unknown };
  return candidate.preference === "zh-CN" || candidate.preference === "system"
    || candidate.resolvedLocale === "zh-CN";
}

/** One English catalog; legacy language inputs migrate without changing other settings. */
export function OrvletIntlProvider({ children, settingService, broadcastService }: {
  children: ReactNode;
  settingService?: ISettingService;
  broadcastService?: Pick<IBroadcastService, "send" | "onMessage">;
  // Preserve source compatibility with hosts built before the English-only migration.
  initialLocale?: Locale;
  preferSettingServiceLocale?: boolean;
  resolveSystemLocale?: () => Locale | Promise<Locale>;
}) {
  const persistEnglish = useCallback(() => {
    persistEnglishLocally();
    // A failed or stalled persistence request must not block rendering or another attempt.
    void settingService?.update({ locale: ENGLISH, localePreference: ENGLISH }).catch(() => {});
  }, [settingService]);

  useEffect(() => {
    persistEnglishLocally();
    let disposed = false;
    void settingService?.get().then((settings) => {
      if (!disposed && (settings.locale !== ENGLISH || settings.localePreference !== ENGLISH)) {
        persistEnglish();
      }
    }).catch(() => {});
    return () => { disposed = true; };
  }, [settingService, persistEnglish]);

  useEffect(() => {
    const subscription = broadcastService?.onMessage((message) => {
      if (message.channel === STATE_LOCALE_CHANNEL && isLegacyLocalePayload(message.payload)) {
        // Never rebroadcast an incoming update; normal English messages are already satisfied.
        persistEnglish();
      }
    });
    return () => subscription?.dispose();
  }, [broadcastService, persistEnglish]);

  const setLocalePreference = useCallback((_requested: LocalePreference) => {
    persistEnglish();
    // Compatibility callers receive the resolved language, never an unavailable catalog.
    void broadcastService?.send({
      channel: STATE_LOCALE_CHANNEL,
      payload: { preference: ENGLISH, resolvedLocale: ENGLISH },
    }).catch(() => {});
  }, [broadcastService, persistEnglish]);

  const setLocale = useCallback((requested: Locale) => {
    setLocalePreference(requested);
  }, [setLocalePreference]);

  const value = useMemo<IntlContextValue>(() => ({
    intl, locale: ENGLISH, localePreference: ENGLISH, setLocale, setLocalePreference,
  }), [setLocale, setLocalePreference]);

  return <IntlContext value={value}>{children}</IntlContext>;
}

export function useOptionalOrvletIntl(): IntlContextValue | null {
  return useContext(IntlContext);
}

export function useOrvletIntl(): IntlContextValue {
  const context = useContext(IntlContext);
  if (!context) throw new Error("useOrvletIntl must be used within OrvletIntlProvider");
  return context;
}
