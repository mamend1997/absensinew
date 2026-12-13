import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import './SearchableDropdown.css';

export interface SearchableDropdownOption {
  value: string;
  label: string;
  detail?: string;
}

interface SearchableDropdownProps {
  value: string;
  options: SearchableDropdownOption[];
  placeholder: string;
  searchPlaceholder: string;
  disabled?: boolean;
  required?: boolean;
  showSearch?: boolean;
  className?: string;
  onChange: (value: string) => void;
  ariaLabel?: string;
}

export default function SearchableDropdown({
  value,
  options,
  placeholder,
  searchPlaceholder,
  disabled,
  required,
  showSearch = true,
  className,
  onChange,
  ariaLabel,
}: SearchableDropdownProps) {
  const triggerRef = useRef<HTMLButtonElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [position, setPosition] = useState({ left: 0, top: 0, width: 280, maxHeight: 0, optionsMaxHeight: 260 });

  const selected = options.find((option) => option.value === value);
  const filtered = useMemo(() => {
    const normalized = query.trim().toLocaleLowerCase('id');
    return options.filter((option) =>
      `${option.label} ${option.detail ?? ''}`.toLocaleLowerCase('id').includes(normalized),
    );
  }, [options, query]);

  useLayoutEffect(() => {
    if (!open) return;
    function positionPopover() {
      const rect = triggerRef.current?.getBoundingClientRect();
      const popover = popoverRef.current;
      if (!rect || !popover) return;
      const width = Math.min(Math.max(280, Math.min(rect.width, 360)), window.innerWidth - 20);
      const left = Math.max(10, Math.min(rect.left, window.innerWidth - width - 10));
      const search = popover.querySelector<HTMLElement>('.searchable-dropdown-search');
      const options = popover.querySelector<HTMLElement>('.searchable-dropdown-options');
      const naturalOptionsHeight = Math.min(260, options?.scrollHeight ?? 0);
      const fixedHeight = (search?.offsetHeight ?? 0) + 18;
      const naturalHeight = fixedHeight + naturalOptionsHeight;
      const spaceBelow = Math.max(0, window.innerHeight - rect.bottom - 18);
      const spaceAbove = Math.max(0, rect.top - 18);
      const placeBelow = naturalHeight <= spaceBelow || spaceBelow >= spaceAbove;
      const availableHeight = Math.max(0, placeBelow ? spaceBelow : spaceAbove);
      const maxHeight = Math.min(naturalHeight, availableHeight);
      const optionsMaxHeight = Math.max(0, maxHeight - fixedHeight);
      const top = placeBelow
        ? rect.bottom + 8
        : Math.max(10, rect.top - maxHeight - 8);
      setPosition((current) => current.left === left && current.top === top &&
        current.width === width && current.maxHeight === maxHeight &&
        current.optionsMaxHeight === optionsMaxHeight
        ? current
        : { left, top, width, maxHeight, optionsMaxHeight });
    }

    positionPopover();
    window.setTimeout(() => searchRef.current?.focus(), 0);
    window.addEventListener('resize', positionPopover);
    window.addEventListener('scroll', positionPopover, true);
    return () => {
      window.removeEventListener('resize', positionPopover);
      window.removeEventListener('scroll', positionPopover, true);
    };
  }, [filtered, open]);

  useEffect(() => {
    if (!open) return;
    function closeOutside(event: MouseEvent) {
      const target = event.target as HTMLElement;
      if (triggerRef.current?.contains(target)) return;
      if (target.closest('.searchable-dropdown-popover')) return;
      setOpen(false);
    }
    function closeEscape(event: KeyboardEvent) {
      if (event.key === 'Escape') setOpen(false);
    }
    document.addEventListener('mousedown', closeOutside);
    document.addEventListener('keydown', closeEscape);
    return () => {
      document.removeEventListener('mousedown', closeOutside);
      document.removeEventListener('keydown', closeEscape);
    };
  }, [open]);

  function choose(option: SearchableDropdownOption) {
    onChange(option.value);
    setOpen(false);
    setQuery('');
  }

  return (
    <>
      <span className="searchable-dropdown-control">
        <button
        ref={triggerRef}
        type="button"
        className={['searchable-dropdown-trigger', open && 'is-open', className].filter(Boolean).join(' ')}
        disabled={disabled}
        aria-label={ariaLabel}
        aria-required={required && !disabled || undefined}
        aria-haspopup="listbox"
        aria-expanded={open}
        onClick={() => {
          setQuery('');
          setOpen((current) => !current);
        }}
      >
        <span className={selected ? '' : 'is-placeholder'}>{selected?.label ?? placeholder}</span>
        <i aria-hidden="true" />
        </button>
        {required && <input
          className="searchable-dropdown-validation"
          type="text"
          value={value}
          required
          disabled={disabled}
          data-validation-message={`Pilih ${placeholder.toLocaleLowerCase('id')}.`}
          tabIndex={-1}
          aria-hidden="true"
          onChange={() => {}}
          onInvalid={(event) => {
            event.preventDefault();
            triggerRef.current?.focus();
          }}
        />}
      </span>
      {open && createPortal(
        <div
          ref={popoverRef}
          className="searchable-dropdown-popover"
          role="listbox"
          aria-label={ariaLabel ?? placeholder}
          style={{
            left: position.left,
            top: position.top,
            width: position.width,
            maxHeight: position.maxHeight || undefined,
            '--searchable-dropdown-options-max-height': `${position.optionsMaxHeight}px`,
          } as React.CSSProperties}
        >
          {showSearch && <label className="searchable-dropdown-search">
            <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="11" cy="11" r="6"/><path d="m16 16 4 4"/></svg>
            <input
              ref={searchRef}
              type="search"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder={searchPlaceholder}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && filtered[0]) {
                  event.preventDefault();
                  choose(filtered[0]);
                }
              }}
            />
          </label>}
          <div className="searchable-dropdown-options">
            {filtered.map((option) => (
              <button
                type="button"
                role="option"
                aria-selected={option.value === value}
                className={option.value === value ? 'is-selected' : ''}
                key={option.value}
                onClick={() => choose(option)}
              >
                <span><strong>{option.label}</strong>{option.detail && <small>{option.detail}</small>}</span>
                {option.value === value && <b aria-hidden="true">✓</b>}
              </button>
            ))}
            {!filtered.length && <p>Data tidak ditemukan</p>}
          </div>
        </div>,
        document.body,
      )}
    </>
  );
}
