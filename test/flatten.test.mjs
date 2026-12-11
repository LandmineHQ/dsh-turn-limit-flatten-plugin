import assert from 'node:assert/strict'
import test from 'node:test'

import { countSteps, isTurnLimitFailure, planFlatten } from '../flatten.js'

/** The shipped defaults: nothing is shortened or dropped. */
const lossless = {
  flattenAtSteps: 10,
  keepRecentSteps: 3,
  keepReasoning: true,
  maxTextChars: 0,
  maxToolChars: 0,
  maxFlatChars: 0,
}

const config = {
  flattenAtSteps: 10,
  keepRecentSteps: 3,
  maxTextChars: 400,
  maxToolChars: 120,
  maxFlatChars: 20000,
}

/** Build a transcript of `steps` assistant turns, each with one tool call and result. */
function transcript(steps) {
  const messages = [
    { role: 'system', content: [{ type: 'text', text: 'SYSTEM PROMPT' }] },
    { role: 'user', content: [{ type: 'text', text: 'first user turn' }] },
  ]
  for (let step = 1; step <= steps; step += 1) {
    messages.push({
      role: 'assistant',
      source: { kind: 'model', provider: 'example-provider', model: 'gpt-6.1-sol' },
      content: [
        { type: 'reasoning', text: `thinking ${step}` },
        { type: 'text', text: `assistant text ${step}` },
        { type: 'tool-call', id: `call_${step}`, name: 'shell', arguments: `{"step":${step}}` },
      ],
    })
    messages.push({ role: 'tool', toolCallId: `call_${step}`, content: [{ type: 'text', text: `result ${step}` }] })
    messages.push({ role: 'user', content: [{ type: 'text', text: `follow-up ${step}` }] })
  }
  messages.push({ role: 'user', content: [{ type: 'text', text: 'CURRENT INPUT' }] })
  return messages
}

test('counts one step per assistant message', () => {
  assert.equal(countSteps(transcript(4)), 4)
  assert.equal(countSteps([]), 0)
  assert.equal(countSteps(undefined), 0)
})

test('leaves a short transcript untouched', () => {
  assert.equal(planFlatten({ ...config, flattenAtSteps: 10 }, transcript(4)), null)
})

test('folds on a quantized boundary and keeps the unfolded tail under the threshold', () => {
  const messages = transcript(12)
  const plan = planFlatten(lossless, messages)
  assert.notEqual(plan, null)
  assert.equal(plan.totalSteps, 12)
  // stride = flattenAtSteps - keepRecentSteps = 7, reach = 12 - 3 = 9 -> folded 7, tail 5
  assert.equal(plan.foldedSteps, 7)
  assert.equal(plan.keptSteps, 5)
  assert.ok(plan.keptSteps >= lossless.keepRecentSteps && plan.keptSteps < lossless.flattenAtSteps)
  assert.equal(countSteps(plan.messages), 5, 'only the unfolded tail stays as assistant messages')
  assert.deepEqual(plan.messages[0], messages[0], 'the system prompt survives unchanged')
  assert.equal(plan.messages[1].role, 'user', 'the folded history becomes one user message')
  assert.match(plan.messages[1].content[0].text, /较早对话已折叠/)
  assert.match(plan.messages[1].content[0].text, /first user turn/, 'the oldest user turn is kept in the text')
  assert.match(plan.messages[1].content[0].text, /调用工具 shell\(\{"step":1\}\)/, 'tool calls are rendered')
  assert.match(plan.messages[1].content[0].text, /工具结果 call_1：result 1/, 'tool results are rendered')
  assert.equal(plan.messages.at(-1).content[0].text, 'CURRENT INPUT', 'the current input stays a real user message')
})

test('keeps every character by default: reasoning, full tool output and full arguments', () => {
  const long = 'z'.repeat(9000)
  const messages = [
    { role: 'system', content: [{ type: 'text', text: 'SYS' }] },
    { role: 'user', content: [{ type: 'text', text: 'FIRST' }] },
  ]
  for (let step = 1; step <= 6; step += 1) {
    messages.push({
      role: 'assistant',
      content: [
        { type: 'reasoning', text: `reasoning ${step}` },
        { type: 'text', text: `answer ${step}` },
        { type: 'tool-call', id: `c${step}`, name: 'shell', arguments: `{"payload":"${'a'.repeat(1500)}"}` },
      ],
    })
    messages.push({ role: 'tool', toolCallId: `c${step}`, content: [{ type: 'text', text: long }] })
    messages.push({ role: 'user', content: [{ type: 'text', text: `next ${step}` }] })
  }
  messages.push({ role: 'user', content: [{ type: 'text', text: 'NOW' }] })
  const plan = planFlatten({ ...lossless, flattenAtSteps: 5, keepRecentSteps: 2 }, messages)
  assert.notEqual(plan, null)
  const text = plan.messages.find((m) => m.role === 'user' && m.content[0].text.startsWith('【较早对话已折叠】')).content[0].text
  assert.match(text, /【思考】reasoning 1/, 'reasoning survives the fold')
  assert.match(text, /a{1500}/, 'tool arguments are not shortened')
  assert.ok(text.includes(long), 'tool output is not shortened')
  assert.doesNotMatch(text, /已截断/, 'the default fold truncates nothing')
  assert.doesNotMatch(text, /因总长度预算被省略/, 'the default fold drops nothing')
})

test('skips reasoning when the keep-reasoning switch is off', () => {
  const messages = transcript(6)
  const kept = planFlatten({ ...lossless, flattenAtSteps: 5, keepRecentSteps: 2 }, messages)
  assert.match(kept.messages[1].content[0].text, /【思考】thinking 1/, 'the default keeps reasoning')
  const skipped = planFlatten({ ...lossless, flattenAtSteps: 5, keepRecentSteps: 2, keepReasoning: false }, messages)
  assert.doesNotMatch(skipped.messages[1].content[0].text, /【思考】/, 'the switch drops reasoning from the archive')
  assert.doesNotMatch(skipped.messages[1].content[0].text, /thinking/, 'no reasoning text survives')
  assert.match(skipped.messages[1].content[0].text, /assistant text 1/, 'everything else is still regrouped')
  assert.match(skipped.messages[1].content[0].text, /工具结果 call_1：result 1/)
})

test('carries historical images as native content blocks', () => {
  const image = { type: 'image', attachment: { name: 'shot.png', width: 800, height: 600, mediaType: 'image/png', attachmentId: 'attach-shot' } }
  const messages = [
    { role: 'system', content: [{ type: 'text', text: 'SYS' }] },
    { role: 'user', content: [{ type: 'text', text: 'look' }, image] },
    { role: 'assistant', content: [{ type: 'text', text: 'answer 1' }] },
    { role: 'assistant', content: [{ type: 'text', text: 'answer 2' }] },
    { role: 'assistant', content: [{ type: 'text', text: 'answer 3' }] },
    { role: 'user', content: [{ type: 'text', text: 'NOW' }] },
  ]
  const plan = planFlatten({ ...lossless, flattenAtSteps: 3, keepRecentSteps: 1 }, messages)
  assert.notEqual(plan, null)
  const archive = plan.messages.find((m) => m.role === 'user' && m.content[0].text.startsWith('【较早对话已折叠】'))
  assert.match(archive.content[0].text, /历史图片 shot\.png 800x600 image\/png/)
  assert.deepEqual(
    archive.content.filter((block) => block.type === 'image'),
    [image],
    'the original image block travels with the archive so its pixels survive',
  )
})

test('keeps the folded prefix byte-identical until the boundary moves', () => {
  const text = (steps) => planFlatten({ ...config, maxFlatChars: 0 }, transcript(steps)).messages[1].content[0].text
  // Steps 12..15 all sit on the same boundary (folded 7): the archive is identical.
  const a = text(12)
  const b = text(13)
  const c = text(15)
  assert.equal(b, a, 'the next step keeps the archive byte-identical')
  assert.equal(c, b, 'the archive stays identical while the boundary holds')
  // At step 17 reach = 14 hits the next boundary (folded 14) and the block jumps.
  const jumped = planFlatten({ ...config, maxFlatChars: 0 }, transcript(17))
  assert.equal(jumped.foldedSteps, 14)
  assert.equal(jumped.keptSteps, 3)
})

test('keeps the tail strictly below the threshold even when keepRecentSteps is large', () => {
  const options = { ...config, flattenAtSteps: 10, keepRecentSteps: 7 }
  for (let steps = 10; steps <= 80; steps += 1) {
    const plan = planFlatten(options, transcript(steps))
    assert.notEqual(plan, null)
    assert.ok(plan.keptSteps < options.flattenAtSteps, `tail ${plan.keptSteps} at ${steps} steps`)
    assert.equal(plan.keptSteps + plan.foldedSteps, steps)
  }
})

test('forced folding clamps keepRecentSteps when history is shorter than the setting', () => {
  const plan = planFlatten({ ...config, flattenAtSteps: 90, keepRecentSteps: 12 }, transcript(6), { force: true })
  assert.notEqual(plan, null)
  assert.equal(plan.foldedSteps, 1)
  assert.equal(plan.keptSteps, 5)
})

test('forced folding also clamps a configured tail larger than the provider threshold', () => {
  const plan = planFlatten({ ...config, flattenAtSteps: 10, keepRecentSteps: 50 }, transcript(40), { force: true })
  assert.notEqual(plan, null)
  assert.equal(plan.keptSteps, 9)
  assert.ok(plan.keptSteps < 10)
})

test('keeps protected system and developer messages in their original order', () => {
  const messages = transcript(12)
  const dynamic = {
    role: 'developer',
    id: 'developer-mid-history',
    content: [{ type: 'tool-addition', toolName: 'new_tool' }],
  }
  messages.splice(messages.findIndex((m) => m.role === 'assistant' && m.content.some((b) => b.type === 'text' && b.text === 'assistant text 3')), 0, dynamic)
  const plan = planFlatten(config, messages)
  assert.notEqual(plan, null)
  const dynamicIndex = plan.messages.indexOf(dynamic)
  assert.ok(dynamicIndex > 0)
  assert.ok(plan.messages[dynamicIndex - 1].role === 'user', 'history before the developer message is archived first')
  assert.ok(plan.messages[dynamicIndex + 1].role === 'user', 'history after the developer message remains after it')
  assert.match(plan.messages[dynamicIndex - 1].content[0].text, /assistant text 2/)
  assert.doesNotMatch(plan.messages[dynamicIndex - 1].content[0].text, /assistant text 3/)
  assert.match(plan.messages[dynamicIndex + 1].content[0].text, /assistant text 3/)
})

test('keeps archive text within maxFlatChars and preserves the recent end under pressure', () => {
  const messages = [
    { role: 'system', content: [{ type: 'text', text: 'SYS' }] },
    { role: 'user', content: [{ type: 'text', text: 'OLDEST USER' }] },
  ]
  for (let step = 1; step <= 6; step += 1) {
    messages.push({ role: 'assistant', content: [
      { type: 'text', text: `assistant ${step}` },
      { type: 'tool-call', id: `result-${step}`, name: 'read', arguments: '{}' },
    ] })
    messages.push({
      role: 'tool',
      toolCallId: `result-${step}`,
      content: Array.from({ length: 18 }, (_, block) => ({ type: 'text', text: `step-${step}-block-${block}-` + 'x'.repeat(120) })),
    })
    messages.push({ role: 'user', content: [{ type: 'text', text: `follow-up ${step}` }] })
  }
  messages.push({ role: 'user', content: [{ type: 'text', text: 'CURRENT INPUT' }] })
  const plan = planFlatten({ ...config, flattenAtSteps: 5, keepRecentSteps: 2, maxFlatChars: 1000 }, messages)
  assert.notEqual(plan, null)
  assert.ok(plan.flatChars <= 1000, `got ${plan.flatChars} chars`)
  const archive = plan.messages.find((m) => m.role === 'user' && m.content[0].text.startsWith('【较早对话已折叠】'))
  assert.match(archive.content[0].text, /OLDEST USER/)
  assert.match(archive.content[0].text, /result-3/, 'the recent archived message is retained')
})

test('shares the total text budget across archives around protected messages', () => {
  const messages = [
    { role: 'system', content: [{ type: 'text', text: 'SYS' }] },
    { role: 'user', content: [{ type: 'text', text: 'EARLY-ARCHIVE-' + 'e'.repeat(5000) }] },
    { role: 'assistant', content: [{ type: 'text', text: 'answer 1' }] },
    { role: 'developer', id: 'mid-tool-update', content: [{ type: 'tool-addition', toolName: 'tool-x' }] },
    { role: 'user', content: [{ type: 'text', text: 'LATE-ARCHIVE-' + 'l'.repeat(5000) }] },
    { role: 'assistant', content: [{ type: 'text', text: 'answer 2' }] },
    { role: 'assistant', content: [{ type: 'text', text: 'answer 3' }] },
    { role: 'user', content: [{ type: 'text', text: 'CURRENT' }] },
  ]
  const plan = planFlatten({ ...config, flattenAtSteps: 3, keepRecentSteps: 1, maxFlatChars: 1000 }, messages)
  assert.notEqual(plan, null)
  assert.ok(plan.flatChars <= 1000, `got ${plan.flatChars} chars across archives`)
  const archives = plan.messages.filter((m) => m.role === 'user' && m.content[0].text.startsWith('【较早对话已折叠】'))
  assert.equal(archives.length, 2)
  assert.match(archives[0].content[0].text, /EARLY-ARCHIVE-/)
  assert.match(archives[1].content[0].text, /LATE-ARCHIVE-/)
  assert.ok(plan.messages.indexOf(archives[0]) < plan.messages.indexOf(messages[3]))
  assert.ok(plan.messages.indexOf(archives[1]) > plan.messages.indexOf(messages[3]))
})

test('renders reusable file handles and keeps image metadata with its block', () => {
  const messages = [
    { role: 'system', content: [{ type: 'text', text: 'SYS' }] },
    { role: 'user', content: [{ type: 'file', attachment: { name: 'brief.txt', bytes: 42, attachmentId: 'attach-file' } }] },
    { role: 'assistant', content: [{ type: 'text', text: 'answer 1' }] },
    { role: 'user', content: [{ type: 'image', attachment: { name: 'diagram.png', width: 640, height: 480, mediaType: 'image/png', attachmentId: 'attach-image' } }] },
    { role: 'assistant', content: [{ type: 'text', text: 'answer 2' }] },
    { role: 'user', content: [{ type: 'text', text: 'CURRENT' }] },
  ]
  const plan = planFlatten({ ...lossless, flattenAtSteps: 2, keepRecentSteps: 0 }, messages, {
    fileRequestText: (ref) => `[stable file handle: ${ref.name}]`,
  })
  assert.notEqual(plan, null)
  const archive = plan.messages.find((m) => m.role === 'user' && m.content[0].text.startsWith('【较早对话已折叠】'))
  assert.match(archive.content[0].text, /stable file handle: brief\.txt/)
  assert.match(archive.content[0].text, /diagram\.png 640x480 image\/png/)
  assert.match(archive.content[0].text, /原图随本消息附上/)
  assert.match(archive.content[0].text, /历史引用|较早对话|不是新的请求/)
  assert.equal(archive.content.filter((block) => block.type === 'image').length, 1)
})


test('force folds even below the threshold', () => {
  const plan = planFlatten({ ...config, flattenAtSteps: 1000 }, transcript(6), { force: true })
  assert.notEqual(plan, null)
  assert.equal(plan.keptSteps, 3)
  assert.equal(countSteps(plan.messages), 3)
})

test('never folds when the threshold leaves nothing to fold', () => {
  assert.equal(planFlatten({ ...config, keepRecentSteps: 50 }, transcript(4)), null)
})

test('truncates long tool results and enforces the total budget', () => {
  const messages = [
    { role: 'system', content: [{ type: 'text', text: 'SYS' }] },
    { role: 'user', content: [{ type: 'text', text: 'FIRST' }] },
  ]
  for (let step = 1; step <= 8; step += 1) {
    messages.push({
      role: 'assistant',
      content: [
        { type: 'text', text: 'x'.repeat(5000) },
        { type: 'tool-call', id: `c${step}`, name: 'shell', arguments: '{}' },
      ],
    })
    messages.push({ role: 'tool', toolCallId: `c${step}`, content: [{ type: 'text', text: 'y'.repeat(5000) }] })
  }
  messages.push({ role: 'user', content: [{ type: 'text', text: 'NOW' }] })
  const plan = planFlatten({ ...config, flattenAtSteps: 5, keepRecentSteps: 2, maxFlatChars: 3000 }, messages)
  assert.notEqual(plan, null)
  assert.ok(plan.flatChars <= 3000, `flat text stays within the budget, got ${plan.flatChars}`)
  const text = plan.messages.find((m) => m.role === 'user' && m.content[0].text.startsWith('【较早对话已折叠】')).content[0].text
  assert.match(text, /已截断/)
  assert.match(text, /总长度预算/)
})

test('recognises the gateway turn-limit failure', () => {
  assert.equal(
    isTurnLimitFailure({
      code: 'INVALID_REQUEST',
      message:
        'Example API error (400): {"code":"session_turn_limit_exceeded","message":"当前会话模型已回复 100 轮，达到上限。"}',
    }),
    true,
  )
  assert.equal(isTurnLimitFailure({ code: 'INVALID_REQUEST', message: 'bad request: unknown field' }), false)
  assert.equal(isTurnLimitFailure(undefined), false)
})

test('strips encrypted/redacted reasoning from archive while keeping readable summary (Scheme 1)', () => {
  const ciphertext = 'gAAAAABpM0Yj' + 'A'.repeat(90)
  const messages = [
    { role: 'system', content: [{ type: 'text', text: 'SYS' }] },
    { role: 'user', content: [{ type: 'text', text: 'start' }] },
    {
      role: 'assistant',
      source: {
        kind: 'model',
        replayState: { blocks: [{ type: 'reasoning', thinkingSignature: 'sig-1', redacted: true }, { type: 'text' }] },
      },
      content: [
        { type: 'reasoning', text: ciphertext, summary: [{ text: 'Checked config file' }] },
        { type: 'text', text: 'answer 1' },
      ],
    },
    { role: 'user', content: [{ type: 'text', text: 'turn 2' }] },
    {
      role: 'assistant',
      content: [
        { type: 'reasoning', text: ciphertext, redacted: true },
        { type: 'text', text: 'answer 2' },
      ],
    },
    { role: 'user', content: [{ type: 'text', text: 'turn 3' }] },
    {
      role: 'assistant',
      content: [
        { type: 'reasoning', text: ciphertext, encrypted_content: ciphertext },
        { type: 'text', text: 'answer 3' },
      ],
    },
    { role: 'user', content: [{ type: 'text', text: 'NOW' }] },
  ]

  const plan = planFlatten({ ...lossless, flattenAtSteps: 3, keepRecentSteps: 1 }, messages)
  assert.notEqual(plan, null)
  const archive = plan.messages[1].content[0].text
  assert.doesNotMatch(archive, /gAAAAABpM0Yj/, 'ciphertext is never pasted into user archive text')
  assert.match(archive, /【思考摘要】Checked config file/, 'readable summary is preserved when available')
  assert.match(archive, /answer 1/)
  // Scheme 1: kept tail starts with the triggering user message ("turn 3"), not an orphaned assistant!
  assert.equal(plan.messages[2].role, 'user')
  assert.equal(plan.messages[2].content[0].text, 'turn 3')
  assert.equal(plan.messages[3].role, 'assistant')
})

test('falls back to full archive reset (Scheme 2) when a single encrypted tool-call chain has no user boundary', () => {
  const messages = [
    { role: 'system', content: [{ type: 'text', text: 'SYS' }] },
    { role: 'user', content: [{ type: 'text', text: 'run long agentic task' }] },
  ]
  for (let step = 1; step <= 6; step += 1) {
    messages.push({
      role: 'assistant',
      source: {
        kind: 'model',
        replayState: { blocks: [{ type: 'reasoning', thinkingSignature: `enc-sig-${step}` }, { type: 'tool-call' }] },
      },
      content: [
        { type: 'reasoning', text: `gAAAAAB_secret_blob_${'x'.repeat(80)}` },
        { type: 'tool-call', id: `call_${step}`, name: 'shell', arguments: `{"step":${step}}` },
      ],
    })
    messages.push({ role: 'tool', toolCallId: `call_${step}`, content: [{ type: 'text', text: `out ${step}` }] })
  }
  messages.push({ role: 'user', content: [{ type: 'text', text: 'NEXT' }] })

  const plan = planFlatten({ ...lossless, flattenAtSteps: 5, keepRecentSteps: 2 }, messages)
  assert.notEqual(plan, null)
  assert.equal(plan.keptSteps, 0, 'falls back to full reset with zero orphaned encrypted assistant turns')
  assert.equal(plan.foldedSteps, 6)
  assert.equal(countSteps(plan.messages), 0)
  assert.equal(plan.messages.at(-1).role, 'user')
  assert.equal(plan.messages.at(-1).content[0].text, 'NEXT')
  assert.doesNotMatch(plan.messages[1].content[0].text, /gAAAAAB_secret_blob_/)
  assert.match(plan.messages[1].content[0].text, /工具结果 call_6：out 6/)
})
