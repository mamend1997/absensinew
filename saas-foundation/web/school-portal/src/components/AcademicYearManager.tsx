import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import SearchableDropdown from './SearchableDropdown';
import './AcademicYearManager.css';

export interface AcademicYearOption {
  id: string;
  year_label: string;
  is_active: boolean | number;
}

interface AcademicYearManagerProps {
  open: boolean;
  years: AcademicYearOption[];
  activeYear: string;
  canEdit: boolean;
  busy: boolean;
  error: string;
  onClose: () => void;
  onCreate: (yearLabel: string) => Promise<void>;
  onActivate: (yearLabel: string) => Promise<void>;
}

function isValidAcademicYear(value: string) {
  const match = /^(\d{4})\/(\d{4})$/.exec(value.trim());
  return Boolean(match && Number(match[2]) === Number(match[1]) + 1);
}

export default function AcademicYearManager({
  open,
  years,
  activeYear,
  canEdit,
  busy,
  error,
  onClose,
  onCreate,
  onActivate,
}: AcademicYearManagerProps) {
  const [yearLabel, setYearLabel] = useState('');
  const [formError, setFormError] = useState('');

  useEffect(() => {
    if (!open) return;
    const bodyOverflow = document.body.style.overflow;
    const htmlOverflow = document.documentElement.style.overflow;
    document.body.style.overflow = 'hidden';
    document.documentElement.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = bodyOverflow;
      document.documentElement.style.overflow = htmlOverflow;
    };
  }, [open]);

  if (!open) return null;

  async function submitYear() {
    const normalized = yearLabel.trim();
    if (!isValidAcademicYear(normalized)) {
      setFormError('Gunakan format tahun berurutan seperti 2026/2027.');
      return;
    }
    if (years.some((year) => year.year_label === normalized)) {
      setFormError('Tahun ajaran tersebut sudah tersedia.');
      return;
    }
    setFormError('');
    await onCreate(normalized);
    setYearLabel('');
  }

  return createPortal(
    <div className="academic-year-modal-backdrop" role="presentation">
      <section className="academic-year-modal" role="dialog" aria-modal="true" aria-labelledby="academic-year-title">
        <header>
          <div>
            <h2 id="academic-year-title">Pengaturan Tahun Ajaran</h2>
            <p>Data kelas dan ekstrakurikuler dikelola terpisah per tahun ajaran. Riwayat absensi tetap tersimpan.</p>
          </div>
          <button type="button" className="button secondary small" aria-label="Tutup pengaturan tahun ajaran" onClick={onClose}>×</button>
        </header>
        <div className="academic-year-modal-content">
          <label>Tahun ajaran aktif
            <SearchableDropdown
              value={activeYear}
              options={years.map((year) => ({
                value: year.year_label,
                label: `${year.year_label}${year.year_label === activeYear ? ' · Aktif' : ''}`,
              }))}
              placeholder={activeYear}
              searchPlaceholder="Cari tahun ajaran"
              ariaLabel="Pilih tahun ajaran aktif"
              disabled={!canEdit || busy || !years.length}
              onChange={(value) => void onActivate(value)}
            />
          </label>
          <div className="academic-year-create">
            <label htmlFor="academic-year-new-label">Tambah tahun ajaran</label>
            <div>
              <input
                id="academic-year-new-label"
                type="text"
                inputMode="numeric"
                maxLength={9}
                disabled={!canEdit || busy}
                value={yearLabel}
                onChange={(event) => {
                  setYearLabel(event.target.value);
                  setFormError('');
                }}
                placeholder="2027/2028"
              />
              <button type="button" className="button primary" disabled={!canEdit || busy || !yearLabel.trim()} onClick={() => void submitYear()}>
                {busy ? 'Menyimpan…' : 'Tambah'}
              </button>
            </div>
            {formError && <span className="academic-year-error" role="alert">{formError}</span>}
          </div>
          {error && <p className="academic-year-error" role="alert">{error}</p>}
          <div className="academic-year-list" aria-label="Daftar tahun ajaran">
            {[...years].sort((left, right) => right.year_label.localeCompare(left.year_label)).map((year) => (
              <article key={year.id}>
                <span>{year.year_label}</span>
                <strong className={year.year_label === activeYear ? 'is-active' : ''}>
                  {year.year_label === activeYear ? 'Aktif' : 'Tersimpan'}
                </strong>
              </article>
            ))}
            {!years.length && <p>Daftar tahun ajaran belum tersinkron. Hubungkan internet untuk memuat master.</p>}
          </div>
        </div>
        <footer><span>Perubahan tahun ajaran disinkronkan ke server dan tidak menghapus data lama.</span><button type="button" className="button secondary" onClick={onClose}>Tutup</button></footer>
      </section>
    </div>,
    document.body,
  );
}
