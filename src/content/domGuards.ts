const SENSITIVE_AUTOCOMPLETE = new Set([
  'current-password',
  'new-password',
  'one-time-code',
  'cc-name',
  'cc-given-name',
  'cc-additional-name',
  'cc-family-name',
  'cc-number',
  'cc-exp',
  'cc-exp-month',
  'cc-exp-year',
  'cc-csc',
  'cc-type',
]);

const SENSITIVE_LABEL_REGEX =
  /\b(password|passcode|otp|one[\s-]?time|ssn|social security|credit card|card number|cvv|cvc|routing number|bank account|iban|swift|passport|driver'?s? license|tax id|ein|tin)\b/i;

export function normalizeIdentifierTokens(raw: string): string {
  return raw
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/[_\-[\].]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function isSubmitControl(el: HTMLElement): boolean {
  if (el instanceof HTMLInputElement) {
    const t = el.type.toLowerCase();
    return t === 'submit' || t === 'button' || t === 'reset' || t === 'image';
  }
  if (el instanceof HTMLButtonElement) {
    // In HTML5, <button> inside <form> without explicit type defaults to "submit"
    return el.type.toLowerCase() === 'submit' || !el.hasAttribute('type');
  }
  if (el.getAttribute('type')?.toLowerCase() === 'submit') {
    return true;
  }
  return false;
}

export function getControlLabel(el: HTMLElement): string {
  const ariaLabel = el.getAttribute('aria-label')?.trim();
  if (ariaLabel) return ariaLabel;

  const labelledBy = el.getAttribute('aria-labelledby');
  if (labelledBy) {
    const parts = labelledBy
      .split(/\s+/)
      .map((id) => document.getElementById(id)?.textContent?.trim() || '')
      .filter(Boolean);
    if (parts.length > 0) return parts.join(' ');
  }

  const id = el.getAttribute('id');
  if (id) {
    const explicit = document.querySelector(`label[for="${CSS.escape(id)}"]`);
    const txt = explicit?.textContent?.replace(/\s+/g, ' ').trim();
    if (txt) return txt;
  }

  const wrapping = el.closest('label');
  if (wrapping) {
    const clone = wrapping.cloneNode(true) as HTMLElement;
    clone.querySelectorAll('input,select,textarea').forEach((n) => n.remove());
    const txt = clone.textContent?.replace(/\s+/g, ' ').trim();
    if (txt) return txt;
  }

  const placeholder = el.getAttribute('placeholder')?.trim();
  if (placeholder) return placeholder;

  const name = el.getAttribute('name')?.trim();
  if (name) return normalizeIdentifierTokens(name);

  return '';
}

export function isSensitiveControl(el: HTMLElement, label: string): boolean {
  if (isSubmitControl(el)) return true;
  if (el instanceof HTMLInputElement) {
    const t = el.type.toLowerCase();
    if (t === 'password' || t === 'hidden') return true;
  }
  const ac = (el.getAttribute('autocomplete') || '').toLowerCase().trim();
  if (ac) {
    for (const token of ac.split(/\s+/)) {
      if (SENSITIVE_AUTOCOMPLETE.has(token) || token.startsWith('cc-')) {
        return true;
      }
    }
  }
  const normalizedMeta = [
    normalizeIdentifierTokens(el.getAttribute('name') || ''),
    normalizeIdentifierTokens(el.getAttribute('id') || ''),
    label,
  ].join(' ');
  return SENSITIVE_LABEL_REGEX.test(normalizedMeta);
}

export function isControlVisible(el: HTMLElement): boolean {
  if (el.getAttribute('aria-hidden') === 'true') return false;
  if (typeof el.checkVisibility === 'function') {
    if (!el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) {
      return false;
    }
  }
  // Walk ancestors to catch low-opacity cloaking (CSS opacity is non-inherited)
  let cur: HTMLElement | null = el;
  while (cur) {
    const style = window.getComputedStyle(cur);
    if (style.display === 'none' || style.visibility === 'hidden') return false;
    if (parseFloat(style.opacity || '1') <= 0.05) return false;
    if (cur.getAttribute('aria-hidden') === 'true') return false;
    cur = cur.parentElement;
  }

  const rect = el.getBoundingClientRect();
  const isCheckOrRadio =
    el instanceof HTMLInputElement && (el.type === 'checkbox' || el.type === 'radio');
  const minW = isCheckOrRadio ? 10 : 20;
  const minH = isCheckOrRadio ? 10 : 16;
  if (rect.width < minW || rect.height < minH) return false;

  // Use document-relative coordinates so controls scrolled above viewport stay eligible
  const docLeft = rect.left + window.scrollX;
  const docRight = rect.right + window.scrollX;
  const docBottom = rect.bottom + window.scrollY;
  const maxDocWidth = Math.max(document.documentElement.scrollWidth, window.innerWidth) + 50;

  if (docRight < 0 || docBottom < 0 || docLeft > maxDocWidth) return false;
  return true;
}

export function getIsolatedFieldMap(): Map<string, WeakRef<HTMLElement>> {
  const g = globalThis as typeof globalThis & {
    __langhireFieldMap?: Map<string, WeakRef<HTMLElement>>;
  };
  if (!g.__langhireFieldMap) {
    g.__langhireFieldMap = new Map();
  }
  return g.__langhireFieldMap;
}
