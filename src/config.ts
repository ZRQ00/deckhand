import 'dotenv/config';

function required(name: string): string {
  const v = process.env[name];
  if (!v || !v.trim()) {
    console.error(`Missing required environment variable ${name}. See .env.example.`);
    process.exit(1);
  }
  return v;
}

export const config = {
  port: Number(process.env.PORT ?? 3000),
  dataDir: process.env.DATA_DIR ?? './data',
  /** Encrypts SSH keys at rest. */
  secret: required('DECKHAND_SECRET'),
  /** Bearer token protecting the panel and API. */
  token: required('DECKHAND_TOKEN'),
  /**
   * Optional. A second token that can only read GET /api/summary, so a
   * dashboard (e.g. gethomepage) never holds the full admin token.
   */
  readToken: process.env.DECKHAND_READ_TOKEN?.trim() || undefined,
  githubToken: process.env.GITHUB_TOKEN || undefined,
};
