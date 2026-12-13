import { useEffect, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import SearchableDropdown from './SearchableDropdown';
import './BulkStudentTransitionModal.css';

interface Student {
  id: string;
  full_name: string;
  participant_code: string;
  classroom_id: string;
  is_active?: boolean | number | string;
}

interface ClassroomOption {
  id: string;
  name: string;
}

interface BulkStudentTransitionModalProps {
  open: boolean;
  students: Student[];
  classrooms: ClassroomOption[];
  activeAcademicYear: string;
  busy: boolean;
  error: string;
  onClose: () => void;
  onApply: (selection: {
    studentIds: string[];
    sourceClassroomId: string;
    targetClassroomId: string;
    action: 'move' | 'graduate';
    note: string;
  }) => Promise<void>;
}

export default function BulkStudentTransitionModal({
  open,
  students,
  classrooms,
  activeAcademicYear,
  busy,
  error,
  onClose,
  onApply,
}: BulkStudentTransitionModalProps) {
  const [sourceClassroomId, setSourceClassroomId] = useState('');
  const [targetClassroomId, setTargetClassroomId] = useState('');
  const [action, setAction] = useState<'move' | 'graduate'>('move');
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [search, setSearch] = useState('');
  const [note, setNote] = useState('');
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

  const sourceStudents = useMemo(() => students.filter((student) =>
    student.classroom_id === sourceClassroomId), [sourceClassroomId, students]);
  const visibleStudents = useMemo(() => {
    const query = search.trim().toLocaleLowerCase('id');
    return sourceStudents.filter((student) => !query ||
      student.full_name.toLocaleLowerCase('id').includes(query) ||
      String(student.participant_code ?? '').toLocaleLowerCase('id').includes(query));
  }, [search, sourceStudents]);
  const allVisibleSelected = visibleStudents.length > 0 &&
    visibleStudents.every((student) => selectedIds.has(student.id));

  useEffect(() => {
    if (!open) return;
    setSelectedIds(new Set());
    setSearch('');
    setNote('');
    setFormError('');
  }, [open]);

  if (!open) return null;

  function setActionType(value: 'move' | 'graduate') {
    setAction(value);
    setFormError('');
  }

  async function submit() {
    if (!sourceClassroomId) {
      setFormError('Pilih kelas asal.');
      return;
    }
    if (!selectedIds.size) {
      setFormError('Pilih minimal satu siswa dari kelas asal.');
      return;
    }
    if (action === 'move' && (!targetClassroomId || targetClassroomId === sourceClassroomId)) {
      setFormError('Pilih kelas tujuan yang berbeda dari kelas asal.');
      return;
    }
    setFormError('');
    await onApply({
      studentIds: [...selectedIds],
      sourceClassroomId,
      targetClassroomId: action === 'move' ? targetClassroomId : sourceClassroomId,
      action,
      note: note.trim(),
    });
  }

  return createPortal(
    <div className="bulk-student-transition-backdrop" role="presentation">
      <section className="bulk-student-transition-modal" role="dialog" aria-modal="true" aria-labelledby="bulk-student-transition-title">
        <header>
          <div>
            <h2 id="bulk-student-transition-title">Kenaikan Kelas / Kelulusan</h2>
            <p>Tahun ajaran aktif: {activeAcademicYear}</p>
          </div>
          <button type="button" className="button secondary small" aria-label="Tutup proses kenaikan kelas" disabled={busy} onClick={onClose}>×</button>
        </header>
        <div className="bulk-student-transition-content">
          <label>Kelas asal
            <SearchableDropdown
              value={sourceClassroomId}
              options={classrooms.map((classroom) => ({ value: classroom.id, label: classroom.name }))}
              placeholder="Pilih kelas asal"
              searchPlaceholder="Cari kelas asal"
              ariaLabel="Pilih kelas asal"
              disabled={busy}
              onChange={(value) => {
                setSourceClassroomId(value);
                setSelectedIds(new Set());
                setSearch('');
                setFormError('');
              }}
            />
          </label>
          <fieldset>
            <legend>Tindakan</legend>
            <label><input type="radio" name="student-transition-action" checked={action === 'move'} disabled={busy} onChange={() => setActionType('move')} /><span>Pindah / Naik ke Kelas Tujuan</span></label>
            <label><input type="radio" name="student-transition-action" checked={action === 'graduate'} disabled={busy} onChange={() => setActionType('graduate')} /><span>Tandai Lulus / Nonaktif</span></label>
          </fieldset>
          {action === 'move' && <label>Kelas tujuan
            <SearchableDropdown
              value={targetClassroomId}
              options={classrooms.filter((classroom) => classroom.id !== sourceClassroomId)
                .map((classroom) => ({ value: classroom.id, label: classroom.name }))}
              placeholder="Pilih kelas tujuan"
              searchPlaceholder="Cari kelas tujuan"
              ariaLabel="Pilih kelas tujuan"
              disabled={busy || !sourceClassroomId}
              onChange={(value) => {
                setTargetClassroomId(value);
                setFormError('');
              }}
            />
          </label>}
          <div className="bulk-student-transition-list">
            <div className="bulk-student-transition-list-heading">
              <strong>{sourceStudents.length} siswa di kelas asal</strong>
              <label><input type="checkbox" checked={allVisibleSelected} disabled={busy || !visibleStudents.length} onChange={(event) => {
                setSelectedIds((current) => {
                  const next = new Set(current);
                  visibleStudents.forEach((student) => event.target.checked ? next.add(student.id) : next.delete(student.id));
                  return next;
                });
              }} /><span>Pilih semua yang terlihat</span></label>
            </div>
            <input type="search" value={search} disabled={busy || !sourceClassroomId} onChange={(event) => setSearch(event.target.value)} placeholder="Cari nama atau NISN" />
            <div className="bulk-student-transition-list-scroll">
              {visibleStudents.map((student) => <label key={student.id}>
                <input type="checkbox" checked={selectedIds.has(student.id)} disabled={busy} onChange={(event) => setSelectedIds((current) => {
                  const next = new Set(current);
                  if (event.target.checked) next.add(student.id);
                  else next.delete(student.id);
                  return next;
                })} />
                <span><strong>{student.full_name}</strong><small>{student.participant_code || 'Tanpa NISN'}</small></span>
                <small>{student.is_active === false || student.is_active === 0 || student.is_active === '0' ? 'Nonaktif' : 'Aktif'}</small>
              </label>)}
              {sourceClassroomId && !visibleStudents.length && <p>Tidak ada siswa yang cocok di kelas ini.</p>}
              {!sourceClassroomId && <p>Pilih kelas asal untuk menampilkan siswa.</p>}
            </div>
          </div>
          <label>Catatan (opsional)<textarea maxLength={300} value={note} disabled={busy} onChange={(event) => setNote(event.target.value)} placeholder="Contoh: Kenaikan kelas tahun ajaran baru" /></label>
          <div className="bulk-student-transition-summary">
            <strong>Ringkasan perubahan</strong>
            <span>{selectedIds.size} siswa · {classrooms.find((item) => item.id === sourceClassroomId)?.name || '—'} → {action === 'graduate' ? 'Lulus / Nonaktif' : classrooms.find((item) => item.id === targetClassroomId)?.name || 'Pilih kelas tujuan'}</span>
            <small>Perubahan dicatat di log aktivitas, disimpan ke cache, dan akan disinkronkan saat koneksi tersedia.</small>
          </div>
          {(formError || error) && <p className="bulk-student-transition-error" role="alert">{formError || error}</p>}
        </div>
        <footer>
          <button type="button" className="button secondary" disabled={busy} onClick={onClose}>Batal</button>
          <button type="button" className="button primary" disabled={busy || !selectedIds.size} onClick={() => void submit()}>{busy ? 'Menyimpan…' : `Terapkan ${selectedIds.size} perubahan`}</button>
        </footer>
      </section>
    </div>,
    document.body,
  );
}
