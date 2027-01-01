import { useState } from 'react';
import { Paperclip, RefreshCw, X } from 'lucide-react';
import { limitLabels, type DeskAction, type DialogueProbe as Probe, type DialogueTarget, type ProjectTask } from '../../../shared/collaboration';
import { ElasticTabStrip } from './ElasticTabStrip';
import { projectError, Sheet } from './ProjectSheets';

const targetKey = (t: DialogueTarget) => JSON.stringify([t.accountId, t.tabId, t.url]);

function Preview({ value }: { value: Probe }) {
  if (!value) return <>暂未识别到回复。可以先开启同步，或手动粘贴。</>;
  if ('limit' in value) return <>{limitLabels[value.kind ?? 'unknown']}，请查看原对话。</>;
  if ('userTurn' in value) return <>你刚发出消息，正在等 Muse 回复。可以先开启同步。</>;
  if ('approval' in value) return (
    <div className="space-y-1 text-[#845208]">
      <strong>待你授权 · 公开链接</strong>
      <p>{[value.approval.file, value.approval.size, value.approval.expires].filter(Boolean).join(' · ')}</p>
      <p>任何获得链接的人都能访问。是否授权，需回 Muse 原页决定。</p>
    </div>
  );
  return (
    <div className="space-y-2">
      {value.streaming && <p className="text-[#594AE0] font-bold">Muse 正在回复，可以先开启同步。</p>}
      <p className="whitespace-pre-wrap">{value.text}</p>
      {value.options.map((option, i) => <p key={i} className="text-[#594AE0] font-semibold">{i + 1}. {option}</p>)}
      {value.media.map((item, i) => <p key={i}>{item.kind === 'video' ? '视频' : item.kind === 'audio' ? '音频' : '图片'} · {item.label}</p>)}
      {!!value.expires.length && <p className="text-[#845208]">过期时间 · {value.expires.join('、')}</p>}
    </div>
  );
}

export function DialogueSheet({ task, targets, root, run, onClose }: {
  task: ProjectTask; targets: DialogueTarget[]; root: string; onClose: () => void;
  run: (action: DeskAction, feedback: string) => Promise<void>;
}) {
  const [mode, setMode] = useState<'auto' | 'manual'>(targets.length ? 'auto' : 'manual');
  const [preview, setPreview] = useState<{ target: DialogueTarget; probe?: Probe; error?: string }>();
  const [text, setText] = useState('');
  const [options, setOptions] = useState('');
  const [file, setFile] = useState('');
  const [error, setError] = useState('');
  const target = preview && targets.find(t => targetKey(t) === targetKey(preview.target));
  const manual = mode === 'manual';
  const disabled = manual ? !text.trim() : !target || preview?.probe === undefined || !!preview.error;
  const read = async (tab?: DialogueTarget) => {
    if (!tab) return setPreview(undefined);
    const pending = { target: tab };
    setPreview(pending);
    try {
      const probe = await window.museApi.previewDialogue(tab);
      setPreview(old => old === pending ? { ...pending, probe } : old);
    } catch (e) {
      setPreview(old => old === pending ? { ...pending, error: projectError(e) } : old);
    }
  };

  return (
    <Sheet title={'同步 Muse · ' + task.id + ' v' + task.version} onClose={onClose} disabled={disabled}
      submitLabel={manual ? '写入回执' : '开启同步'} submit={async () => {
        const key = task.key;
        if (manual && text.trim()) return run({ type: 'record', root, key, text: text.trim(), file: file || undefined,
          options: options.split('\n').map(s => s.trim()).filter(Boolean) }, '这条回复已写入本组回执');
        if (!target || disabled) throw new Error('请先预览当前对话');
        await run({ type: 'sync', root, key, target }, '已开启这条 Muse 对话的同步');
      }}>
      <div className="flex items-center gap-3">
        <ElasticTabStrip<'auto' | 'manual'> activeId={mode} className="shrink-0 bg-[#F0EFFB] border border-[#6E5FF2]/10"
          items={[{ id: 'auto', label: '同步对话' }, { id: 'manual', label: '手动粘贴' }]}
          onChange={next => { if (next !== mode) { setMode(next); setPreview(undefined); } }} />
        <span className="truncate text-[#656988]" title={task.title}>{task.title}</span>
      </div>
      {manual ? (
        <>
          <label className="block font-bold space-y-1.5"><span>Muse 回复</span>
            <textarea className="project-field resize-none" rows={4} required placeholder="粘贴回复文字，请先移除链接和登录信息"
              value={text} onChange={e => setText(e.target.value)} />
          </label>
          <label className="block font-bold space-y-1.5"><span>选项（可选）</span>
            <textarea className="project-field resize-none" rows={2} placeholder="每行一个选项，最多 12 条"
              value={options} onChange={e => setOptions(e.target.value)} />
          </label>
          <div className="flex items-center gap-2">
            <button type="button" className="project-pill shrink-0" onClick={async () => {
              try {
                const path = await window.museApi.pickProjectResult();
                if (path) { setFile(path); setError(''); }
              } catch (e) { setError(projectError(e)); }
            }}><Paperclip size={13} />{file ? '更换视频' : '关联本地视频'}</button>
            {file && <><span title={file} className="truncate">{file.split('/').pop()}</span>
              <button type="button" aria-label="移除视频" className="project-icon" onClick={() => setFile('')}><X size={13} /></button></>}
          </div>
          {error && <p role="alert" className="text-[#B8204B]">{error}</p>}
          <p className="text-[11.5px] leading-relaxed text-[#656988]">本次仅将这条回复、选项和本组内已保存的视频路径写入共享回执。</p>
        </>
      ) : (
        <>
          {targets.length ? <div className="flex gap-2 items-center">
            <select className="project-field min-w-0" aria-label="选择 Muse 对话" value={target ? targetKey(target) : ''}
              onChange={e => void read(targets.find(t => targetKey(t) === e.target.value))}>
              <option value="">选择已打开的 Muse 对话</option>
              {targets.map(t => <option key={targetKey(t)} value={targetKey(t)}>{t.label}</option>)}
            </select>
            <button type="button" title="刷新预览" aria-label="刷新预览" className="project-icon disabled:opacity-40"
              disabled={!target} onClick={() => void read(target)}><RefreshCw size={14} /></button>
          </div> : <p>暂无打开的 Muse 对话，可以切到「手动粘贴」。</p>}
          <div aria-live="polite" className="max-h-[24vh] overflow-y-auto rounded-[18px] bg-white/80 border border-white p-4 select-text break-words leading-6 text-[#494E69]">
            <h3 className="font-bold text-[11.5px] text-[#656988]">最近回复预览</h3>
            {!target ? '选定对话后才会读取这一个标签页。' : preview?.error ? <p className="text-[#B8204B]">{preview.error}</p> :
              preview?.probe === undefined ? '正在读取…' : <Preview value={preview.probe} />}
          </div>
          <p className="text-[11.5px] leading-relaxed text-[#656988]">当前及后续识别到的回复、选项、素材信息和公开链接授权提示会写入本组共享回执。只读，不代为授权或下载。请为该任务保留专用标签，换对话前先停止同步。</p>
        </>
      )}
    </Sheet>
  );
}
