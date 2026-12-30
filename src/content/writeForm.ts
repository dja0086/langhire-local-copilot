import type {
  ResumeUploadChunkMessage,
  ResumeUploadResultMessage,
  WriteFrameValuesMessage,
  WriteFrameValuesResponse,
} from '../shared/messages.js';
import { base64ToUint8Array } from '../shared/utils.js';
import {
  getControlLabel,
  getIsolatedFieldMap,
  isSensitiveControl,
  isSubmitControl,
} from './domGuards.js';

declare global {
  var __langhireWriteReady: boolean | undefined;
}

function setNativeValue(
  el: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement,
  value: string
): boolean {
  if (el instanceof HTMLInputElement) {
    const desc = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value');
    desc?.set?.call(el, value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return el.value === value;
  }
  if (el instanceof HTMLTextAreaElement) {
    const desc = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value');
    desc?.set?.call(el, value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return el.value === value;
  }
  if (el instanceof HTMLSelectElement) {
    const targetLower = value.trim().toLowerCase();
    const match = Array.from(el.options).find(
      (o) =>
        o.value.trim().toLowerCase() === targetLower ||
        (o.textContent || '').trim().toLowerCase() === targetLower
    );
    if (!match) return false;
    const desc = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value');
    desc?.set?.call(el, match.value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return el.value === match.value;
  }
  return false;
}

function applyPairToElement(
  el: HTMLElement,
  value: string | string[]
): boolean {
  // Re-verify non-submit and non-sensitive invariants right before mutating or clicking
  if (!el.isConnected || isSubmitControl(el) || isSensitiveControl(el, getControlLabel(el))) {
    return false;
  }

  const scalar = Array.isArray(value) ? value[0] ?? '' : value;

  if (el instanceof HTMLInputElement && el.type === 'checkbox') {
    const wantChecked = /^(true|yes|1|on)$/i.test(scalar.trim());
    if (el.checked !== wantChecked) {
      el.click();
    }
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return el.checked === wantChecked;
  }

  if (el instanceof HTMLInputElement && el.type === 'radio') {
    if (el.name) {
      const radios = Array.from(
        document.querySelectorAll<HTMLInputElement>(
          `input[type="radio"][name="${CSS.escape(el.name)}"]:not([disabled])`
        )
      );
      const targetLower = scalar.trim().toLowerCase();
      const targetRadio = radios.find((r) => {
        const lbl = getControlLabel(r).toLowerCase();
        return r.value.trim().toLowerCase() === targetLower || lbl === targetLower;
      });
      if (!targetRadio || isSubmitControl(targetRadio)) return false;
      targetRadio.click();
      targetRadio.dispatchEvent(new Event('change', { bubbles: true }));
      return targetRadio.checked;
    }
    el.click();
    return el.checked;
  }

  if (el.getAttribute('role') === 'combobox') {
    el.focus();
    el.click();
    if (el instanceof HTMLInputElement) {
      setNativeValue(el, scalar);
    }
    const listboxId = el.getAttribute('aria-controls');
    const scope = listboxId ? document.getElementById(listboxId) : document;
    const options = Array.from(
      (scope ?? document).querySelectorAll<HTMLElement>('[role="option"]')
    );
    const hit = options.find(
      (opt) => opt.textContent?.trim().toLowerCase() === scalar.trim().toLowerCase()
    );
    if (hit && !isSubmitControl(hit)) {
      hit.click();
      return true;
    }
    return false;
  }

  if (
    el instanceof HTMLInputElement ||
    el instanceof HTMLTextAreaElement ||
    el instanceof HTMLSelectElement
  ) {
    return setNativeValue(el, scalar);
  }

  return false;
}

function attachClearHighlightOnEdit(el: HTMLElement): void {
  const controller = new AbortController();
  const clear = () => {
    el.style.outline = '';
    controller.abort();
  };
  el.addEventListener('input', clear, { signal: controller.signal });
  el.addEventListener('change', clear, { signal: controller.signal });
}

async function applyPairsBatched(
  pairs: Array<{ fid: string; value: string | string[] }>
): Promise<WriteFrameValuesResponse> {
  const BATCH = 20;
  let appliedCount = 0;
  const needsManualFids: string[] = [];
  const fieldMap = getIsolatedFieldMap();

  for (let i = 0; i < pairs.length; i += BATCH) {
    const slice = pairs.slice(i, i + BATCH);
    await new Promise<void>((resolve) => {
      requestAnimationFrame(() => {
        for (const pair of slice) {
          const el = fieldMap.get(pair.fid)?.deref();
          if (!el || !el.isConnected) {
            needsManualFids.push(pair.fid);
            continue;
          }
          const ok = applyPairToElement(el, pair.value);
          if (ok) {
            appliedCount += 1;
            el.style.outline = '2px solid #10b981';
            attachClearHighlightOnEdit(el);
          } else {
            needsManualFids.push(pair.fid);
          }
        }
        resolve();
      });
    });
  }

  return { appliedCount, needsManualFids };
}

function attachResumeFile(
  bytes: Uint8Array,
  filename: string,
  mimeType: string
): ResumeUploadResultMessage {
  const fileInputs = Array.from(
    document.querySelectorAll<HTMLInputElement>('input[type="file"]:not([disabled])')
  );
  // Prefer resume/cv-named inputs (e.g. Ashby's _systemfield_resume over its top-of-form autofill dropzone,
  // and Greenhouse's resume input over cover_letter).
  const fileInput =
    fileInputs.find((el) =>
      /resume|cv/i.test(`${el.name} ${el.id} ${el.getAttribute('aria-label') || ''}`)
    ) ??
    fileInputs[0] ??
    null;
  if (!fileInput) {
    return {
      attached: false,
      fallbackMessage: `Click Browse to attach ${filename}`,
    };
  }

  try {
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    const file = new File([copy.buffer], filename, { type: mimeType || 'application/pdf' });
    const dt = new DataTransfer();
    dt.items.add(file);
    fileInput.files = dt.files;
    fileInput.dispatchEvent(new Event('input', { bubbles: true }));
    fileInput.dispatchEvent(new Event('change', { bubbles: true }));

    const attached =
      Boolean(fileInput.files && fileInput.files.length === 1 && fileInput.files[0].name === filename);
    return attached
      ? { attached: true }
      : { attached: false, fallbackMessage: `Click Browse to attach ${filename}` };
  } catch {
    return {
      attached: false,
      fallbackMessage: `Click Browse to attach ${filename}`,
    };
  }
}

if (!globalThis.__langhireWriteReady) {
  globalThis.__langhireWriteReady = true;

  chrome.runtime.onMessage.addListener(
    (
      msg: WriteFrameValuesMessage,
      _sender,
      sendResponse: (resp: WriteFrameValuesResponse) => void
    ) => {
      if (msg?.type !== 'WRITE_FRAME_VALUES') return;
      (async () => {
        const result = await applyPairsBatched(msg.pairs || []);
        sendResponse(result);
      })();
      return true;
    }
  );

  chrome.runtime.onConnect.addListener((port) => {
    if (port.name !== 'resume-upload') return;
    const chunks: string[] = [];
    let expectedTotal = 0;
    let filename = 'resume.pdf';
    let mimeType = 'application/pdf';

    port.onMessage.addListener((msg: ResumeUploadChunkMessage) => {
      expectedTotal = msg.total;
      filename = msg.filename;
      mimeType = msg.mimeType;
      chunks[msg.seq] = msg.chunkB64;

      if (chunks.filter((c) => typeof c === 'string').length === expectedTotal) {
        const decodedParts = chunks.map((b64) => base64ToUint8Array(b64));
        const totalBytes = decodedParts.reduce((s, p) => s + p.byteLength, 0);
        const combined = new Uint8Array(totalBytes);
        let offset = 0;
        for (const part of decodedParts) {
          combined.set(part, offset);
          offset += part.byteLength;
        }
        const res = attachResumeFile(combined, filename, mimeType);
        port.postMessage(res);
      }
    });
  });
}
