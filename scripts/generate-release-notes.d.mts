export interface ParsedCommit {
  fullHash: string;
  shortHash: string;
  subject: string;
  body: string;
}

export interface CategorizedCommit {
  category: 'feat' | 'fix' | 'improve' | 'engineering' | 'other';
  scope: string;
  title: string;
}

export interface ChangedFile {
  status: string;
  path: string;
}

export interface DiffStat {
  filesChanged: number;
  insertions: number;
  deletions: number;
}

export function compareSemverTags(a: string, b: string): number;
export function findPreviousTag(tags: string[], currentTag: string): string | null;
export function categorizeCommit(subject: string): CategorizedCommit;
export function parseBodyBullets(body: string): string[];
export function parseGitLogOutput(raw: string): ParsedCommit[];
export function parseNameStatusOutput(raw: string): ChangedFile[];
export function parseShortStatOutput(raw: string): DiffStat;
export function renderReleaseNotes(opts: {
  tag: string;
  prevTag: string | null;
  repo: string;
  commits: ParsedCommit[];
  files?: ChangedFile[];
  stat?: DiffStat;
  includeInstallGuide?: boolean;
}): string;
export function generateReleaseNotesFromGit(opts: {
  tag: string;
  prevTag?: string | null;
  repo: string;
  head?: string;
  cwd?: string;
}): string;
