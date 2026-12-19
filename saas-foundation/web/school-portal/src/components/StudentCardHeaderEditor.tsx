import { useState } from 'react';
import type { StudentCardHeaderDesign } from '../core/student-card-design';

interface StudentCardHeaderEditorProps {
  header: StudentCardHeaderDesign;
  disabled?: boolean;
  onChange: (header: StudentCardHeaderDesign) => void;
}

const HEADER_IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/webp'];
const MAX_HEADER_LOGO_BYTES = 400 * 1024;

export default function StudentCardHeaderEditor({
  header,
  disabled = false,
  onChange,
}: StudentCardHeaderEditorProps) {
  const [fileError, setFileError] = useState('');

  function updateLine(index: number, patch: Partial<StudentCardHeaderDesign['lines'][number]>) {
    onChange({
      ...header,
      lines: header.lines.map((line, lineIndex) => lineIndex === index
        ? { ...line, ...patch }
        : line),
    });
  }

  function uploadLogo(file: File | undefined) {
    setFileError('');
    if (!file) return;
    if (!HEADER_IMAGE_TYPES.includes(file.type)) {
      setFileError('Logo kop harus berupa PNG, JPEG, atau WebP.');
      return;
    }
    if (file.size > MAX_HEADER_LOGO_BYTES) {
      setFileError('Ukuran logo kop maksimal 400 KB.');
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result !== 'string') {
        setFileError('Logo kop gagal dibaca.');
        return;
      }
      onChange({ ...header, logo_data_url: reader.result });
    };
    reader.onerror = () => setFileError('Logo kop gagal dibaca.');
    reader.readAsDataURL(file);
  }

  return (
    <div className="card-header-editor">
      <label>Upload logo kop
        <input
          type="file"
          accept="image/png,image/jpeg,image/webp"
          disabled={disabled}
          onChange={(event) => uploadLogo(event.target.files?.[0])}
        />
        <small>PNG, JPEG, atau WebP; maksimal 400 KB.</small>
      </label>
      {header.logo_data_url && (
        <div className="card-header-logo-preview">
          <img src={header.logo_data_url} alt="Pratinjau logo kop" />
          <button type="button" className="button danger small" disabled={disabled} onClick={() => onChange({ ...header, logo_data_url: null })}>Hapus logo</button>
        </div>
      )}
      {fileError && <p className="card-editor-error" role="alert">{fileError}</p>}
      <div className="card-header-lines">
        {header.lines.map((line, index) => (
          <fieldset className="card-header-line" key={index}>
            <legend>Baris {index + 1}</legend>
            <label>Teks
              <input
                type="text"
                maxLength={120}
                value={line.text}
                disabled={disabled}
                onChange={(event) => updateLine(index, { text: event.target.value })}
              />
            </label>
            <label>Ukuran teks (pt)
              <input
                type="number"
                min={3}
                max={24}
                step={0.5}
                value={line.font_size_pt}
                disabled={disabled}
                onChange={(event) => updateLine(index, { font_size_pt: Number(event.target.value) })}
              />
            </label>
            <label className="card-header-style-toggle"><input type="checkbox" checked={line.bold} disabled={disabled} onChange={(event) => updateLine(index, { bold: event.target.checked })} /> Tebal (bold)</label>
            <label className="card-header-style-toggle"><input type="checkbox" checked={line.italic} disabled={disabled} onChange={(event) => updateLine(index, { italic: event.target.checked })} /> Miring (italic)</label>
          </fieldset>
        ))}
      </div>
    </div>
  );
}
