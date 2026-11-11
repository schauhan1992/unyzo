/**
 * A decimal string such as "12345.5000" shown as "12,345.50", by text alone: the amount never
 * becomes a JavaScript number (DON'T 16). Places beyond two are kept only when they aren't zero.
 */
export function formatMoney(amount: string, currency: string): string {
  const [whole = '0', fraction = ''] = amount.split('.');
  const grouped = whole.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  const decimals = fraction.replace(/0+$/, '').padEnd(2, '0');
  return `${currency} ${grouped}.${decimals}`;
}

export function formatDay(value: string): string {
  return new Date(`${value.slice(0, 10)}T00:00:00Z`).toLocaleDateString('en-GB', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    timeZone: 'UTC',
  });
}
