import { useState } from 'react';

interface ParticipantPhotoInputProps {
  value: string | null;
  onChange: (value: string | null) => void;
  disabled?: boolean;
  label?: string;
}

const MAX_PHOTO_BYTES = 250 * 1024;
const PHOTO_TYPES = ['image/png', 'image/jpeg', 'image/webp'];

export default function ParticipantPhotoInput({
  value,
  onChange,
  disabled = false,
  label = 'Foto Siswa (3x4)',
}: ParticipantPhotoInputProps) {
  const [error, setError] = useState('');

  async function handleFile(file: File | undefined) {
    setError('');
    if (!file) return;
    if (!PHOTO_TYPES.includes(file.type)) {
      setError('Gunakan foto PNG, JPG, atau WebP.');
      return;
    }
    if (file.size > MAX_PHOTO_BYTES) {
      setError('Ukuran foto maksimal 250 KB.');
      return;
    }

    try {
      const photoData = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => typeof reader.result === 'string'
          ? resolve(reader.result)
          : reject(new Error('File foto tidak dapat dibaca.'));
        reader.onerror = () => reject(reader.error ?? new Error('File foto tidak dapat dibaca.'));
        reader.readAsDataURL(file);
      });
      onChange(photoData);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'File foto tidak dapat dibaca.');
    }
  }

  return (
    <div className="participant-photo-field">
      <span>{label}</span>
      <div className="participant-photo-control">
        <div className="participant-photo-preview" aria-label="Pratinjau foto 3 kali 4">
          {value
            ? <img src={value} alt="Pratinjau foto" />
            : <span aria-hidden="true">3 x 4</span>}
        </div>
        <div className="participant-photo-actions">
          <label className="button secondary profile-photo-upload">
            Pilih foto
            <input
              type="file"
              accept="image/png,image/jpeg,image/webp"
              disabled={disabled}
              onChange={(event) => {
                void handleFile(event.target.files?.[0]);
                event.target.value = '';
              }}
            />
          </label>
          {value && (
            <button type="button" className="button secondary" disabled={disabled} onClick={() => onChange(null)}>
              Hapus foto
            </button>
          )}
          <small>PNG, JPG, atau WebP · maksimal 250 KB · akan dipotong 3:4 saat dicetak.</small>
          {error && <small className="profile-photo-error" role="alert">{error}</small>}
        </div>
      </div>
    </div>
  );
}
