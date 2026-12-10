// Balance wording shared by the usage page and the Home summary.

// Decimal GB, exact integer arithmetic even when an account exceeds Number.MAX_SAFE_INTEGER.
export function dataAmount(value: string) {
  const amount = BigInt(value);
  if (amount > 0n && amount < 1_000_000n) return '<0.001 GB';
  return `${new Intl.NumberFormat().format(amount / 1_000_000_000n)}.${String(amount % 1_000_000_000n / 1_000_000n).padStart(3, '0')} GB`;
}

/** Time left on a bundle, such as "5d 0h", "3h 20m" or "12m". */
export function validityLabel(milliseconds: number) {
  const minutes = Math.max(0, Math.ceil(milliseconds / 60_000));
  const days = Math.floor(minutes / 1440), hours = Math.floor(minutes % 1440 / 60), remainder = minutes % 60;
  return days > 0 ? `${days}d ${hours}h` : hours > 0 ? `${hours}h ${remainder}m` : `${remainder}m`;
}
