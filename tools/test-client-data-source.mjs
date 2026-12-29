// Offline behavior tests for both distributed client forms. Run with:
//   node tools/test-client-data-source.mjs
// RC source-contract verification is separate; these tests exercise component
// behavior with stateful hooks, projection changes and delayed RPC responses.
import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { button, buttons, createClient as createRawClient, createLocale, deferred, texts, walk } from './client-test-harness.mjs'

// Preserve the original Chinese scenarios on a legacy host without locale.
const createClient = (variant, options = {}) => createRawClient(variant, {
  navigator: { languages: ['zh-CN'] }, ...options,
})

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const userRow = (id, text = id) => ({ id, source: { kind: 'user' }, content: [{ type: 'text', text }] })
const projectionProps = (inbox, extra = {}) => ({
  sessionId: 'session-1',
  useProjection(key) { assert.equal(key, 'inbox'); return inbox },
  useSession: (selector) => selector({ subagent: null }),
  ...extra,
})
const failure = (variant, code) => variant === 'static'
  ? { ok: false, error: { code } }
  : { ok: false, code }
const textarea = (view) => {
  let found
  walk(view, (node) => { if (node && node.type === 'textarea') found = node })
  return found
}
const alertTexts = (view) => {
  const list = []
  walk(view, (node) => { if (node && node.props && node.props.role === 'alert') list.push(texts(node)) })
  return list
}

for (const variant of ['static', 'dynamic']) {
  const setup = (t, options) => {
    const client = createClient(variant, options)
    t.after(() => client.dispose())
    return client
  }

  test(`${variant}: registers an additive dock and keeps timer injection`, (t) => {
    const client = setup(t)
    assert.equal(client.registration.opts.order, 30)
    assert.ok(client.plugin.inject.includes('slots'))
    assert.ok(client.plugin.inject.includes('timer'))
    assert.ok(client.styleTags[0].textContent.includes('.recall-dock'))
  })

  test(`${variant}: projection lists only next-step human messages`, (t) => {
    const client = setup(t)
    const view = client.render(projectionProps({
      'next-turn': [userRow('queued', '排队消息')],
      'next-step': [
        userRow('s1', '第一条插话'),
        { id: 'tool', source: { kind: 'tool' }, content: [{ type: 'text', text: '工具注入' }] },
        null,
        userRow('s2', '第二条插话'),
      ],
    }))
    const flat = texts(view)
    assert.match(flat, /2 条/)
    assert.match(flat, /第一条插话/)
    assert.match(flat, /第二条插话/)
    assert.doesNotMatch(flat, /排队消息|工具注入/)
    // 每条可编辑消息：编辑 + 撤回；另有「全部撤回」
    assert.equal(buttons(view).length, 5)
  })

  test(`${variant}: projection remains authoritative while loading or empty`, (t) => {
    const client = setup(t)
    const stale = { queue: [{ id: 'stale', placement: 'steering', preview: '过期快照' }] }
    for (const inbox of [undefined, null, {}, { 'next-step': [] }]) {
      assert.equal(client.render(projectionProps(inbox, {
        session: stale,
        useSession: (selector) => selector({ ...stale, subagent: null }),
      })), null)
    }
  })

  test(`${variant}: legacy session prop filters queued messages`, (t) => {
    const client = setup(t)
    const view = client.render({ sessionId: 'legacy', session: { queue: [
      { id: 'l1', placement: 'steering', preview: '历史插话' },
      { id: 'l2', placement: 'queued', preview: '历史排队' },
    ] } })
    assert.match(texts(view), /历史插话/)
    assert.doesNotMatch(texts(view), /历史排队/)
    // 只有预览文本的历史行不能编辑，但保留撤回
    assert.equal(buttons(view).length, 2)
    assert.equal(button(view, '编辑').props.disabled, true)
    assert.match(button(view, '编辑').props.title, /只提供预览文本/)
    assert.equal(button(view, '撤回').props.disabled, false)
  })

  test(`${variant}: legacy selector hook works without props.session`, (t) => {
    const client = setup(t)
    const snapshot = { subagent: null, queue: [{ id: 'l1', placement: 'steering', preview: '快照钩子' }] }
    assert.match(texts(client.render({
      sessionId: 'legacy-hook', useSession: (selector) => selector(snapshot),
    })), /快照钩子/)
  })

  test(`${variant}: empty data or absent session ID renders nothing`, (t) => {
    const client = setup(t)
    assert.equal(client.render(projectionProps({ 'next-step': [] })), null)
    assert.equal(client.render(projectionProps({ 'next-step': [userRow('s1')] }, { sessionId: undefined })), null)
  })

  test(`${variant}: content preview skips attachments and truncates Unicode safely`, (t) => {
    const client = setup(t)
    const row = userRow('s1')
    row.content = [{ type: 'image' }, { type: 'file' }, { type: 'text', text: '😀'.repeat(81) }]
    const view = client.render(projectionProps({ 'next-step': [row] }))
    let preview
    walk(view, (node) => { if (node.props?.className === 'recall-preview') preview = node })
    assert.equal(preview.props.title, '😀'.repeat(80) + '…')
    assert.equal(texts(preview), preview.props.title)
  })

  test(`${variant}: single recall uses the addressed session and official remove action`, async (t) => {
    const client = setup(t)
    const inbox = { 'next-step': [userRow('s1')] }
    await button(client.render(projectionProps(inbox)), '撤回').props.onClick()
    assert.deepEqual(client.calls, [{ sessionId: 'session-1', itemId: 's1', action: { kind: 'remove' } }])
    assert.match(texts(client.render()), /已撤回一条消息/)
    assert.equal(client.timers.size, 1)
    inbox['next-step'] = []
    assert.match(texts(client.render()), /已撤回一条消息/)
    let notice
    walk(client.tree, (node) => { if (node.props?.role === 'status') notice = node })
    assert.ok(notice, 'success feedback needs a live status region')
    assert.equal(client.expireStatus(), null)
    assert.equal(client.timers.size, 0)
  })

  test(`${variant}: same-tick duplicate clicks issue only one request`, async (t) => {
    const client = setup(t)
    const pending = deferred()
    client.respond(() => pending.promise)
    const recall = button(client.render(projectionProps({ 'next-step': [userRow('s1')] })), '撤回')
    const first = recall.props.onClick()
    const duplicate = recall.props.onClick()
    assert.equal(client.calls.length, 1)
    assert.ok(buttons(client.render()).every((item) => item.props.disabled))
    pending.resolve({ ok: true, value: { accepted: true } })
    await Promise.all([first, duplicate])
    assert.ok(buttons(client.render()).every((item) => !item.props.disabled))
  })

  for (const code of variant === 'static'
    ? ['queue-item-not-found', 'session/queue-item-not-found', 'session/steer-unavailable']
    : ['already-claimed', 'queue-item-not-found', 'session/queue-item-not-found', 'session/steer-unavailable']) {
    test(`${variant}: ${code} is reported as already being read`, async (t) => {
      const client = setup(t)
      client.respond(async () => failure(variant, code))
      await button(client.render(projectionProps({ 'next-step': [userRow('s1')] })), '撤回').props.onClick()
      assert.match(texts(client.render()), /该消息已开始发送，无法撤回/)
      let alert
      walk(client.tree, (node) => { if (node.props?.role === 'alert') alert = node })
      assert.ok(alert, 'failure feedback needs an alert region')
    })
  }

  test(`${variant}: accepted:false is not displayed as a successful recall`, async (t) => {
    const client = setup(t)
    client.respond(async () => ({ ok: true, value: { accepted: false } }))
    await button(client.render(projectionProps({ 'next-step': [userRow('s1')] })), '撤回').props.onClick()
    assert.match(texts(client.render()), /撤回失败/)
    assert.doesNotMatch(texts(client.tree), /已撤回一条消息/)
  })

  test(`${variant}: transport errors release busy state and allow retry`, async (t) => {
    const client = setup(t)
    client.respond(async () => { throw new Error('transport unavailable') })
    await button(client.render(projectionProps({ 'next-step': [userRow('s1')] })), '撤回').props.onClick()
    assert.match(texts(client.render()), /撤回失败/)
    assert.ok(buttons(client.tree).every((item) => !item.props.disabled))
    client.respond(async () => ({ ok: true }))
    await button(client.tree, '撤回').props.onClick()
    assert.equal(client.calls.length, 2)
    assert.match(texts(client.render()), /已撤回一条消息/)
  })

  test(`${variant}: bulk recall removes each human row in order`, async (t) => {
    const client = setup(t)
    await button(client.render(projectionProps({ 'next-step': [userRow('s1'), userRow('s2')] })), '全部撤回').props.onClick()
    assert.deepEqual(client.calls.map((call) => call.itemId), ['s1', 's2'])
    assert.match(texts(client.render()), /已撤回全部未读消息/)
  })

  test(`${variant}: bulk recall continues after rejection and transport failure`, async (t) => {
    const client = setup(t)
    client.respond(async ({ itemId }) => {
      if (itemId === 's1') return failure(variant, 'session/queue-item-not-found')
      if (itemId === 's2') throw new Error('transport unavailable')
      return { ok: true, value: { accepted: true } }
    })
    await button(client.render(projectionProps({
      'next-step': [userRow('s1'), userRow('s2'), userRow('s3')],
    })), '全部撤回').props.onClick()
    assert.deepEqual(client.calls.map((call) => call.itemId), ['s1', 's2', 's3'])
    assert.match(texts(client.render()), /已撤回 1 条，另有 2 条撤回失败/)
    assert.doesNotMatch(texts(client.tree), /已撤回全部未读消息/)
  })

  test(`${variant}: bulk recall also blocks same-tick duplicate requests`, async (t) => {
    const client = setup(t)
    const pending = deferred()
    client.respond(() => pending.promise)
    const view = client.render(projectionProps({ 'next-step': [userRow('s1'), userRow('s2')] }))
    const first = button(view, '全部撤回').props.onClick()
    const duplicate = button(view, '撤回').props.onClick()
    assert.equal(client.calls.length, 1)
    pending.resolve({ ok: true })
    await Promise.all([first, duplicate])
    assert.deepEqual(client.calls.map((call) => call.itemId), ['s1', 's2'])
  })

  test(`${variant}: ordinary and continuable sessions allow recall`, async (t) => {
    const client = setup(t)
    for (const subagent of [null, undefined, { address: { mode: 'continuable' } }]) {
      const view = client.render(projectionProps({ 'next-step': [userRow('s1')] }, {
        useSession: (selector) => selector({ subagent }),
      }))
      assert.equal(button(view, '撤回').props.disabled, false)
      await button(view, '撤回').props.onClick()
    }
    assert.equal(client.calls.length, 3)
  })

  test(`${variant}: autonomous subagents do not expose an active recall action`, (t) => {
    const client = setup(t)
    const view = client.render(projectionProps({ 'next-step': [userRow('s1'), userRow('s2')] }, {
      useSession: (selector) => selector({ subagent: { address: { mode: 'oneshot' } } }),
    }))
    assert.ok(buttons(view).every((item) => item.props.disabled))
    assert.equal(client.calls.length, 0)
  })

  test(`${variant}: remote-access permission uses the namespaced endpoint`, async (t) => {
    const client = setup(t)
    const endpoints = []
    const view = client.render(projectionProps({ 'next-step': [userRow('s1')] }, {
      useAccess(endpoint) { endpoints.push(endpoint); return true },
    }))
    assert.deepEqual(endpoints, ['session/updateQueue'])
    await button(view, '撤回').props.onClick()
    assert.equal(client.calls.length, 1)
  })

  test(`${variant}: denied or unresolved remote access never enables recall`, (t) => {
    const client = setup(t)
    for (const access of [false, undefined]) {
      const view = client.render(projectionProps({ 'next-step': [userRow('s1'), userRow('s2')] }, {
        useAccess(endpoint) { assert.equal(endpoint, 'session/updateQueue'); return access },
      }))
      assert.ok(buttons(view).every((item) => item.props.disabled))
    }
    assert.equal(client.calls.length, 0)
  })

  test(`${variant}: permission hook order is stable across empty and live projections`, (t) => {
    const client = setup(t)
    const inbox = { 'next-step': [] }
    let access = true
    const props = projectionProps(inbox, {
      useAccess(endpoint) {
        assert.equal(endpoint, 'session/updateQueue')
        client.React.useRef(null)
        return access
      },
    })
    assert.equal(client.render(props), null)
    inbox['next-step'] = [userRow('s1')]
    assert.equal(button(client.render(props), '撤回').props.disabled, false)
    access = false
    assert.ok(buttons(client.render(props)).every((item) => item.props.disabled))
    inbox['next-step'] = []
    assert.equal(client.render(props), null)
  })

  test(`${variant}: status timers are cancelled on unmount`, async (t) => {
    const client = setup(t)
    await button(client.render(projectionProps({ 'next-step': [userRow('s1')] })), '撤回').props.onClick()
    client.render()
    assert.equal(client.timers.size, 1)
    client.dispose()
    assert.equal(client.timers.size, 0)
  })

  // ---- 撤回并编辑重发 ----

  test(`${variant}: edit recalls the row and opens a prefilled inline editor`, async (t) => {
    const client = setup(t)
    const inbox = { 'next-step': [userRow('s1', '原文'), userRow('s2', '另一条')] }
    await button(client.render(projectionProps(inbox)), '编辑').props.onClick()
    assert.deepEqual(client.calls, [{ sessionId: 'session-1', itemId: 's1', action: { kind: 'remove' } }])
    assert.equal(client.prompts.length, 0)
    const view = client.render()
    // 被编辑的行立即从队列显示中移除，只留下内联编辑器
    assert.doesNotMatch(texts(view), /原文/)
    assert.match(texts(view), /另一条/)
    const editor = textarea(view)
    assert.ok(editor, 'inline editor must render')
    assert.equal(editor.props.value, '原文')
    assert.equal(editor.props.disabled, false)
    assert.equal(editor.props['aria-label'], '编辑消息')
    assert.equal(button(view, '发送').props.disabled, false)
    assert.equal(button(view, '取消').props.disabled, false)
  })

  test(`${variant}: send re-queues the edited text through session.prompt steer`, async (t) => {
    const client = setup(t)
    const inbox = { 'next-step': [userRow('s1', '原文'), userRow('s2', '另一条')] }
    await button(client.render(projectionProps(inbox)), '编辑').props.onClick()
    let view = client.render()
    textarea(view).props.onChange({ target: { value: '改后的内容' } })
    view = client.render()
    assert.equal(textarea(view).props.value, '改后的内容')
    inbox['next-step'] = [userRow('s2', '另一条')]
    await button(view, '发送').props.onClick()
    view = client.render()
    assert.deepEqual(client.calls, [{ sessionId: 'session-1', itemId: 's1', action: { kind: 'remove' } }])
    assert.deepEqual(client.prompts, [{
      sessionId: 'session-1',
      content: [{ type: 'text', text: '改后的内容' }],
      mode: 'steer',
    }])
    assert.deepEqual(client.transports, ['official-rpc', 'official-rpc'])
    assert.equal(textarea(view), undefined)
    assert.match(texts(view), /已发送编辑后的消息/)
    assert.equal(client.timers.size, 1)
  })

  test(`${variant}: send failure keeps the edited text in the editor and allows retry`, async (t) => {
    const client = setup(t)
    client.respondPrompt(async () => failure(variant, 'session/steer-unavailable'))
    await button(client.render(projectionProps({ 'next-step': [userRow('s1', '原文')] })), '编辑').props.onClick()
    let view = client.render()
    textarea(view).props.onChange({ target: { value: '改后' } })
    view = client.render()
    await button(view, '发送').props.onClick()
    view = client.render()
    assert.equal(textarea(view).props.value, '改后')
    assert.match(texts(view), /发送失败/)
    assert.equal(client.timers.size, 0, 'sticky failure notice must not auto-dismiss')
    assert.ok(alertTexts(view).some((value) => /发送失败/.test(value)))
    // 失败后用户仍可直接重试
    client.respondPrompt(async () => ({ ok: true, value: { accepted: true } }))
    await button(view, '发送').props.onClick()
    view = client.render()
    assert.equal(client.prompts.length, 2)
    assert.equal(client.prompts[1].mode, 'steer')
    assert.equal(textarea(view), undefined)
    assert.match(texts(view), /已发送编辑后的消息/)
  })

  test(`${variant}: cancel restores the original content blocks`, async (t) => {
    const client = setup(t)
    const row = { id: 's1', source: { kind: 'user' }, content: [{ type: 'text', text: '第一段' }, { type: 'text', text: '第二段' }] }
    await button(client.render(projectionProps({ 'next-step': [row] })), '编辑').props.onClick()
    let view = client.render()
    assert.equal(textarea(view).props.value, '第一段\n第二段')
    textarea(view).props.onChange({ target: { value: '改了但取消' } })
    view = client.render()
    await button(view, '取消').props.onClick()
    view = client.render()
    assert.deepEqual(client.prompts, [{
      sessionId: 'session-1',
      content: [{ type: 'text', text: '第一段' }, { type: 'text', text: '第二段' }],
      mode: 'steer',
    }])
    assert.equal(textarea(view), undefined)
    assert.match(texts(view), /已恢复原消息/)
    // 原消息仍在投影中（恢复后重新入队）
    assert.match(texts(view), /第一段/)
  })

  test(`${variant}: cancel failure keeps the original text in the editor instead of losing it`, async (t) => {
    const client = setup(t)
    client.respondPrompt(async () => failure(variant, 'session/steer-unavailable'))
    await button(client.render(projectionProps({ 'next-step': [userRow('s1', '原文')] })), '编辑').props.onClick()
    let view = client.render()
    textarea(view).props.onChange({ target: { value: '改了但取消' } })
    view = client.render()
    await button(view, '取消').props.onClick()
    view = client.render()
    assert.equal(textarea(view).props.value, '原文')
    assert.match(texts(view), /恢复原消息失败/)
    assert.equal(client.timers.size, 0)
    assert.ok(alertTexts(view).some((value) => /恢复原消息失败/.test(value)))
    // 重试取消成功后才关闭编辑器
    client.respondPrompt(async () => ({ ok: true, value: { accepted: true } }))
    await button(view, '取消').props.onClick()
    view = client.render()
    assert.equal(client.prompts.length, 2)
    assert.equal(textarea(view), undefined)
    assert.match(texts(view), /已恢复原消息/)
  })

  test(`${variant}: attachment or non-text rows keep recall but refuse editing`, async (t) => {
    const client = setup(t)
    const rows = [
      { id: 'a1', source: { kind: 'user' }, content: [{ type: 'text', text: '看图' }, { type: 'image', url: 'x' }] },
      { id: 'a2', source: { kind: 'user' }, content: [{ type: 'text', text: '附件' }, { type: 'file', name: 'a.pdf' }] },
      { id: 'a3', source: { kind: 'user' }, content: [{ type: 'image', url: 'y' }] },
      { id: 'a4', source: { kind: 'user' }, content: [] },
      { id: 'a5', source: { kind: 'user' }, content: [{ type: 'text', text: '   ' }] },
    ]
    const view = client.render(projectionProps({ 'next-step': rows }))
    const edits = buttons(view).filter((item) => texts(item) === '编辑')
    assert.equal(edits.length, rows.length)
    for (const item of edits) {
      assert.equal(item.props.disabled, true)
      assert.match(item.props.title, /仅纯文本消息可编辑/)
      await item.props.onClick()
    }
    assert.equal(client.calls.length, 0)
    assert.equal(client.prompts.length, 0)
    assert.equal(textarea(view), undefined)
    assert.equal(buttons(view).filter((item) => texts(item) === '撤回' && !item.props.disabled).length, rows.length)
  })

  test(`${variant}: preview-only rows cannot be edited`, async (t) => {
    const client = setup(t)
    const view = client.render({ sessionId: 'legacy', session: { queue: [{ id: 'l1', placement: 'steering', preview: '历史插话' }] } })
    const edit = button(view, '编辑')
    assert.equal(edit.props.disabled, true)
    assert.match(edit.props.title, /只提供预览文本/)
    await edit.props.onClick()
    assert.equal(client.calls.length, 0)
    assert.equal(client.prompts.length, 0)
  })

  for (const options of [{ noPrompt: true }, { noSessions: true }, { noBinding: true }]) {
    test(`${variant}: edit refuses to recall when ${Object.keys(options)[0]} is set`, async (t) => {
      const client = setup(t, options)
      const inbox = { 'next-step': [userRow('s1', '原文')] }
      const view = client.render(projectionProps(inbox))
      await button(view, '编辑').props.onClick()
      const after = client.render()
      assert.equal(client.calls.length, 0)
      assert.equal(client.prompts.length, 0)
      assert.equal(textarea(after), undefined)
      assert.match(texts(after), /当前会话不支持重新发送，未撤回该消息/)
      assert.equal(client.timers.size, 0)
      // 原文仍在队列里，可以正常撤回
      assert.match(texts(after), /原文/)
      assert.equal(button(after, '撤回').props.disabled, false)
    })
  }

  test(`${variant}: empty edited text disables send but cancel still restores`, async (t) => {
    const client = setup(t)
    await button(client.render(projectionProps({ 'next-step': [userRow('s1', '原文')] })), '编辑').props.onClick()
    let view = client.render()
    textarea(view).props.onChange({ target: { value: '   ' } })
    view = client.render()
    const send = button(view, '发送')
    assert.equal(send.props.disabled, true)
    assert.match(send.props.title, /内容为空/)
    await send.props.onClick()
    assert.equal(client.prompts.length, 0)
    assert.equal(button(view, '取消').props.disabled, false)
    await button(view, '取消').props.onClick()
    view = client.render()
    assert.equal(client.prompts.length, 1)
    assert.equal(client.prompts[0].content[0].text, '原文')
    assert.equal(textarea(view), undefined)
  })

  test(`${variant}: same-tick duplicate edit clicks recall once and lock other queue actions while editing`, async (t) => {
    const client = setup(t)
    const pending = deferred()
    client.respond(() => pending.promise)
    const view = client.render(projectionProps({ 'next-step': [userRow('s1', '原文'), userRow('s2', '另一条')] }))
    const edit = button(view, '编辑')
    const first = edit.props.onClick()
    const duplicate = edit.props.onClick()
    assert.equal(client.calls.length, 1)
    const busyView = client.render()
    assert.ok(buttons(busyView).every((item) => item.props.disabled))
    pending.resolve({ ok: true, value: { accepted: true } })
    await Promise.all([first, duplicate])
    assert.equal(client.calls.length, 1)
    const after = client.render()
    assert.ok(textarea(after), 'editor opens after recall resolves')
    // 编辑期间其余队列按钮全部禁用，直接调用也不会发出请求
    const queueButtons = buttons(after).filter((item) => ['编辑', '撤回', '全部撤回'].includes(texts(item)))
    assert.ok(queueButtons.every((item) => item.props.disabled))
    await button(after, '撤回').props.onClick()
    await button(after, '编辑').props.onClick()
    assert.equal(client.calls.length, 1)
    assert.equal(client.prompts.length, 0)
  })

  test(`${variant}: string content is editable and restored as a text block`, async (t) => {
    const client = setup(t)
    const row = { id: 's1', source: { kind: 'user' }, content: '纯字符串' }
    await button(client.render(projectionProps({ 'next-step': [row] })), '编辑').props.onClick()
    let view = client.render()
    assert.equal(textarea(view).props.value, '纯字符串')
    await button(view, '取消').props.onClick()
    view = client.render()
    assert.deepEqual(client.prompts, [{ sessionId: 'session-1', content: [{ type: 'text', text: '纯字符串' }], mode: 'steer' }])
    assert.equal(textarea(view), undefined)
  })

  test(`${variant}: unmount while editing restores the original message`, async (t) => {
    const client = setup(t)
    await button(client.render(projectionProps({ 'next-step': [userRow('s1', '原文')] })), '编辑').props.onClick()
    let view = client.render()
    textarea(view).props.onChange({ target: { value: '尚未发送的修改' } })
    client.render()
    client.dispose()
    assert.deepEqual(client.prompts, [{ sessionId: 'session-1', content: [{ type: 'text', text: '原文' }], mode: 'steer' }])
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(client.errors.length, 0)
  })

  test(`${variant}: a recall resolving after unmount restores the original once`, async (t) => {
    const client = setup(t)
    const pending = deferred()
    client.respond(() => pending.promise)
    const view = client.render(projectionProps({ 'next-step': [userRow('s1', '原文')] }))
    const edit = button(view, '编辑').props.onClick()
    client.dispose()
    assert.equal(client.prompts.length, 0)
    pending.resolve({ ok: true, value: { accepted: true } })
    await edit
    assert.deepEqual(client.prompts.map((p) => [p.sessionId, p.content[0].text]), [['session-1', '原文']])
  })

  for (const success of [true, false]) {
    test(`${variant}: switching sessions while sending waits for ${success ? 'acceptance' : 'rejection'}`, async (t) => {
      const client = setup(t)
      await button(client.render(projectionProps({ 'next-step': [userRow('s1', '原文')] })), '编辑').props.onClick()
      textarea(client.render()).props.onChange({ target: { value: '修改后' } })
      const pending = deferred()
      client.respondPrompt(() => client.prompts.length === 1
        ? pending.promise : Promise.resolve({ ok: true, value: { accepted: true } }))
      const sending = button(client.render(), '发送').props.onClick()
      client.render(projectionProps({ 'next-step': [userRow('x1', '别处')] }, { sessionId: 'session-2' }))
      assert.equal(client.prompts.length, 1, 'switch must not requeue before the send result')
      pending.resolve(success ? { ok: true, value: { accepted: true } } : failure(variant, 'session/steer-unavailable'))
      await sending
      client.render()
      assert.deepEqual(client.prompts.map((p) => [p.sessionId, p.content[0].text]), success
        ? [['session-1', '修改后']]
        : [['session-1', '修改后'], ['session-1', '原文']])
    })
  }

  test(`${variant}: switching sessions restores the pending original to its own session`, async (t) => {
    const client = setup(t)
    await button(client.render(projectionProps({ 'next-step': [userRow('s1', '原文')] }, { sessionId: 'session-1' })), '编辑').props.onClick()
    client.render()
    const view = client.render(projectionProps({ 'next-step': [userRow('x1', '别处')] }, { sessionId: 'session-2' }))
    assert.deepEqual(client.prompts, [{ sessionId: 'session-1', content: [{ type: 'text', text: '原文' }], mode: 'steer' }])
    assert.equal(textarea(view), undefined)
    assert.match(texts(view), /别处/)
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(client.errors.length, 0)
  })

  test(`${variant}: failed restore on session switch reports the lost text explicitly`, async (t) => {
    const client = setup(t)
    client.respondPrompt(async () => failure(variant, 'session/steer-unavailable'))
    await button(client.render(projectionProps({ 'next-step': [userRow('s1', '原文')] }, { sessionId: 'session-1' })), '编辑').props.onClick()
    client.render()
    client.render(projectionProps({ 'next-step': [userRow('x1', '别处')] }, { sessionId: 'session-2' }))
    await new Promise((resolve) => setImmediate(resolve))
    const view = client.render()
    assert.equal(client.prompts.length, 1)
    assert.equal(client.prompts[0].sessionId, 'session-1')
    assert.equal(textarea(view), undefined)
    assert.match(texts(view), /无法恢复上一个会话中已撤回的消息/)
    assert.match(texts(view), /原文/)
    assert.equal(client.timers.size, 0)
  })

  test(`${variant}: English edit labels retranslate live with the editor open`, async (t) => {
    const locale = createLocale('en')
    const client = setup(t, { services: { locale }, navigator: { languages: ['en-US'] } })
    const view = client.render(projectionProps({ 'next-step': [userRow('s1', 'hello')] }))
    assert.equal(button(view, 'Edit').props.disabled, false)
    await button(view, 'Edit').props.onClick()
    let current = client.render()
    assert.equal(textarea(current).props['aria-label'], 'Edit message')
    textarea(current).props.onChange({ target: { value: 'edited text' } })
    current = client.render()
    assert.ok(button(current, 'Send'))
    assert.ok(button(current, 'Cancel'))
    locale.setLocale('zh')
    current = client.flush()
    assert.equal(textarea(current).props['aria-label'], '编辑消息')
    assert.equal(textarea(current).props.value, 'edited text')
    assert.ok(button(current, '发送'))
    assert.ok(button(current, '取消'))
    await button(current, '发送').props.onClick()
    current = client.render()
    assert.match(texts(current), /已发送编辑后的消息/)
    const timer = [...client.timers][0]
    locale.setLocale('en')
    assert.match(texts(client.flush()), /Sent the edited message/)
    assert.equal([...client.timers][0], timer)
  })

  test(`${variant}: English disabled edit titles explain the restriction`, async (t) => {
    const client = setup(t, { navigator: { languages: ['en-US'] } })
    const view = client.render(projectionProps({
      'next-step': [
        { id: 'a1', source: { kind: 'user' }, content: [{ type: 'text', text: 'see' }, { type: 'file', name: 'a.pdf' }] },
      ],
    }))
    const edit = button(view, 'Edit')
    assert.equal(edit.props.disabled, true)
    assert.match(edit.props.title, /Only plain-text messages can be edited/)
    const legacy = client.render({ sessionId: 'legacy', session: { queue: [{ id: 'l1', placement: 'steering', preview: 'old' }] } })
    assert.match(button(legacy, 'Edit').props.title, /only a preview/)
  })

  test(`${variant}: edit and recall buttons are absent for non-mutable queues`, async (t) => {
    const client = setup(t)
    const view = client.render(projectionProps({ 'next-step': [userRow('s1', '原文')] }, {
      useSession: (selector) => selector({ subagent: { address: { mode: 'oneshot' } } }),
    }))
    assert.equal(buttons(view).length, 0)
    const denied = client.render(projectionProps({ 'next-step': [userRow('s1', '原文')] }, {
      useAccess() { return false },
    }))
    assert.equal(buttons(denied).length, 0)
  })
}

test('static: safe to evaluate before ModuleLoader exists', () => {
  const source = readFileSync(join(root, 'plugin/client.js'), 'utf8')
  assert.doesNotThrow(() => new Function('window', source)({}))
})

test('static: style tag is removed when the plugin is disposed', () => {
  const client = createClient('static')
  assert.equal(client.styleTags.length, 1)
  client.dispose()
  assert.equal(client.styleTags[0].removed, true)
})

test('static: absent sessions or binding is handled without uncaught rejection', async (t) => {
  for (const options of [{ noSessions: true }, { noBinding: true }]) {
    const client = createClient('static', options)
    t.after(() => client.dispose())
    await button(client.render(projectionProps({ 'next-step': [userRow('s1')] })), '撤回').props.onClick()
    assert.match(texts(client.render()), /撤回失败/)
    assert.equal(client.calls.length, 0)
  }
})

test('dynamic: uses official RPC when sessions is available', async (t) => {
  const client = createClient('dynamic')
  t.after(() => client.dispose())
  await button(client.render(projectionProps({ 'next-step': [userRow('s1')] })), '撤回').props.onClick()
  assert.deepEqual(client.transports, ['official-rpc'])
})

test('dynamic: retains private-host fallback only for legacy without sessions', async (t) => {
  const client = createClient('dynamic', { noSessions: true })
  t.after(() => client.dispose())
  client.respond(async () => ({ ok: true }))
  await button(client.render({
    sessionId: 'legacy',
    session: { queue: [{ id: 's1', placement: 'steering', preview: '历史插话' }] },
  }), '撤回').props.onClick()
  assert.deepEqual(client.transports, ['private-host'])
  assert.match(texts(client.render()), /已撤回一条消息/)
})

test('dynamic: RC projection sessions never fall back around unavailable official RPC', async (t) => {
  const client = createClient('dynamic', { noSessions: true })
  t.after(() => client.dispose())
  await button(client.render(projectionProps({ 'next-step': [userRow('s1')] })), '撤回').props.onClick()
  assert.deepEqual(client.transports, [])
  assert.match(texts(client.render()), /撤回失败/)
})

test('dynamic: missing binding never falls back around the official RPC', async (t) => {
  const client = createClient('dynamic', { noBinding: true })
  t.after(() => client.dispose())
  await button(client.render(projectionProps({ 'next-step': [userRow('s1')] })), '撤回').props.onClick()
  assert.deepEqual(client.transports, [])
  assert.match(texts(client.render()), /撤回失败/)
})

for (const variant of ['static', 'dynamic']) {
  const setup = (t, options = {}) => {
    const client = createRawClient(variant, options)
    t.after(() => client.dispose())
    return client
  }
  const props = () => projectionProps({ 'next-step': [userRow('s1', '原文 {count} <b>preview</b>'), userRow('s2')] })

  for (const [active, label] of [['en', 'Unread messages'], ['zh', '未读消息'], ['fr', 'Unread messages']]) {
    test(`${variant}: host ${active} takes precedence over browser language`, (t) => {
      const locale = createLocale(active)
      const client = setup(t, { services: { locale }, navigator: { languages: [active === 'zh' ? 'en-US' : 'zh-CN'] } })
      assert.ok(texts(client.render(props())).includes(label))
      assert.match(texts(client.tree), /原文 \{count\} <b>preview<\/b>/)
      assert.equal(locale.dictionaries.size, 1)
      assert.equal(locale.listeners.size, 1)
      assert.equal(client.calls.length, 0)
    })
  }

  for (const [navigator, label] of [
    [undefined, 'Unread messages'], [{}, 'Unread messages'],
    [{ languages: ['fr-FR', 'en-GB', 'zh-CN'] }, 'Unread messages'],
    [{ languages: ['fr-FR', 'zh-Hant-TW', 'en'] }, '未读消息'],
    [{ languages: ['EN-us', 'zh'] }, 'Unread messages'],
    [{ languages: [], language: 'zh-CN' }, '未读消息'],
    [{ languages: ['de-DE'] }, 'Unread messages'],
  ]) {
    test(`${variant}: browser fallback ${JSON.stringify(navigator)}`, (t) => {
      const client = setup(t, { navigator })
      assert.ok(texts(client.render(props())).includes(label))
      assert.equal(client.calls.length, 0)
    })
  }

  test(`${variant}: switches busy labels and completed status without resetting the timer`, async (t) => {
    const locale = createLocale('en')
    const client = setup(t, { services: { locale } })
    const pending = deferred()
    client.respond(() => pending.promise)
    const click = button(client.render(props()), 'Recall').props.onClick
    const task = click()
    assert.ok(button(client.render(), 'Recalling…').props.disabled)
    locale.setLocale('zh')
    assert.ok(button(client.flush(), '撤回中…').props.disabled)
    await click()
    assert.equal(client.calls.length, 1)
    pending.resolve({ ok: true, value: { accepted: true } })
    await task
    assert.match(texts(client.render()), /已撤回一条消息/)
    const timer = [...client.timers][0]
    locale.setLocale('en')
    assert.match(texts(client.flush()), /Recalled one message/)
    assert.equal([...client.timers][0], timer)
    assert.deepEqual(client.calls, [{ sessionId: 'session-1', itemId: 's1', action: { kind: 'remove' } }])
    assert.deepEqual(client.transports, ['official-rpc'])
  })

  for (const [result, english, chinese] of [
    ['claimed', 'This message is already being sent and cannot be recalled.', '该消息已开始发送，无法撤回'],
    ['rejected', 'Recall failed. Please try again.', '撤回失败，请重试'],
    ['transport', 'Recall failed. Please try again.', '撤回失败，请重试'],
    ['all', 'Recalled all unread messages.', '已撤回全部未读消息'],
    ['partial', 'Recalled 1; failed to recall 1. They may already be sending.', '已撤回 1 条，另有 1 条撤回失败，可能已开始发送'],
  ]) {
    test(`${variant}: ${result} status retranslates live with counts intact`, async (t) => {
      const locale = createLocale('en')
      const client = setup(t, { services: { locale } })
      client.respond(async ({ itemId }) => {
        if (result === 'transport') throw new Error('offline transport failure')
        if (result === 'claimed' || (result === 'partial' && itemId === 's2')) return failure(variant, 'session/queue-item-not-found')
        return { ok: true, value: { accepted: result !== 'rejected' } }
      })
      await button(client.render(props()), ['all', 'partial'].includes(result) ? 'Recall all' : 'Recall').props.onClick()
      assert.ok(texts(client.render()).includes(english))
      const timer = [...client.timers][0]
      locale.setLocale('zh')
      assert.ok(texts(client.flush()).includes(chinese))
      assert.equal([...client.timers][0], timer)
      assert.deepEqual(client.calls.map(({ itemId }) => itemId), ['all', 'partial'].includes(result) ? ['s1', 's2'] : ['s1'])
    })
  }

  test(`${variant}: late locale service adopts existing status and releases owned resources`, async (t) => {
    const navigator = { languages: ['en-US'] }
    const client = setup(t, { navigator })
    await button(client.render(props()), 'Recall').props.onClick()
    assert.match(texts(client.render()), /Recalled one message/)
    const timer = [...client.timers][0]
    const locale = createLocale('zh')
    client.setLocaleService(locale)
    assert.match(texts(client.flush()), /已撤回一条消息/)
    assert.equal([...client.timers][0], timer)
    assert.equal(locale.listeners.size, 1)
    client.setLocaleService(undefined)
    assert.match(texts(client.flush()), /Recalled one message/)
    assert.equal(locale.listeners.size, 0)
    assert.equal(locale.dictionaries.size, 0)
    navigator.languages = ['zh-TW']
    client.languageChanged()
    assert.match(texts(client.flush()), /已撤回一条消息/)
    client.setLocaleService(locale)
    client.render()
    client.dispose()
    assert.equal(locale.listeners.size, 0)
    assert.equal(locale.dictionaries.size, 0)
    assert.equal(client.browserListeners.size, 0)
    assert.equal(client.timers.size, 0)
    client.setLocaleService(locale)
    assert.equal(locale.listeners.size, 0)
    assert.equal(client.calls.length, 1)
  })

  test(`${variant}: English locale leaves queue selection and permission checks unchanged`, (t) => {
    const client = setup(t, { services: { locale: createLocale('en') } })
    const inbox = { 'next-turn': [userRow('queued')], 'next-step': [userRow('human'), { ...userRow('tool'), source: { kind: 'tool' } }] }
    const view = client.render(projectionProps(inbox, { useAccess(endpoint) { assert.equal(endpoint, 'session/updateQueue'); return false } }))
    assert.match(texts(view), /human/)
    assert.doesNotMatch(texts(view), /queued|tool/)
    assert.equal(buttons(view).length, 0)
    assert.equal(client.calls.length, 0)
  })
}
