#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const RECORD_SEP = '\x1e';
const FIELD_SEP = '\x1f';

const CATEGORY_ORDER = ['feat', 'fix', 'improve', 'engineering', 'other'];

const CATEGORY_META = {
  feat: { heading: '✨ 新增功能' },
  fix: { heading: '🐛 问题修复' },
  improve: { heading: '♻️ 优化与改进' },
  engineering: { heading: '⚙️ 工程与发布' },
  other: { heading: '📝 其他改动' },
};

const TRAILER_RE = /^(co-authored-by|signed-off-by|reviewed-by|acked-by|tested-by|change-id):/i;
const RELEASE_COMMIT_RE = /^chore\(release\):/i;
const CONVENTIONAL_RE = /^([a-zA-Z]+)(?:\(([^)]+)\))?(!)?:\s*(.+)$/;

export function compareSemverTags(a, b) {
  const parse = (tag) => {
    const m = String(tag || '').trim().replace(/^v/, '').match(/^(\d+)\.(\d+)\.(\d+)/);
    return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : [0, 0, 0];
  };
  const [aMaj, aMin, aPat] = parse(a);
  const [bMaj, bMin, bPat] = parse(b);
  return (aMaj - bMaj) || (aMin - bMin) || (aPat - bPat);
}

export function findPreviousTag(tags, currentTag) {
  const valid = [...new Set(tags.map((t) => t.trim()).filter((t) => /^v\d+\.\d+\.\d+$/.test(t)))];
  valid.sort(compareSemverTags);
  const lower = valid.filter((t) => t !== currentTag && compareSemverTags(t, currentTag) < 0);
  return lower.length > 0 ? lower[lower.length - 1] : null;
}

export function categorizeCommit(subject) {
  const trimmed = String(subject || '').trim();
  const match = trimmed.match(CONVENTIONAL_RE);
  if (!match) {
    return { category: 'other', scope: '', title: trimmed };
  }
  const type = match[1].toLowerCase();
  const scope = (match[2] || '').trim();
  const title = match[4].trim();

  if (type === 'feat') return { category: 'feat', scope, title };
  if (type === 'fix') return { category: 'fix', scope, title };
  if (['perf', 'refactor', 'ui', 'style'].includes(type)) {
    return { category: 'improve', scope, title };
  }
  if (['ci', 'build', 'chore', 'docs', 'test'].includes(type)) {
    return { category: 'engineering', scope, title };
  }
  return { category: 'other', scope, title };
}

export function parseBodyBullets(body) {
  if (!body) return [];
  const lines = String(body)
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !TRAILER_RE.test(l) && l !== '[skip ci]' && l !== '[skip release]');
  return lines.map((line) => line.replace(/^[-*•]\s+/, '').trim()).filter(Boolean);
}

export function parseGitLogOutput(raw) {
  if (!raw || !raw.trim()) return [];
  return raw
    .split(RECORD_SEP)
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => {
      const [fullHash = '', shortHash = '', subject = '', body = ''] = entry.split(FIELD_SEP);
      return {
        fullHash: fullHash.trim(),
        shortHash: shortHash.trim(),
        subject: subject.trim(),
        body: body.trim(),
      };
    })
    .filter((c) => c.fullHash && c.subject && !RELEASE_COMMIT_RE.test(c.subject));
}

export function parseNameStatusOutput(raw) {
  if (!raw || !raw.trim()) return [];
  const files = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const parts = trimmed.split('\t');
    if (parts.length < 2) continue;
    const statusRaw = parts[0];
    const code = statusRaw[0];
    const displayPath = code === 'R' && parts[2] ? `${parts[1]} → ${parts[2]}` : parts[1];
    files.push({ status: code, path: displayPath });
  }
  return files;
}

export function parseShortStatOutput(raw) {
  const text = String(raw || '').trim();
  const filesMatch = text.match(/(\d+)\s+files?\s+changed/);
  const insMatch = text.match(/(\d+)\s+insertions?\(\+\)/);
  const delMatch = text.match(/(\d+)\s+deletions?\(-\)/);
  return {
    filesChanged: filesMatch ? Number(filesMatch[1]) : 0,
    insertions: insMatch ? Number(insMatch[1]) : 0,
    deletions: delMatch ? Number(delMatch[1]) : 0,
  };
}

export function renderReleaseNotes({
  tag,
  prevTag,
  repo,
  commits,
  files = [],
  stat = { filesChanged: 0, insertions: 0, deletions: 0 },
  includeInstallGuide = true,
}) {
  const sections = new Map(CATEGORY_ORDER.map((k) => [k, []]));
  for (const commit of commits) {
    const parsed = categorizeCommit(commit.subject);
    const details = parseBodyBullets(commit.body);
    sections.get(parsed.category).push({
      ...commit,
      ...parsed,
      details,
    });
  }

  const lines = [];
  lines.push('## 本次更新内容');
  lines.push('');

  if (commits.length === 0) {
    lines.push('本版本为常规构建与打包更新，未包含额外代码功能变更。');
    lines.push('');
  } else {
    for (const key of CATEGORY_ORDER) {
      const items = sections.get(key);
      if (!items || items.length === 0) continue;
      lines.push(`### ${CATEGORY_META[key].heading}`);
      for (const item of items) {
        const scopeBadge = item.scope ? `**${item.scope}**：` : '';
        const hashRef =
          repo && item.fullHash
            ? ` ([\`${item.shortHash}\`](https://github.com/${repo}/commit/${item.fullHash}))`
            : item.shortHash
              ? ` (\`${item.shortHash}\`)`
              : '';
        lines.push(`- ${scopeBadge}${item.title}${hashRef}`);
        for (const detail of item.details) {
          lines.push(`  - ${detail}`);
        }
      }
      lines.push('');
    }
  }

  const fileCount = stat.filesChanged || files.length;
  const overviewParts = [];
  if (commits.length > 0) {
    overviewParts.push(`共包含 **${commits.length} 笔提交**`);
  }
  if (fileCount > 0) {
    const diffLine =
      stat.insertions || stat.deletions
        ? `（\`+${stat.insertions}\` / \`-${stat.deletions}\` 行）`
        : '';
    overviewParts.push(`改动 **${fileCount} 个文件**${diffLine}`);
  }
  if (repo && prevTag && tag) {
    overviewParts.push(`完整代码对比：[${prevTag}...${tag}](https://github.com/${repo}/compare/${prevTag}...${tag})`);
  }

  if (overviewParts.length > 0) {
    lines.push('### 📊 改动概览');
    lines.push(overviewParts.join(' · '));
    lines.push('');
  }

  if (files.length > 0) {
    const statusLabels = { A: '新增', M: '修改', D: '删除', R: '重命名', C: '复制' };
    const limit = 80;
    const shown = files.slice(0, limit);
    lines.push('<details>');
    lines.push(`<summary>查看具体变动文件（${files.length} 个）</summary>`);
    lines.push('');
    for (const f of shown) {
      const label = statusLabels[f.status] || f.status;
      lines.push(`- \`${label}\` \`${f.path}\``);
    }
    if (files.length > limit) {
      lines.push(`- ... 及另外 ${files.length - limit} 个文件`);
    }
    lines.push('');
    lines.push('</details>');
    lines.push('');
  }

  if (includeInstallGuide) {
    lines.push('### 安装与首次启动（macOS Apple Silicon）');
    lines.push('本版本使用 ad-hoc 签名（未经过 Apple 公证）。下载拖入「应用程序」后，首次打开若提示「已损坏」或「无法验证开发者」，在终端执行一次即可：');
    lines.push('');
    lines.push('```bash');
    lines.push('xattr -cr "/Applications/Muse Workbench.app"');
    lines.push('```');
    lines.push('');
    lines.push('附件校验值见 `SHA256SUMS.txt`。');
  }

  return `${lines.join('\n').trimEnd()}\n`;
}

function runGit(args, cwd) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' });
}

export function generateReleaseNotesFromGit({ tag, prevTag, repo, head = 'HEAD', cwd = process.cwd() }) {
  const allTags = runGit(['tag', '-l', 'v*'], cwd)
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
  const resolvedPrevTag = prevTag !== undefined ? prevTag : findPreviousTag(allTags, tag);

  let contentRef = head;
  try {
    const headSubject = runGit(['log', '-1', '--pretty=%s', head], cwd).trim();
    if (RELEASE_COMMIT_RE.test(headSubject)) {
      const parentRef = `${head}~1`;
      runGit(['rev-parse', '--verify', parentRef], cwd);
      if (!resolvedPrevTag || runGit(['rev-parse', parentRef], cwd).trim() !== runGit(['rev-parse', resolvedPrevTag], cwd).trim()) {
        contentRef = parentRef;
      }
    }
  } catch {
    // 首个提交无父提交时保持 head
  }

  const range = resolvedPrevTag ? `${resolvedPrevTag}..${contentRef}` : contentRef;
  const logRaw = runGit(['log', '--no-merges', `--pretty=format:%H${FIELD_SEP}%h${FIELD_SEP}%s${FIELD_SEP}%b${RECORD_SEP}`, range], cwd);
  const commits = parseGitLogOutput(logRaw);

  let files = [];
  let stat = { filesChanged: 0, insertions: 0, deletions: 0 };
  if (resolvedPrevTag && commits.length > 0) {
    try {
      const nameStatusRaw = runGit(['diff', '--name-status', '--find-renames', `${resolvedPrevTag}..${contentRef}`], cwd);
      files = parseNameStatusOutput(nameStatusRaw);
      const shortStatRaw = runGit(['diff', '--shortstat', `${resolvedPrevTag}..${contentRef}`], cwd);
      stat = parseShortStatOutput(shortStatRaw);
    } catch {
      // 忽略异常 diff 范围
    }
  }

  return renderReleaseNotes({
    tag,
    prevTag: resolvedPrevTag,
    repo,
    commits,
    files,
    stat,
  });
}

function parseCliArgs(argv) {
  const opts = { tag: '', prevTag: undefined, repo: '', head: 'HEAD', output: '' };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--tag') opts.tag = argv[++i] || '';
    else if (arg === '--prev-tag') opts.prevTag = argv[++i] || null;
    else if (arg === '--repo') opts.repo = argv[++i] || '';
    else if (arg === '--head') opts.head = argv[++i] || 'HEAD';
    else if (arg === '--output') opts.output = argv[++i] || '';
  }
  return opts;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const opts = parseCliArgs(process.argv.slice(2));
  if (!opts.tag) {
    console.error('Usage: node scripts/generate-release-notes.mjs --tag v0.1.3 [--repo owner/repo] [--output path]');
    process.exit(1);
  }
  const repo = opts.repo || process.env.GITHUB_REPOSITORY || '';
  const notes = generateReleaseNotesFromGit({
    tag: opts.tag,
    prevTag: opts.prevTag,
    repo,
    head: opts.head,
  });
  if (opts.output) {
    fs.mkdirSync(path.dirname(opts.output), { recursive: true });
    fs.writeFileSync(opts.output, notes, 'utf8');
  } else {
    process.stdout.write(notes);
  }
}
