import { useEffect, useRef, useState, type CSSProperties, type PointerEvent } from 'react';
import {
  DEFAULT_STUDENT_CARD_DESIGN,
  type CardPosition,
  type CardTextStyle,
  type StudentCardDesign,
  type StudentCardDesignSide,
} from '../core/student-card-design';

type CardSide = 'front' | 'back';
type ElementKey = string;

interface CardElementOption {
  key: ElementKey;
  label: string;
  preview: string;
  className: string;
}

interface StudentCardDesignerProps {
  design: StudentCardDesign;
  cardBackText: string;
  onCardBackTextChange: (text: string) => void;
  disabled?: boolean;
  onChange: (design: StudentCardDesign) => void;
}

const FRONT_ELEMENTS: CardElementOption[] = [
  { key: 'school_header', label: 'Identitas sekolah', preview: '', className: 'card-editor-school' },
  { key: 'title', label: 'Judul kartu', preview: 'KARTU TANDA PELAJAR', className: 'card-editor-title' },
  { key: 'photo', label: 'Foto siswa', preview: 'FOTO 3 × 4', className: 'card-editor-photo' },
  { key: 'name', label: 'Nama', preview: 'Nama : Nama Siswa', className: 'card-editor-detail card-editor-detail-name' },
  { key: 'nisn', label: 'NISN', preview: 'NISN : 1234567890', className: 'card-editor-detail' },
  { key: 'birth', label: 'Tempat, tanggal lahir', preview: 'TTL : Bandung, 1 Januari 2010', className: 'card-editor-detail' },
  { key: 'gender', label: 'Jenis kelamin', preview: 'Jenis Kelamin : Laki-laki', className: 'card-editor-detail' },
  { key: 'address', label: 'Alamat', preview: 'Alamat : Jalan Contoh', className: 'card-editor-detail' },
];

const BACK_ELEMENTS: CardElementOption[] = [
  { key: 'school_header', label: 'Identitas sekolah', preview: '', className: 'card-editor-school' },
  { key: 'title', label: 'Judul sisi belakang', preview: 'KETERANGAN', className: 'card-editor-title' },
  { key: 'guidance', label: 'Keterangan kartu', preview: '', className: 'card-editor-guidance' },
  { key: 'qr', label: 'QR siswa', preview: 'QR', className: 'card-editor-qr' },
];

const FRONT_TEXT_FIELDS = [
  { key: 'name', label: 'Nama' },
  { key: 'nisn', label: 'NISN' },
  { key: 'birth', label: 'Tempat dan tanggal lahir' },
  { key: 'gender', label: 'Jenis kelamin' },
  { key: 'address', label: 'Alamat' },
];

const BACK_TEXT_FIELDS = [
  { key: 'title', label: 'Judul sisi belakang' },
  { key: 'guidance', label: 'Keterangan' },
];

const MAX_BACKGROUND_BYTES = 400 * 1024;
const BACKGROUND_TYPES = ['image/png', 'image/jpeg', 'image/webp'];
const CARD_GRID_STEP = 2;

interface DesignHistory {
  past: Array<{ design: StudentCardDesign; cardBackText: string }>;
  future: Array<{ design: StudentCardDesign; cardBackText: string }>;
}

export default function StudentCardDesigner({
  design,
  cardBackText,
  onCardBackTextChange,
  disabled = false,
  onChange,
}: StudentCardDesignerProps) {
  const [side, setSide] = useState<CardSide>('front');
  const [selected, setSelected] = useState<ElementKey>('school_header');
  const [fileError, setFileError] = useState('');
  const [dragPosition, setDragPosition] = useState<{ key: ElementKey; position: CardPosition } | null>(null);
  const [history, setHistory] = useState<DesignHistory>({ past: [], future: [] });
  const cardRef = useRef<HTMLDivElement>(null);
  const snapshotRef = useRef({ design, cardBackText });
  const sideDesign = design[side];
  const elements = side === 'front' ? FRONT_ELEMENTS : BACK_ELEMENTS;
  const selectedPosition = dragPosition?.key === selected
    ? dragPosition.position
    : sideDesign.positions[selected] ?? { x: 50, y: 50 };
  const cardStyle: CSSProperties = {
    backgroundColor: sideDesign.background_color,
    backgroundImage: sideDesign.background_image_data_url
      ? `url("${sideDesign.background_image_data_url}")`
      : undefined,
  };
  const isDefaultLayout = JSON.stringify({ front: design.front, back: design.back }) ===
    JSON.stringify({ front: DEFAULT_STUDENT_CARD_DESIGN.front, back: DEFAULT_STUDENT_CARD_DESIGN.back });

  useEffect(() => {
    snapshotRef.current = { design, cardBackText };
  }, [cardBackText, design]);

  function applySnapshot(nextSnapshot: { design: StudentCardDesign; cardBackText: string }) {
    const currentSnapshot = snapshotRef.current;
    if (JSON.stringify(currentSnapshot) === JSON.stringify(nextSnapshot)) return;
    setHistory((current) => ({
      past: [...current.past, currentSnapshot].slice(-50),
      future: [],
    }));
    snapshotRef.current = nextSnapshot;
    onChange(nextSnapshot.design);
    onCardBackTextChange(nextSnapshot.cardBackText);
  }

  function applyDesign(nextDesign: StudentCardDesign) {
    applySnapshot({ design: nextDesign, cardBackText });
  }

  function applyBackText(nextText: string) {
    applySnapshot({ design, cardBackText: nextText });
  }

  function undo() {
    const previous = history.past[history.past.length - 1];
    if (!previous) return;
    setHistory({
      past: history.past.slice(0, -1),
      future: [snapshotRef.current, ...history.future].slice(0, 50),
    });
    snapshotRef.current = previous;
    onChange(previous.design);
    onCardBackTextChange(previous.cardBackText);
  }

  function redo() {
    const next = history.future[0];
    if (!next) return;
    setHistory({
      past: [...history.past, snapshotRef.current].slice(-50),
      future: history.future.slice(1),
    });
    snapshotRef.current = next;
    onChange(next.design);
    onCardBackTextChange(next.cardBackText);
  }

  function resetDesign() {
    applySnapshot({
      design: { ...DEFAULT_STUDENT_CARD_DESIGN, header: design.header, employee: design.employee },
      cardBackText,
    });
  }

  function updateSide(nextSide: StudentCardDesignSide) {
    applyDesign({ ...design, [side]: nextSide });
  }

  function updateTextStyle(key: string, patch: Partial<CardTextStyle>) {
    const currentStyle = sideDesign.text_styles[key];
    if (!currentStyle) return;
    updateSide({
      ...sideDesign,
      text_styles: {
        ...sideDesign.text_styles,
        [key]: { ...currentStyle, ...patch },
      },
    });
  }

  function updatePosition(key: ElementKey, position: CardPosition) {
    updateSide({
      ...sideDesign,
      positions: {
        ...sideDesign.positions,
        [key]: {
          x: Math.min(100, Math.max(0, position.x)),
          y: Math.min(100, Math.max(0, position.y)),
        },
      },
    });
  }

  function positionFromPointer(event: PointerEvent<HTMLDivElement>): CardPosition | null {
    const bounds = cardRef.current?.getBoundingClientRect();
    if (!bounds || !bounds.width || !bounds.height) return null;
    const x = ((event.clientX - bounds.left) / bounds.width) * 100;
    const y = ((event.clientY - bounds.top) / bounds.height) * 100;
    return {
      x: Math.min(100, Math.max(0, Math.round(x / CARD_GRID_STEP) * CARD_GRID_STEP)),
      y: Math.min(100, Math.max(0, Math.round(y / CARD_GRID_STEP) * CARD_GRID_STEP)),
    };
  }

  function moveElement(event: PointerEvent<HTMLDivElement>, key: ElementKey) {
    if (!event.currentTarget.hasPointerCapture(event.pointerId)) return;
    const position = positionFromPointer(event);
    if (position) setDragPosition({ key, position });
  }

  function finishDrag(key: ElementKey) {
    if (dragPosition?.key === key) updatePosition(key, dragPosition.position);
    setDragPosition(null);
  }

  function onBackgroundFileChange(file: File | undefined) {
    setFileError('');
    if (!file) return;
    if (!BACKGROUND_TYPES.includes(file.type)) {
      setFileError('Latar harus berupa PNG, JPEG, atau WebP.');
      return;
    }
    if (file.size > MAX_BACKGROUND_BYTES) {
      setFileError('Ukuran file latar maksimal 400 KB.');
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result !== 'string') {
        setFileError('File latar gagal dibaca.');
        return;
      }
      updateSide({ ...sideDesign, background_image_data_url: reader.result });
    };
    reader.onerror = () => setFileError('File latar gagal dibaca.');
    reader.readAsDataURL(file);
  }

  function renderElement(element: CardElementOption) {
    const position = dragPosition?.key === element.key
      ? dragPosition.position
      : sideDesign.positions[element.key] ?? { x: 50, y: 50 };
    const textStyle = sideDesign.text_styles[element.key];
    const style: CSSProperties = {
      left: `${position.x}%`,
      top: `${position.y}%`,
      ...(textStyle ? {
        fontSize: `${textStyle.font_size_pt * 2.2}px`,
        fontWeight: textStyle.bold ? 700 : 400,
        fontStyle: textStyle.italic ? 'italic' : 'normal',
      } : {}),
      ...(element.key === 'qr' ? {
        width: `${(sideDesign.qr_size_mm / 86) * 100}%`,
        height: `${(sideDesign.qr_size_mm / 54) * 100}%`,
      } : {}),
    };
    const className = [
      'card-editor-element',
      element.className,
      selected === element.key ? 'selected' : '',
    ].filter(Boolean).join(' ');

    return (
      <div
        key={element.key}
        className={className}
        style={style}
        role="button"
        tabIndex={0}
        aria-label={`Posisi ${element.label}`}
        aria-pressed={selected === element.key}
        onClick={() => setSelected(element.key)}
        onKeyDown={(event) => {
          if (disabled) return;
          if (!['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(event.key)) return;
          event.preventDefault();
          const change = event.shiftKey ? 5 : 1;
          updatePosition(element.key, {
            x: Math.min(100, Math.max(0, position.x + (event.key === 'ArrowRight' ? change : event.key === 'ArrowLeft' ? -change : 0))),
            y: Math.min(100, Math.max(0, position.y + (event.key === 'ArrowDown' ? change : event.key === 'ArrowUp' ? -change : 0))),
          });
        }}
        onPointerDown={(event) => {
          if (disabled) return;
          event.preventDefault();
          setSelected(element.key);
          event.currentTarget.setPointerCapture(event.pointerId);
          setDragPosition({ key: element.key, position });
        }}
        onPointerMove={(event) => moveElement(event, element.key)}
        onPointerUp={() => finishDrag(element.key)}
        onPointerCancel={() => finishDrag(element.key)}
      >
        {element.key === 'school_header' ? (
          <>
            {design.header?.logo_data_url
              ? <img src={design.header.logo_data_url} alt="" />
              : <span className="card-editor-logo-placeholder">LOGO</span>}
            <span className="card-editor-school-lines">
              {design.header?.lines.filter((line) => line.text).map((line, index) => (
                <span key={index} style={{
                  fontSize: `${line.font_size_pt * 1.6}px`,
                  fontWeight: line.bold ? 700 : 400,
                  fontStyle: line.italic ? 'italic' : 'normal',
                }}>{line.text}</span>
              ))}
            </span>
          </>
        ) : element.key === 'photo' ? (
          <span>{element.preview}</span>
        ) : element.key === 'guidance' ? (
          <ol>{(cardBackText || 'Keterangan kartu siswa').split(/\r?\n/).filter(Boolean).map((line, index) => <li key={`${index}-${line}`}>{line}</li>)}</ol>
        ) : element.key === 'qr' ? (
          <span>{element.preview}</span>
        ) : element.key === 'name' ? (
          <span>Nama <b>:</b> <strong style={{ fontWeight: textStyle?.bold ? 800 : 400, fontStyle: textStyle?.italic ? 'italic' : 'normal' }}>Nama Siswa</strong></span>
        ) : (
          <span>{element.preview}</span>
        )}
      </div>
    );
  }

  return (
    <div className="student-card-editor">
      <div className="card-editor-side-tabs" role="group" aria-label="Pilih sisi kartu">
        <button type="button" className={side === 'front' ? 'button primary' : 'button'} onClick={() => { setSide('front'); setSelected('school_header'); }}>Sisi depan</button>
        <button type="button" className={side === 'back' ? 'button primary' : 'button'} onClick={() => { setSide('back'); setSelected('school_header'); }}>Sisi belakang</button>
        <div className="card-editor-history" role="group" aria-label="Riwayat desain kartu">
          <button type="button" className="button" disabled={disabled || history.past.length === 0} onClick={undo}>Undo</button>
          <button type="button" className="button" disabled={disabled || history.future.length === 0} onClick={redo}>Redo</button>
          <button type="button" className="button" title="Reset posisi, tipografi, QR, dan latar ke desain awal" disabled={disabled || isDefaultLayout} onClick={resetDesign}>Reset</button>
        </div>
        <span>Ukuran kartu: <strong>8,6 × 5,4 cm</strong></span>
      </div>
      <div className="card-editor-workspace">
        <div
          ref={cardRef}
          className="card-editor-canvas"
          style={cardStyle}
          aria-label={`Pratinjau kartu sisi ${side === 'front' ? 'depan' : 'belakang'}`}
        >
          <div className="card-editor-grid" aria-hidden="true">
            {dragPosition && <>
              <span className="card-editor-guide-vertical" style={{ left: `${dragPosition.position.x}%` }} />
              <span className="card-editor-guide-horizontal" style={{ top: `${dragPosition.position.y}%` }} />
            </>}
          </div>
          {!sideDesign.background_image_data_url && (
            <svg className="card-editor-footer" viewBox="0 0 860 90" preserveAspectRatio="none" aria-hidden="true">
              <path d="M0 28 C100 56 184 45 280 24 C388 0 466 18 564 43 C674 72 770 45 860 18 V90 H0Z" fill={sideDesign.footer_start_color} />
              <path d="M0 55 C110 78 210 66 314 47 C426 26 506 40 604 62 C706 84 792 63 860 45 V90 H0Z" fill={sideDesign.footer_end_color} />
            </svg>
          )}
          {elements.filter((element) => element.key !== 'school_header' || sideDesign.show_header).map(renderElement)}
        </div>
        <div className="card-editor-controls">
          <p>Seret elemen untuk mengubah posisi. Posisi akan mengikuti grid 2%; gunakan kolom X/Y untuk penyesuaian presisi.</p>
          <div className="card-editor-position-fields">
            <label>Posisi X (%)<input type="number" min={0} max={100} value={Math.round(selectedPosition.x)} disabled={disabled} onChange={(event) => updatePosition(selected, { ...selectedPosition, x: Number(event.target.value) })} /></label>
            <label>Posisi Y (%)<input type="number" min={0} max={100} value={Math.round(selectedPosition.y)} disabled={disabled} onChange={(event) => updatePosition(selected, { ...selectedPosition, y: Number(event.target.value) })} /></label>
          </div>
          <label className="card-editor-style-toggle">
            <input type="checkbox" checked={sideDesign.show_header} disabled={disabled} onChange={(event) => updateSide({ ...sideDesign, show_header: event.target.checked })} />
            Tampilkan kop sisi {side === 'front' ? 'depan' : 'belakang'}
          </label>
          <div className="card-editor-typography">
            <h3>Ukuran dan gaya teks</h3>
            {(side === 'front' ? FRONT_TEXT_FIELDS : BACK_TEXT_FIELDS).map((field) => {
              const style = sideDesign.text_styles[field.key];
              return (
                <fieldset className="card-editor-text-style" key={field.key}>
                  <legend>{field.label}</legend>
                  <label>Ukuran (pt)
                    <input type="number" min={3} max={24} step={0.5} value={style.font_size_pt} disabled={disabled} onChange={(event) => updateTextStyle(field.key, { font_size_pt: Math.min(24, Math.max(3, Number(event.target.value))) })} />
                  </label>
                  <div className="card-editor-style-options">
                    <label className="card-editor-style-toggle"><input type="checkbox" checked={style.bold} disabled={disabled} onChange={(event) => updateTextStyle(field.key, { bold: event.target.checked })} /> Tebal (bold)</label>
                    <label className="card-editor-style-toggle"><input type="checkbox" checked={style.italic} disabled={disabled} onChange={(event) => updateTextStyle(field.key, { italic: event.target.checked })} /> Miring (italic)</label>
                  </div>
                </fieldset>
              );
            })}
          </div>
          {side === 'back' && <>
            <label>Keterangan sisi belakang
              <textarea maxLength={1200} rows={5} value={cardBackText} disabled={disabled} onChange={(event) => applyBackText(event.target.value)} placeholder="Tulis satu keterangan pada setiap baris" />
            </label>
            <label>Ukuran QR / barcode (mm)
              <input type="number" min={10} max={35} step={1} value={sideDesign.qr_size_mm} disabled={disabled} onChange={(event) => updateSide({ ...sideDesign, qr_size_mm: Math.min(35, Math.max(10, Number(event.target.value))) })} />
            </label>
          </>}
          <label className="card-editor-background-color">Warna latar
            <input type="color" value={sideDesign.background_color} disabled={disabled} onChange={(event) => updateSide({ ...sideDesign, background_color: event.target.value })} />
          </label>
          <label className="card-editor-background-image">Gambar latar (maks. 400 KB)
            <input type="file" accept="image/png,image/jpeg,image/webp" disabled={disabled} onChange={(event) => onBackgroundFileChange(event.target.files?.[0])} />
          </label>
          {sideDesign.background_image_data_url && <button type="button" className="button danger small" disabled={disabled} onClick={() => updateSide({ ...sideDesign, background_image_data_url: null })}>Hapus gambar latar</button>}
          <div className="card-editor-footer-colors">
            <h3>Warna wave bawah</h3>
            {sideDesign.background_image_data_url && <small>Wave otomatis disembunyikan saat latar custom dipakai.</small>}
            <label>Warna wave 1<input type="color" value={sideDesign.footer_start_color} disabled={disabled} onChange={(event) => updateSide({ ...sideDesign, footer_start_color: event.target.value })} /></label>
            <label>Warna wave 2<input type="color" value={sideDesign.footer_end_color} disabled={disabled} onChange={(event) => updateSide({ ...sideDesign, footer_end_color: event.target.value })} /></label>
          </div>
          {fileError && <p className="card-editor-error" role="alert">{fileError}</p>}
        </div>
      </div>
    </div>
  );
}
