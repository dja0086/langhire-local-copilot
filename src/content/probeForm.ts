import type { FieldControlType, ProbedField, ProbeResult } from '../shared/types.js';
import {
  EMBEDDED_ATS_SUFFIXES,
  isBlockedHost,
  isLoopbackHost,
  matchesHostSuffix,
} from '../shared/utils.js';
import {
  getControlLabel,
  getIsolatedFieldMap,
  isControlVisible,
  isSensitiveControl,
  isSubmitControl,
  normalizeIdentifierTokens,
} from './domGuards.js';

function isCurrentlyEmpty(el: HTMLElement): boolean {
  if (el instanceof HTMLInputElement) {
    if (el.type === 'checkbox' || el.type === 'radio') return !el.checked;
    return el.value.trim() === '';
  }
  if (el instanceof HTMLTextAreaElement) {
    return el.value.trim() === '';
  }
  if (el instanceof HTMLSelectElement) {
    return !el.value || el.selectedIndex <= 0;
  }
  return (el.getAttribute('value') || el.textContent || '').trim() === '';
}

function detectControlType(el: HTMLElement): FieldControlType | null {
  if (isSubmitControl(el)) return null;
  if (el.getAttribute('role') === 'combobox') return 'combobox';
  if (el instanceof HTMLTextAreaElement) return 'textarea';
  if (el instanceof HTMLSelectElement) return 'select';
  if (el instanceof HTMLInputElement) {
    const t = el.type.toLowerCase();
    if (t === 'checkbox') return 'checkbox';
    if (t === 'radio') return 'radio';
    if (t === 'number') return 'number';
    if (t === 'date') return 'date';
    if (t === 'file') return null;
    if (['text', 'email', 'tel', 'url', 'search'].includes(t)) return 'text';
    return null;
  }
  return null;
}

function getRadioGroupLabel(radio: HTMLInputElement): string {
  const fieldset = radio.closest('fieldset');
  const legendText = fieldset?.querySelector('legend')?.textContent?.replace(/\s+/g, ' ').trim();
  if (legendText) return legendText;

  const radioGroup = radio.closest('[role="radiogroup"]');
  if (radioGroup) {
    const aria = radioGroup.getAttribute('aria-label')?.trim();
    if (aria) return aria;
    const labelledBy = radioGroup.getAttribute('aria-labelledby');
    if (labelledBy) {
      const text = labelledBy
        .split(/\s+/)
        .map((id) => document.getElementById(id)?.textContent?.trim() || '')
        .filter(Boolean)
        .join(' ');
      if (text) return text;
    }
    const heading = radioGroup.querySelector('h1,h2,h3,h4,h5,h6,p,label')?.textContent?.replace(/\s+/g, ' ').trim();
    if (heading) return heading;
  }

  return normalizeIdentifierTokens(radio.name || '') || getControlLabel(radio);
}

function collectUnpermittedEmbeds(): string[] {
  if (window !== window.top) return [];
  const embeds = new Set<string>();
  for (const iframe of Array.from(document.querySelectorAll('iframe[src]'))) {
    const src = iframe.getAttribute('src');
    if (!src) continue;
    try {
      const parsed = new URL(src, window.location.href);
      if (parsed.origin === window.location.origin) continue;
      const isHttpsAts =
        parsed.protocol === 'https:' && matchesHostSuffix(parsed.hostname, EMBEDDED_ATS_SUFFIXES);
      const isE2eLoopback =
        __LANGHIRE_E2E__ &&
        parsed.protocol === 'http:' &&
        isLoopbackHost(window.location.hostname) &&
        isLoopbackHost(parsed.hostname);
      if (isHttpsAts || isE2eLoopback) {
        embeds.add(parsed.origin);
      }
    } catch {
      // Ignore invalid iframe src
    }
  }
  return Array.from(embeds);
}

export default function probeFrame(): ProbeResult {
  const origin = window.location.origin;
  const host = window.location.hostname.toLowerCase();
  const isHttps = window.location.protocol === 'https:';
  const isAllowedLoopback = __LANGHIRE_E2E__ && window.location.protocol === 'http:' && isLoopbackHost(host);

  if ((!isHttps && !isAllowedLoopback) || isBlockedHost(host)) {
    return {
      eligible: false,
      origin,
      fields: [],
      hasFileInput: false,
      unpermittedEmbedOrigins: [],
    };
  }

  let isSameOriginAsTop = window === window.top;
  if (!isSameOriginAsTop) {
    try {
      isSameOriginAsTop = window.top?.location.origin === origin;
    } catch {
      isSameOriginAsTop = false;
    }
  }

  const eligible =
    isSameOriginAsTop ||
    matchesHostSuffix(host, EMBEDDED_ATS_SUFFIXES) ||
    isAllowedLoopback;

  if (!eligible) {
    return {
      eligible: false,
      origin,
      fields: [],
      hasFileInput: false,
      unpermittedEmbedOrigins: [],
    };
  }

  const fieldMap = getIsolatedFieldMap();
  fieldMap.clear();

  const fields: ProbedField[] = [];
  const fileInputs = Array.from(
    document.querySelectorAll<HTMLInputElement>(
      'input[type="file"]:not([disabled]), [data-automation-id="file-upload-input-ref"] input[type="file"]:not([disabled])'
    )
  );
  const hasFileInput = fileInputs.length > 0;

  const controls = Array.from(
    document.querySelectorAll<HTMLElement>(
      'input:not([type="file"]):not([disabled]):not([readonly]), textarea:not([disabled]):not([readonly]), select:not([disabled]), [role="combobox"]'
    )
  );

  const seenRadioGroups = new Set<string>();

  for (const el of controls) {
    const type = detectControlType(el);
    if (!type) continue;
    if (!isControlVisible(el)) continue;

    if (el instanceof HTMLInputElement && el.type === 'radio' && el.name) {
      if (seenRadioGroups.has(el.name)) continue;
      seenRadioGroups.add(el.name);
      const group = Array.from(
        document.querySelectorAll<HTMLInputElement>(
          `input[type="radio"][name="${CSS.escape(el.name)}"]:not([disabled])`
        )
      ).filter((r) => isControlVisible(r));
      if (group.length === 0 || group.some((r) => r.checked)) continue;

      const groupLabel = getRadioGroupLabel(el);
      if (!groupLabel || isSensitiveControl(el, groupLabel)) continue;

      const options = group
        .map((r) => getControlLabel(r) || r.value)
        .filter(Boolean)
        .slice(0, 25);

      const fid = crypto.randomUUID();
      fieldMap.set(fid, new WeakRef(el));
      fields.push({
        fid,
        frameId: 0,
        label: groupLabel.slice(0, 200),
        type: 'radio',
        required: group.some((r) => r.hasAttribute('required') || r.getAttribute('aria-required') === 'true'),
        options,
      });
      continue;
    }

    if (!isCurrentlyEmpty(el)) continue;

    const label = getControlLabel(el);
    if (!label || isSensitiveControl(el, label)) continue;

    const fid = crypto.randomUUID();
    fieldMap.set(fid, new WeakRef(el));

    let options: string[] | undefined;
    if (el instanceof HTMLSelectElement) {
      options = Array.from(el.options)
        .map((o) => o.textContent?.trim() || o.value.trim())
        .filter(Boolean)
        .slice(0, 25);
    }

    fields.push({
      fid,
      frameId: 0,
      label: label.slice(0, 200),
      type,
      required: el.hasAttribute('required') || el.getAttribute('aria-required') === 'true',
      options,
    });
  }

  return {
    eligible: true,
    origin,
    fields,
    hasFileInput,
    unpermittedEmbedOrigins: collectUnpermittedEmbeds(),
  };
}
