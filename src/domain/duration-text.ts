/** A length of time in the words a person reads: whole minutes as minutes, else seconds. */
export function durationText(ms: number): string {
  if (ms >= 60_000 && ms % 60_000 === 0) {
    const minutes = ms / 60_000
    return minutes === 1 ? '1 minute' : `${minutes} minutes`
  }
  const seconds = Math.max(1, Math.round(ms / 1_000))
  return seconds === 1 ? '1 second' : `${seconds} seconds`
}
