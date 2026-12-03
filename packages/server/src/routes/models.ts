
import { PRESETS } from '../agent'
import { parseAgentDefs, parseStoredAgents, type AgentDef } from '../external'
import { generateText } from 'ai'
import {
  BUILTIN_ENDPOINTS,
  builtinKey,
  customKey,
  customKeyName,
  describeProviders,
  listModels,
  modelPrice,
  parseCustomProviders,
  parseExtraModels,
  parseIdList,
  parseModelCaps,
  parsePrices,
  parseStoredProviders,
  providerKeyNames,
  resolveModel,
  type CustomProviderInput,
  type ModelScope,
  type Role,
} from '../models'
import { ROLES, roleLabel, roleOptions, roleSetting, roleState, SETTABLE_ROLES } from '../roles'
import { discoverModels, fetchBalance } from '../provider-api'
import { catalogFor } from '../provider-catalog'
import type { Api, RouteDeps } from './context'

export function registerModelRoutes(api: Api, { store, external, imageFetch, seal, keysEncrypted, keysFor, savedRoles, defaultModelFor }: RouteDeps): void {
  api.get('/models', async (c) => {
    const user = c.get('user')
    const scope = await keysFor(user.id)
    const models = listModels(scope)
    const defaultModel = await defaultModelFor(user.id, models)
    const providers = []
    for (const p of providerKeyNames()) providers.push({ ...p, hasSavedKey: !!(await store.getSetting(user.id, `key:${p.keyName}`)) })
    // Keys of custom providers are never returned, only whether one is saved.
    const customProviders = scope.custom.map((p) => ({ id: p.id, name: p.name, baseURL: p.baseURL, currency: p.currency ?? '', models: p.models, hasKey: !!scope.key(customKeyName(p.id)) }))
    const userAgents = parseStoredAgents(await store.getSetting(user.id, 'external-agents'))
    return c.json({
      models,
      default: defaultModel ?? null,
      providers,
      providerList: describeProviders(scope),
      customProviders,
      presets: Object.entries(PRESETS).map(([id, p]) => ({ id, label: p.label })),
      externalAgents: external.available(userAgents),
      externalAgentsAll: external.all(userAgents),
      // Saved keys are encrypted at rest only with a working OS keychain.
      keysEncrypted: keysEncrypted(),
    })
  })
  // The model roles: what each job can use, the saved choice ('' = automatic) and what it resolves to now.
  api.get('/model-roles', async (c) => {
    const uid = c.get('user').id
    const scope = await keysFor(uid)
    const saved = await savedRoles(uid)
    const roles = []
    for (const { key, label } of ROLES) {
      const state = await roleState(key, scope, saved, imageFetch)
      roles.push({ key, label, value: saved[key] ?? '', effective: state.effective, options: state.options })
    }
    return c.json({ roles })
  })
  api.get('/settings', async (c) => {
    const uid = c.get('user').id
    // imageModel: the user's explicit choice; '' means automatic.
    return c.json({ preferences: (await store.getSetting(uid, 'preferences')) ?? '', imageModel: (await store.getSetting(uid, 'imageModel')) ?? '' })
  })
  api.put('/settings', async (c) => {
    const body = await c.req.json<{ preferences?: string; model?: string; imageModel?: string; keys?: Record<string, string>; customProviders?: unknown; externalAgents?: unknown; disabledProviders?: unknown; disabledModels?: unknown; extraModels?: unknown; modelPrices?: unknown; modelCaps?: unknown; roles?: unknown }>().catch(() => null)
    if (!body || typeof body !== 'object') return c.json({ error: 'bad request' }, 400)
    const uid = c.get('user').id
    // Validate everything before writing anything.
    let custom: CustomProviderInput[] | null = null
    if (body.customProviders !== undefined) {
      try {
        custom = parseCustomProviders(body.customProviders)
      } catch (err) {
        return c.json({ error: err instanceof Error ? err.message : '自定义提供商的格式不正确' }, 400)
      }
    }
    // Provider switches, added models and prices are validated before anything is written.
    const parsedLists: [string, unknown][] = []
    try {
      if (body.disabledProviders !== undefined) parsedLists.push(['disabled-providers', parseIdList(body.disabledProviders, '停用的提供商')])
      if (body.disabledModels !== undefined) parsedLists.push(['disabled-models', parseIdList(body.disabledModels, '停用的模型')])
      if (body.extraModels !== undefined) parsedLists.push(['extra-models', parseExtraModels(body.extraModels)])
      if (body.modelPrices !== undefined) parsedLists.push(['model-prices', parsePrices(body.modelPrices)])
      if (body.modelCaps !== undefined) parsedLists.push(['model-caps', parseModelCaps(body.modelCaps)])
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : '设置的格式不正确' }, 400)
    }
    let agentList: AgentDef[] | null = null
    if (body.externalAgents !== undefined) {
      try {
        agentList = parseAgentDefs(body.externalAgents)
      } catch (err) {
        return c.json({ error: err instanceof Error ? err.message : '外部 Agent 的格式不正确' }, 400)
      }
    }
    // Role choices are checked against the options the settings will give once this save is applied.
    const current = await keysFor(uid)
    const pending = new Map(parsedLists)
    const allowed = new Set(providerKeyNames().map((p) => p.keyName))
    const keyOverrides = new Map<string, string>()
    for (const [k, v] of Object.entries(body.keys ?? {})) if (allowed.has(k) && typeof v === 'string') keyOverrides.set(k, v.trim())
    for (const p of custom ?? []) if (p.apiKey?.trim()) keyOverrides.set(customKeyName(p.id), p.apiKey.trim())
    const candidate: ModelScope = {
      ...current,
      key: (name) => keyOverrides.get(name) ?? current.key(name),
      custom: custom ?? current.custom,
      caps: pending.has('model-caps') ? (pending.get('model-caps') as ModelScope['caps']) : current.caps,
      disabledProviders: pending.has('disabled-providers') ? new Set(pending.get('disabled-providers') as string[]) : current.disabledProviders,
      disabledModels: pending.has('disabled-models') ? new Set(pending.get('disabled-models') as string[]) : current.disabledModels,
      extra: pending.has('extra-models') ? (pending.get('extra-models') as ModelScope['extra']) : current.extra,
      prices: pending.has('model-prices') ? (pending.get('model-prices') as ModelScope['prices']) : current.prices,
    }
    const roleWrites: [Role, string][] = []
    if (body.roles !== undefined) {
      if (!body.roles || typeof body.roles !== 'object' || Array.isArray(body.roles)) return c.json({ error: '模型角色的格式不正确' }, 400)
      for (const [name, value] of Object.entries(body.roles as Record<string, unknown>)) {
        const role = SETTABLE_ROLES.find((r) => r === name)
        if (!role) return c.json({ error: `不能设置的模型角色「${name}」` }, 400)
        if (typeof value !== 'string') return c.json({ error: '模型角色的格式不正确' }, 400)
        const id = value.trim()
        if (id && !(await roleOptions(role, candidate, imageFetch)).some((o) => o.id === id)) {
          return c.json({ error: `「${id}」不能作为${roleLabel(role)}，请选择列表中的模型` }, 400)
        }
        roleWrites.push([role, id])
      }
    }
    for (const [key, value] of parsedLists) await store.setSetting(uid, key, JSON.stringify(value))
    if (typeof body.preferences === 'string') await store.setSetting(uid, 'preferences', body.preferences)
    if (typeof body.model === 'string') await store.setSetting(uid, 'model', body.model)
    // An empty value clears the choice; the default then falls back to the first available model.
    if (typeof body.imageModel === 'string') await store.setSetting(uid, 'imageModel', body.imageModel.trim().slice(0, 200))
    // An empty role value means automatic.
    for (const [role, id] of roleWrites) await store.setSetting(uid, roleSetting(role), id)
    for (const [k, v] of Object.entries(body.keys ?? {})) {
      // Keys are write-only: they can be replaced or cleared, never read back.
      if (allowed.has(k) && typeof v === 'string') await store.setSetting(uid, `key:${k}`, seal(v.trim()))
    }
    if (custom) {
      // The list is complete: providers left out lose their models and their key.
      const previous = parseStoredProviders(await store.getSetting(uid, 'custom-providers'))
      const kept = new Set(custom.map((p) => p.id))
      for (const p of custom) {
        // A missing or blank key keeps the one already saved.
        const key = p.apiKey?.trim()
        if (key) await store.setSetting(uid, `key:${customKeyName(p.id)}`, seal(key))
      }
      for (const old of previous) {
        if (!kept.has(old.id)) await store.setSetting(uid, `key:${customKeyName(old.id)}`, '')
      }
      await store.setSetting(uid, 'custom-providers', JSON.stringify(custom.map(({ id, name, baseURL, currency, preset, models }) => ({ id, name, baseURL, ...(currency ? { currency } : {}), ...(preset ? { preset } : {}), models }))))
    }
    if (agentList) {
      // The list is complete: agents left out are removed.
      await store.setSetting(uid, 'external-agents', JSON.stringify(agentList))
    }
    return c.json({ ok: true })
  })
  api.get('/usage', async (c) => {
    const uid = c.get('user').id
    const scope = await keysFor(uid)
    // Cost is estimated from the prices the user set on custom models; other models have none.
    const days = (await store.usage(uid)).map((d) => {
      const price = modelPrice(d.model, scope)
      return { ...d, cost: price ? (d.input_tokens * price.input + d.output_tokens * price.output) / 1e6 : null, currency: price?.currency ?? null }
    })
    const totals: Record<string, number> = {}
    for (const d of days) if (d.cost !== null && d.currency) totals[d.currency] = (totals[d.currency] ?? 0) + d.cost
    return c.json({ days, totals, today: await store.tokensToday(uid) })
  })

  // Ready-made provider presets for the "add provider" picker (no secrets).
  api.get('/providers/catalog', (c) => c.json({ catalog: catalogFor() }))

  // Resolves the endpoint and key of a provider: a built-in one by name, or a custom one by id.
  // A draft (unsaved) endpoint and key may be passed so the settings form can test before saving.
  const providerTarget = async (
    uid: string,
    body: { provider?: string; baseURL?: string; apiKey?: string },
  ): Promise<{ baseURL: string; key: string; auth: 'bearer' | 'anthropic' | 'google' } | { error: string }> => {
    const scope = await keysFor(uid)
    const name = body.provider ?? ''
    let baseURL = ''
    let key = body.apiKey?.trim() ?? ''
    let auth: 'bearer' | 'anthropic' | 'google' = 'bearer'
    if (name.startsWith('custom-')) {
      const saved = scope.custom.find((p) => `custom-${p.id}` === name)
      baseURL = (body.baseURL?.trim() || saved?.baseURL) ?? ''
      if (!key) key = customKey(name.slice('custom-'.length), scope) ?? ''
    } else if (name === '') {
      baseURL = body.baseURL?.trim() ?? ''
    } else {
      const ep = BUILTIN_ENDPOINTS[name]
      if (!ep) return { error: '这个提供商不支持查询' }
      baseURL = ep.baseURL
      auth = ep.auth
      if (!key) key = builtinKey(name, scope) ?? ''
    }
    let url: URL
    try {
      url = new URL(baseURL)
    } catch {
      return { error: '请先填写有效的端点地址' }
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return { error: '端点必须是 http(s) 地址' }
    return { baseURL: url.href.replace(/\/+$/, ''), key, auth }
  }
  api.post('/providers/models', async (c) => {
    const body = await c.req.json<{ provider?: string; baseURL?: string; apiKey?: string }>().catch(() => ({}))
    const target = await providerTarget(c.get('user').id, body)
    if ('error' in target) return c.json({ error: target.error }, 400)
    try {
      return c.json({ models: await discoverModels(target.baseURL, target.auth, target.key) })
    } catch (err) {
      return c.json({ error: `获取模型列表失败：${err instanceof Error ? err.message : '未知错误'}` }, 502)
    }
  })
  // Sends a tiny request through the saved configuration, so a wrong key or endpoint shows up before a real run.
  api.post('/providers/test', async (c) => {
    const body = await c.req.json<{ modelId?: string }>().catch(() => ({}) as { modelId?: string })
    if (typeof body.modelId !== 'string' || !body.modelId) return c.json({ error: '请先选择一个模型' }, 400)
    const scope = await keysFor(c.get('user').id)
    const started = Date.now()
    try {
      await generateText({ model: resolveModel(body.modelId, scope), prompt: 'Reply with the single word: ok', maxOutputTokens: 16, abortSignal: AbortSignal.timeout(30_000) })
      return c.json({ ok: true, ms: Date.now() - started })
    } catch (err) {
      return c.json({ ok: false, ms: Date.now() - started, error: err instanceof Error ? err.message.slice(0, 300) : '请求失败' })
    }
  })
  api.post('/providers/balance', async (c) => {
    const body = await c.req.json<{ provider?: string; baseURL?: string; apiKey?: string }>().catch(() => ({}))
    const target = await providerTarget(c.get('user').id, body)
    if ('error' in target) return c.json({ error: target.error }, 400)
    try {
      return c.json(await fetchBalance(target.baseURL, target.key))
    } catch (err) {
      return c.json({ error: `查询余额失败：${err instanceof Error ? err.message : '未知错误'}` }, 502)
    }
  })
}
