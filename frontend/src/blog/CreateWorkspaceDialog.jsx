import { useId, useState } from 'react'
import { useMutation } from '@tanstack/react-query'
import { btn, Field, inputCls, Modal } from '@/shared/ui/kit'
import { createWorkspace } from './api'

export default function CreateWorkspaceDialog({ onClose, onCreated }) {
  const formId = useId()
  const [name, setName] = useState('')
  const { mutate, reset, isPending, error } = useMutation({
    mutationFn: async (name) => {
      const result = await createWorkspace(name)
      if (!result.success) throw new Error(result.message || '创建知识库失败')
      return result.data
    },
  })
  const close = () => { if (!isPending) onClose() }

  return (
    <Modal title="新建知识库" open onClose={close} width="max-w-sm" footer={
      <>
        <button type="button" className={btn.plain} disabled={isPending} onClick={close}>取消</button>
        <button type="submit" form={formId} disabled={!name.trim() || isPending}
          className="rounded-lg bg-amber-600 px-4 py-2 text-sm font-medium text-white hover:bg-amber-700 disabled:opacity-50 dark:bg-amber-400 dark:text-stone-950 dark:hover:bg-amber-300">
          {isPending ? '创建中…' : '创建'}
        </button>
      </>
    }>
      <form id={formId} onSubmit={event => {
        event.preventDefault()
        if (name.trim() && !isPending) mutate(name.trim(), { onSuccess: onCreated })
      }}>
        <Field label="知识库名称">
          <input autoFocus required readOnly={isPending} maxLength={50} value={name} placeholder="例如：读书笔记" className={inputCls}
            onChange={event => { setName(event.target.value); if (error) reset() }} />
        </Field>
        {error && <p role="alert" className="mt-2 text-sm text-red-600 dark:text-red-400">{error.message}</p>}
      </form>
    </Modal>
  )
}
