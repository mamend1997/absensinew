import { useState } from 'react';

interface ProfilePhotoInputProps {
  value: string | null;
  onChange: (value: string | null) => void;
  disabled?: boolean;
}

export default function ProfilePhotoInput({ value, onChange, disabled = false }: ProfilePhotoInputProps) {
  const [error, setError] = useState('');

  async function handleFile(file: File | undefined) {
    setError('');
    if (!file) return;
    if (!['image/png', 'image/jpeg'].includes(file.type)) {
      setError('Gunakan gambar PNG atau JPEG.');
      return;
    }
    if (file.size > 500 * 1024) {
      setError('Ukuran foto maksimal 500 KB.');
      return;
    }

    const imageUrl = URL.createObjectURL(file);
    try {
      const dimensions = await new Promise<{ width: number; height: number }>((resolve, reject) => {
        const image = new Image();
        image.onload = () => resolve({ width: image.naturalWidth, height: image.naturalHeight });
        image.onerror = () => reject(new Error('File gambar tidak dapat dibaca.'));
        image.src = imageUrl;
      });
      if (dimensions.width !== dimensions.height) {
        setError('Foto profil harus berbentuk persegi.');
        return;
      }
      const dataUrl = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => typeof reader.result === 'string'
          ? resolve(reader.result)
          : reject(new Error('File foto tidak dapat dibaca.'));
        reader.onerror = () => reject(new Error('File foto tidak dapat dibaca.'));
        reader.readAsDataURL(file);
      });
      onChange(dataUrl);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'File foto tidak dapat dibaca.');
    } finally {
      URL.revokeObjectURL(imageUrl);
    }
  }

  return (
    <div className="profile-photo-field account-user-form-wide">
      <span>Foto profil</span>
      <div className="profile-photo-control">
        <div className="profile-photo-preview" aria-label="Pratinjau foto profil">
          {value
            ? <img src={value} alt="Pratinjau foto profil" />
            : <span aria-hidden="true">Foto</span>}
        </div>
        <div className="profile-photo-actions">
          <label className="button secondary profile-photo-upload">
            Pilih foto
            <input
              type="file"
              accept="image/png,image/jpeg"
              disabled={disabled}
              onChange={(event) => {
                void handleFile(event.target.files?.[0]);
                event.target.value = '';
              }}
            />
          </label>
          {value && <button type="button" className="button secondary" disabled={disabled} onClick={() => onChange(null)}>Hapus foto</button>}
          <small>PNG/JPEG persegi, maksimal 500 KB.</small>
          {error && <small className="profile-photo-error" role="alert">{error}</small>}
        </div>
      </div>
    </div>
  );
}
