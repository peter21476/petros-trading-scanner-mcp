/** Git SHA on Heroku, then the release number, then a local fallback. */
export function readServerVersion(): string {
  const sha = process.env.HEROKU_SLUG_COMMIT?.trim();
  if (sha) {
    return sha;
  }
  const release = process.env.HEROKU_RELEASE_VERSION?.trim();
  if (release) {
    return release;
  }
  return "unknown";
}
