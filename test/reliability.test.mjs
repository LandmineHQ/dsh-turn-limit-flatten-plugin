import assert from 'node:assert/strict'
import test from 'node:test'

import { countSteps, planFlatten } from '../flatten.js'

const lossless = {
  flattenAtSteps: 4,
  keepRecentSteps: 2,
  keepReasoning: true,
  maxTextChars: 0,
  maxToolChars: 0,
  maxFlatChars: 0,
}

const text = (value) => ({ type: 'text', text: value })
const human = (value, content = [text(value)]) => ({ role: 'user', source: { kind: 'user' }, content })
const runtime = (value) => ({ role: 'user', source: { kind: 'runtime-context' }, content: [text(value)] })
const assistant = (value, calls = [], extra = []) => ({
  role: 'assistant',
  source: { kind: 'model', provider: 'test-provider', model: 'test-model' },
  content: [text(value), ...extra, ...calls.map((id) => ({ type: 'tool-call', id, name: 'read', arguments: '{"path":"fixture.txt"}' }))],
})
const result = (id, value = 'tool output') => ({ role: 'tool', toolCallId: id, content: [text(value)] })
const image = (id) => ({
  type: 'image',
  attachment: { attachmentId: id, name: `${id}.png`, width: 32, height: 24, mediaType: 'image/png' },
})
const checkpoint = (value) => ({ role: 'user', source: { kind: 'compact-checkpoint' }, content: [text(value)] })
const messageText = (message) => (message.content ?? []).filter((block) => block.type === 'text').map((block) => block.text).join('\n')
const allText = (messages) => messages.map(messageText).join('\n')

function expectPlan(plan) {
  assert.notEqual(plan, null, 'a safe folding plan exists')
  assert.equal(typeof plan.boundaryReason, 'string')
  assert.ok(plan.boundaryReason.length > 0, 'boundary metadata explains how the cut was selected')
  assert.equal(typeof plan.continuationAdded, 'boolean')
  assert.ok(Number.isInteger(plan.omittedImages) && plan.omittedImages >= 0)
  assert.ok(Array.isArray(plan.warnings))
  assert.ok(plan.warnings.every((warning) => typeof warning === 'string'))
  return plan
}

function archivedMessages(plan, original) {
  const originals = new Set(original)
  return plan.messages.filter((message, index) => !originals.has(message) &&
    !(plan.continuationAdded && index === plan.messages.length - 1))
}

function archiveText(plan, original) {
  return allText(archivedMessages(plan, original))
}

function nativePairsAreClosed(messages) {
  const pending = new Set()
  for (const message of messages) {
    if (message.role === 'assistant') {
      for (const block of message.content ?? []) {
        if (block.type !== 'tool-call') continue
        assert.equal(typeof block.id, 'string')
        assert.equal(pending.has(block.id), false, `native call ${block.id} is not already open`)
        pending.add(block.id)
      }
    } else if (message.role === 'tool') {
      assert.equal(pending.delete(message.toolCallId), true, `native result ${message.toolCallId} keeps its call`)
    }
  }
  assert.equal(pending.size, 0, 'no completed interaction is split into an unanswered native call')
}

function freezeDeep(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) freezeDeep(child)
    Object.freeze(value)
  }
  return value
}

/** Deterministic histories include all content kinds whose prefix must remain stable. */
function history(steps) {
  const messages = [
    { role: 'system', content: [text('system contract')] },
    human('request-1'),
  ]
  for (let step = 1; step <= steps; step += 1) {
    if (step === 2) messages.push(human('illustrated context', [text('before cached image'), image('cached-image'), text('after cached image')]))
    if (step === 3) messages.push({ role: 'developer', content: [text('updated tool policy')] })
    if (step === 4) messages.push(checkpoint('an earlier native compact checkpoint'))
    messages.push(assistant(`answer-${step}`, [`call-${step}`]))
    messages.push(result(`call-${step}`, `output-${step}`))
    messages.push(human(`request-${step + 1}`))
  }
  return messages
}

test('compares the complete archived sequence exactly across an unchanged quantized boundary', () => {
  const settings = { ...lossless, flattenAtSteps: 6, keepRecentSteps: 2 }
  const serialized = []
  for (const steps of [6, 7, 9]) {
    const original = history(steps)
    const plan = expectPlan(planFlatten(settings, original))
    assert.equal(plan.foldedSteps, 4)
    assert.equal(plan.keptSteps, steps - 4)
    assert.ok(plan.keptSteps < settings.flattenAtSteps)
    const tailInput = original.find((message) => messageText(message) === 'request-5')
    const tailAt = plan.messages.indexOf(tailInput)
    assert.ok(tailAt > 0, 'the original input that starts the native tail survives')
    const prefix = plan.messages.slice(0, tailAt)
    assert.ok(prefix.some((message) => message.role === 'developer'))
    assert.ok(prefix.some((message) => message.source?.kind === 'compact-checkpoint'))
    assert.equal(prefix.flatMap((message) => message.content).filter((block) => block.type === 'image').length, 1)
    serialized.push(JSON.stringify(prefix))
    nativePairsAreClosed(plan.messages)
  }
  assert.equal(serialized[1], serialized[0], 'all text, images, and protected messages match exactly')
  assert.equal(serialized[2], serialized[0], 'the complete prefix stays fixed as the tail grows')
  assert.equal(expectPlan(planFlatten(settings, history(10))).foldedSteps, 8, 'the next stride advances the boundary')
})

test('moves a native cut past delayed parallel results and archives both sides with the complete call id', () => {
  const a1 = assistant('first output', ['CALL-alpha-7'])
  const a2 = assistant('parallel output', ['CALL-beta-9', 'CALL-gamma-11'])
  const a3 = assistant('output while earlier results are pending')
  const a4 = assistant('safe native output', ['CALL-delta-13'])
  const original = [
    human('inspect the files'), a1, a2,
    result('CALL-gamma-11', 'gamma result first'), a3,
    result('CALL-beta-9', 'beta result second'), result('CALL-alpha-7', 'alpha result last'),
    human('continue the final part'), a4, result('CALL-delta-13', 'delta result'), human('latest input'),
  ]
  for (const force of [false, true]) {
    const plan = expectPlan(planFlatten(lossless, original, { force }))
    assert.equal(plan.foldedSteps, 3, 'the proposed cut after two outputs crosses open calls')
    assert.equal(plan.keptSteps, 1)
    assert.equal(plan.messages.includes(a3), false)
    assert.equal(plan.messages.includes(a4), true)
    nativePairsAreClosed(plan.messages)
    const archive = archiveText(plan, original)
    for (const id of ['CALL-alpha-7', 'CALL-beta-9', 'CALL-gamma-11']) {
      assert.equal(archive.split(id).length - 1, 2, `${id} identifies both its archived call and result`)
    }
    assert.match(archive, /gamma result first/)
    assert.match(archive, /alpha result last/)
  }
})

test('rejects damaged call ids anywhere in a request instead of manufacturing a worse transcript', () => {
  const make = () => [human('task'), assistant('one', ['a']), result('a'), assistant('two', ['b']), result('b'), assistant('three'), assistant('four'), human('now')]
  const cases = [
    ['missing call id', (messages) => { delete messages[1].content.find((block) => block.type === 'tool-call').id }],
    ['duplicate open call id', (messages) => { messages[1].content.push({ type: 'tool-call', id: 'a', name: 'read', arguments: '{}' }) }],
    ['unmatched result', (messages) => { messages[2].toolCallId = 'unknown-call' }],
    ['missing result id', (messages) => { delete messages[4].toolCallId }],
    ['repeated result after the proposed boundary', (messages) => { messages.splice(-1, 0, result('b')) }],
  ]
  for (const [label, damage] of cases) {
    const messages = make()
    damage(messages)
    const before = JSON.stringify(messages)
    assert.equal(planFlatten(lossless, messages), null, label)
    assert.equal(JSON.stringify(messages), before, `${label} is not repaired by mutating the input`)
  }
})

test('declines a fold when every possible native boundary still crosses an unresolved call', () => {
  const messages = [human('task'), assistant('one', ['never-finished']), assistant('two'), assistant('three'), assistant('four')]
  assert.equal(planFlatten(lossless, messages), null)
  assert.equal(planFlatten({ ...lossless, keepRecentSteps: 0 }, messages), null, 'full reset cannot hide an unanswered call')
})

test('preserves an outstanding native tail when its call starts after a closed cut', () => {
  const tail = assistant('still pending', ['unfinished'])
  const messages = [human('task'), assistant('one'), tail]
  const before = JSON.stringify(messages)
  const plan = expectPlan(planFlatten({ ...lossless, flattenAtSteps: 2, keepRecentSteps: 1 }, messages))
  assert.equal(plan.foldedSteps, 1)
  assert.equal(plan.keptSteps, 1)
  assert.equal(plan.messages.at(-1), tail, 'the existing incomplete native tail is unchanged')
  assert.doesNotMatch(archiveText(plan, messages), /unfinished/)
  assert.equal(JSON.stringify(messages), before)
})

test('keeps text and numbered images in source order across user and tool messages', () => {
  const firstImage = image('first')
  const secondImage = image('second')
  const toolImage = image('tool-image')
  const messages = [
    human('illustrated task', [text('BEFORE-FIRST'), firstImage, text('BETWEEN-IMAGES'), secondImage, text('AFTER-SECOND')]),
    assistant('read an illustration', ['image-call']),
    { role: 'tool', toolCallId: 'image-call', content: [text('BEFORE-TOOL-IMAGE'), toolImage, text('AFTER-TOOL-IMAGE')] },
    assistant('done'), human('current request'),
  ]
  const plan = expectPlan(planFlatten({ ...lossless, flattenAtSteps: 2, keepRecentSteps: 0 }, messages))
  const blocks = archivedMessages(plan, messages).flatMap((message) => message.content)
  const images = blocks.filter((block) => block.type === 'image')
  assert.deepEqual(images, [firstImage, secondImage, toolImage])
  const positions = [firstImage, secondImage, toolImage].map((block) => blocks.indexOf(block))
  const between = (from, to) => blocks.slice(from, to).filter((block) => block.type === 'text').map((block) => block.text).join('\n')
  assert.match(between(0, positions[0]), /BEFORE-FIRST/)
  assert.match(between(positions[0] + 1, positions[1]), /BETWEEN-IMAGES/)
  assert.match(between(positions[1] + 1, positions[2]), /AFTER-SECOND[\s\S]*BEFORE-TOOL-IMAGE/)
  assert.match(between(positions[2] + 1, blocks.length), /AFTER-TOOL-IMAGE/)
  const ordinals = [...archiveText(plan, messages).matchAll(/(?:图片|图像)\s*(?:#|编号[：:\s]*)?\s*(\d+)/g)].map((match) => Number(match[1]))
  assert.deepEqual(ordinals, [1, 2, 3], 'image references are numbered in their original order')
  assert.equal(plan.omittedImages, 0)
})

test('keeps offloaded image references without claiming that their pixels are attached', () => {
  const offloaded = { ...image('offloaded-reference'), offloaded: true }
  const messages = [
    human('image context', [text('BEFORE-OFFLOAD'), offloaded, text('AFTER-OFFLOAD')]),
    assistant('one'), assistant('two'), human('current input'),
  ]
  const plan = expectPlan(planFlatten({ ...lossless, flattenAtSteps: 2, keepRecentSteps: 0 }, messages))
  const blocks = archivedMessages(plan, messages).flatMap((message) => message.content)
  const at = blocks.indexOf(offloaded)
  assert.ok(at > 0)
  assert.match(blocks[at - 1].text, /BEFORE-OFFLOAD[\s\S]*原图已卸载，仅保留引用/)
  assert.match(blocks[at + 1].text, /AFTER-OFFLOAD/)
  assert.doesNotMatch(archiveText(plan, messages), /原图随本消息附上/)
  assert.equal(offloaded.offloaded, true)
  assert.equal(plan.omittedImages, 0, 'the original reference itself is retained')
})

test('trims whole image-bearing messages, retains complete smaller units, and reports omitted originals', () => {
  const oversized = image('oversized')
  const retained = image('retained')
  const messages = [
    human('oldest task'), assistant('one'),
    human('large illustration', [text(`LARGE-BEFORE-${'x'.repeat(3000)}`), oversized, text('LARGE-AFTER')]),
    assistant('two'),
    human('small illustration', [text('SMALL-BEFORE'), retained, text('SMALL-AFTER')]),
    assistant('three'), human('current input'),
  ]
  const plan = expectPlan(planFlatten({ ...lossless, flattenAtSteps: 3, keepRecentSteps: 0, maxFlatChars: 1000 }, messages))
  const archive = archivedMessages(plan, messages)
  assert.deepEqual(archive.flatMap((message) => message.content).filter((block) => block.type === 'image'), [retained])
  const rendered = allText(archive)
  assert.match(rendered, /SMALL-BEFORE[\s\S]*SMALL-AFTER/)
  assert.doesNotMatch(rendered, /LARGE-BEFORE|LARGE-AFTER|oversized\.png/)
  assert.match(rendered, /省略/)
  assert.match(rendered, /原图[^\n]*省略|省略[^\n]*原图/)
  assert.equal(plan.omittedImages, 1)
  const retainedOrdinals = [...rendered.matchAll(/(?:图片|图像)\s*(?:#|编号[：:\s]*)?\s*(\d+)/g)].map((match) => Number(match[1]))
  assert.deepEqual(retainedOrdinals, [2], 'omitting the first image does not renumber the retained second image')
  assert.ok(plan.flatChars <= 1000)
})

test('an archive that omits all images never claims those originals are attached', () => {
  const messages = [
    human('large image task', [text('large context '.repeat(500)), image('omitted-everywhere'), text('large tail '.repeat(500))]),
    assistant('one'), assistant('two'), human('current input'),
  ]
  const plan = expectPlan(planFlatten({ ...lossless, flattenAtSteps: 2, keepRecentSteps: 0, maxFlatChars: 180 }, messages))
  const archives = archivedMessages(plan, messages)
  assert.equal(archives.flatMap((message) => message.content).filter((block) => block.type === 'image').length, 0)
  assert.equal(plan.omittedImages, 1)
  const rendered = allText(archives)
  assert.match(rendered, /省略/)
  assert.doesNotMatch(rendered, /原图[^\n]*附上|原图[^\n]*随附/)
})

test('archives readable signed reasoning but preserves only summaries from opaque or redacted reasoning', () => {
  const signed = assistant('signed answer', [], [
    { type: 'reasoning', text: 'READABLE-SIGNED-TEXT', signature: 'plain-signature-token' },
    { type: 'reasoning', text: 'READABLE-REPLAY-SIGNED-TEXT' },
  ])
  signed.source.replayState = { blocks: [{ type: 'text' }, { type: 'reasoning' }, { type: 'reasoning', thinkingSignature: 'replay-signature-token' }] }
  const messages = [
    human('task'), signed,
    assistant('opaque answer', [], [{ type: 'reasoning', text: 'gAAAAAopaque-secret', encrypted_content: 'opaque-payload', summary: [{ text: 'OPAQUE-SUMMARY' }] }]),
    assistant('redacted answer', [], [{ type: 'reasoning', text: 'REDACTED-SECRET', redacted: true, summary: 'REDACTED-SUMMARY' }]),
    human('current input'),
  ]
  const plan = expectPlan(planFlatten({ ...lossless, flattenAtSteps: 3, keepRecentSteps: 0 }, messages))
  const rendered = archiveText(plan, messages)
  assert.match(rendered, /READABLE-SIGNED-TEXT/)
  assert.match(rendered, /READABLE-REPLAY-SIGNED-TEXT/)
  assert.match(rendered, /OPAQUE-SUMMARY/)
  assert.match(rendered, /REDACTED-SUMMARY/)
  assert.doesNotMatch(rendered, /plain-signature-token|replay-signature-token|gAAAAAopaque-secret|opaque-payload|REDACTED-SECRET/)
})

test('a signed native tail aligns to real user input even when runtime context intervenes', () => {
  const a1 = assistant('one')
  const a2 = assistant('two')
  const a3 = assistant('three', [], [{ type: 'reasoning', text: 'signed third reasoning', signature: 'sig-3' }])
  const a4 = assistant('four', [], [{ type: 'reasoning', text: 'signed fourth reasoning', thinkingSignature: 'sig-4' }])
  const nativeInput = human('real input before fourth')
  const nativeContext = runtime('runtime context after real input')
  const messages = [
    human('first task'), a1, human('second input'), a2,
    runtime('producer context is not a user boundary'), a3,
    nativeInput, nativeContext, a4, human('current input'),
  ]
  const plan = expectPlan(planFlatten(lossless, messages))
  assert.equal(plan.foldedSteps, 3)
  assert.equal(plan.keptSteps, 1)
  assert.equal(plan.messages.includes(a3), false)
  const nativeAt = plan.messages.indexOf(nativeInput)
  assert.ok(nativeAt >= 0)
  assert.equal(plan.messages[nativeAt + 1], nativeContext)
  assert.equal(plan.messages[nativeAt + 2], a4)
  assert.match(archiveText(plan, messages), /signed third reasoning/)
})

test('full reset preserves the latest original user batch outside a tiny archive budget and explicitly continues', () => {
  const taskOne = human('LATEST-TASK-ONE', [text(`LATEST-TASK-ONE ${'constraint '.repeat(150)}`), image('current-task-image')])
  const taskTwo = human('LATEST-TASK-TWO')
  const messages = [
    { role: 'system', content: [text('system contract')] },
    human('superseded task'), assistant('old answer'),
    taskOne, runtime('context between submitted inputs'), taskTwo, runtime('context after submitted inputs'),
    assistant('one', ['reset-1']), result('reset-1'),
    assistant('two', ['reset-2']), result('reset-2'),
    assistant('three', ['reset-3']), result('reset-3'),
  ]
  const originalOne = JSON.stringify(taskOne)
  const plan = expectPlan(planFlatten({ ...lossless, keepRecentSteps: 0, maxFlatChars: 1 }, messages))
  assert.equal(plan.keptSteps, 0)
  assert.equal(plan.continuationAdded, true)
  assert.deepEqual(plan.messages.filter((message) => message === taskOne || message === taskTwo), [taskOne, taskTwo])
  assert.equal(plan.messages.find((message) => message === taskOne), taskOne, 'the original user object is reused')
  assert.equal(JSON.stringify(taskOne), originalOne, 'long user text and its image are outside the archive budget')
  assert.equal(plan.messages.filter((message) => message === taskOne).length, 1)
  assert.equal(plan.messages.filter((message) => message === taskTwo).length, 1)
  assert.equal(countSteps(plan.messages), 0)
  assert.equal(plan.messages.some((message) => message.role === 'tool'), false)
  assert.match(messageText(plan.messages.at(-1)), /继续/)
  assert.doesNotMatch(messageText(plan.messages.at(-1)), /reset-[123]|fixture\.txt/)
  assert.ok(plan.flatChars <= 1)
})

test('a long signed tool chain resets safely and continues when the last input is only runtime context', () => {
  const task = human('continue implementing the requested feature')
  const messages = [task]
  for (let index = 1; index <= 4; index += 1) {
    messages.push(assistant(`chain output ${index}`, [`chain-${index}`], [
      { type: 'reasoning', text: `readable chain reasoning ${index}`, signature: `signature-${index}` },
    ]))
    messages.push(result(`chain-${index}`, `chain result ${index}`))
  }
  const trailingContext = runtime('runtime-only tail after tools')
  messages.push(trailingContext)
  const plan = expectPlan(planFlatten({ ...lossless, flattenAtSteps: 3, keepRecentSteps: 1 }, messages))
  assert.equal(plan.keptSteps, 0, 'no user replay boundary exists inside the signed chain')
  assert.equal(plan.continuationAdded, true, 'producer context does not substitute for a new user request')
  assert.equal(plan.messages.filter((message) => message === task).length, 1)
  assert.equal(plan.messages.filter((message) => message === trailingContext).length, 1)
  assert.equal(plan.messages.some((message) => message.role === 'assistant' || message.role === 'tool'), false)
  assert.match(archiveText(plan, messages), /readable chain reasoning 4/)
  assert.match(messageText(plan.messages.at(-1)), /继续/)
})

test('runtime-context messages are never promoted into an original user task during reset', () => {
  const injected = runtime('INJECTED-CONTEXT-NOT-A-HUMAN-TASK')
  const trailing = runtime('TAIL-RUNTIME-CONTEXT')
  const messages = [injected, assistant('one', ['runtime-1']), result('runtime-1'), assistant('two', ['runtime-2']), result('runtime-2'), trailing]
  const plan = expectPlan(planFlatten({ ...lossless, flattenAtSteps: 2, keepRecentSteps: 0 }, messages))
  assert.equal(plan.continuationAdded, true)
  assert.equal(plan.messages.includes(injected), false, 'old producer context is archived rather than reasserted as human input')
  assert.equal(plan.messages.filter((message) => message === trailing).length, 1)
  assert.equal(allText(plan.messages).split('INJECTED-CONTEXT-NOT-A-HUMAN-TASK').length - 1, 1)
  assert.doesNotMatch(archiveText(plan, messages), /用户：INJECTED-CONTEXT-NOT-A-HUMAN-TASK/)
  assert.doesNotMatch(messageText(plan.messages.at(-1)), /INJECTED-CONTEXT-NOT-A-HUMAN-TASK|TAIL-RUNTIME-CONTEXT/)
})

test('preserves genuine or source-less trailing request input and adds no redundant continuation', () => {
  for (const source of [undefined, { kind: 'user' }]) {
    const current = { role: 'user', content: [text('CURRENT-REQUEST')] }
    if (source) current.source = source
    const developer = { role: 'developer', content: [text('post-input developer context')] }
    const context = runtime('post-input runtime context')
    const messages = [
      human('earlier task'), assistant('one', ['tail-1']), result('tail-1'),
      assistant('two', ['tail-2']), result('tail-2'), current, developer, context,
    ]
    const plan = expectPlan(planFlatten({ ...lossless, flattenAtSteps: 2, keepRecentSteps: 0 }, messages))
    assert.equal(plan.continuationAdded, false)
    assert.deepEqual(plan.messages.slice(-3), [current, developer, context])
    assert.equal(plan.messages[plan.messages.length - 3], current)
    assert.equal(plan.messages.at(-1), context)
    assert.equal(plan.messages.filter((message) => message === current).length, 1)
  }
})

test('protects every original compact checkpoint and developer message in order under a tiny budget', () => {
  const system = { role: 'system', content: [text('system prefix')] }
  const first = checkpoint(`CHECKPOINT-ONE ${'exact prior summary '.repeat(80)}`)
  const second = checkpoint(`CHECKPOINT-TWO ${'exact second summary '.repeat(80)}`)
  const third = checkpoint('CHECKPOINT-THREE')
  const developer = { role: 'developer', content: [text('ordered tool update')] }
  const current = human('current input')
  const messages = [
    system, first, human('old task'), assistant('one', ['checkpoint-1']), result('checkpoint-1'),
    developer, second, assistant('two', ['checkpoint-2']), result('checkpoint-2'),
    third, assistant('three', ['checkpoint-3']), result('checkpoint-3'), current,
  ]
  const saved = [first, second, third].map((message) => JSON.stringify(message))
  const plan = expectPlan(planFlatten({ ...lossless, flattenAtSteps: 3, keepRecentSteps: 0, maxFlatChars: 1 }, messages))
  const protectedMessages = [system, first, developer, second, third, current]
  assert.deepEqual(plan.messages.filter((message) => protectedMessages.includes(message)), protectedMessages)
  for (const [index, original] of [first, second, third].entries()) {
    assert.equal(plan.messages.filter((message) => message === original).length, 1)
    assert.equal(JSON.stringify(plan.messages.find((message) => message === original)), saved[index])
    assert.doesNotMatch(archiveText(plan, messages), new RegExp(`CHECKPOINT-${['ONE', 'TWO', 'THREE'][index]}`))
  }
  assert.ok(plan.flatChars <= 1, 'protected checkpoint text does not consume the lossy archive budget')
  assert.ok(plan.warnings.some((warning) => /too small for a complete omission notice/.test(warning)),
    'a budget too small for an archive notice is still observable')
})

test('accepts deeply frozen histories without mutation and reports unsupported blocks explicitly', () => {
  const messages = history(6)
  messages[1].content.push({ type: 'future-content-type', payload: { nested: ['unchanged'] } })
  const originalImage = messages.flatMap((message) => message.content).find((block) => block.type === 'image')
  const before = JSON.stringify(messages)
  freezeDeep(messages)
  const plan = expectPlan(planFlatten(lossless, messages))
  const repeated = expectPlan(planFlatten(lossless, messages))
  assert.equal(JSON.stringify(messages), before)
  assert.equal(JSON.stringify(repeated), JSON.stringify(plan), 'the same frozen input produces the same plan and metadata')
  assert.ok(plan.messages.flatMap((message) => message.content).includes(originalImage), 'original image blocks are reused without mutation')
  assert.ok(plan.warnings.some((warning) => /future-content-type/.test(warning)), 'unrendered content is observable')
  nativePairsAreClosed(plan.messages)
})
