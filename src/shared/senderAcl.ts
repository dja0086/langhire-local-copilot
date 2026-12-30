export interface MinimalMessageSender {
  id?: string;
  url?: string;
  origin?: string;
  frameId?: number;
  tab?: { url?: string };
}

export function isTrustedExtensionSender(
  sender: MinimalMessageSender,
  runtimeId: string,
  extPrefix: string
): boolean {
  if (sender.id !== runtimeId) return false;
  const extOrigin = extPrefix.replace(/\/$/, '');
  if (typeof sender.url !== 'string' || !sender.url.startsWith(extPrefix)) return false;
  if (sender.origin !== undefined && sender.origin !== extOrigin) return false;
  if (sender.frameId !== undefined && sender.frameId !== 0) return false;
  if (sender.tab !== undefined) {
    if (typeof sender.tab.url !== 'string' || !sender.tab.url.startsWith(extPrefix)) {
      return false;
    }
  }
  return true;
}
