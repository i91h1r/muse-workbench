import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { afterEach, describe, expect, it } from 'vitest';
import {
  categorizeCommit,
  findPreviousTag,
  generateReleaseNotesFromGit,
  parseBodyBullets,
  parseGitLogOutput,
  renderReleaseNotes,
} from '../../scripts/generate-release-notes.mjs';

describe('generate-release-notes', () => {
  const dirs: string[] = [];

  afterEach(() => {
    while (dirs.length) {
      const dir = dirs.pop()!;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('finds the closest previous semver tag correctly', () => {
    expect(findPreviousTag(['v0.1.0', 'v0.1.10', 'v0.1.2', 'v0.1.1'], 'v0.1.10')).toBe('v0.1.2');
    expect(findPreviousTag(['v0.1.0', 'v0.1.1', 'v0.1.2'], 'v0.1.3')).toBe('v0.1.2');
    expect(findPreviousTag(['v0.1.0'], 'v0.1.0')).toBeNull();
  });

  it('categorizes conventional and plain commit subjects', () => {
    expect(categorizeCommit('feat(collab): 协作资源直接预览')).toEqual({
      category: 'feat',
      scope: 'collab',
      title: '协作资源直接预览',
    });
    expect(categorizeCommit('fix: 修复音频预览 403')).toEqual({
      category: 'fix',
      scope: '',
      title: '修复音频预览 403',
    });
    expect(categorizeCommit('refactor(ui): 简化卡片布局')).toEqual({
      category: 'improve',
      scope: 'ui',
      title: '简化卡片布局',
    });
    expect(categorizeCommit('ci: 自动生成 Release 说明')).toEqual({
      category: 'engineering',
      scope: '',
      title: '自动生成 Release 说明',
    });
    expect(categorizeCommit('临时调整文案')).toEqual({
      category: 'other',
      scope: '',
      title: '临时调整文案',
    });
  });

  it('extracts clean body bullets while stripping git trailers', () => {
    const body = [
      '- 新增图片/视频/音频内联预览与全屏灯箱',
      '* 保留右侧打开目录按钮直达 Finder',
      '',
      'Co-authored-by: Bot <bot@example.com>',
      'Signed-off-by: Dev <dev@example.com>',
      '[skip ci]',
    ].join('\n');
    expect(parseBodyBullets(body)).toEqual([
      '新增图片/视频/音频内联预览与全屏灯箱',
      '保留右侧打开目录按钮直达 Finder',
    ]);
  });

  it('skips chore(release) commits when parsing git log output', () => {
    const raw = [
      'aaaa1111\x1faaaa111\x1fchore(release): v0.1.3 [skip ci]\x1f\x1e',
      'bbbb2222\x1fbbbb222\x1ffeat: 支持音频预览\x1f- 补齐 wav 与 mp3 播放\x1e',
    ].join('');
    const commits = parseGitLogOutput(raw);
    expect(commits).toHaveLength(1);
    expect(commits[0].shortHash).toBe('bbbb222');
    expect(commits[0].subject).toBe('feat: 支持音频预览');
  });

  it('renders structured Chinese release notes with compare link and file details', () => {
    const md = renderReleaseNotes({
      tag: 'v0.1.3',
      prevTag: 'v0.1.2',
      repo: 'i91h1r/muse-workbench',
      commits: [
        {
          fullHash: '1111222233334444',
          shortHash: '1111222',
          subject: 'feat(collab): 协作资源支持直接预览与跳转目录',
          body: '- 成品卡片支持内联播放视频和音频\n- 参考文件支持点开灯箱预览和一键定位目录',
        },
        {
          fullHash: '5555666677778888',
          shortHash: '5555666',
          subject: 'ci: 发版自动附带中文更新日志',
          body: '',
        },
      ],
      files: [
        { status: 'A', path: 'src/renderer/src/components/ProjectMediaPreview.tsx' },
        { status: 'M', path: '.github/workflows/release.yml' },
      ],
      stat: { filesChanged: 2, insertions: 240, deletions: 18 },
    });

    expect(md).toContain('## 本次更新内容');
    expect(md).toContain('### ✨ 新增功能');
    expect(md).toContain('**collab**：协作资源支持直接预览与跳转目录');
    expect(md).toContain('  - 成品卡片支持内联播放视频和音频');
    expect(md).toContain('### ⚙️ 工程与发布');
    expect(md).toContain('https://github.com/i91h1r/muse-workbench/compare/v0.1.2...v0.1.3');
    expect(md).toContain('查看具体变动文件（2 个）');
    expect(md).toContain('`新增` `src/renderer/src/components/ProjectMediaPreview.tsx`');
    expect(md).toContain('xattr -cr "/Applications/Muse Workbench.app"');
  });

  it('generates accurate notes from a real git history and excludes release bump package.json noise', () => {
    const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-release-notes-'));
    dirs.push(repoDir);
    const git = (...args: string[]) => execFileSync('git', args, { cwd: repoDir, encoding: 'utf8' });

    git('init', '-b', 'main');
    git('config', 'user.name', 'Test User');
    git('config', 'user.email', 'test@example.com');

    fs.writeFileSync(path.join(repoDir, 'package.json'), JSON.stringify({ version: '0.1.0' }));
    fs.writeFileSync(path.join(repoDir, 'app.ts'), 'export const v = 1;\n');
    git('add', '.');
    git('commit', '-m', 'feat: initial commit');
    git('tag', 'v0.1.0');

    fs.writeFileSync(path.join(repoDir, 'preview.ts'), 'export const preview = true;\n');
    git('add', 'preview.ts');
    git('commit', '-m', 'feat(collab): 支持协作素材直接预览', '-m', '- 新增内联预览与全屏灯箱\n- 保留打开本地目录按钮');

    fs.writeFileSync(path.join(repoDir, 'package.json'), JSON.stringify({ version: '0.1.1' }));
    git('add', 'package.json');
    git('commit', '-m', 'chore(release): v0.1.1 [skip ci]');
    git('tag', 'v0.1.1');

    const notes = generateReleaseNotesFromGit({
      tag: 'v0.1.1',
      repo: 'i91h1r/muse-workbench',
      cwd: repoDir,
    });

    expect(notes).toContain('**collab**：支持协作素材直接预览');
    expect(notes).toContain('  - 新增内联预览与全屏灯箱');
    expect(notes).toContain('`新增` `preview.ts`');
    expect(notes).not.toContain('chore(release)');
    expect(notes).not.toContain('`package.json`');
    expect(notes).toContain('[v0.1.0...v0.1.1](https://github.com/i91h1r/muse-workbench/compare/v0.1.0...v0.1.1)');
  });
});
