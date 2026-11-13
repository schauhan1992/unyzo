'use client';

/** Opens the browser's print dialog, where the report can also be saved as a PDF (D15). */
export function PrintButton() {
  return (
    <button type="button" className="no-print" onClick={() => window.print()}>
      Print or save as PDF
    </button>
  );
}
