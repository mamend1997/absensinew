import { useMemo, useRef, useState, type CSSProperties, type PointerEvent } from 'react';
import {
  DEFAULT_STUDENT_CARD_DESIGN,
  fitStudentCardHeaderLine,
  type CardPosition,
  type CardTextStyle,
  type StudentCardHeaderDesign,
  type StudentCardDesign,
  type StudentCardDesignSide,
} from '../core/student-card-design';

interface EmployeeCardDesignerProps {
  design: StudentCardDesign;
  header: StudentCardHeaderDesign | null;
  disabled?: boolean;
  onChange: (design: StudentCardDesign) => void;
}

const ELEMENTS = [
  { key: 'school_header', label: 'Logo dan nama sekolah' },
  { key: 'photo', label: 'Foto pegawai' },
  { key: 'name', label: 'Nama pegawai' },
  { key: 'position', label: 'Jabatan' },
  { key: 'qr', label: 'QR / Barcode' },
] as const;
const TEXT_FIELDS = [
  { key: 'name', label: 'Nama pegawai' },
  { key: 'position', label: 'Jabatan' },
] as const;
const MAX_BACKGROUND_BYTES = 400 * 1024;
const CARD_GRID_STEP = 2;
const EMPLOYEE_HEADER_TEXT_WIDTH_MM = 37;

export default function EmployeeCardDesigner({
  design,
  header,
  disabled = false,
  onChange,
}: EmployeeCardDesignerProps) {
  const [selected, setSelected] = useState<string>('school_header');
  const [fileError, setFileError] = useState('');
  const [dragPosition, setDragPosition] = useState<{ key: string; position: CardPosition } | null>(null);
  const [history, setHistory] = useState<{ past: StudentCardDesignSide[]; future: StudentCardDesignSide[] }>({
    past: [],
    future: [],
  });
  const canvasRef = useRef<HTMLDivElement>(null);
  const headerMeasureContext = useMemo(
    () => document.createElement('canvas').getContext('2d'),
    [],
  );
  const snapshotRef = useRef(design.employee);
  const side = design.employee;
  const selectedPosition = dragPosition?.key === selected
    ? dragPosition.position
    : side.positions[selected] ?? { x: 50, y: 50 };
  const cardStyle: CSSProperties = {
    backgroundColor: side.background_color,
    backgroundImage: side.background_image_data_url
      ? `url("${side.background_image_data_url}")`
      : undefined,
  };

  function applySide(nextSide: StudentCardDesignSide) {
    if (JSON.stringify(snapshotRef.current) === JSON.stringify(nextSide)) return;
    setHistory((current) => ({
      past: [...current.past, snapshotRef.current].slice(-50),
      future: [],
    }));
    snapshotRef.current = nextSide;
    onChange({ ...design, employee: nextSide });
  }

  function updateSide(nextSide: StudentCardDesignSide) {
    applySide(nextSide);
  }

  function updatePosition(key: string, position: CardPosition) {
    updateSide({
      ...side,
      positions: { ...side.positions, [key]: position },
    });
  }

  function positionFromPointer(event: PointerEvent<HTMLButtonElement>): CardPosition | null {
    const bounds = canvasRef.current?.getBoundingClientRect();
    if (!bounds || !bounds.width || !bounds.height) return null;
    const snap = (value: number) => Math.min(100, Math.max(0,
      Math.round(value / CARD_GRID_STEP) * CARD_GRID_STEP));
    return {
      x: snap(((event.clientX - bounds.left) / bounds.width) * 100),
      y: snap(((event.clientY - bounds.top) / bounds.height) * 100),
    };
  }

  function handlePointerDown(key: string, event: PointerEvent<HTMLButtonElement>) {
    if (disabled) return;
    event.preventDefault();
    setSelected(key);
    event.currentTarget.setPointerCapture(event.pointerId);
  }

  function handlePointerMove(key: string, event: PointerEvent<HTMLButtonElement>) {
    if (disabled || !event.currentTarget.hasPointerCapture(event.pointerId)) return;
    const position = positionFromPointer(event);
    if (position) setDragPosition({ key, position });
  }

  function handlePointerUp(key: string, event: PointerEvent<HTMLButtonElement>) {
    if (!event.currentTarget.hasPointerCapture(event.pointerId)) return;
    event.currentTarget.releasePointerCapture(event.pointerId);
    const position = dragPosition?.key === key ? dragPosition.position : positionFromPointer(event);
    if (position) updatePosition(key, position);
    setDragPosition(null);
  }

  async function handleBackgroundFile(file: File | undefined) {
    setFileError('');
    if (!file) return;
    if (!['image/png', 'image/jpeg', 'image/webp'].includes(file.type)) {
      setFileError('Gunakan gambar PNG, JPG, atau WebP.');
      return;
    }
    if (file.size > MAX_BACKGROUND_BYTES) {
      setFileError('Ukuran gambar latar maksimal 400 KB.');
      return;
    }
    const image = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => typeof reader.result === 'string'
        ? resolve(reader.result)
        : reject(new Error('Gambar tidak dapat dibaca.'));
      reader.onerror = () => reject(reader.error ?? new Error('Gambar tidak dapat dibaca.'));
      reader.readAsDataURL(file);
    }).catch((reason: unknown) => {
      setFileError(reason instanceof Error ? reason.message : 'Gambar tidak dapat dibaca.');
      return '';
    });
    if (image) updateSide({ ...side, background_image_data_url: image });
  }

  function updateTextStyle(key: string, patch: Partial<CardTextStyle>) {
    const currentStyle = side.text_styles[key];
    if (!currentStyle) return;
    updateSide({
      ...side,
      text_styles: {
        ...side.text_styles,
        [key]: { ...currentStyle, ...patch },
      },
    });
  }

  function undo() {
    const previous = history.past[history.past.length - 1];
    if (!previous) return;
    setHistory({
      past: history.past.slice(0, -1),
      future: [snapshotRef.current, ...history.future].slice(0, 50),
    });
    snapshotRef.current = previous;
    onChange({ ...design, employee: previous });
  }

  function redo() {
    const next = history.future[0];
    if (!next) return;
    setHistory({
      past: [...history.past, snapshotRef.current].slice(-50),
      future: history.future.slice(1),
    });
    snapshotRef.current = next;
    onChange({ ...design, employee: next });
  }

  function reset() {
    updateSide(DEFAULT_STUDENT_CARD_DESIGN.employee);
  }

  const styleAt = (key: string): CSSProperties => ({
    left: `${dragPosition?.key === key ? dragPosition.position.x : side.positions[key]?.x ?? 50}%`,
    top: `${dragPosition?.key === key ? dragPosition.position.y : side.positions[key]?.y ?? 50}%`,
    ...(key === 'qr' ? { width: `${(side.qr_size_mm / 54) * 100}%` } : {}),
    ...(side.text_styles[key] ? {
      fontSize: `${side.text_styles[key].font_size_pt}pt`,
      fontWeight: side.text_styles[key].bold ? 700 : 400,
      fontStyle: side.text_styles[key].italic ? 'italic' : 'normal',
    } : {}),
  });

  return (
    <div className="employee-card-editor">
      <div className="card-editor-history">
        <button type="button" className="button secondary small" disabled={disabled || !history.past.length} onClick={undo}>Undo</button>
        <button type="button" className="button secondary small" disabled={disabled || !history.future.length} onClick={redo}>Redo</button>
        <button type="button" className="button secondary small" disabled={disabled} onClick={reset}>Reset</button>
        <span>Ukuran 5,4 × 8,6 cm · 10 kartu per halaman A4 landscape.</span>
      </div>
      <div
        ref={canvasRef}
        className="employee-card-editor-canvas"
        style={cardStyle}
        role="group"
        aria-label="Pratinjau kartu pegawai, seret elemen untuk mengatur posisinya"
      >
        {!side.background_image_data_url && (
          <svg className="employee-card-editor-wave" viewBox="0 0 450 90" preserveAspectRatio="none" aria-hidden="true">
            <path d="M0 28 C65 56 98 45 150 24 C205 0 245 18 296 43 C354 72 405 45 450 18 V90 H0Z" fill={side.footer_start_color} />
            <path d="M0 55 C60 78 110 66 164 47 C220 26 267 40 319 62 C370 84 414 63 450 45 V90 H0Z" fill={side.footer_end_color} />
          </svg>
        )}
        <div className="card-editor-grid" aria-hidden="true" />
        {ELEMENTS.map(({ key, label }) => (
          <button
            key={key}
            type="button"
            className={`employee-card-editor-element employee-card-element-${key}${selected === key ? ' selected' : ''}`}
            style={styleAt(key)}
            aria-label={label}
            onClick={(event) => {
              event.stopPropagation();
              setSelected(key);
            }}
            onPointerDown={(event) => handlePointerDown(key, event)}
            onPointerMove={(event) => handlePointerMove(key, event)}
            onPointerUp={(event) => handlePointerUp(key, event)}
          >
            {key === 'school_header' && side.show_header && (
              <>
                {header?.logo_data_url
                  ? <img src={header.logo_data_url} alt="" />
                  : <span className="employee-card-logo-placeholder">LOGO</span>}
                <span className="employee-card-header-lines">
                  {(header?.lines ?? []).filter((line) => line.text).map((line, index) => (
                    <span
                      key={index}
                      style={{
                        fontSize: `${fitStudentCardHeaderLine(line, EMPLOYEE_HEADER_TEXT_WIDTH_MM, headerMeasureContext)}pt`,
                        fontWeight: line.bold ? 700 : 400,
                        fontStyle: line.italic ? 'italic' : 'normal',
                      }}
                    >
                      {line.text}
                    </span>
                  ))}
                </span>
              </>
            )}
            {key === 'photo' && <span>FOTO PEGAWAI</span>}
            {key === 'name' && <span style={styleAt('name')}>Nama Pegawai</span>}
            {key === 'position' && <span style={styleAt('position')}>Jabatan</span>}
            {key === 'qr' && <span aria-hidden="true" className="employee-card-editor-qr-pattern" />}
          </button>
        ))}
      </div>
      <div className="card-editor-controls employee-card-editor-controls">
        <div className="card-editor-position-fields">
          <label>Posisi X (%)<input type="number" min={0} max={100} step={CARD_GRID_STEP} disabled={disabled} value={selectedPosition.x} onChange={(event) => updatePosition(selected, { ...selectedPosition, x: Number(event.target.value) })} /></label>
          <label>Posisi Y (%)<input type="number" min={0} max={100} step={CARD_GRID_STEP} disabled={disabled} value={selectedPosition.y} onChange={(event) => updatePosition(selected, { ...selectedPosition, y: Number(event.target.value) })} /></label>
        </div>
        <div className="card-editor-typography">
          {TEXT_FIELDS.map(({ key, label }) => {
            const textStyle = side.text_styles[key];
            return textStyle ? (
              <fieldset className="card-editor-text-style" key={key}>
                <legend>{label}</legend>
                <label>Ukuran teks (pt)<input type="number" min={3} max={24} step={0.5} disabled={disabled} value={textStyle.font_size_pt} onChange={(event) => updateTextStyle(key, { font_size_pt: Number(event.target.value) })} /></label>
                <div className="card-editor-style-options">
                  <label className="card-editor-style-toggle"><input type="checkbox" disabled={disabled} checked={textStyle.bold} onChange={(event) => updateTextStyle(key, { bold: event.target.checked })} /> Bold</label>
                  <label className="card-editor-style-toggle"><input type="checkbox" disabled={disabled} checked={textStyle.italic} onChange={(event) => updateTextStyle(key, { italic: event.target.checked })} /> Italic</label>
                </div>
              </fieldset>
            ) : null;
          })}
        </div>
        <label className="card-editor-background-color">Warna latar
          <input type="color" disabled={disabled} value={side.background_color} onChange={(event) => updateSide({ ...side, background_color: event.target.value })} />
        </label>
        <label className="card-editor-background-image">Latar custom (PNG, JPG, WebP; maks. 400 KB)
          <input type="file" accept="image/png,image/jpeg,image/webp" disabled={disabled} onChange={(event) => {
            void handleBackgroundFile(event.target.files?.[0]);
            event.currentTarget.value = '';
          }} />
        </label>
        {side.background_image_data_url && <button type="button" className="button secondary small" disabled={disabled} onClick={() => updateSide({ ...side, background_image_data_url: null })}>Hapus latar custom</button>}
        {fileError && <p className="card-editor-error" role="alert">{fileError}</p>}
        <div className="card-editor-footer-colors">
          <h3>Warna shape wave</h3>
          <label>Warna 1<input type="color" disabled={disabled} value={side.footer_start_color} onChange={(event) => updateSide({ ...side, footer_start_color: event.target.value })} /></label>
          <label>Warna 2<input type="color" disabled={disabled} value={side.footer_end_color} onChange={(event) => updateSide({ ...side, footer_end_color: event.target.value })} /></label>
        </div>
        <label>Ukuran QR / barcode (mm)<input type="number" min={10} max={35} step={1} disabled={disabled} value={side.qr_size_mm} onChange={(event) => updateSide({ ...side, qr_size_mm: Number(event.target.value) })} /></label>
        <label className="card-editor-style-toggle"><input type="checkbox" disabled={disabled} checked={side.show_header} onChange={(event) => updateSide({ ...side, show_header: event.target.checked })} /> Tampilkan kop kartu</label>
      </div>
    </div>
  );
}
