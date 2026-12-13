import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';
import { createPortal } from 'react-dom';
import './ClockTimePicker.css';

type SelectionMode = 'hour' | 'minute';

interface ClockTimePickerProps {
  value: string;
  onChange: (value: string) => void;
  ariaLabel: string;
  required?: boolean;
  disabled?: boolean;
}

function parseTime(value: string) {
  const match = value.match(/^([01]\d|2[0-3]):([0-5]\d)/);
  if (!match) return null;
  return { hour: Number(match[1]), minute: Number(match[2]) };
}

function padded(value: number) {
  return String(value).padStart(2, '0');
}

function periodFor(hour: number) {
  if (hour >= 4 && hour < 11) return 'Pagi';
  if (hour >= 11 && hour < 15) return 'Siang';
  if (hour >= 15 && hour < 18) return 'Sore';
  return 'Malam';
}

function positionAt(value: number, radius: number, count: number) {
  const angle = (value / count) * Math.PI * 2 - Math.PI / 2;
  return { x: 160 + Math.cos(angle) * radius, y: 160 + Math.sin(angle) * radius };
}

export default function ClockTimePicker({
  value,
  onChange,
  ariaLabel,
  required = false,
  disabled = false,
}: ClockTimePickerProps) {
  const triggerRef = useRef<HTMLButtonElement>(null);
  const svgRef = useRef<SVGSVGElement>(null);
  const [open, setOpen] = useState(false);
  const [mode, setMode] = useState<SelectionMode>('hour');
  const [hour, setHour] = useState(() => parseTime(value)?.hour ?? new Date().getHours());
  const [minute, setMinute] = useState(() => parseTime(value)?.minute ?? new Date().getMinutes());
  const selectedTime = parseTime(value);

  useEffect(() => {
    if (!open) return;
    const bodyOverflow = document.body.style.overflow;
    const htmlOverflow = document.documentElement.style.overflow;
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false);
    };
    document.body.style.overflow = 'hidden';
    document.documentElement.style.overflow = 'hidden';
    document.addEventListener('keydown', closeOnEscape);
    return () => {
      document.body.style.overflow = bodyOverflow;
      document.documentElement.style.overflow = htmlOverflow;
      document.removeEventListener('keydown', closeOnEscape);
    };
  }, [open]);

  function openPicker() {
    const current = parseTime(value);
    const now = new Date();
    setHour(current?.hour ?? now.getHours());
    setMinute(current?.minute ?? now.getMinutes());
    setMode('hour');
    setOpen(true);
  }

  function selectMinuteFromPointer(event: ReactPointerEvent<SVGSVGElement>) {
    const rect = event.currentTarget.getBoundingClientRect();
    const x = ((event.clientX - rect.left) / rect.width) * 320;
    const y = ((event.clientY - rect.top) / rect.height) * 320;
    const angle = (Math.atan2(y - 160, x - 160) * 180 / Math.PI + 450) % 360;
    setMinute(Math.round(angle / 6) % 60);
  }

  function selectNow() {
    const now = new Date();
    setHour(now.getHours());
    setMinute(now.getMinutes());
  }

  function applySelection() {
    onChange(`${padded(hour)}:${padded(minute)}`);
    setOpen(false);
    triggerRef.current?.focus();
  }

  function adjustMinute(amount: number) {
    setMinute((current) => (current + amount + 60) % 60);
  }

  const activeClockPosition = mode === 'hour'
    ? positionAt(hour % 12, hour < 12 ? 124 : 78, 12)
    : positionAt(minute, 106, 60);

  return (
    <>
      <span className="clock-time-control">
        <button
          ref={triggerRef}
          type="button"
          className="clock-time-trigger"
          aria-label={`Pilih ${ariaLabel}${selectedTime ? `, ${padded(selectedTime.hour)}:${padded(selectedTime.minute)}` : ''}`}
          aria-haspopup="dialog"
          aria-expanded={open}
          disabled={disabled}
          onClick={openPicker}
        >
          <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="8.5" /><path d="M12 7v5l3 2" /></svg>
          <span>{selectedTime ? `${padded(selectedTime.hour)}:${padded(selectedTime.minute)}` : 'Pilih waktu'}</span>
        </button>
        {required && (
          <input
            className="clock-time-validation"
            type="text"
            value={value}
            pattern="(?:[01][0-9]|2[0-3]):[0-5][0-9](?::[0-5][0-9])?"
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
        <div
          className="clock-time-backdrop"
          role="presentation"
          onPointerDown={(event) => event.stopPropagation()}
          onClick={(event) => event.stopPropagation()}
        >
          <section
            className="clock-time-dialog"
            role="dialog"
            aria-modal="true"
            aria-label={`Pilih ${ariaLabel}`}
            onPointerDown={(event) => event.stopPropagation()}
          >
            <header className="clock-time-header">
              <div className="clock-time-digital">
                <button
                  type="button"
                  className={mode === 'hour' ? 'is-selected' : ''}
                  aria-label="Pilih jam"
                  aria-pressed={mode === 'hour'}
                  onClick={() => setMode('hour')}
                >{padded(hour)}</button>
                <span aria-hidden="true">:</span>
                <button
                  type="button"
                  className={mode === 'minute' ? 'is-selected' : ''}
                  aria-label="Pilih menit"
                  aria-pressed={mode === 'minute'}
                  onClick={() => setMode('minute')}
                >{padded(minute)}</button>
              </div>
              <span className={`clock-time-period period-${periodFor(hour).toLocaleLowerCase('id')}`}>
                <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3v2m0 14v2M3 12h2m14 0h2M5.64 5.64l1.42 1.42m9.88 9.88 1.42 1.42m0-12.72-1.42 1.42m-9.88 9.88-1.42 1.42" /><circle cx="12" cy="12" r="4" /></svg>
                {periodFor(hour)}
              </span>
            </header>
            <svg
              ref={svgRef}
              className={`clock-time-face ${mode === 'minute' ? 'minute-mode' : 'hour-mode'}`}
              viewBox="0 0 320 320"
              role={mode === 'minute' ? 'slider' : 'group'}
              aria-label={mode === 'minute' ? 'Pilih menit, gunakan klik, geser, atau tombol panah' : 'Pilih jam pada lingkaran 24 jam'}
              aria-valuemin={mode === 'minute' ? 0 : undefined}
              aria-valuemax={mode === 'minute' ? 59 : undefined}
              aria-valuenow={mode === 'minute' ? minute : undefined}
              tabIndex={mode === 'minute' ? 0 : undefined}
              onPointerDown={(event) => {
                if (mode !== 'minute') return;
                event.currentTarget.setPointerCapture(event.pointerId);
                selectMinuteFromPointer(event);
              }}
              onPointerMove={(event) => {
                if (mode === 'minute' && event.buttons === 1) selectMinuteFromPointer(event);
              }}
              onKeyDown={(event) => {
                if (mode !== 'minute') return;
                if (event.key === 'ArrowRight' || event.key === 'ArrowUp') {
                  event.preventDefault();
                  adjustMinute(1);
                } else if (event.key === 'ArrowLeft' || event.key === 'ArrowDown') {
                  event.preventDefault();
                  adjustMinute(-1);
                }
              }}
            >
              <circle className="clock-time-dial" cx="160" cy="160" r="146" />
              {mode === 'hour' ? (
                <>
                  <line
                    className="clock-time-hand"
                    x1="160"
                    y1="160"
                    x2={activeClockPosition.x}
                    y2={activeClockPosition.y}
                  />
                  {Array.from({ length: 12 }, (_, index) => {
                    const outer = positionAt(index, 124, 12);
                    const inner = positionAt(index, 78, 12);
                    const outerHour = index;
                    const innerHour = index + 12;
                    return (
                      <g key={index}>
                        {[{ hourValue: outerHour, position: outer }, { hourValue: innerHour, position: inner }].map(({ hourValue, position }) => (
                          <g
                            key={hourValue}
                            className={`clock-time-hour${hourValue === hour ? ' is-selected' : ''}${hourValue >= 12 ? ' is-inner' : ''}`}
                            role="button"
                            tabIndex={0}
                            aria-label={`Jam ${padded(hourValue)}`}
                            aria-pressed={hourValue === hour}
                            onClick={() => {
                              setHour(hourValue);
                              setMode('minute');
                            }}
                            onKeyDown={(event) => {
                              if (event.key === 'Enter' || event.key === ' ') {
                                event.preventDefault();
                                setHour(hourValue);
                                setMode('minute');
                              }
                            }}
                          >
                            <circle cx={position.x} cy={position.y} r="22" />
                            <text x={position.x} y={position.y + 5}>{padded(hourValue)}</text>
                          </g>
                        ))}
                      </g>
                    );
                  })}
                  <circle className="clock-time-center" cx="160" cy="160" r="5" />
                </>
              ) : (
                <>
                  {Array.from({ length: 60 }, (_, index) => {
                    const point = positionAt(index, index % 5 === 0 ? 116 : 121, 60);
                    const endpoint = positionAt(index, 129, 60);
                    return <line
                      key={index}
                      className={`clock-time-tick${index % 5 === 0 ? ' major' : ''}`}
                      x1={point.x}
                      y1={point.y}
                      x2={endpoint.x}
                      y2={endpoint.y}
                    />;
                  })}
                  <line
                    className="clock-time-hand"
                    x1="160"
                    y1="160"
                    x2={activeClockPosition.x}
                    y2={activeClockPosition.y}
                  />
                  {Array.from({ length: 12 }, (_, index) => {
                    const minuteValue = index * 5;
                    const point = positionAt(minuteValue, 93, 60);
                    return (
                      <g key={minuteValue} className={`clock-time-minute${minute === minuteValue ? ' is-selected' : ''}`}>
                        <circle cx={point.x} cy={point.y} r="20" />
                        <text x={point.x} y={point.y + 5}>{padded(minuteValue)}</text>
                      </g>
                    );
                  })}
                  <circle className="clock-time-minute-dot" cx={activeClockPosition.x} cy={activeClockPosition.y} r="8" />
                  <circle className="clock-time-center" cx="160" cy="160" r="5" />
                </>
              )}
            </svg>
            <p className="clock-time-guide">
              {mode === 'hour'
                ? 'Lingkar luar 00–11 · lingkar dalam 12–23'
                : 'Pilih menit pada lingkaran atau atur dengan presisi'}
            </p>
            {mode === 'minute' && (
              <div className="clock-time-minute-adjust">
                <button type="button" aria-label="Kurangi satu menit" onClick={() => adjustMinute(-1)}>−1</button>
                <input
                  type="number"
                  aria-label="Menit terpilih"
                  min={0}
                  max={59}
                  value={minute}
                  onChange={(event) => {
                    const parsed = Number(event.target.value);
                    if (Number.isInteger(parsed) && parsed >= 0 && parsed <= 59) setMinute(parsed);
                  }}
                />
                <button type="button" aria-label="Tambah satu menit" onClick={() => adjustMinute(1)}>+1</button>
              </div>
            )}
            <footer className="clock-time-actions">
              <button type="button" className="clock-time-now" onClick={selectNow}>Sekarang</button>
              <span />
              <button type="button" className="clock-time-cancel" onClick={() => {
                setOpen(false);
                triggerRef.current?.focus();
              }}>Batal</button>
              <button type="button" className="clock-time-apply" onClick={applySelection}>Pilih</button>
            </footer>
          </section>
        </div>,
        document.body,
      )}
    </>
  );
}
