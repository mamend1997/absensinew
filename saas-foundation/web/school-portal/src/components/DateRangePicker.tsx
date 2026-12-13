import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import './DateRangePicker.css';

interface DateRangePickerProps {
  startDate: string;
  endDate: string;
  onChange: (startDate: string, endDate: string) => void;
  ariaLabel: string;
  disabled?: boolean;
}

const WEEKDAYS = ['Sen', 'Sel', 'Rab', 'Kam', 'Jum', 'Sab', 'Min'];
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

function shiftMonth(value: string, amount: number) {
  const [year, month] = value.split('-').map(Number);
  const date = new Date(Date.UTC(year, month - 1 + amount, 1));
  return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, '0')}`;
}

function monthDates(monthValueText: string) {
  const [year, month] = monthValueText.split('-').map(Number);
  const first = new Date(Date.UTC(year, month - 1, 1));
  const offset = (first.getUTCDay() + 6) % 7;
  const start = new Date(Date.UTC(year, month - 1, 1 - offset));
  return Array.from({ length: 42 }, (_item, index) => {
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
    day: '2-digit',
    month: 'short',
    year: 'numeric',
  });
}

function monthTitle(value: string) {
  const [year, month] = value.split('-').map(Number);
  return `${MONTHS[month - 1]} ${year}`;
}

function CalendarMonth({
  month,
  startDate,
  endDate,
  today,
  onSelect,
}: {
  month: string;
  startDate: string;
  endDate: string;
  today: string;
  onSelect: (date: string) => void;
}) {
  return (
    <div className="date-range-month">
      <strong className="date-range-month-title">{monthTitle(month)}</strong>
      <div className="date-range-weekdays">
        {WEEKDAYS.map((day) => <span key={day}>{day}</span>)}
      </div>
      <div className="date-range-days">
        {monthDates(month).map((date) => {
          const isStart = date === startDate;
          const isEnd = date === endDate;
          const inRange = Boolean(startDate && endDate && date > startDate && date < endDate);
          return (
            <button
              type="button"
              key={date}
              className={[
                date.slice(0, 7) !== month ? 'is-outside' : '',
                inRange ? 'is-in-range' : '',
                isStart ? 'is-start' : '',
                isEnd ? 'is-end' : '',
                date === today ? 'is-today' : '',
              ].filter(Boolean).join(' ')}
              aria-pressed={isStart || isEnd}
              aria-label={new Date(`${date}T12:00:00`).toLocaleDateString('id-ID', { dateStyle: 'full' })}
              onClick={() => onSelect(date)}
            >
              {Number(date.slice(-2))}
            </button>
          );
        })}
      </div>
    </div>
  );
}

export default function DateRangePicker({
  startDate,
  endDate,
  onChange,
  ariaLabel,
  disabled = false,
}: DateRangePickerProps) {
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popupRef = useRef<HTMLElement>(null);
  const [open, setOpen] = useState(false);
  const [visibleMonth, setVisibleMonth] = useState(() => monthValue(startDate));
  const [pendingRange, setPendingRange] = useState({ start: startDate, end: endDate });
  const [position, setPosition] = useState({ left: 12, top: 12 });
  const secondMonth = shiftMonth(visibleMonth, 1);
  const today = localDateValue(new Date());
  const rangeLabel = pendingRange.start
    ? `${formatDate(pendingRange.start)}${pendingRange.end ? ` - ${formatDate(pendingRange.end)}` : ' - Pilih tanggal akhir'}`
    : 'Pilih rentang tanggal';

  useLayoutEffect(() => {
    if (!open) return;
    function updatePosition() {
      const rect = triggerRef.current?.getBoundingClientRect();
      const popup = popupRef.current;
      if (!rect || !popup) return;
      const width = Math.min(760, window.innerWidth - 24);
      const left = Math.max(12, Math.min(rect.left, window.innerWidth - width - 12));
      const height = popup.offsetHeight;
      const spaceBelow = window.innerHeight - rect.bottom;
      const top = spaceBelow >= height + 8 || rect.top < height + 16
        ? rect.bottom + 8
        : rect.top - height - 8;
      setPosition({ left, top: Math.max(12, Math.min(top, window.innerHeight - height - 12)) });
    }
    updatePosition();
    window.addEventListener('resize', updatePosition);
    window.addEventListener('scroll', updatePosition, true);
    return () => {
      window.removeEventListener('resize', updatePosition);
      window.removeEventListener('scroll', updatePosition, true);
    };
  }, [open, visibleMonth]);

  useEffect(() => {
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

  function openPicker() {
    setPendingRange({ start: startDate, end: endDate });
    setVisibleMonth(monthValue(startDate || today));
    setOpen(true);
  }

  function selectDate(date: string) {
    setPendingRange((current) => {
      if (!current.start || current.end || date < current.start) {
        return { start: date, end: '' };
      }
      return { start: current.start, end: date };
    });
  }

  function applyRange() {
    if (!pendingRange.start || !pendingRange.end || pendingRange.end < pendingRange.start) return;
    onChange(pendingRange.start, pendingRange.end);
    setOpen(false);
    triggerRef.current?.focus();
  }

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className="date-range-trigger"
        aria-label={`${ariaLabel}${startDate && endDate ? `, ${formatDate(startDate)} sampai ${formatDate(endDate)}` : ''}`}
        aria-haspopup="dialog"
        aria-expanded={open}
        disabled={disabled}
        onClick={() => { if (open) setOpen(false); else openPicker(); }}
      >
        <svg viewBox="0 0 24 24" aria-hidden="true">
          <path d="M7 2v3m10-3v3M4 9h16M6 4h12a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2Z" />
        </svg>
        <span className={startDate && endDate ? '' : 'is-placeholder'}>
          {startDate && endDate ? `${formatDate(startDate)} - ${formatDate(endDate)}` : 'Pilih rentang tanggal'}
        </span>
      </button>
      {open && createPortal(
        <section
          ref={popupRef}
          className="date-range-popover"
          role="dialog"
          aria-label={ariaLabel}
          style={{ left: position.left, top: position.top }}
        >
          <header className="date-range-header">
            <button type="button" className="previous" aria-label="Bulan sebelumnya" onClick={() => setVisibleMonth((month) => shiftMonth(month, -1))}>‹</button>
            <span>{monthTitle(visibleMonth)}</span>
            <span>{monthTitle(secondMonth)}</span>
            <button type="button" className="next" aria-label="Bulan berikutnya" onClick={() => setVisibleMonth((month) => shiftMonth(month, 1))}>›</button>
          </header>
          <div className="date-range-calendars">
            <CalendarMonth month={visibleMonth} startDate={pendingRange.start} endDate={pendingRange.end} today={today} onSelect={selectDate} />
            <CalendarMonth month={secondMonth} startDate={pendingRange.start} endDate={pendingRange.end} today={today} onSelect={selectDate} />
          </div>
          <footer className="date-range-footer">
            <span>{pendingRange.start && pendingRange.end
              ? `${formatDate(pendingRange.start)} - ${formatDate(pendingRange.end)}`
              : rangeLabel}</span>
            <div>
              <button type="button" className="date-range-cancel" onClick={() => setOpen(false)}>Batal</button>
              <button type="button" className="date-range-apply" disabled={!pendingRange.start || !pendingRange.end} onClick={applyRange}>Pilih</button>
            </div>
          </footer>
        </section>,
        document.body,
      )}
    </>
  );
}
