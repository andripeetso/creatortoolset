export function Alert({ error }: { error?: string }) {
  return error ? (
    <p role="alert" className="rounded-md bg-red-500/10 p-3 text-sm text-red-600 dark:text-red-300">
      {error}
    </p>
  ) : null;
}
