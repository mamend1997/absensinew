import { useEffect, useState, type FormEvent } from 'react';
import { createPortal } from 'react-dom';
import DatePicker from './DatePicker';
import './AcademicYearManager.css';

export interface AcademicYearOption {
  id: string;
  year_label: string;
  is_active: boolean | number;
  start_date?: string | null;
  end_date?: string | null;
}

export interface AcademicYearCopyOptions {
  participants: boolean;
  employees: boolean;
  extracurriculars: boolean;
  attendanceSettings: boolean;
}

interface AcademicYearManagerProps {
  years: AcademicYearOption[];
  activeYear: string;
  canEdit: boolean;
  busy: boolean;
  error: string;
  onCreate: (yearLabel: string, startDate: string, endDate: string, copyOptions: AcademicYearCopyOptions) => Promise<boolean>;
  onEdit: (id: string, startDate: string, endDate: string) => Promise<boolean>;
  onDelete: (year: AcademicYearOption) => Promise<void>;
}

function isValidAcademicYear(value: string) {
  const match = /^(\d{4})\/(\d{4})$/.exec(value.trim());
  return Boolean(match && Number(match[2]) === Number(match[1]) + 1);
}

function defaultRange(yearLabel: string) {
  const [startYear, endYear] = yearLabel.split('/');
  return {
    start: /^\d{4}$/.test(startYear) ? `${startYear}-07-01` : '',
    end: /^\d{4}$/.test(endYear) ? `${endYear}-06-30` : '',
  };
}

function getYearRange(year: AcademicYearOption) {
  const fallback = defaultRange(year.year_label);
  return {
    start: year.start_date?.slice(0, 10) || fallback.start,
    end: year.end_date?.slice(0, 10) || fallback.end,
  };
}

export default function AcademicYearManager({
  years,
  activeYear,
  canEdit,
  busy,
  error,
  onCreate,
  onEdit,
  onDelete,
}: AcademicYearManagerProps) {
  const [formMode, setFormMode] = useState<'create' | 'edit' | null>(null);
  const [editingYear, setEditingYear] = useState<AcademicYearOption | null>(null);
  const [yearLabel, setYearLabel] = useState('');
  const [startDate, setStartDate] = useState('');
  const [endDate, setEndDate] = useState('');
  const [formError, setFormError] = useState('');
  const [copyOptions, setCopyOptions] = useState<AcademicYearCopyOptions>({
    participants: true,
    employees: true,
    extracurriculars: true,
    attendanceSettings: true,
  });
  const sortedYears = [...years].sort((left, right) => right.year_label.localeCompare(left.year_label));

  useEffect(() => {
    if (!formMode) return;
    const bodyOverflow = document.body.style.overflow;
    const htmlOverflow = document.documentElement.style.overflow;
    document.body.style.overflow = 'hidden';
    document.documentElement.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = bodyOverflow;
      document.documentElement.style.overflow = htmlOverflow;
    };
  }, [formMode]);

  function openCreateForm() {
    setEditingYear(null);
    setYearLabel('');
    setStartDate('');
    setEndDate('');
    setFormError('');
    setCopyOptions({
      participants: true,
      employees: true,
      extracurriculars: true,
      attendanceSettings: true,
    });
    setFormMode('create');
  }

  function openEditForm(year: AcademicYearOption) {
    const range = getYearRange(year);
    setEditingYear(year);
    setYearLabel(year.year_label);
    setStartDate(range.start);
    setEndDate(range.end);
    setFormError('');
    setFormMode('edit');
  }

  async function submitForm(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!startDate || !endDate || endDate < startDate) {
      setFormError('Tanggal selesai wajib sama atau setelah tanggal mulai.');
      return;
    }
    if (formMode === 'create') {
      if (!isValidAcademicYear(yearLabel.trim())) {
        setFormError('Gunakan format tahun berurutan seperti 2026/2027.');
        return;
      }
      if (years.some((year) => year.year_label === yearLabel.trim())) {
        setFormError('Tahun pelajaran tersebut sudah tersedia.');
        return;
      }
      if (await onCreate(yearLabel.trim(), startDate, endDate, copyOptions)) setFormMode(null);
      return;
    }
    if (editingYear && await onEdit(editingYear.id, startDate, endDate)) setFormMode(null);
  }

  return <>
    <section className="panel academic-year-page">
      <div className="academic-year-page-heading">
        <div>
          <h2>Daftar Tahun Pelajaran</h2>
          <p>Rentang tanggal lama yang belum tersimpan mengikuti periode Juli sampai Juni sesuai label tahun pelajaran.</p>
        </div>
        {canEdit && <button type="button" className="button primary" disabled={busy} onClick={openCreateForm}>+ Tambah Tahun Pelajaran</button>}
      </div>
      {error && <p className="academic-year-error" role="alert">{error}</p>}
      <div className="table-scroll academic-year-table-scroll">
        <table className="academic-year-table">
          <thead><tr><th>No</th><th>Tahun Pelajaran</th><th>Rentang Tanggal</th><th>Status</th><th>Aksi</th></tr></thead>
          <tbody>
            {sortedYears.map((year, index) => {
              const isActive = year.year_label === activeYear || Boolean(Number(year.is_active));
              const range = getYearRange(year);
              return <tr key={year.id}>
                <td>{index + 1}</td>
                <td>{year.year_label}</td>
                <td>{range.start} – {range.end}</td>
                <td><span className={`academic-year-status${isActive ? ' is-active' : ''}`}>{isActive ? 'Aktif' : 'Arsip'}</span></td>
                <td><div className="academic-year-actions">
                  {canEdit && <button type="button" className="button secondary small" disabled={busy} onClick={() => openEditForm(year)}>Edit</button>}
                  {canEdit && <button type="button" className="button danger small" disabled={busy || isActive} onClick={() => void onDelete(year)}>Hapus</button>}
                </div></td>
              </tr>;
            })}
            {!sortedYears.length && <tr><td colSpan={5} className="empty">Daftar tahun pelajaran belum tersedia. Hubungkan internet untuk memuat master.</td></tr>}
          </tbody>
        </table>
      </div>
      {canEdit && <p className="academic-year-active-hint">Gunakan pemilih Tahun Pelajaran di header untuk mengganti tahun aktif.</p>}
    </section>

    {formMode && createPortal(
      <div className="academic-year-modal-backdrop" role="presentation">
        <form className="academic-year-modal" onSubmit={(event) => void submitForm(event)} role="dialog" aria-modal="true" aria-labelledby="academic-year-title">
          <header>
            <div>
              <h2 id="academic-year-title">{formMode === 'create' ? 'Tambah Tahun Pelajaran' : `Edit rentang tanggal · ${yearLabel}`}</h2>
              <p>{formMode === 'create' ? 'Pilih data tahun sebelumnya yang ingin disalin. Riwayat absensi tidak disalin.' : 'Nama tahun pelajaran dipertahankan agar data historis tetap tertaut.'}</p>
            </div>
            <button type="button" className="button secondary small" aria-label="Tutup form tahun pelajaran" onClick={() => setFormMode(null)}>×</button>
          </header>
          <div className="academic-year-modal-content">
            {formMode === 'create' && <label>Tahun Pelajaran
              <input
                type="text"
                inputMode="numeric"
                maxLength={9}
                required
                disabled={busy}
                value={yearLabel}
                onChange={(event) => {
                  const nextLabel = event.target.value;
                  setYearLabel(nextLabel);
                  setFormError('');
                  if (isValidAcademicYear(nextLabel.trim())) {
                    const range = defaultRange(nextLabel.trim());
                    setStartDate(range.start);
                    setEndDate(range.end);
                  }
                }}
                placeholder="2026/2027"
              />
            </label>}
            <div className="academic-year-date-fields">
              <label>Tanggal Mulai<DatePicker ariaLabel="Tanggal mulai tahun pelajaran" required value={startDate} onChange={setStartDate} /></label>
              <label>Tanggal Selesai<DatePicker ariaLabel="Tanggal selesai tahun pelajaran" required value={endDate} onChange={setEndDate} /></label>
            </div>
            {formMode === 'create' && <fieldset className="academic-year-copy-options">
              <legend>Data awal tahun pelajaran</legend>
              {([
                ['participants', 'Salin data siswa dan kelas'],
                ['employees', 'Salin data pegawai'],
                ['extracurriculars', 'Salin data ekstrakurikuler'],
                ['attendanceSettings', 'Salin pengaturan absensi'],
              ] as const).map(([key, label]) => <label key={key}>
                <input type="checkbox" checked={copyOptions[key]} disabled={busy}
                  onChange={(event) => setCopyOptions((current) => ({ ...current, [key]: event.target.checked }))} />
                <span>{label}</span>
              </label>)}
            </fieldset>}
            {formError && <p className="academic-year-error" role="alert">{formError}</p>}
            {error && <p className="academic-year-error" role="alert">{error}</p>}
          </div>
          <footer>
            <button type="button" className="button secondary" disabled={busy} onClick={() => setFormMode(null)}>Batal</button>
            <button type="submit" className="button primary" disabled={busy}>{busy ? 'Menyimpan…' : 'Simpan'}</button>
          </footer>
        </form>
      </div>,
      document.body,
    )}
  </>;
}
