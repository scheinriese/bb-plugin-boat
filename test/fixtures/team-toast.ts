// Stands in for sonner in the Your move render: it records each toast and its
// action, so a test can press a toast's Undo without a DOM.
type Recorded = {
  title: unknown;
  description?: unknown;
  action?: { label: string; onClick: () => void };
};
export const toasts: Recorded[] = [];
const record = (title: unknown, options: Omit<Recorded, "title"> = {}) => {
  toasts.push({ title, ...options });
  return toasts.length;
};
export const toast = Object.assign(record, {
  error: record,
  success: record,
  info: record,
  warning: record,
  message: record,
  loading: record,
  dismiss: () => {},
});
