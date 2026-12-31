export function bestEffort(promise: Promise<unknown>, reason: string): Promise<unknown> {
  if (!reason.trim()) throw new Error("A best-effort operation needs a reason");
  return promise.catch(() => {});
}
