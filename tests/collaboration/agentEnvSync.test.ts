import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  AGENT_RULE_BLOCK,
  AGENTS_MD_NAME,
  RULE_MARKER_END,
  RULE_MARKER_START,
  inspectAgentEnvSync,
  normalizeCustomRuleTargets,
  removeCustomRuleTargetBlock,
  removeMarkedRuleBlock,
  syncAgentEnvironment,
  unsyncAgentEnvironment,
  upsertMarkedRuleBlock,
} from '../../src/main/collaboration/agentEnvSync';
import { guide, v7Guide } from '../../src/main/collaboration/guide';

const cliScript = fileURLToPath(new URL('../../scripts/muse.mjs', import.meta.url));

describe('agentEnvSync & anti-recursion guard', () => {
  let fakeHome: string;
  let projLegacy: string;
  let projCustom: string;

  beforeEach(() => {
    fakeHome = mkdtempSync(join(tmpdir(), 'muse-env-home-'));
    projLegacy = mkdtempSync(join(tmpdir(), 'muse-proj-legacy-'));
    projCustom = mkdtempSync(join(tmpdir(), 'muse-proj-custom-'));
  });

  afterEach(() => {
    rmSync(fakeHome, { recursive: true, force: true });
    rmSync(projLegacy, { recursive: true, force: true });
    rmSync(projCustom, { recursive: true, force: true });
  });

  it('idempotently upserts and removes marked blocks without corrupting existing rules', () => {
    const original = '# My Custom Rules\n\nAlways be concise.\n';
    const once = upsertMarkedRuleBlock(original);
    expect(once).toContain('# My Custom Rules');
    expect(once).toContain(RULE_MARKER_START);
    expect(once).toContain(RULE_MARKER_END);

    // Repeating sync must be 100% identical (zero duplicate blocks)
    const twice = upsertMarkedRuleBlock(once);
    expect(twice).toBe(once);
    expect(twice.split(RULE_MARKER_START)).toHaveLength(2);

    // Updating an outdated marked block replaces only the block
    const outdated = original + '\n' + RULE_MARKER_START + '\nold rule\n' + RULE_MARKER_END + '\n# Footer\n';
    const updated = upsertMarkedRuleBlock(outdated);
    expect(updated).toContain('# My Custom Rules');
    expect(updated).toContain(AGENT_RULE_BLOCK);
    expect(updated).toContain('# Footer');
    expect(updated).not.toContain('old rule');

    // Removing restores original content cleanly
    expect(removeMarkedRuleBlock(once)).toBe(original);
    expect(removeMarkedRuleBlock(AGENT_RULE_BLOCK + '\n')).toBeNull();
  });

  it('syncs CLI wrapper, all 4 agent global configs, upgrades legacy guide, preserves custom guide, and unsyncs cleanly', async () => {
    // Seed pre-existing Codex, Claude, Gemini user rule files
    mkdirSync(join(fakeHome, '.codex'), { recursive: true });
    mkdirSync(join(fakeHome, '.claude'), { recursive: true });
    mkdirSync(join(fakeHome, '.gemini'), { recursive: true });
    const codexOrig = '# Codex Personal Rules\nPrefer bun.\n';
    const claudeOrig = '# Claude Personal Rules\nBe direct.\n';
    const geminiOrig = '# Gemini Personal Rules\nStay factual.\n';
    writeFileSync(join(fakeHome, '.codex', 'AGENTS.md'), codexOrig);
    writeFileSync(join(fakeHome, '.claude', 'CLAUDE.md'), claudeOrig);
    writeFileSync(join(fakeHome, '.gemini', 'GEMINI.md'), geminiOrig);

    // Seed one project with untouched legacy v7 guide, another with custom user guide
    writeFileSync(join(projLegacy, 'MUSE_WORKBENCH.md'), v7Guide);
    writeFileSync(join(projCustom, 'MUSE_WORKBENCH.md'), '# My custom manual guide\n');

    const before = await inspectAgentEnvSync({
      cliPath: cliScript,
      projectRoots: [projLegacy, projCustom],
      homeDir: fakeHome,
    });
    expect(before.cliWrapperState).toBe('missing');
    expect(before.targets.every(t => t.state === 'missing')).toBe(true);
    expect(before.projectGuides[projLegacy]).toBe('upgradeable');
    expect(before.projectGuides[projCustom]).toBe('custom');

    // Sync!
    const after = await syncAgentEnvironment({
      cliPath: cliScript,
      projectRoots: [projLegacy, projCustom],
      homeDir: fakeHome,
    });
    expect(after.cliWrapperState).toBe('synced');
    expect(after.targets.every(t => t.state === 'synced')).toBe(true);
    expect(after.projectGuides[projLegacy]).toBe('latest');
    expect(after.projectGuides[projCustom]).toBe('custom');

    // Wrapper is executable and works as a real CLI command!
    const wrapperStat = statSync(after.cliWrapperPath);
    expect(Boolean(wrapperStat.mode & 0o111)).toBe(true);
    const wrapperHelp = await new Promise<{ code: number; stdout: string }>((resolve) => {
      execFile(after.cliWrapperPath, ['task', 'status'], (err, stdout) => {
        resolve({ code: Number(err?.code ?? 0), stdout });
      });
    });
    expect(wrapperHelp.code).toBe(1);
    expect(wrapperHelp.stdout).toContain('task submit');

    // Existing rules preserved intact alongside synced block
    expect(readFileSync(join(fakeHome, '.codex', 'AGENTS.md'), 'utf8')).toContain(codexOrig.trim());
    expect(readFileSync(join(fakeHome, '.claude', 'CLAUDE.md'), 'utf8')).toContain(claudeOrig.trim());
    expect(readFileSync(join(fakeHome, '.gemini', 'GEMINI.md'), 'utf8')).toContain(geminiOrig.trim());
    expect(readFileSync(join(fakeHome, '.gemini', 'config', 'rules', 'muse-workbench.md'), 'utf8')).toContain(AGENT_RULE_BLOCK);

    // Legacy project guide upgraded; custom guide untouched!
    expect(readFileSync(join(projLegacy, 'MUSE_WORKBENCH.md'), 'utf8')).toBe(guide);
    expect(readFileSync(join(projCustom, 'MUSE_WORKBENCH.md'), 'utf8')).toBe('# My custom manual guide\n');

    // Unsync restores original files & removes standalone rule + wrapper
    const removed = await unsyncAgentEnvironment({
      cliPath: cliScript,
      projectRoots: [projLegacy, projCustom],
      homeDir: fakeHome,
    });
    expect(removed.cliWrapperState).toBe('missing');
    expect(removed.targets.every(t => t.state === 'missing')).toBe(true);
    expect(existsSync(after.cliWrapperPath)).toBe(false);
    expect(existsSync(join(fakeHome, '.gemini', 'config', 'rules', 'muse-workbench.md'))).toBe(false);
    expect(readFileSync(join(fakeHome, '.codex', 'AGENTS.md'), 'utf8')).toBe(codexOrig);
    expect(readFileSync(join(fakeHome, '.claude', 'CLAUDE.md'), 'utf8')).toBe(claudeOrig);
    expect(readFileSync(join(fakeHome, '.gemini', 'GEMINI.md'), 'utf8')).toBe(geminiOrig);
  });

  it('refuses to overwrite an unrelated binary at ~/.local/bin/muse-workbench', async () => {
    const binDir = join(fakeHome, '.local', 'bin');
    mkdirSync(binDir, { recursive: true });
    writeFileSync(join(binDir, 'muse-workbench'), '#!/bin/sh\necho foreign\n', { mode: 0o755 });

    const status = await inspectAgentEnvSync({ cliPath: cliScript, homeDir: fakeHome });
    expect(status.cliWrapperState).toBe('conflict');

    await expect(syncAgentEnvironment({ cliPath: cliScript, homeDir: fakeHome })).rejects.toThrow('已被其他程序占用');
    expect(readFileSync(join(binDir, 'muse-workbench'), 'utf8')).toContain('echo foreign');
  });

  it('hard-blocks nested task submit in muse.mjs when MUSE_WORKBENCH_WORKER=1', async () => {
    const res = await new Promise<{ code: number; parsed: Record<string, unknown> }>((resolve, reject) => {
      execFile(
        process.execPath,
        [cliScript, 'task', 'submit', 'draft.json', '--root', projLegacy],
        { env: { ...process.env, MUSE_WORKBENCH_WORKER: '1', MUSE_WORKBENCH_WORKER_KIND: 'codex' } },
        (err, stdout) => {
          try {
            resolve({ code: Number(err?.code ?? 0), parsed: JSON.parse(stdout) });
          } catch (e) {
            reject(e);
          }
        },
      );
    });
    expect(res.code).toBe(1);
    expect(String(res.parsed.error)).toContain('MUSE_WORKBENCH_WORKER=1');
    expect(String(res.parsed.error)).toContain('禁止嵌套提交新任务');
  });

  it('syncs universal project AGENTS.md and arbitrary custom global agent rule paths safely', async () => {
    // Seed an existing project AGENTS.md with user's own rules + a custom agent file (e.g. OpenCode)
    const projAgentsOrig = '# Project Repo Conventions\nKeep PRs small.\n';
    writeFileSync(join(projLegacy, AGENTS_MD_NAME), projAgentsOrig);
    mkdirSync(join(fakeHome, '.config', 'opencode'), { recursive: true });
    const openCodeOrig = '# OpenCode Global Rules\nUse TypeScript.\n';
    writeFileSync(join(fakeHome, '.config', 'opencode', 'AGENTS.md'), openCodeOrig);

    // Validation blocks paths outside homeDir and duplicate built-in paths
    expect(() =>
      normalizeCustomRuleTargets([{ id: 'bad', label: 'Bad', path: '/etc/hosts' }], fakeHome),
    ).toThrow('用户主目录');
    expect(() =>
      normalizeCustomRuleTargets([{ id: 'dup', label: 'Dup', path: '~/.codex/AGENTS.md' }], fakeHome),
    ).toThrow('重复或已被内置目标占用');

    const customTargets = [
      { id: 'opencode', label: 'OpenCode', path: '~/.config/opencode/AGENTS.md' },
      { id: 'cursor', label: 'Cursor', path: '~/.cursor/rules/muse-workbench.md' },
    ];

    const synced = await syncAgentEnvironment({
      cliPath: cliScript,
      projectRoots: [projLegacy, projCustom],
      homeDir: fakeHome,
      customTargets,
    });
    expect(synced.targets.map((t) => t.label)).toContain('OpenCode');
    expect(synced.targets.map((t) => t.label)).toContain('Cursor');
    expect(synced.targets.every((t) => t.state === 'synced')).toBe(true);
    expect(synced.projectAgentsMd?.[projLegacy]).toBe('synced');
    expect(synced.projectAgentsMd?.[projCustom]).toBe('synced');

    // Existing project AGENTS.md and OpenCode rules preserved alongside synced block
    const projAgentsAfter = readFileSync(join(projLegacy, AGENTS_MD_NAME), 'utf8');
    expect(projAgentsAfter).toContain(projAgentsOrig.trim());
    expect(projAgentsAfter).toContain(AGENT_RULE_BLOCK);
    const openCodeAfter = readFileSync(join(fakeHome, '.config', 'opencode', 'AGENTS.md'), 'utf8');
    expect(openCodeAfter).toContain(openCodeOrig.trim());
    expect(openCodeAfter).toContain(AGENT_RULE_BLOCK);
    expect(readFileSync(join(fakeHome, '.cursor', 'rules', 'muse-workbench.md'), 'utf8')).toContain(AGENT_RULE_BLOCK);

    // Removing a single custom target strips only our block (restores OpenCode, deletes empty Cursor file)
    await removeCustomRuleTargetBlock(join(fakeHome, '.config', 'opencode', 'AGENTS.md'));
    await removeCustomRuleTargetBlock(join(fakeHome, '.cursor', 'rules', 'muse-workbench.md'));
    expect(readFileSync(join(fakeHome, '.config', 'opencode', 'AGENTS.md'), 'utf8')).toBe(openCodeOrig);
    expect(existsSync(join(fakeHome, '.cursor', 'rules', 'muse-workbench.md'))).toBe(false);

    // Unsync cleans up project AGENTS.md too (restoring projLegacy, removing newly created projCustom AGENTS.md)
    const unsynced = await unsyncAgentEnvironment({
      cliPath: cliScript,
      projectRoots: [projLegacy, projCustom],
      homeDir: fakeHome,
      customTargets: [],
    });
    expect(unsynced.projectAgentsMd?.[projLegacy]).toBe('missing');
    expect(unsynced.projectAgentsMd?.[projCustom]).toBe('missing');
    expect(readFileSync(join(projLegacy, AGENTS_MD_NAME), 'utf8')).toBe(projAgentsOrig);
    expect(existsSync(join(projCustom, AGENTS_MD_NAME))).toBe(false);
  });
});
