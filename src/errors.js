export class UsageError extends Error {
  constructor(message) { super(message); this.name = 'UsageError' }
}

export function errorMessage(error) {
  return error instanceof Error ? error.message : String(error)
}
