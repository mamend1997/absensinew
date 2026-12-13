import { useEffect, useState, type FormEvent } from 'react';
import './TablePagination.css';

export const TABLE_PAGE_SIZE = 100;

interface TablePaginationProps {
  page: number;
  pageSize: number;
  total: number;
  itemLabel: string;
  onPageChange: (page: number) => void;
}

export default function TablePagination({
  page,
  pageSize,
  total,
  itemLabel,
  onPageChange,
}: TablePaginationProps) {
  const pageCount = Math.max(1, Math.ceil(total / pageSize));
  const firstItem = total ? (page - 1) * pageSize + 1 : 0;
  const lastItem = Math.min(page * pageSize, total);
  const [pageInput, setPageInput] = useState(String(page));

  useEffect(() => setPageInput(String(page)), [page]);

  function jumpToPage(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const requestedPage = Number(pageInput);
    if (!Number.isInteger(requestedPage)) {
      setPageInput(String(page));
      return;
    }
    const nextPage = Math.min(pageCount, Math.max(1, requestedPage));
    setPageInput(String(nextPage));
    onPageChange(nextPage);
  }

  return (
    <nav className="table-pagination" aria-label="Navigasi halaman tabel">
      <p className="table-pagination-summary">
        {firstItem}–{lastItem} dari {total} {itemLabel} · {pageSize} per halaman
      </p>
      <div className="table-pagination-steps">
        <button type="button" disabled={page <= 1} onClick={() => onPageChange(Math.max(1, page - 1))}>
          Sebelumnya
        </button>
        <button type="button" disabled={page >= pageCount} onClick={() => onPageChange(Math.min(pageCount, page + 1))}>
          Berikutnya
        </button>
      </div>
      <form className="table-pagination-jump" onSubmit={jumpToPage}>
        <label htmlFor="table-pagination-page">Halaman</label>
        <input
          id="table-pagination-page"
          type="number"
          inputMode="numeric"
          min={1}
          max={pageCount}
          step={1}
          value={pageInput}
          onChange={(event) => setPageInput(event.target.value)}
        />
        <span>dari {pageCount}</span>
        <button type="submit">Ke</button>
      </form>
    </nav>
  );
}
