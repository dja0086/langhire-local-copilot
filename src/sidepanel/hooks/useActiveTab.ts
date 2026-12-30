import { useCallback, useEffect, useRef, useState } from 'react';
import {
  isBlockedHost,
  isLoopbackHost,
  KNOWN_ATS_SUFFIXES,
  matchesHostSuffix,
} from '../../shared/utils.js';

export interface ActiveTabState {
  id: number | null;
  url: string;
  title: string;
  originPattern: string | null;
  host: string;
  hasOriginPermission: boolean;
  isBlocked: boolean;
  isDeclaredAtsHost: boolean;
  isSupportedScheme: boolean;
}

export function computeOriginPattern(rawUrl: string): {
  originPattern: string | null;
  host: string;
  isDeclaredAtsHost: boolean;
  isSupportedScheme: boolean;
} {
  try {
    const parsed = new URL(rawUrl);
    const host = parsed.hostname.toLowerCase();
    const isHttps = parsed.protocol === 'https:';
    const isE2eLoopback =
      __LANGHIRE_E2E__ && parsed.protocol === 'http:' && isLoopbackHost(host);
    if (!isHttps && !isE2eLoopback) {
      return {
        originPattern: null,
        host,
        isDeclaredAtsHost: false,
        isSupportedScheme: false,
      };
    }
    const isDeclaredAtsHost = matchesHostSuffix(host, KNOWN_ATS_SUFFIXES) || isE2eLoopback;
    const originPattern = isE2eLoopback ? `http://${host}/*` : `https://${host}/*`;
    return { originPattern, host, isDeclaredAtsHost, isSupportedScheme: true };
  } catch {
    return {
      originPattern: null,
      host: '',
      isDeclaredAtsHost: false,
      isSupportedScheme: false,
    };
  }
}

export function useActiveTab(): {
  activeTab: ActiveTabState;
  refreshActiveTab: () => Promise<void>;
} {
  const [activeTab, setActiveTab] = useState<ActiveTabState>({
    id: null,
    url: '',
    title: '',
    originPattern: null,
    host: '',
    hasOriginPermission: false,
    isBlocked: false,
    isDeclaredAtsHost: false,
    isSupportedScheme: false,
  });

  const refreshSeqRef = useRef(0);

  const refreshActiveTab = useCallback(async () => {
    const seq = ++refreshSeqRef.current;
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    const url = tab?.url || '';
    const title = tab?.title || '';
    const { originPattern, host, isDeclaredAtsHost, isSupportedScheme } =
      computeOriginPattern(url);
    const hasOriginPermission =
      originPattern && isDeclaredAtsHost
        ? await chrome.permissions.contains({ origins: [originPattern] })
        : false;

    if (seq !== refreshSeqRef.current) return;

    setActiveTab({
      id: tab?.id ?? null,
      url,
      title,
      originPattern,
      host,
      hasOriginPermission,
      isBlocked: host ? isBlockedHost(host) : false,
      isDeclaredAtsHost,
      isSupportedScheme,
    });
  }, []);

  useEffect(() => {
    void refreshActiveTab();
    const onEvent = () => void refreshActiveTab();
    chrome.tabs.onActivated.addListener(onEvent);
    chrome.tabs.onUpdated.addListener(onEvent);
    chrome.permissions.onAdded.addListener(onEvent);
    chrome.permissions.onRemoved.addListener(onEvent);
    return () => {
      chrome.tabs.onActivated.removeListener(onEvent);
      chrome.tabs.onUpdated.removeListener(onEvent);
      chrome.permissions.onAdded.removeListener(onEvent);
      chrome.permissions.onRemoved.removeListener(onEvent);
    };
  }, [refreshActiveTab]);

  return { activeTab, refreshActiveTab };
}
