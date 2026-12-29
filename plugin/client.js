/*
 * dsh-recall-unread — Client half（静态 web profile 版，启用即生效）
 *
 * 通过 window.__ModuleLoader__ 注册到 DSH 网页运行时。
 *
 * ⚠️ 修改警告：__ModuleLoader__.load 的 factory 只注入 require，不注入 module/exports！
 *    factory 的【返回值】就是模块导出（{ inject, apply }），
 *    任何地方都不要引用 module / exports / module.exports ——
 *    那会抛 ReferenceError: module is not defined，导致启动时
 *    "Failed to load plugins / failed to import loader entry (dsh-recall-unread)"。
 *
 * 功能：在 conversation.input.dock 插槽注册「未读消息」条带，列出已发送但模型尚未读取的插话
 * （steering）消息，每条提供「撤回」按钮；撤回调用官方会话 RPC
 * sessions.binding(sessionId).session.updateQueue(itemId, { kind: 'remove' })。
 * 纯文本消息还提供「编辑」：先撤回并打开内联编辑器，可发送（session.prompt(content, 'steer')）
 * 或取消（用原文重新入队）；含附件/非文本的消息不提供编辑，只保留撤回。
 *
 * 数据源（同时兼容两代运行时）：
 *   - DSH 0.2.x（含 desktop profile）：useProjection('inbox')['next-step'] 中 source.kind === 'user' 的行。
 *     插话被接纳后进入 agent inbox 的 next-step，模型下一步读取前都可以撤回；官方队列条带只覆盖
 *     next-turn，这一格由本插件补齐。
 *   - DSH 0.1.x：回退到会话快照 session.queue 里 placement === 'steering' 的行。
 *
 * 启用/停用由插件市场（dsh-market）或插件管理页的开关控制：禁用 = 不加载。
 */
window.__ModuleLoader__?.load({ id: 'dsh-recall-unread', factory: (require) => {
  const React = require('react')
  // 必需的 UI 服务 + timer（状态提示自动清除用 ctx.timeout）。
  // ⚠️ 不要去掉 'timer'：Cordis 的 ctx 是 Proxy，访问未 inject 的服务属性会直接抛
  //    "cannot get property \"timer\" without inject"，导致 apply 阶段加载失败。
  // 'sessions' 故意不放进 inject：0.1.x 的组合里没有这个客户端服务，放进去插件会永不激活；
  // 改为点击「撤回」时用 ctx.get('sessions') 取一次。
  const inject = ['slots', 'timer']

  function apply(ctx) {
    const slots = ctx.get('slots')
    if (slots === undefined) return

    // Keep this locale block in sync with src/client.js; both clients ship standalone.
    const namespace = 'dsh-recall-unread'
    const dictionaries = {
      en: {
        unread: 'Unread messages',
        countOne: '{count} sent interjection not yet read by the model',
        countMany: '{count} sent interjections not yet read by the model',
        recall: 'Recall',
        recalling: 'Recalling…',
        recallAll: 'Recall all',
        recalledOne: 'Recalled one message.',
        alreadySending: 'This message is already being sent and cannot be recalled.',
        failed: 'Recall failed. Please try again.',
        recalledAll: 'Recalled all unread messages.',
        partial: 'Recalled {succeeded}; failed to recall {failed}. They may already be sending.',
        edit: 'Edit',
        editInput: 'Edit message',
        editSend: 'Send',
        editCancel: 'Cancel',
        sending: 'Sending…',
        restoring: 'Restoring…',
        editUnsupported: 'Only plain-text messages can be edited.',
        editNoContent: 'This runtime exposes only a preview, so the message cannot be edited safely.',
        editUnavailable: 'This session cannot re-send messages; nothing was recalled.',
        editEmpty: 'The message is empty and cannot be sent.',
        restored: 'Restored the original message.',
        resent: 'Sent the edited message.',
        sendFailed: 'Sending failed. Your text is still in the editor; please try again.',
        restoreFailed: 'Could not restore the original message. Its text is still in the editor; try again or send it directly.',
        restoreFailedLost: 'Could not restore a recalled message from the previous session. Original text: {text}',
      },
      zh: {
        unread: '未读消息',
        countOne: '{count} 条已发送插话，模型尚未读取',
        countMany: '{count} 条已发送插话，模型尚未读取',
        recall: '撤回',
        recalling: '撤回中…',
        recallAll: '全部撤回',
        recalledOne: '已撤回一条消息',
        alreadySending: '该消息已开始发送，无法撤回',
        failed: '撤回失败，请重试',
        recalledAll: '已撤回全部未读消息',
        partial: '已撤回 {succeeded} 条，另有 {failed} 条撤回失败，可能已开始发送',
        edit: '编辑',
        editInput: '编辑消息',
        editSend: '发送',
        editCancel: '取消',
        sending: '发送中…',
        restoring: '恢复中…',
        editUnsupported: '仅纯文本消息可编辑',
        editNoContent: '当前运行时只提供预览文本，无法安全编辑该消息',
        editUnavailable: '当前会话不支持重新发送，未撤回该消息',
        editEmpty: '内容为空，无法发送',
        restored: '已恢复原消息',
        resent: '已发送编辑后的消息',
        sendFailed: '发送失败，内容仍保留在编辑框，请重试',
        restoreFailed: '恢复原消息失败，原文仍保留在编辑框，可重试或直接发送',
        restoreFailedLost: '无法恢复上一个会话中已撤回的消息，原文：{text}',
      },
    }
    function browserLanguage() {
      if (typeof navigator === 'undefined') return 'en'
      const languages = Array.isArray(navigator.languages) && navigator.languages.length
        ? navigator.languages : [navigator.language]
      for (const tag of languages) {
        const language = typeof tag === 'string' ? tag.toLowerCase().split('-')[0] : ''
        if (language === 'en' || language === 'zh') return language
      }
      return 'en'
    }
    let hostTranslate
    let localeRevision = 0
    const localeListeners = new Set()
    const notifyLocale = () => {
      localeRevision += 1
      for (const listener of localeListeners) listener()
    }
    const translate = (key, params = {}) => {
      if (hostTranslate) return hostTranslate(key, params)
      return dictionaries[browserLanguage()][key].replace(/\{(\w+)\}/g,
        (match, name) => name in params ? String(params[name]) : match)
    }
    // Only the child waits for locale: older hosts still mount the dock immediately.
    ctx.inject(['locale'], (localeCtx) => {
      const locale = localeCtx.get('locale')
      localeCtx.effect(() => locale.register(namespace, dictionaries))
      localeCtx.effect(() => {
        hostTranslate = locale.bind(namespace)
        const unsubscribe = locale.subscribe(notifyLocale)
        notifyLocale()
        return () => {
          unsubscribe()
          hostTranslate = undefined
          notifyLocale()
        }
      })
    })
    ctx.effect(() => {
      window.addEventListener('languagechange', notifyLocale)
      return () => window.removeEventListener('languagechange', notifyLocale)
    })
    function useTranslation() {
      const [, setRevision] = React.useState(localeRevision)
      React.useEffect(() => {
        const update = () => setRevision(localeRevision)
        localeListeners.add(update)
        update() // Cover a service change between render and effect subscription.
        return () => localeListeners.delete(update)
      }, [])
      return translate
    }

    // 样式（静态插件可直接操作 DOM；卸载时随 ctx.effect 清理）
    const css = [
      '.recall-dock{display:flex;justify-content:center;padding:0 var(--dsh-composer-side-clearance) 8px}',
      '.recall-panel{box-sizing:border-box;width:100%;max-width:var(--dsh-composer-card-max-width);background:var(--dsw-alias-bg-layer-2);border:1px solid var(--dsw-alias-border-l1);border-radius:12px;padding:8px 12px}',
      '.recall-head{display:flex;align-items:center;gap:8px;color:var(--dsw-alias-label-secondary);font-size:12px;line-height:18px}',
      '.recall-head b{color:var(--dsw-alias-label-primary);font-weight:600}',
      '.recall-spacer{flex:1}',
      '.recall-status{color:var(--dsw-alias-state-success-primary);font-size:12px;line-height:18px;margin-top:4px}',
      '.recall-status-error{color:var(--dsw-alias-state-error-primary)}',
      '.recall-list{list-style:none;margin:6px 0 0;padding:0;display:flex;flex-direction:column;gap:6px}',
      '.recall-row{display:flex;align-items:center;gap:10px;min-width:0}',
      '.recall-preview{flex:1;min-width:0;color:var(--dsw-alias-label-primary);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
      '.recall-btn{flex:none;border:none;border-radius:8px;padding:2px 10px;font-size:12px;line-height:20px;cursor:pointer;color:var(--dsw-alias-label-primary);background:var(--dsw-alias-interactive-bg-hover)}',
      '.recall-btn:hover:not(:disabled){color:var(--dsw-alias-state-error-primary)}',
      '.recall-btn:disabled{opacity:.5;cursor:default}',
      '.recall-btn-ghost{background:transparent;color:var(--dsw-alias-label-secondary)}',
      '.recall-edit-item{display:flex;flex-direction:column;gap:6px;min-width:0}',
      '.recall-edit-input{box-sizing:border-box;width:100%;min-height:56px;resize:vertical;border:1px solid var(--dsw-alias-border-l1);border-radius:8px;padding:6px 8px;font:inherit;font-size:13px;line-height:20px;color:var(--dsw-alias-label-primary);background:transparent}',
      '.recall-edit-input:disabled{opacity:.6}',
      '.recall-edit-actions{display:flex;justify-content:flex-end;gap:8px}',
      '.recall-edit-actions .recall-btn:hover:not(:disabled){color:var(--dsw-alias-label-primary)}'
    ].join('\n')
    const styleTag = document.createElement('style')
    styleTag.dataset.pluginCss = 'dsh-recall-unread'
    styleTag.textContent = css
    document.head.appendChild(styleTag)
    ctx.effect(() => () => {
      try { styleTag.remove() } catch (error) { /* ignore */ }
    })

    // ---- 预览文本 ----
    // 0.2.x 的 inbox 行只有 content 块（没有 preview 字段），这里按官方 QueueDock 的同一口径折叠成一行。
    const PREVIEW_CHARS = 80
    function previewOfContent(content) {
      if (!Array.isArray(content)) return ''
      const flat = content
        .filter((block) => block && block.type !== 'image' && block.type !== 'file')
        .map((block) => (block.type === 'text' ? block.text : '[' + String(block.type) + ']'))
        .join(' ')
        .replace(/\s+/g, ' ')
        .trim()
      const chars = Array.from(flat)
      return chars.length > PREVIEW_CHARS ? chars.slice(0, PREVIEW_CHARS).join('') + '…' : flat
    }

    // ---- 可编辑性判断 ----
    // 只有「纯文本」消息才能撤回后编辑重发：返回 null 表示不可编辑
    // （含附件/图片/文件、未知内容块、只有预览文本或空内容）。
    function editableTextOf(row) {
      const content = row && row.content
      if (typeof content === 'string') return content.trim() === '' ? null : content
      if (!Array.isArray(content) || content.length === 0) return null
      let text = ''
      for (const block of content) {
        if (!block || block.type !== 'text' || typeof block.text !== 'string') return null
        text += (text === '' ? '' : '\n') + block.text
      }
      return text.trim() === '' ? null : text
    }
    // 取消/卸载恢复时按原始文本块还原，保留原文结构。
    function textContentOf(row) {
      const content = row && row.content
      if (typeof content === 'string') return [{ type: 'text', text: content }]
      if (!Array.isArray(content)) return []
      return content
        .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
        .map((block) => ({ type: 'text', text: block.text }))
    }

    // 0.1.x 的 code 是 queue-item-not-found，0.2.x 带命名空间前缀
    const alreadySending = (code) => code === 'queue-item-not-found' || code === 'session/queue-item-not-found' || code === 'session/steer-unavailable'
    const accepted = (result) => result && result.ok === true && (!result.value || result.value.accepted !== false)

    // ---- 「未读消息」条带（插件启用即生效）----
    const RecallDock = (props) => {
      const t = useTranslation()
      // props.useProjection 只在 0.2.x 出现；对同一组件实例恒定，可安全按运行时分支调用。
      const hasProjection = typeof props.useProjection === 'function'
      const inbox = hasProjection ? props.useProjection('inbox') : undefined
      const session = typeof props.useSession === 'function' ? props.useSession((value) => value) : props.session
      const canUpdate = typeof props.useAccess === 'function' ? props.useAccess('session/updateQueue') : true
      let rows
      if (hasProjection) {
        // 投影未就绪时也不能回退到旧快照，否则会显示已被读取的陈旧消息。
        const nextStep = inbox && Array.isArray(inbox['next-step']) ? inbox['next-step'] : []
        rows = nextStep.filter((row) => row && typeof row.id === 'string' && row.source && row.source.kind === 'user')
      } else {
        const legacyQueue = session && Array.isArray(session.queue) ? session.queue : []
        rows = legacyQueue.filter((row) => row && typeof row.id === 'string' && row.placement === 'steering')
      }

      const [busy, setBusy] = React.useState(null)
      const busyRef = React.useRef(false)
      const [status, setStatus] = React.useState(null)
      // editing: { sessionId, id, originalContent, originalText, text } | null
      const [editing, setEditing] = React.useState(null)
      const editingRef = React.useRef(null)
      const sessionId = props.sessionId
      // RC 系列的只读 subagent 会话与官方 QueueDock 一样不提供修改操作。
      const subagent = session && session.subagent
      const queueMutable = canUpdate && (!subagent || (subagent.address && subagent.address.mode === 'continuable'))
      // 已撤回待编辑的消息即使投影尚未刷新也先隐藏，只显示内联编辑器。
      const visibleRows = editing !== null && editing.sessionId === sessionId
        ? rows.filter((row) => row.id !== editing.id)
        : rows
      const activeEditing = editing !== null && editing.sessionId === sessionId ? editing : null

      React.useEffect(() => {
        if (status === null || status.sticky) return
        return ctx.timeout(() => setStatus(null), 2500)
      }, [status])

      const commitEditing = (next) => {
        editingRef.current = next
        setEditing(next)
      }

      // 组件卸载时编辑器仍未发送/取消：尽量把原消息放回队列，不能恢复时记录明确错误，绝不静默丢弃。
      React.useEffect(() => () => {
        const pending = editingRef.current
        if (pending === null) return
        editingRef.current = null
        try {
          const sessions = ctx.get('sessions')
          const binding = sessions === undefined ? undefined : sessions.binding(pending.sessionId)
          const prompt = binding && binding.session ? binding.session.prompt : undefined
          if (typeof prompt !== 'function') {
            console.error('[dsh-recall-unread] editor closed before send and this runtime cannot restore the recalled message', pending.originalContent)
            return
          }
          Promise.resolve(prompt.call(binding.session, pending.originalContent, 'steer')).then((result) => {
            if (!accepted(result)) console.error('[dsh-recall-unread] could not restore the recalled message on close', result)
          }, (error) => {
            console.error('[dsh-recall-unread] could not restore the recalled message on close', error)
          })
        } catch (error) {
          console.error('[dsh-recall-unread] could not restore the recalled message on close', error)
        }
      }, [])

      // 同一组件实例被切换到另一个会话时，把上一个会话的未发送原文放回原会话。
      React.useEffect(() => {
        if (editing === null || editing.sessionId === sessionId) return
        const stale = editing
        commitEditing(null)
        const fail = (error) => {
          console.error('[dsh-recall-unread] could not restore the recalled message after a session change', error)
          setStatus({ kind: 'error', key: 'restoreFailedLost', params: { text: stale.originalText }, sticky: true })
        }
        try {
          const sessions = ctx.get('sessions')
          const binding = sessions === undefined ? undefined : sessions.binding(stale.sessionId)
          const prompt = binding && binding.session ? binding.session.prompt : undefined
          if (typeof prompt !== 'function') { fail('session prompt unavailable'); return }
          Promise.resolve(prompt.call(binding.session, stale.originalContent, 'steer')).then((result) => {
            if (!accepted(result)) fail(result)
          }, fail)
        } catch (error) { fail(error) }
      }, [editing, sessionId])

      if ((visibleRows.length === 0 && status === null && activeEditing === null) || sessionId === undefined) return null

      const sessionPrompt = (targetSessionId) => {
        const sessions = ctx.get('sessions')
        const binding = sessions === undefined ? undefined : sessions.binding(targetSessionId)
        const prompt = binding && binding.session ? binding.session.prompt : undefined
        return typeof prompt === 'function' ? { binding, prompt } : null
      }

      const sendContent = async (targetSessionId, content) => {
        const target = sessionPrompt(targetSessionId)
        if (target === null) throw new Error('session prompt unavailable')
        return target.prompt.call(target.binding.session, content, 'steer')
      }

      const recall = async (row) => {
        const sessions = ctx.get('sessions')
        if (sessions === undefined) throw new Error('sessions service unavailable')
        const binding = sessions.binding(sessionId)
        if (binding === undefined) throw new Error('session binding unavailable')
        return binding.session.updateQueue(row.id, { kind: 'remove' })
      }

      const doRecall = async (row) => {
        if (busyRef.current || !queueMutable || editing !== null) return
        busyRef.current = true
        setBusy(row.id)
        setStatus(null)
        try {
          const result = await recall(row)
          if (accepted(result)) {
            setStatus({ kind: 'info', key: 'recalledOne' })
          } else {
            const code = result && result.error && result.error.code
            setStatus({ kind: 'error', key: alreadySending(code) ? 'alreadySending' : 'failed' })
          }
        } catch (error) {
          setStatus({ kind: 'error', key: 'failed' })
          console.error('[dsh-recall-unread] recall failed', error)
        } finally {
          busyRef.current = false
          setBusy((current) => (current === row.id ? null : current))
        }
      }

      const doRecallAll = async () => {
        if (busyRef.current || !queueMutable || editing !== null) return
        busyRef.current = true
        setBusy('__all__')
        setStatus(null)
        let failed = 0
        let succeeded = 0
        try {
          for (const row of rows) {
            // 某条被模型抢先读取，不影响继续撤回其余仍未读的消息。
            try {
              const result = await recall(row)
              if (accepted(result)) succeeded += 1
              else failed += 1
            } catch (error) {
              failed += 1
              console.error('[dsh-recall-unread] recall-all failed', error)
            }
          }
          setStatus(failed === 0
            ? { kind: 'info', key: 'recalledAll' }
            : { kind: 'error', key: 'partial', params: { succeeded, failed } })
        } finally {
          busyRef.current = false
          setBusy(null)
        }
      }

      const doEdit = async (row) => {
        if (busyRef.current || !queueMutable || editing !== null) return
        const originalText = editableTextOf(row)
        if (originalText === null) return
        // 发送 API 不可用时不能先撤回：否则原文会丢失。
        if (sessionPrompt(sessionId) === null) {
          setStatus({ kind: 'error', key: 'editUnavailable', sticky: true })
          return
        }
        busyRef.current = true
        setBusy(row.id)
        setStatus(null)
        try {
          const result = await recall(row)
          if (accepted(result)) {
            commitEditing({
              sessionId,
              id: row.id,
              originalContent: textContentOf(row),
              originalText,
              text: originalText,
            })
            setStatus(null)
          } else {
            const code = result && (result.code || (result.error && result.error.code))
            setStatus({ kind: 'error', key: alreadySending(code) ? 'alreadySending' : 'failed' })
          }
        } catch (error) {
          setStatus({ kind: 'error', key: 'failed' })
          console.error('[dsh-recall-unread] recall for edit failed', error)
        } finally {
          busyRef.current = false
          setBusy((current) => (current === row.id ? null : current))
        }
      }

      const doSend = async () => {
        if (busyRef.current || editing === null || editing.sessionId !== sessionId) return
        if (editing.text.trim() === '') return
        const current = editing
        editingRef.current = null // 发送已开始：卸载时不再把原消息放回，避免重复入队
        busyRef.current = true
        setBusy('__send__')
        setStatus(null)
        try {
          const result = await sendContent(sessionId, [{ type: 'text', text: current.text }])
          if (accepted(result)) {
            commitEditing(null)
            setStatus({ kind: 'info', key: 'resent' })
          } else {
            editingRef.current = current
            setStatus({ kind: 'error', key: 'sendFailed', sticky: true })
          }
        } catch (error) {
          editingRef.current = current
          setStatus({ kind: 'error', key: 'sendFailed', sticky: true })
          console.error('[dsh-recall-unread] send edited message failed', error)
        } finally {
          busyRef.current = false
          setBusy(null)
        }
      }

      const doCancel = async () => {
        if (busyRef.current || editing === null || editing.sessionId !== sessionId) return
        const current = editing
        editingRef.current = null
        busyRef.current = true
        setBusy('__restore__')
        setStatus(null)
        try {
          const result = await sendContent(sessionId, current.originalContent)
          if (accepted(result)) {
            commitEditing(null)
            setStatus({ kind: 'info', key: 'restored' })
          } else {
            // 恢复失败：原文留在编辑框里，可重试取消或直接发送，绝不静默丢失。
            commitEditing({ ...current, text: current.originalText })
            setStatus({ kind: 'error', key: 'restoreFailed', sticky: true })
          }
        } catch (error) {
          commitEditing({ ...current, text: current.originalText })
          setStatus({ kind: 'error', key: 'restoreFailed', sticky: true })
          console.error('[dsh-recall-unread] restore original message failed', error)
        } finally {
          busyRef.current = false
          setBusy(null)
        }
      }

      const changeEditing = (value) => {
        if (editing === null) return
        commitEditing({ ...editing, text: value })
      }

      return React.createElement('div', { className: 'recall-dock', 'data-recall-dock': '' },
        React.createElement('div', { className: 'recall-panel' },
          React.createElement('div', { className: 'recall-head' },
            React.createElement('b', null, t('unread')),
            visibleRows.length > 0 ? React.createElement('span', null, t(visibleRows.length === 1 ? 'countOne' : 'countMany', { count: visibleRows.length })) : null,
            React.createElement('span', { className: 'recall-spacer' }),
            visibleRows.length > 1 && queueMutable ? React.createElement('button', {
              type: 'button',
              className: 'recall-btn recall-btn-ghost',
              disabled: busy !== null || editing !== null,
              onClick: doRecallAll
            }, t('recallAll')) : null
          ),
          status !== null ? React.createElement('div', {
            role: status.kind === 'error' ? 'alert' : 'status',
            className: status.kind === 'error' ? 'recall-status recall-status-error' : 'recall-status'
          }, t(status.key, status.params)) : null,
          React.createElement('ul', { className: 'recall-list' },
            visibleRows.map((row) => {
              const editable = editableTextOf(row)
              const unsupported = editable === null
                ? t(row && row.content !== undefined ? 'editUnsupported' : 'editNoContent')
                : undefined
              return React.createElement('li', { key: row.id, className: 'recall-row' },
                React.createElement('span', { className: 'recall-preview', title: row.preview !== undefined ? row.preview : previewOfContent(row.content) },
                  row.preview !== undefined ? row.preview : previewOfContent(row.content)),
                queueMutable ? React.createElement('button', {
                  type: 'button',
                  className: 'recall-btn',
                  disabled: busy !== null || editing !== null || unsupported !== undefined,
                  title: unsupported,
                  'aria-label': unsupported !== undefined ? t('edit') + ' — ' + unsupported : undefined,
                  onClick: () => doEdit(row)
                }, t('edit')) : null,
                queueMutable ? React.createElement('button', {
                  type: 'button',
                  className: 'recall-btn',
                  disabled: busy !== null || editing !== null,
                  onClick: () => doRecall(row)
                }, t(busy === row.id ? 'recalling' : 'recall')) : null
              )
            }),
            activeEditing !== null ? React.createElement('li', { className: 'recall-edit-item', key: '__recall_edit__' },
              React.createElement('textarea', {
                className: 'recall-edit-input',
                'aria-label': t('editInput'),
                rows: 3,
                value: activeEditing.text,
                disabled: busy !== null,
                onChange: (event) => {
                  if (event && event.target && typeof event.target.value === 'string') changeEditing(event.target.value)
                },
                onKeyDown: (event) => {
                  if (event && event.key === 'Escape' && busy === null) {
                    if (typeof event.preventDefault === 'function') event.preventDefault()
                    void doCancel()
                  }
                }
              }),
              React.createElement('div', { className: 'recall-edit-actions' },
                React.createElement('button', {
                  type: 'button',
                  className: 'recall-btn',
                  disabled: busy !== null || activeEditing.text.trim() === '',
                  title: activeEditing.text.trim() === '' ? t('editEmpty') : undefined,
                  onClick: doSend
                }, t(busy === '__send__' ? 'sending' : 'editSend')),
                React.createElement('button', {
                  type: 'button',
                  className: 'recall-btn recall-btn-ghost',
                  disabled: busy !== null,
                  onClick: doCancel
                }, t(busy === '__restore__' ? 'restoring' : 'editCancel'))
              )
            ) : null
          )
        )
      )
    }

    slots.inject('conversation.input.dock', () => slots.register(
      { name: 'conversation.input.dock', id: 'recall-sent', order: 30 },
      RecallDock
    ))
  }

  return { inject, apply }
} })
