import { formatPhoneNumber } from '../core/presentation';
import './PhoneDisplay.css';

export default function PhoneDisplay({ value, showWarning = true }: { value: unknown; showWarning?: boolean }) {
  const phone = formatPhoneNumber(value);
  return (
    <span className="phone-display">
      <span>{phone.text}</span>
      {showWarning && phone.valid === false && (
        <span className="phone-display-warning" data-tooltip="Nomor ini tampak tidak sesuai format nomor ponsel Indonesia." aria-label="Format nomor perlu diperiksa">
          Periksa
        </span>
      )}
    </span>
  );
}
