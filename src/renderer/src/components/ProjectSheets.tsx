import React, { useEffect, useRef, useState } from 'react';
import { Check, FileCheck2, FolderOpen, MessagesSquare, Paperclip, X } from 'lucide-react';
import type { DeskAction, ProjectChoice, ProjectConfig, ProjectTask, ProjectView } from '../../../shared/collaboration';
import { MagneticButton } from './MagneticButton';

export function projectError(e: unknown) {
  return e instanceof Error ? e.message.replace(/^Error invoking remote method .*?: Error: /, '') : '操作失败，请重试';
}

interface SheetProps {
  disabled?: boolean;
  title: string;
  submitLabel: string;
  onClose: () => void;
  submit: () => Promise<void>;
  children: React.ReactNode;
}

export function Sheet({ title, submitLabel, onClose, submit, children, disabled }: SheetProps) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    const el = dialog.current!;
    el.showModal();
    return () => el.close();
  }, []);
  return (
    <dialog aria-label={title} ref={dialog}
      className="sheet-bento app-no-drag modal-spring-enter m-auto overflow-hidden w-[540px] text-[#1A1B2E] backdrop:bg-[#292846]/25 backdrop:backdrop-blur-sm"
      onCancel={e => { e.preventDefault(); if (!saving) onClose(); }}
      onClick={e => { if (e.target === e.currentTarget && !saving) onClose(); }}>
      <form className="flex flex-col max-h-[87vh] text-[12.5px]" onSubmit={async e => {
        e.preventDefault();
        if (saving || disabled) return;
        setSaving(true);
        try { await submit(); onClose(); }
        catch (err) { setError(projectError(err)); setSaving(false); }
      }}>
        <div className="px-6 py-4 bg-[#EFEBFD] flex items-center gap-2.5">
          <span className="w-8 h-8 rounded-[11px] bg-white text-[#6E5FF2] grid place-items-center shadow-2xs">
            {title.startsWith('同步 Muse') ? <MessagesSquare size={16} /> :
              submitLabel === '确认交回' ? <FileCheck2 size={16} /> : <FolderOpen size={16} />}
          </span>
          <h2 className="font-display text-[16.5px] font-extrabold flex-1">{title}</h2>
          <button type="button" aria-label="关闭" className="project-icon" disabled={saving} onClick={onClose}><X size={16} /></button>
        </div>
        <div className="overflow-y-auto px-6 py-5 space-y-4">{children}</div>
        {error && <div role="alert" className="mx-6 mb-2 px-4 py-2.5 bg-[#FFE6EE] text-[#B8204B] rounded-2xl break-all">{error}</div>}
        <footer className="border-t border-white/90 flex items-center justify-end px-6 py-4 gap-2">
          <button type="button" className="project-pill" onClick={onClose} disabled={saving}>取消</button>
          <MagneticButton type="submit" disabled={saving || disabled} className="project-pill btn-iris-pill disabled:opacity-45">
            <Check size={14} />{submitLabel}
          </MagneticButton>
        </footer>
      </form>
    </dialog>
  );
}

type Run = (action: DeskAction, notice: string) => Promise<void>;

export function SetupSheet({ choice, project, onClose, onSave, run }: {
  choice: ProjectChoice; project?: ProjectView; onClose: () => void; onSave: () => void; run: Run;
}) {
  const editing = !!project;
  const hasReceipts = !!project?.tasks.length;
  const [config, setConfig] = useState(choice.config);
  const [disconnect, setDisconnect] = useState(false);
  const field = (key: keyof ProjectConfig, label: string, hint?: string) => (
    <label className="block min-w-0 space-y-1.5 font-bold">
      <span>{label}</span>
      <input className="project-field" value={config[key]} placeholder={hint}
        readOnly={(choice.existing && !editing) || (hasReceipts && key !== 'name' && key !== 'downloadsDir')}
        required={key !== 'groupsDir'}
        onChange={e => setConfig({ ...config, [key]: e.target.value })} />
    </label>
  );
  return (
    <Sheet title={editing ? '项目设置' : '添加项目'} onClose={onClose}
      submitLabel={disconnect ? '确认解除' : editing ? '保存设置' : '接入项目'}
      submit={async () => {
        if (disconnect) {
          await run({ type: 'unlink', root: choice.root }, '已解除关联，项目文件全部保留');
          onSave();
        } else {
          await run({ type: 'connect', root: choice.root, config }, editing ? '项目设置已保存' : '项目已接入，协作指南已就绪');
          onSave();
        }
      }}>
      <div className="rounded-[16px] bg-white/80 border border-white px-3.5 py-3 flex items-center gap-2.5">
        <FolderOpen className="text-[#6E5FF2] shrink-0" size={17} />
        <span className="text-[12px] text-[#494E69] break-all select-text">{choice.root}</span>
      </div>
      {disconnect ? (
        <p>解除「{choice.config.name}」的本机关联后将停止收件。任务、回执和成品都保留在原目录。</p>
      ) : (
        <>
          <div className="grid grid-cols-2 gap-3">
            {field('name', '项目名称')}
            {field('groupsDir', '分组父目录（可选）', '留空直接使用项目目录')}
          </div>
          <p className="text-[11.5px] leading-relaxed text-[#686D88]">
            {config.groupsDir ? '按该目录下的子文件夹分组，新建分组后自动接收任务。' : '按期制作时可填 episodes，每一期单独收件。'}
          </p>
          <div className="grid grid-cols-3 gap-3">
            {field('tasksDir', '任务目录')}{field('resultsDir', '回执目录')}{field('downloadsDir', '成品目录')}
          </div>
          <p className="text-[11.5px] leading-relaxed text-[#686D88]">
            {hasReceipts ? '已有回执，分组、任务和回执目录已锁定。更改成品目录不会搬移文件，也不会修改账号下载设置。' :
              editing ? '更改目录只更新共享配置，原文件不会搬移。已有账号的下载设置保持不变。' :
              choice.existing ? '已识别共享配置，接入后可在项目设置中调整。' :
                '将在所选文件夹保存 muse_config.json 和 MUSE_WORKBENCH.md。原有助手规则和账号设置保持不变。'}
          </p>
        </>
      )}
      {editing && <button type="button" onClick={() => setDisconnect(!disconnect)}
        className="text-[#B8204B] font-semibold text-[12px]">{disconnect ? '返回设置' : '解除本机关联…'}</button>}
    </Sheet>
  );
}

export const groupPath = (project: ProjectView, task: ProjectTask) =>
  [project.root, project.config.groupsDir, task.group].filter(Boolean).join('/');

export function DeliverySheet({ project, task, onClose, run }: {
  project: ProjectView; task: ProjectTask; onClose: () => void; run: Run;
}) {
  const dir = groupPath(project, task);
  const [file, setFile] = useState(task.candidate ? dir + '/' + task.candidate : '');
  const [note, setNote] = useState('');
  const [error, setError] = useState('');
  return (
    <Sheet title={'交回结果 · ' + task.id + ' v' + task.version} submitLabel="确认交回" onClose={onClose}
      submit={() => run({ type: 'update', root: project.root, key: task.key,
        update: { status: 'delivered', file, note } }, '结果已写入回执，' + task.agent + ' 可读取')}>
      <p className="font-semibold break-words">{task.title}</p>
      <div className="flex items-center gap-2">
        <button type="button" className="project-pill shrink-0" onClick={async () => {
          try {
            const path = await window.museApi.pickProjectResult();
            if (path) {
              setError(path.startsWith(dir + '/') ? '' : '请选择本组目录内的文件');
              setFile(path.startsWith(dir + '/') ? path : '');
            }
          } catch (err) { setError(projectError(err)); }
        }}><Paperclip size={13} />{file ? '更换文件' : '选择文件'}</button>
        {file ? (
          <>
            <span className="truncate text-[#494E69]" title={file}>{file.slice(dir.length + 1)}</span>
            <button type="button" aria-label="移除文件" className="project-icon" onClick={() => setFile('')}><X size={13} /></button>
          </>
        ) : <span className="text-[11.5px] text-[#6C7290]">也可以只交回文字说明</span>}
      </div>
      {error && <div className="text-[#B8204B]">{error}</div>}
      <textarea placeholder="给提交人的说明" aria-label="交付说明" value={note} maxLength={4000}
        rows={4} onChange={e => setNote(e.target.value)} className="project-field resize-none" />
      <p className="text-[11.5px] text-[#686D88] break-all select-text">回执存到 {dir}/{project.config.resultsDir}/{task.id}.v{task.version}.json，仅记录文件路径和说明。</p>
    </Sheet>
  );
}
