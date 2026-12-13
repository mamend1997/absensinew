import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import './CustomTooltipLayer.css';

const TOOLTIP_ID = 'custom-tooltip-layer';

interface TooltipState {
  text: string;
  left: number;
  top: number;
  placement: 'above' | 'below';
  kind: 'hint' | 'error';
}

interface ActiveTooltip {
  element: HTMLElement;
  previousDescription: string | null;
  kind: TooltipState['kind'];
}

function positionFor(element: HTMLElement): Pick<TooltipState, 'left' | 'top' | 'placement'> {
  const rect = element.getBoundingClientRect();
  const halfWidth = Math.min(150, Math.max(0, (window.innerWidth - 24) / 2));
  const center = rect.left + rect.width / 2;
  const left = Math.max(12 + halfWidth, Math.min(center, window.innerWidth - 12 - halfWidth));
  const placement = rect.top >= 72 ? 'above' : 'below';
  return {
    left,
    top: placement === 'above' ? rect.top - 8 : rect.bottom + 8,
    placement,
  };
}

function fieldLabel(element: HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement) {
  const label = element.labels?.[0]?.innerText.replace(/\s+/g, ' ').trim();
  return element.getAttribute('aria-label') || label || element.getAttribute('placeholder') || 'Kolom ini';
}

function validationMessage(element: HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement) {
  const label = fieldLabel(element);
  const validity = element.validity;
  if (validity.valueMissing) return `${label} wajib diisi.`;
  if (validity.typeMismatch && element instanceof HTMLInputElement && element.type === 'email') {
    return 'Masukkan alamat email dengan format yang valid.';
  }
  if (validity.patternMismatch) {
    return element.dataset.validationMessage || `Format ${label.toLocaleLowerCase('id')} belum sesuai.`;
  }
  if (validity.tooShort && element instanceof HTMLInputElement) {
    return `Masukkan minimal ${element.minLength} karakter.`;
  }
  if (validity.rangeUnderflow || validity.rangeOverflow) return `Nilai ${label.toLocaleLowerCase('id')} berada di luar batas.`;
  return `Periksa kembali ${label.toLocaleLowerCase('id')}.`;
}

export default function CustomTooltipLayer() {
  const [tooltip, setTooltip] = useState<TooltipState | null>(null);
  const activeRef = useRef<ActiveTooltip | null>(null);
  const invalidFormsRef = useRef(new WeakSet<HTMLFormElement>());

  useEffect(() => {
    function restoreDescription() {
      const active = activeRef.current;
      if (!active) return;
      const currentIds = active.element.getAttribute('aria-describedby')?.split(/\s+/).filter(Boolean) ?? [];
      if (currentIds.includes(TOOLTIP_ID)) {
        if (active.previousDescription) active.element.setAttribute('aria-describedby', active.previousDescription);
        else active.element.removeAttribute('aria-describedby');
      }
      activeRef.current = null;
    }

    function hideTooltip() {
      restoreDescription();
      setTooltip(null);
    }

    function showTooltip(element: HTMLElement, text: string, kind: TooltipState['kind']) {
      const active = activeRef.current;
      if (active?.element !== element) {
        restoreDescription();
        const previousDescription = element.getAttribute('aria-describedby');
        const ids = previousDescription?.split(/\s+/).filter(Boolean) ?? [];
        if (!ids.includes(TOOLTIP_ID)) {
          element.setAttribute('aria-describedby', [...ids, TOOLTIP_ID].join(' '));
        }
        activeRef.current = { element, previousDescription, kind };
      } else {
        active.kind = kind;
      }
      setTooltip({ text, ...positionFor(element), kind });
    }

    function tooltipTarget(target: EventTarget | null) {
      if (!(target instanceof Element)) return null;
      const element = target.closest<HTMLElement>('[data-tooltip]');
      const text = element?.dataset.tooltip?.trim();
      return element && text ? { element, text } : null;
    }

    function onPointerOver(event: PointerEvent) {
      if (event.pointerType && event.pointerType !== 'mouse') return;
      const target = tooltipTarget(event.target);
      const active = activeRef.current;
      if (active?.kind === 'error' && (!target || target.element !== active.element)) hideTooltip();
      if (target) showTooltip(target.element, target.text, 'hint');
    }

    function onPointerOut(event: PointerEvent) {
      const active = activeRef.current;
      if (!active || !(event.target instanceof Element) || !active.element.contains(event.target)) return;
      if (event.relatedTarget instanceof Node && active.element.contains(event.relatedTarget)) return;
      hideTooltip();
    }

    function onFocusIn(event: FocusEvent) {
      const target = tooltipTarget(event.target);
      const active = activeRef.current;
      if (active?.kind === 'error' && event.target instanceof Node && !active.element.contains(event.target)) {
        hideTooltip();
      }
      if (target) showTooltip(target.element, target.text, 'hint');
    }

    function onFocusOut(event: FocusEvent) {
      const active = activeRef.current;
      if (!active || !(event.target instanceof Node) || !active.element.contains(event.target)) return;
      if (event.relatedTarget instanceof Node && active.element.contains(event.relatedTarget)) return;
      hideTooltip();
    }

    function onInvalid(event: Event) {
      if (!(event.target instanceof HTMLInputElement ||
        event.target instanceof HTMLSelectElement ||
        event.target instanceof HTMLTextAreaElement)) return;
      const element = event.target;
      if (!element.willValidate) return;
      event.preventDefault();
      const form = element.form;
      if (form) {
        if (invalidFormsRef.current.has(form)) return;
        invalidFormsRef.current.add(form);
        window.setTimeout(() => invalidFormsRef.current.delete(form), 0);
      }
      const customTrigger = element.closest('.searchable-dropdown-control, .custom-date-control, .clock-time-control')
        ?.querySelector<HTMLElement>('button[aria-haspopup]');
      if (customTrigger) {
        showTooltip(customTrigger, element.dataset.validationMessage || validationMessage(element), 'error');
        return;
      }
      if (element.getAttribute('aria-hidden') === 'true') return;
      showTooltip(element, validationMessage(element), 'error');
    }

    function onInput(event: Event) {
      const active = activeRef.current;
      if (!active || active.kind !== 'error' || active.element !== event.target) return;
      const element = event.target;
      if (element instanceof HTMLInputElement ||
        element instanceof HTMLSelectElement ||
        element instanceof HTMLTextAreaElement) {
        if (element.validity.valid) hideTooltip();
      }
    }

    function onKeyDown(event: KeyboardEvent) {
      if (event.key === 'Escape') hideTooltip();
    }

    document.addEventListener('pointerover', onPointerOver);
    document.addEventListener('pointerout', onPointerOut);
    document.addEventListener('focusin', onFocusIn);
    document.addEventListener('focusout', onFocusOut);
    document.addEventListener('invalid', onInvalid, true);
    document.addEventListener('input', onInput, true);
    document.addEventListener('keydown', onKeyDown);
    window.addEventListener('resize', hideTooltip);
    window.addEventListener('scroll', hideTooltip, true);
    return () => {
      document.removeEventListener('pointerover', onPointerOver);
      document.removeEventListener('pointerout', onPointerOut);
      document.removeEventListener('focusin', onFocusIn);
      document.removeEventListener('focusout', onFocusOut);
      document.removeEventListener('invalid', onInvalid, true);
      document.removeEventListener('input', onInput, true);
      document.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('resize', hideTooltip);
      window.removeEventListener('scroll', hideTooltip, true);
      restoreDescription();
    };
  }, []);

  if (!tooltip) return null;
  return createPortal(
    <div
      id={TOOLTIP_ID}
      className={`custom-tooltip is-${tooltip.placement}${tooltip.kind === 'error' ? ' is-error' : ''}`}
      role={tooltip.kind === 'error' ? 'alert' : 'tooltip'}
      style={{ left: tooltip.left, top: tooltip.top }}
    >
      {tooltip.text}
    </div>,
    document.body,
  );
}
