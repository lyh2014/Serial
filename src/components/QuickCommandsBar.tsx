import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Plus, Trash2, X } from 'lucide-react';
import type { ExtendedCommand } from '../types/serial';
import { groupCommands, MAX_EXTENDED_COMMANDS } from '../core/commands';

interface QuickCommandsBarProps {
  commands: ExtendedCommand[];
  onSend: (payload: string, isHex: boolean) => void;
  onAdd: (cmd: Omit<ExtendedCommand, 'id'>) => void;
  onDelete: (id: string) => void;
  onDeleteGroup: (group: string) => void;
  onManage: () => void;
}

interface AddDraft {
  group: string;
  name: string;
  payload: string;
  isHex: boolean;
  delayMs: number;
}

/** How long a "delete this group?" prompt waits before it cancels itself. */
const GROUP_CONFIRM_MS = 6000;

/**
 * The quick commands strip under the log. It shows every saved command, grouped, and can
 * add or delete a single command as well as add into or delete a whole group.
 */
export const QuickCommandsBar: React.FC<QuickCommandsBarProps> = ({
  commands,
  onSend,
  onAdd,
  onDelete,
  onDeleteGroup,
  onManage,
}) => {
  const groups = useMemo(() => groupCommands(commands), [commands]);
  const [draft, setDraft] = useState<AddDraft | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [confirmGroup, setConfirmGroup] = useState<string | null>(null);
  const nameInputRef = useRef<HTMLInputElement>(null);
  const formOpen = draft !== null;
  const full = commands.length >= MAX_EXTENDED_COMMANDS;

  useEffect(() => {
    if (formOpen) nameInputRef.current?.focus();
  }, [formOpen]);

  // A confirmation is only valid while its group still exists.
  useEffect(() => {
    if (confirmGroup && !groups.some((g) => g.name === confirmGroup)) setConfirmGroup(null);
  }, [confirmGroup, groups]);

  useEffect(() => {
    if (!confirmGroup) return;
    const timer = window.setTimeout(() => setConfirmGroup(null), GROUP_CONFIRM_MS);
    return () => window.clearTimeout(timer);
  }, [confirmGroup]);

  const openAddForm = (group: string) => {
    setConfirmGroup(null);
    setFormError(null);
    setDraft({ group, name: '', payload: '', isHex: false, delayMs: 300 });
  };

  const patchDraft = (patch: Partial<AddDraft>) => {
    setDraft((prev) => (prev ? { ...prev, ...patch } : prev));
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!draft) return;
    if (full) {
      setFormError(`最多保存 ${MAX_EXTENDED_COMMANDS} 条快捷指令，请先删除一些`);
      return;
    }
    if (!draft.name.trim()) {
      setFormError('请填写指令名称');
      nameInputRef.current?.focus();
      return;
    }
    if (!draft.payload.trim()) {
      setFormError('请填写发送内容');
      return;
    }
    onAdd({
      name: draft.name,
      payload: draft.payload,
      isHex: draft.isHex,
      delayMs: draft.delayMs,
      group: draft.group,
    });
    setDraft(null);
    setFormError(null);
  };

  return (
    <div className="space-y-2">
      {draft && (
        <form
          onSubmit={handleSubmit}
          onKeyDown={(e) => {
            if (e.key === 'Escape') {
              e.stopPropagation();
              setDraft(null);
              setFormError(null);
            }
          }}
          aria-label="添加快捷指令"
          className="flex flex-wrap items-center gap-1.5 p-2 rounded bg-[#111620] border border-[#232B3B] text-[11px]"
        >
          <input
            ref={nameInputRef}
            type="text"
            value={draft.name}
            onChange={(e) => patchDraft({ name: e.target.value })}
            placeholder="指令名称"
            aria-label="快捷指令名称"
            className="h-6 w-32 px-2 rounded bg-[#161C28] border border-[#283244] text-[#E6EDF5] focus:outline-none focus:border-[#38BDF8]"
          />
          <input
            type="text"
            value={draft.group}
            onChange={(e) => patchDraft({ group: e.target.value })}
            placeholder="分组 (默认为自定义)"
            aria-label="快捷指令分组"
            list="quick-command-group-options"
            className="h-6 w-32 px-2 rounded bg-[#161C28] border border-[#283244] text-[#E6EDF5] focus:outline-none focus:border-[#38BDF8]"
          />
          <datalist id="quick-command-group-options">
            {groups.map((g) => (
              <option key={g.name} value={g.name} />
            ))}
          </datalist>
          <input
            type="text"
            value={draft.payload}
            onChange={(e) => patchDraft({ payload: e.target.value })}
            placeholder={'发送内容 (如 AT\\r\\n 或 AA 55 01 00)'}
            aria-label="快捷指令发送内容"
            className="h-6 flex-1 min-w-[150px] px-2 rounded bg-[#161C28] border border-[#283244] font-mono text-[#E6EDF5] focus:outline-none focus:border-[#38BDF8]"
          />
          <label className="flex items-center gap-1 h-6 px-1.5 rounded bg-[#161C28] border border-[#283244] cursor-pointer">
            <input
              type="checkbox"
              checked={draft.isHex}
              onChange={(e) => patchDraft({ isHex: e.target.checked })}
              aria-label="快捷指令为十六进制"
            />
            <span>HEX</span>
          </label>
          <div className="flex items-center gap-1">
            <input
              type="number"
              min={50}
              step={1}
              value={draft.delayMs}
              onChange={(e) => patchDraft({ delayMs: Number(e.target.value) || 0 })}
              aria-label="快捷指令间隔毫秒"
              className="h-6 w-14 px-1 rounded bg-[#161C28] border border-[#283244] font-mono text-center text-[#E6EDF5]"
            />
            <span className="text-[#8B95A7]">ms</span>
          </div>
          <button
            type="submit"
            className="h-6 px-2 rounded bg-[#1D283A] border border-[#38BDF8]/50 text-[#38BDF8] hover:bg-[#0EA5E9]/20 font-medium cursor-pointer"
          >
            添加
          </button>
          <button
            type="button"
            onClick={() => {
              setDraft(null);
              setFormError(null);
            }}
            className="h-6 px-2 rounded border border-[#283244] text-[#8B95A7] hover:text-white cursor-pointer"
          >
            取消
          </button>
          {formError && (
            <span role="alert" className="basis-full text-rose-400">
              {formError}
            </span>
          )}
        </form>
      )}

      <div className="flex items-center gap-1.5">
        <span className="text-[11px] text-[#64748B] shrink-0">快捷指令:</span>

        <div
          data-testid="quick-commands"
          className="flex-1 min-w-0 flex flex-wrap items-center gap-1 max-h-[4.75rem] overflow-y-auto pr-1"
        >
          {groups.length === 0 && (
            <span className="text-[11px] text-[#556278]">暂无快捷指令，点击右侧“添加”创建</span>
          )}
          {groups.map((g) => (
            <div
              key={g.name}
              data-testid="quick-command-group"
              data-group={g.name}
              className="inline-flex flex-wrap items-center gap-1 max-w-full rounded bg-[#111620]/70 border border-[#1E2635] pl-1.5 pr-0.5 py-0.5"
            >
              {confirmGroup === g.name ? (
                <>
                  <span className="text-[10px] text-rose-300 whitespace-nowrap">
                    删除分组「{g.name}」的 {g.commands.length} 条指令？
                  </span>
                  <button
                    type="button"
                    onClick={() => {
                      onDeleteGroup(g.name);
                      setConfirmGroup(null);
                    }}
                    aria-label={`确认删除分组 ${g.name}`}
                    className="h-5 px-1.5 rounded bg-rose-500/20 border border-rose-500/50 text-rose-300 text-[10px] hover:bg-rose-500/30 cursor-pointer"
                  >
                    删除
                  </button>
                  <button
                    type="button"
                    onClick={() => setConfirmGroup(null)}
                    aria-label={`取消删除分组 ${g.name}`}
                    className="h-5 px-1.5 rounded border border-[#283244] text-[#94A3B8] text-[10px] hover:text-white cursor-pointer"
                  >
                    取消
                  </button>
                </>
              ) : (
                <>
                  <span
                    className="text-[10px] text-[#8B95A7] whitespace-nowrap max-w-[120px] truncate"
                    title={g.name}
                  >
                    {g.name}
                  </span>
                  <button
                    type="button"
                    onClick={() => openAddForm(g.name)}
                    aria-label={`向分组 ${g.name} 添加快捷指令`}
                    title={`向「${g.name}」添加指令`}
                    className="p-0.5 rounded text-[#64748B] hover:text-[#38BDF8] hover:bg-[#232B3B] cursor-pointer"
                  >
                    <Plus className="w-3 h-3" />
                  </button>
                  <button
                    type="button"
                    onClick={() => setConfirmGroup(g.name)}
                    aria-label={`删除分组 ${g.name}`}
                    title={`删除整个分组「${g.name}」`}
                    className="p-0.5 rounded text-[#64748B] hover:text-rose-400 hover:bg-[#232B3B] cursor-pointer"
                  >
                    <Trash2 className="w-3 h-3" />
                  </button>
                  {g.commands.map((cmd) => (
                    <span
                      key={cmd.id}
                      className="inline-flex items-center rounded bg-[#161C28] border border-[#283244] hover:border-[#38BDF8]"
                    >
                      <button
                        type="button"
                        onClick={() => onSend(cmd.payload, cmd.isHex)}
                        title={`${cmd.isHex ? 'HEX' : 'ASCII'}: ${cmd.payload}`}
                        aria-label={`发送快捷指令 ${cmd.name}`}
                        className="max-w-[180px] truncate px-2 py-0.5 text-[11px] text-[#CBD5E1] hover:text-white whitespace-nowrap cursor-pointer transition-colors"
                      >
                        {cmd.name}
                      </button>
                      <button
                        type="button"
                        onClick={() => onDelete(cmd.id)}
                        aria-label={`删除快捷指令 ${cmd.name}`}
                        title="删除此指令"
                        className="px-1 py-0.5 text-[#64748B] hover:text-rose-400 border-l border-[#232B3B] cursor-pointer"
                      >
                        <X className="w-3 h-3" />
                      </button>
                    </span>
                  ))}
                </>
              )}
            </div>
          ))}
        </div>

        <div className="flex items-center gap-1 shrink-0">
          <button
            type="button"
            onClick={() => openAddForm('')}
            disabled={full}
            aria-label="添加快捷指令"
            title={full ? `最多保存 ${MAX_EXTENDED_COMMANDS} 条快捷指令` : '添加快捷指令'}
            className="h-6 px-1.5 rounded bg-[#161C28] border border-[#283244] hover:border-[#38BDF8] text-[#CBD5E1] hover:text-white text-[11px] inline-flex items-center gap-0.5 cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
          >
            <Plus className="w-3 h-3" />
            <span>添加</span>
          </button>
          <button
            type="button"
            onClick={onManage}
            aria-label="管理快捷指令"
            title="打开扩展命令页面"
            className="h-6 px-1.5 rounded border border-[#232B3B] hover:border-[#38BDF8] text-[#8B95A7] hover:text-[#38BDF8] text-[11px] cursor-pointer"
          >
            管理
          </button>
        </div>
      </div>
    </div>
  );
};