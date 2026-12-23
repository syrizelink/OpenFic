interface ReleaseChangelogEntry {
  version: string;
  date: string | null;
  compareUrl: string | null;
  markdown: string;
}

declare const __OPENFIC_FRONTEND_VERSION__: string;
declare const __OPENFIC_CHANGELOG__: ReleaseChangelogEntry | null;
