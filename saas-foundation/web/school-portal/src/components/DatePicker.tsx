import { useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import './DatePicker.css';

interface DatePickerProps {
  value: string;
  onChange: (value: string) => void;
  ariaLabel: string;
  required?: boolean;
  disabled?: boolean;
  placeholder?: string;
  variant?: 'default' | 'birth-date';
}

const WEEKDAYS = ['Sen', 'Sel', 'Rab', 'Kam', 'Jum', 'Sab', 'Min'];
const SUNDAY_FIRST_WEEKDAYS = ['Min', 'Sen', 'Sel', 'Rab', 'Kam', 'Jum', 'Sab'];
const MONTHS = [
  'Januari', 'Februari', 'Maret', 'April', 'Mei', 'Juni',
  'Juli', 'Agustus', 'September', 'Oktober', 'November', 'Desember',
];

function localDateValue(date: Date) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

function monthValue(dateValue: string) {
  const [year, month] = dateValue.split('-').map(Number);
  return year && month ? `${year}-${String(month).padStart(2, '0')}` : localDateValue(new Date()).slice(0, 7);
}

function monthDates(month: string, sundayFirst = false) {
  const [year, monthNumber] = month.split('-').map(Number);
  const first = new Date(Date.UTC(year, monthNumber - 1, 1));
  const offset = sundayFirst ? first.getUTCDay() : (first.getUTCDay() + 6) % 7;
  const start = new Date(Date.UTC(year, monthNumber - 1, 1 - offset));
  const daysInMonth = new Date(Date.UTC(year, monthNumber, 0)).getUTCDate();
  const count = sundayFirst ? Math.ceil((offset + daysInMonth) / 7) * 7 : 42;
  return Array.from({ length: count }, (_item, index) => {
    const date = new Date(start);
    date.setUTCDate(start.getUTCDate() + index);
    return date.toISOString().slice(0, 10);
  });
}

function formatDate(value: string) {
  if (!value) return '';
  const [year, month, day] = value.split('-').map(Number);
  if (!year || !month || !day) return '';
  return new Date(year, month - 1, day).toLocaleDateString('id-ID', {
    day: 'numeric',
    month: 'long',
    year: 'numeric',
  });
}

export default function DatePicker({
  value,
  onChange,
  ariaLabel,
  required = false,
  disabled = false,
  placeholder,
  variant = 'default',
}: DatePickerProps) {
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popupRef = useRef<HTMLElement>(null);
  const [open, setOpen] = useState(false);
  const [visibleMonth, setVisibleMonth] = useState(() => monthValue(value));
  const [position, setPosition] = useState({ left: 0, top: 0 });
  const birthDateMode = variant === 'birth-date';
  const dates = monthDates(visibleMonth, birthDateMode);
  const [year, month] = visibleMonth.split('-').map(Number);
  const today = localDateValue(new Date());
  const currentYear = new Date().getFullYear();
  const availableYears = Array.from(
    { length: currentYear - 1899 },
    (_item, index) => currentYear - index,
  );
  const monthTitle = `${MONTHS[month - 1]} ${year}`;

  useLayoutEffect(() => {
    if (!open) return;
    function updatePosition() {
      const rect = triggerRef.current?.getBoundingClientRect();
      const popup = popupRef.current;
      if (!rect || !popup) return;
      const width = Math.min(birthDateMode ? 440 : 320, window.innerWidth - 24);
      const left = Math.max(12, Math.min(rect.left, window.innerWidth - width - 12));
      const popupHeight = popup.offsetHeight;
      const spaceBelow = window.innerHeight - rect.bottom;
      const top = spaceBelow >= popupHeight + 8 || rect.top < popupHeight + 16
        ? rect.bottom + 8
        : rect.top - popupHeight - 8;
      setPosition({ left, top: Math.max(12, top) });
    }

    updatePosition();
    window.addEventListener('resize', updatePosition);
    window.addEventListener('scroll', updatePosition, true);
    return () => {
      window.removeEventListener('resize', updatePosition);
      window.removeEventListener('scroll', updatePosition, true);
    };
  }, [birthDateMode, open, visibleMonth]);

  useLayoutEffect(() => {
    if (!open) return;
    function closeOutside(event: MouseEvent) {
      const target = event.target as Node;
      if (triggerRef.current?.contains(target) || popupRef.current?.contains(target)) return;
      setOpen(false);
    }
    function closeEscape(event: KeyboardEvent) {
      if (event.key === 'Escape') {
        setOpen(false);
        triggerRef.current?.focus();
      }
    }
    document.addEventListener('mousedown', closeOutside);
    document.addEventListener('keydown', closeEscape);
    return () => {
      document.removeEventListener('mousedown', closeOutside);
      document.removeEventListener('keydown', closeEscape);
    };
  }, [open]);

  function changeMonth(amount: number) {
    const next = new Date(Date.UTC(year, month - 1 + amount, 1));
    setVisibleMonth(`${next.getUTCFullYear()}-${String(next.getUTCMonth() + 1).padStart(2, '0')}`);
  }

  function chooseDate(date: string) {
    onChange(date);
    setOpen(false);
    triggerRef.current?.focus();
  }

  return (
    <>
      <span className="custom-date-control">
        <button
          ref={triggerRef}
          type="button"
          className="custom-date-trigger"
          aria-label={`Pilih ${ariaLabel}${value ? `, ${formatDate(value)}` : ''}`}
          aria-haspopup="dialog"
          aria-expanded={open}
          disabled={disabled}
          onClick={() => {
            setVisibleMonth(monthValue(value || today));
            setOpen((current) => !current);
          }}
        >
          <svg viewBox="0 0 24 24" aria-hidden="true">
            <path d="M7 2v3m10-3v3M4 9h16M6 4h12a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2Z" />
          </svg>
          <span className={value ? '' : 'is-placeholder'}>{value ? formatDate(value) : placeholder ?? 'Pilih tanggal berlaku'}</span>
          <i aria-hidden="true" />
        </button>
        {required && (
          <input
            className="custom-date-validation"
            type="text"
            value={value}
            pattern="\d{4}-\d{2}-\d{2}"
            required
            data-validation-message={`Pilih ${ariaLabel}.`}
            disabled={disabled}
            tabIndex={-1}
            aria-hidden="true"
            onChange={() => {}}
            onInvalid={(event) => {
              event.preventDefault();
              triggerRef.current?.focus();
            }}
          />
        )}
      </span>
      {open && createPortal(
        <section
          ref={popupRef}
          className={`custom-date-popover${birthDateMode ? ' custom-date-popover-birth-date' : ''}`}
          role="dialog"
          aria-label={ariaLabel}
          style={{ left: position.left, top: position.top }}
        >
          <header className={`custom-date-header${birthDateMode ? ' custom-date-header-birth-date' : ''}`}>
            <button type="button" aria-label="Bulan sebelumnya" onClick={() => changeMonth(-1)}>‹</button>
            {birthDateMode ? (
              <>
                <select
                  aria-label="Pilih bulan lahir"
                  value={month}
                  onChange={(event) => {
                    const nextMonth = Number(event.target.value);
                    setVisibleMonth(`${year}-${String(nextMonth).padStart(2, '0')}`);
                  }}
                >
                  {MONTHS.map((name, index) => <option key={name} value={index + 1}>{name}</option>)}
                </select>
                <select
                  aria-label="Pilih tahun lahir"
                  value={year}
                  onChange={(event) => setVisibleMonth(`${event.target.value}-${String(month).padStart(2, '0')}`)}
                >
                  {availableYears.map((availableYear) => <option key={availableYear} value={availableYear}>{availableYear}</option>)}
                </select>
              </>
            ) : <strong>{monthTitle}</strong>}
            <button type="button" aria-label="Bulan berikutnya" onClick={() => changeMonth(1)}>›</button>
          </header>
          <div className={`custom-date-weekdays${birthDateMode ? ' custom-date-weekdays-birth-date' : ''}`}>
            {(birthDateMode ? SUNDAY_FIRST_WEEKDAYS : WEEKDAYS).map((day) => <span key={day}>{day}</span>)}
          </div>
          <div className="custom-date-days">
            {dates.map((date) => {
              const isOutsideMonth = date.slice(0, 7) !== visibleMonth;
              return (
                <button
                  type="button"
                  key={date}
                  className={[
                    isOutsideMonth ? 'is-outside' : '',
                    date === value ? 'is-selected' : '',
                    date === today ? 'is-today' : '',
                  ].filter(Boolean).join(' ')}
                  aria-pressed={date === value}
                  disabled={birthDateMode && isOutsideMonth}
                  onClick={() => chooseDate(date)}
                >
                  {birthDateMode && isOutsideMonth ? '' : Number(date.slice(-2))}
                </button>
              );
            })}
          </div>
          <footer className="custom-date-footer">
            <span>{value ? formatDate(value) : 'Belum dipilih'}</span>
            <button type="button" onClick={() => chooseDate(today)}>Hari ini</button>
          </footer>
        </section>,
        document.body,
      )}
    </>
  );
}
