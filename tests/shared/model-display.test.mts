import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { Values } from '../../src/core/types.ts'
import { antigravityDisplay } from '../../src/hosts/antigravity/display.ts'
import { claudeDisplay } from '../../src/hosts/claude/display.ts'
import { CodexCollector } from '../../src/hosts/codex/collect.ts'
import { codexDisplay } from '../../src/hosts/codex/display.ts'
import { resolveCodexOptions, type CodexOptions } from '../../src/hosts/codex/options.ts'
import { omoDisplay } from '../../src/hosts/omo/display.ts'
import { effortColor, model } from '../../src/render/fragments/model.ts'
import { render } from '../../src/render/index.ts'
import { context } from '../../src/render/fragments/context.ts'
import { DEFAULTS } from '../../src/options.ts'
import { en } from '../../src/i18n/en.ts'
import { makeTheme } from '../../src/theme/index.ts'
import { PALETTES } from '../../src/theme/palettes.ts'

const defaults = resolveCodexOptions({})
const plain = makeTheme('graphite', true)

function codexInput(v: Values, o: CodexOptions = defaults, t = plain) {
  return { v, display: codexDisplay(v.session), o, l: en, t, now: 0 }
}

test('each palette uses calm at or above the model default or high cutoff', () => {
  const collector = new CodexCollector('/repo', '/home/u')
  collector.start('/repo', 0)
  const v = collector.snapshot()!
  v.session.model = 'gpt-6.1-sol'
  for (const name of Object.keys(PALETTES)) {
    const t = makeTheme(name, false)
    for (const [effort, defaultEffort, color] of [
      ['low', 'low', t.rgb.calm], ['medium', 'medium', t.rgb.calm], ['high', 'xhigh', t.rgb.alert],
      ['low', 'medium', t.rgb.alert], ['HIGH', 'medium', t.rgb.calm], ['ultra', 'max', t.rgb.calm],
      ['medium', undefined, t.rgb.alert], ['high', undefined, t.rgb.calm],
      ['xhigh', undefined, t.rgb.calm], ['max', undefined, t.rgb.calm], ['ultra', undefined, t.rgb.calm],
      ['odd', 'medium', t.rgb.alert], [4096, 'medium', t.rgb.alert],
    ] as const) {
      assert.deepEqual(effortColor(t, effort, defaultEffort), color, `${name}: ${effort} with default ${defaultEffort}`)
      v.session.effort = effort
      v.session.defaultEffort = defaultEffort
      assert.equal(model(codexInput(v, defaults, t)),
        t.paint('label', 'sol:') + t.paint(color, String(effort).toLowerCase()))
    }
  }
})

test('Codex short names retain full IDs internally and preserve unfamiliar model IDs', () => {
  const collector = new CodexCollector('/repo', '/home/u')
  collector.start('/repo', 0)
  const v = collector.snapshot()!
  v.session.effort = 'xhigh'
  for (const [id, short] of [
    ['gpt-6-astra', 'astra'], ['gpt-6.1-sol', 'sol'], ['gpt-6-sol', 'sol'],
    ['gpt-6.1-terra', 'terra'], ['gpt-6-luna', 'luna'],
    ['gpt-4o', 'gpt-4o'], ['vendor/gpt-6.1-sol', 'vendor/gpt-6.1-sol'], ['custom-sol', 'custom-sol'],
  ]) {
    v.session.model = id
    assert.equal(model(codexInput(v)), short + ':xhigh')
    assert.equal(v.session.model, id)
  }
  v.session.model = 'gpt-6.1-sol'
  assert.deepEqual(resolveCodexOptions({ codexShortModel: false }), defaults)
  assert.equal(model(codexInput(v, { ...defaults, effort: false })), 'sol')
  Object.assign(v.session.counts, { tools: 7, agents: 2, skills: 3 })
  const oldOptions = resolveCodexOptions({ codexAgentCounts: false, codexSkillCounts: false })
  assert.deepEqual(oldOptions, defaults)
  assert.match(render(codexInput(v, oldOptions)), /🔧7 🤖2 ⚡3/)
  assert.doesNotMatch(render(codexInput(v, { ...defaults, callCounts: false })), /🔧|🤖|⚡/)
  assert.equal(context(codexInput(v)), 'ctx:0%')
  v.session.contextPercent = 0
  assert.equal(context(codexInput(v)), 'ctx:0%')
})

test('Fast mode stays beside the model when effort is hidden or unavailable', () => {
  const collector = new CodexCollector('/repo', '/home/u')
  collector.start('/repo', 0)
  const v = collector.snapshot()!
  v.session.model = 'gpt-6.1-sol'; v.session.effort = 'max'
  v.session.defaultEffort = 'low'
  assert.equal(model(codexInput(v)), 'sol:max')
  v.session.fast = true
  assert.equal(model(codexInput(v)), 'sol:max(fast)')
  assert.equal(model(codexInput(v, { ...defaults, effort: false })), 'sol(fast)')
  const t = makeTheme('graphite', false)
  assert.equal(model(codexInput(v, defaults, t)), t.paint('label', 'sol:') + t.paint(t.rgb.calm, 'max') + t.paint('detail', '(fast)'))
  assert.equal(model(codexInput(v, { ...defaults, effort: false }, t)), t.paint('label', 'sol') + t.paint('detail', '(fast)'))
  v.session.effort = undefined
  assert.equal(model(codexInput(v)), 'sol(fast)')
  v.session.fast = false
  assert.equal(model(codexInput(v)), 'sol')
  v.session.model = undefined
  assert.equal(model(codexInput(v)), null)
})

test('OmO shortens known families, keeps variants and preserves unrecognized IDs', () => {
  const collector = new CodexCollector('/repo', '/home/u')
  collector.start('/repo', 0)
  const v = collector.snapshot()!
  v.session.effort = 'high'
  const input = () => ({ v, display: omoDisplay(v.session), o: DEFAULTS, l: en, t: plain, now: 0 })
  for (const [id, name] of [
    ['claude-fable-5', 'fable'], ['claude-opus-5-5', 'opus'],
    ['claude-3-7-sonnet', 'sonnet'], ['claude-haiku-4-5', 'haiku'],
    ['gpt-6.1-sol', 'sol'], ['gpt-6-terra', 'terra'], ['gpt-6-luna', 'luna'],
    ['gpt-6-astra', 'astra'], ['gemini-4-argon', 'argon'],
    ['sol-6.1', 'sol'], ['GLM-5.1', 'glm'], ['k3', 'kimi'],
    ['k3.1-pro', 'kimi'], ['kimi-for-coding', 'kimi'], ['kimi-k3', 'kimi'],
    ['grok-4.1', 'grok'], ['deepseek-v4', 'deepseek'], ['MiniMax-M3', 'minimax'],
    ['deepseek-flash', 'deepseek'], ['deepseek/deepseek-v4-flash', 'deepseek'],
    ['deepseek-v4.1-flash', 'deepseek'], ['deepseek/deepseek-v4-pro', 'deepseek-pro'],
    ['qwen3.7-max', 'qwen-max'], ['qwen3.7-plus', 'qwen-plus'], ['qwen3.5-coder', 'qwen-coder'],
    ['google/gemini-2.5-flash-lite', 'gemini-flash-lite'], ['gemini-4-pro', 'gemini-pro'],
    ['gemini-4-neon', 'neon'], ['claude-3-7-sonnet@20250219', 'sonnet'],
    ['meta-llama/llama-4-maverick', 'llama-maverick'],
    ['openai-gpt-56-sol', 'sol'], ['openai-gpt-56-sol-pro', 'sol-pro'],
    ['us.amazon.nova-pro-v1:0', 'nova-pro'], ['us.meta.llama4-scout-17b-instruct-v1:0', 'llama-scout'],
    ['us.anthropic.claude-opus-4-5-20251101-v1:0', 'opus'], ['global.moonshotai.kimi-k3', 'kimi'],
    ['vendor/glm-5', 'glm'], ['o3', 'o3'], ['o4-mini', 'o4-mini'],
    ['custom-sol', 'custom-sol'], ['vendor/Custom-Model-v2', 'vendor/Custom-Model-v2'],
    ['vendor/Custom-Model-fast-api', 'vendor/Custom-Model-fast-api'],
  ] as const) {
    v.session.model = id
    assert.equal(model(input()), `${name}:high`, id)
    assert.equal(v.session.model, id)
  }
  v.session.model = undefined
  assert.equal(model(input()), null)
})

test('OmO speed suffixes follow effort and stay visible when effort is hidden', () => {
  const collector = new CodexCollector('/repo', '/home/u')
  collector.start('/repo', 0)
  const v = collector.snapshot()!
  const input = () => ({ v, display: omoDisplay(v.session), o: DEFAULTS, l: en, t: plain, now: 0 })
  for (const [id, name, speed] of [
    ['gpt-6.1-sol-fast', 'sol', 'fast'],
    ['claude-fable-5-ultrafast', 'fable', 'ultrafast'],
    ['k3.1-pro-highspeed', 'kimi', 'fast'],
    ['kimi-k3-fast-api', 'kimi', 'fast'],
    ['GLM-5-FAST', 'glm', 'fast'],
    ['deepseek/deepseek-v4.1-flash-ultrafast', 'deepseek', 'ultrafast'],
    ['vendor/Custom-Model-fast', 'vendor/Custom-Model', 'fast'],
  ]) {
    v.session.model = id
    v.session.effort = 'high'
    assert.equal(model(input()), `${name}:high(${speed})`)
    assert.equal(model({ ...input(), o: { ...DEFAULTS, effort: false } }), `${name}(${speed})`)
    v.session.effort = 'off'
    assert.equal(model(input()), `${name}:off(${speed})`)
    v.session.effort = undefined
    assert.equal(model(input()), `${name}(${speed})`)
  }
  v.session.model = 'gpt-6.1-sol-ultrafast'
  v.session.effort = 'high'
  v.session.defaultEffort = 'high'
  v.session.fast = true
  const t = makeTheme('graphite', false)
  assert.equal(model({ ...input(), t }),
    t.paint('label', 'sol:') + t.paint(t.rgb.calm, 'high') + t.paint('detail', '(ultrafast)'))
  v.session.fast = false
  v.session.effort = 'high'
  for (const id of ['-fast', 'vendor/-fast', 'foo -fast']) {
    v.session.model = id
    assert.equal(model(input()), `${id}:high`, id)
  }
  for (const [display, id, name] of [
    [codexDisplay, 'gpt-6.1-sol-fast', 'gpt-6.1-sol-fast'],
    [antigravityDisplay, 'gemini-4-pro-fast', 'pro-fast'],
  ] as const) {
    v.session.model = id
    const other = () => ({ ...input(), display: display(v.session) })
    assert.equal(model(other()), `${name}:high`)
    v.session.fast = true
    assert.equal(model(other()), `${name}:high(fast)`)
    v.session.fast = false
  }
})

test('Claude speed suffixes follow effort, strip [1m], and skip opaque ARNs', () => {
  const collector = new CodexCollector('/repo', '/home/u')
  collector.start('/repo', 0)
  const v = collector.snapshot()!
  const input = () => ({ v, display: claudeDisplay(v.session), o: DEFAULTS, l: en, t: plain, now: 0 })
  for (const [id, name, speed] of [
    ['kimi-k3.1-pro-highspeed', 'kimi', 'fast'],
    ['kimi-k3.1-pro-highspeed[1m]', 'kimi', 'fast'],
    ['k3.1-pro-highspeed', 'kimi', 'fast'],
    ['moonshotai/kimi-k3.1-pro-highspeed[1m]', 'kimi', 'fast'],
    ['global.moonshotai.kimi-k3.1-pro-highspeed', 'kimi', 'fast'],
    ['kimi-k3-fast-api', 'kimi', 'fast'],
    ['kimi-k3-fast-api[1m]', 'kimi', 'fast'],
    ['claude-opus-5-5-fast', 'opus', 'fast'],
    ['claude-opus-5-5-fast[1m]', 'opus', 'fast'],
    ['claude-fable-5-ultrafast', 'fable', 'ultrafast'],
    ['gpt-6.1-sol-fast[1m]', 'sol', 'fast'],
    ['GLM-5-FAST', 'glm', 'fast'],
    ['deepseek/deepseek-v4.1-flash-ultrafast', 'deepseek', 'ultrafast'],
    ['vendor/Custom-Model-fast[1m]', 'vendor/Custom-Model', 'fast'],
    ['arn:aws:bedrock:us-east-1::foundation-model/moonshotai.kimi-k3.1-pro-highspeed', 'kimi', 'fast'],
  ] as const) {
    v.session.model = id
    v.session.effort = 'high'
    assert.equal(model(input()), `${name}:high(${speed})`, id)
    assert.equal(model({ ...input(), o: { ...DEFAULTS, effort: false } }), `${name}(${speed})`, id)
    v.session.effort = undefined
    assert.equal(model(input()), `${name}(${speed})`, id)
    assert.equal(v.session.model, id)
  }

  const t = makeTheme('graphite', false)
  v.session.model = 'kimi-k3.1-pro-highspeed'
  v.session.effort = undefined
  assert.equal(model({ ...input(), t }), t.paint('label', 'kimi') + t.paint('detail', '(fast)'))

  v.session.model = 'claude-fable-5-ultrafast'
  v.session.effort = 'high'
  v.session.defaultEffort = 'high'
  v.session.fast = true
  assert.equal(model({ ...input(), t }),
    t.paint('label', 'fable:') + t.paint(t.rgb.calm, 'high') + t.paint('detail', '(ultrafast)'))
  v.session.fast = false

  v.session.effort = 'high'
  for (const [id, name] of [
    ['vendor/Custom-Model-fast-api', 'vendor/Custom-Model-fast-api'],
    ['-fast', '-fast'],
    ['vendor/-fast', 'vendor/-fast'],
    ['foo -fast', 'foo -fast'],
  ] as const) {
    v.session.model = id
    assert.equal(model(input()), `${name}:high`, id)
  }

  v.session.model = 'arn:aws:bedrock:us-east-1:1:application-inference-profile/my-fast'
  assert.equal(model(input()), 'bedrock:high')
  v.session.fast = true
  assert.equal(model(input()), 'bedrock:high(fast)')
  v.session.fast = false
})

test('Claude shortens known Claude and third-party families, strips [1m], and preserves unrecognized IDs', () => {
  const collector = new CodexCollector('/repo', '/home/u')
  collector.start('/repo', 0)
  const v = collector.snapshot()!
  v.session.effort = 'high'
  const input = () => ({ v, display: claudeDisplay(v.session), o: DEFAULTS, l: en, t: plain, now: 0 })
  for (const [id, name] of [
    // Official Claude forms
    ['claude-opus-5-5[1m]', 'opus'], ['claude-opus-4-7[1M]', 'opus'], ['claude-sonnet-4-6[1m]', 'sonnet'],
    ['claude-fable-5-2', 'fable'], ['claude-haiku-4-5-20251001', 'haiku'],
    ['claude-3-5-sonnet-20241022', 'sonnet'], ['claude-3-7-sonnet@20250219', 'sonnet'],
    ['claude-opus-4-6@20260205', 'opus'], ['Claude Opus 5.5', 'opus'],
    ['Claude Opus 4.6 (1M context)', 'opus'], ['Claude 3.7 Sonnet', 'sonnet'],
    ['Opus 4.6 (1M context)', 'opus'], ['Opus (1M context)', 'opus'], ['Opus 4.6', 'opus'],
    ['opus[1m]', 'opus'], ['sonnet[1m]', 'sonnet'], ['OPUS[1m]', 'opus'],
    ['claude-future-6', 'future'], ['claude-v2:1', 'claude-v2:1'], ['claude-2.1', 'claude-2.1'],
    ['us.anthropic.claude-opus-4-6-v1:0[1m]', 'opus'], ['global.anthropic.claude-sonnet-4-6-v1:0', 'sonnet'],
    ['anthropic/claude-opus-5-5[1m]', 'opus'],
    ['arn:aws:bedrock:us-east-1:1:application-inference-profile/x', 'bedrock'],
    ['arn:aws:bedrock:us-east-1:1:application-inference-profile/x[1m]', 'bedrock'],
    ['arn:aws:bedrock:us-east-1::foundation-model/anthropic.claude-opus-4-6-v1:0', 'opus'],
    ['claude-proxy/gemini-4-neon[1m]', 'neon'],
    // Gemini
    ['gemini-4-neon[1m]', 'neon'], ['gemini-4-neon', 'neon'],
    ['gemini-4-carbon[1m]', 'carbon'], ['gemini-4-argon', 'argon'], ['gemini-4-hydrogen', 'hydrogen'],
    ['google/gemini-4-neon[1m]', 'neon'], ['gemini-4-neon-preview-11-2026', 'neon'],
    ['gemini-4-neon-001', 'neon'], ['gemini-4-neon@20261101', 'neon'], ['Gemini 4 Neon', 'neon'],
    ['projects/p/locations/global/publishers/google/models/gemini-4-neon', 'neon'],
    ['gemini-4-pro[1m]', 'gemini-pro'], ['gemini-3.8-flash', 'gemini-flash'],
    ['gemini-2.5-pro-preview-05-06', 'gemini-pro'], ['gemini-2.5-pro-exp-03-25', 'gemini-pro'],
    ['gemini-2.5-pro-001', 'gemini-pro'], ['gemini-2.5-flash-lite-preview-06-17', 'gemini-flash-lite'],
    ['google/gemini-2.5-flash-lite[1m]', 'gemini-flash-lite'],
    ['Gemini 2.5 Flash Lite', 'gemini-flash-lite'], ['gemini-flash-latest', 'gemini-flash'],
    ['gemini-2.5-flash-image', 'gemini-2.5-flash-image'], ['gemini-4-neon-xhigh[1m]', 'gemini-4-neon-xhigh'],
    // GPT / OpenAI
    ['gpt-6.1-sol[1m]', 'sol'], ['gpt-6-terra', 'terra'], ['gpt-6-luna', 'luna'], ['gpt-6-astra', 'astra'],
    ['openai-gpt-56-sol-pro', 'sol-pro'], ['openai/gpt-6.1-sol[1m]', 'sol'],
    ['gpt-6.1-sol-2026-11-01', 'sol'], ['sol-6.1', 'sol'],
    ['gpt-4o', 'gpt-4o'], ['gpt-4o[1m]', 'gpt-4o'], ['gpt-4o-mini', 'gpt-4o-mini'],
    ['gpt-5.4', 'gpt-5.4'], ['gpt-oss-120b', 'gpt-oss-120b'],
    ['o3', 'o3'], ['o4-mini', 'o4-mini'], ['openai/o4-mini', 'openai/o4-mini'],
    // Kimi
    ['kimi-for-coding', 'kimi'], ['kimi-k3[1m]', 'kimi'], ['k3', 'kimi'], ['k3.1-pro', 'kimi'], ['k2.5', 'kimi'],
    ['kimi-k2-0905-preview', 'kimi'], ['moonshotai/kimi-k3', 'kimi'], ['global.moonshotai.kimi-k3', 'kimi'],
    ['kimi-k2-thinking', 'kimi-k2-thinking'],
    // DeepSeek
    ['deepseek-v4', 'deepseek'], ['deepseek-v4-flash', 'deepseek'], ['deepseek-v4.1-flash', 'deepseek'],
    ['deepseek-v4-pro[1m]', 'deepseek-pro'], ['deepseek/deepseek-v4-pro', 'deepseek-pro'],
    ['deepseek-chat', 'deepseek-chat'], ['deepseek-reasoner', 'deepseek-reasoner'],
    ['deepseek-v3-0324', 'deepseek'], ['deepseek-v3.2-exp', 'deepseek'], ['deepseek-r1', 'deepseek-r1'],
    // Qwen
    ['qwen3.7-max', 'qwen-max'], ['qwen3.7-plus', 'qwen-plus'], ['qwen3.5-coder[1m]', 'qwen-coder'],
    ['qwen-3-coder', 'qwen-coder'], ['qwen/qwen3.7-max', 'qwen-max'], ['qwen3-max-2025-09-23', 'qwen-max'],
    ['qwen3-235b-a22b', 'qwen3-235b-a22b'],
    // GLM
    ['GLM-5.1', 'glm'], ['glm-5-turbo', 'glm-turbo'], ['glm-4.7-flash', 'glm-flash'],
    ['z-ai/glm-5', 'glm'], ['zai/glm-5.1[1m]', 'glm'], ['glm-4.5-air', 'glm-4.5-air'],
    // MiniMax
    ['MiniMax-M3', 'minimax'], ['MiniMax-M3-flash', 'minimax-flash'], ['minimax/MiniMax-M3[1m]', 'minimax'],
    // Grok
    ['grok-4.1', 'grok'], ['x-ai/grok-4.1', 'grok'],
    // Nova & Llama
    ['us.amazon.nova-pro-v1:0', 'nova-pro'], ['us.meta.llama4-scout-17b-instruct-v1:0', 'llama-scout'],
    ['meta-llama/llama-4-maverick', 'llama-maverick'],
    ['meta-llama/llama-4-scout-17b-16e-instruct', 'llama-scout'],
    // Custom / unrecognized
    ['custom-sol', 'custom-sol'], ['vendor/Custom-Model-v2[1m]', 'vendor/Custom-Model-v2'],
    ['my-gateway/foo-bar-baz', 'my-gateway/foo-bar-baz'],
  ] as const) {
    v.session.model = id
    assert.equal(model(input()), `${name}:high`, id)
    assert.equal(v.session.model, id)
  }
  v.session.model = '[1m]'
  assert.equal(model(input()), null)
  v.session.model = undefined
  assert.equal(model(input()), null)
})
