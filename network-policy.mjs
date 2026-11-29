import crypto from 'node:crypto'

export const NETWORK_ACCESS_READ = 'read'
export const NETWORK_ACCESS_WRITE = 'write'
export const NETWORK_PERMISSION_REQUIRED_EVENT = 'network-permission-required'
export const NETWORK_PERMISSION_RESOLVED_EVENT = 'network-permission-resolved'
export const DEFAULT_NETWORK_PROMPT_TIMEOUT_MS = 120000
export const DEFAULT_NETWORK_DENIAL_COOLDOWN_MS = 30000
export const NETWORK_LIMIT_EXCEEDED_CODE = 'network-limit-exceeded'
export const DEFAULT_NETWORK_MAX_REQUEST_BYTES = 1024 * 1024
export const DEFAULT_NETWORK_MAX_RESPONSE_BYTES = 5 * 1024 * 1024
export const MAX_NETWORK_REQUEST_BYTES = 4 * 1024 * 1024
export const MAX_NETWORK_RESPONSE_BYTES = 32 * 1024 * 1024
export const NETWORK_LIMIT_ENV_VARS = Object.freeze({
 maxRequestBytes: 'CC_NETWORK_MAX_REQUEST_BYTES',
 maxResponseBytes: 'CC_NETWORK_MAX_RESPONSE_BYTES',
})

const READ_METHODS = new Set(['GET', 'HEAD', 'OPTIONS'])

export class NetworkLimitError extends Error {
 constructor(message, details = {}) {
  super(message)
  this.name = 'NetworkLimitError'
  this.code = NETWORK_LIMIT_EXCEEDED_CODE
  this.host = details.host || ''
  this.limit = details.limit === 'response' ? 'response' : 'request'
  this.max = Number.isFinite(details.max) ? details.max : 0
  this.actual = Number.isFinite(details.actual) ? details.actual : null
 }
}

// Parses 1048576, "512kb", "1.5 MiB", "10m" (binary units). Returns null when invalid.
export function parseByteSize(raw) {
 if (typeof raw === 'number') {
  return Number.isFinite(raw) && raw > 0 ? Math.trunc(raw) : null
 }
 const m = /^\s*(\d+(?:\.\d+)?)\s*(b|k|kb|kib|m|mb|mib|g|gb|gib)?\s*$/i.exec(String(raw ?? ''))
 if (!m) {
  return null
 }
 const unit = (m[2] || 'b').toLowerCase()
 const mult = unit.startsWith('g') ? 1024 ** 3 : unit.startsWith('m') ? 1024 ** 2 : unit.startsWith('k') ? 1024 : 1
 const value = Math.trunc(Number(m[1]) * mult)
 return value > 0 ? value : null
}

export function formatByteSize(bytes) {
 const n = Number(bytes)
 if (!Number.isFinite(n) || n < 0) {
  return ''
 }
 if (n >= 1024 ** 2 && n % (1024 ** 2) === 0) {
  return `${n / 1024 ** 2} MiB`
 }
 if (n >= 1024 ** 2) {
  return `${(n / 1024 ** 2).toFixed(1)} MiB`
 }
 if (n >= 1024) {
  return `${Math.round(n / 1024)} KiB`
 }
 return `${n} B`
}

// Default limits: explicit options, then CC_NETWORK_MAX_* env vars, then built-in defaults; always clamped to hard ceilings.
export function resolveNetworkLimitDefaults(options = {}, env = process.env) {
 const pick = (explicit, envName, fallback, ceiling) => {
  const fromOpt = parseByteSize(explicit)
  const fromEnv = parseByteSize(env && env[envName])
  return Math.min(fromOpt ?? fromEnv ?? fallback, ceiling)
 }
 return {
  maxRequestBytes: pick(options.maxRequestBytes, NETWORK_LIMIT_ENV_VARS.maxRequestBytes, DEFAULT_NETWORK_MAX_REQUEST_BYTES, MAX_NETWORK_REQUEST_BYTES),
  maxResponseBytes: pick(options.maxResponseBytes, NETWORK_LIMIT_ENV_VARS.maxResponseBytes, DEFAULT_NETWORK_MAX_RESPONSE_BYTES, MAX_NETWORK_RESPONSE_BYTES),
 }
}

export class NetworkPermissionError extends Error {
 constructor(message, details = {}) {
  super(message)
  this.name = 'NetworkPermissionError'
  this.code = 'network-permission-required'
  this.host = details.host || ''
  this.access = details.access || NETWORK_ACCESS_READ
  this.reason = details.reason || 'not-allowed'
 }
}

export function normalizeNetworkHost(raw) {
 const text = typeof raw === 'string' ? raw.trim() : ''
 if (!text || text.length > 2048) {
  return ''
 }
 let parsed
 try {
  parsed = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `https://${text}`)
 }
 catch {
  return ''
 }
 if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
  return ''
 }
 if (parsed.username || parsed.password || !parsed.hostname) {
  return ''
 }
 if (!/^[a-z0-9.[\]:_-]+$/i.test(parsed.host)) {
  return ''
 }
 return parsed.host.toLowerCase().replace(/\.(?=$|:)/, '')
}

export function classifyNetworkAccess(method) {
 const clean = typeof method === 'string' && method.trim() ? method.trim().toUpperCase() : 'GET'
 return READ_METHODS.has(clean) ? NETWORK_ACCESS_READ : NETWORK_ACCESS_WRITE
}

function describeAccess(access) {
 return access === NETWORK_ACCESS_WRITE ? 'sending data to' : 'reading from'
}

function displayRequestUrl(rawUrl) {
 try {
  const parsed = new URL(String(rawUrl))
  return `${parsed.origin}${parsed.pathname}`
 }
 catch {
  return ''
 }
}

function createMemoryGrantStore() {
 const grants = new Map()
 return {
  listNetworkGrants: () => Array.from(grants.entries())
   .map(([host, g]) => ({ host, ...g }))
   .sort((a, b) => a.host.localeCompare(b.host)),
  getNetworkGrant: host => {
   const g = grants.get(host)
   return g ? { ...g } : null
  },
  setNetworkGrant: (host, grant) => {
   if (!host || !grant || (grant.read !== true && grant.write !== true)) {
    return false
   }
   grants.set(host, {
    read: true,
    write: grant.write === true,
    grantedAt: Date.now(),
    maxRequestBytes: grant.maxRequestBytes ?? null,
    maxResponseBytes: grant.maxResponseBytes ?? null,
   })
   return true
  },
  removeNetworkGrant: host => grants.delete(host),
 }
}

export function createNetworkPolicy(options = {}) {
 const store = options.store && typeof options.store.getNetworkGrant === 'function'
  ? options.store
  : createMemoryGrantStore()
 const eventHub = options.eventHub && typeof options.eventHub.emit === 'function' ? options.eventHub : null
 const promptTimeoutMs = Number.isFinite(Number(options.promptTimeoutMs)) && Number(options.promptTimeoutMs) >= 0
  ? Math.trunc(Number(options.promptTimeoutMs))
  : DEFAULT_NETWORK_PROMPT_TIMEOUT_MS
 const denialCooldownMs = Number.isFinite(Number(options.denialCooldownMs)) && Number(options.denialCooldownMs) >= 0
  ? Math.trunc(Number(options.denialCooldownMs))
  : DEFAULT_NETWORK_DENIAL_COOLDOWN_MS
 const now = typeof options.now === 'function' ? options.now : Date.now
 const defaultLimits = resolveNetworkLimitDefaults(options.limits || {})
 const pending = new Map()
 const pendingByKey = new Map()
 const denials = new Map()

 function effectiveLimits(host) {
  const grant = store.getNetworkGrant(host)
  return {
   maxRequestBytes: Math.min(parseByteSize(grant && grant.maxRequestBytes) ?? defaultLimits.maxRequestBytes, MAX_NETWORK_REQUEST_BYTES),
   maxResponseBytes: Math.min(parseByteSize(grant && grant.maxResponseBytes) ?? defaultLimits.maxResponseBytes, MAX_NETWORK_RESPONSE_BYTES),
  }
 }

 function limitsText(limits) {
  return `${formatByteSize(limits.maxRequestBytes)} per request, ${formatByteSize(limits.maxResponseBytes)} per response`
 }

 function finalizeGrant(host, access, requestBytes) {
  const limits = effectiveLimits(host)
  if (Number.isFinite(requestBytes) && requestBytes > limits.maxRequestBytes) {
   throw new NetworkLimitError(
    `Request to ${host} is ${formatByteSize(requestBytes)}, over the ${formatByteSize(limits.maxRequestBytes)} request limit for this domain. Raise it with: ./cc network limits ${host} --max-request <size>`,
    { host, limit: 'request', max: limits.maxRequestBytes, actual: requestBytes }
   )
  }
  return { host, access, granted: true, ...limits }
 }

 // Normalizes a limit input: undefined keeps the stored value, null/'default' resets it, otherwise a byte size within the ceiling
 function normalizeLimitInput(raw, ceiling, label) {
  if (raw === undefined) {
   return { ok: true, keep: true }
  }
  if (raw === null || raw === 'default') {
   return { ok: true, value: null }
  }
  const parsed = parseByteSize(raw)
  if (parsed === null) {
   return { ok: false, error: `${label} must be a size like 524288, 512kb or 2mb` }
  }
  if (parsed > ceiling) {
   return { ok: false, error: `${label} cannot exceed ${formatByteSize(ceiling)}` }
  }
  return { ok: true, value: parsed }
 }

 function resolveLimitChanges(host, grant) {
  const req = normalizeLimitInput(grant.maxRequestBytes, MAX_NETWORK_REQUEST_BYTES, 'maxRequestBytes')
  if (!req.ok) {
   return req
  }
  const res = normalizeLimitInput(grant.maxResponseBytes, MAX_NETWORK_RESPONSE_BYTES, 'maxResponseBytes')
  if (!res.ok) {
   return res
  }
  const prev = store.getNetworkGrant(host) || {}
  return {
   ok: true,
   maxRequestBytes: req.keep ? (prev.maxRequestBytes ?? null) : req.value,
   maxResponseBytes: res.keep ? (prev.maxResponseBytes ?? null) : res.value,
  }
 }

 function isAllowed(host, access) {
  const grant = store.getNetworkGrant(host)
  if (!grant) {
   return false
  }
  return access === NETWORK_ACCESS_WRITE ? grant.write === true : grant.read === true
 }

 function canPrompt() {
  return Boolean(eventHub) && promptTimeoutMs > 0 &&
   (typeof eventHub.count !== 'function' || eventHub.count() > 0)
 }

 function emitResolved(entry, decision) {
  if (eventHub) {
   eventHub.emit({
    type: NETWORK_PERMISSION_RESOLVED_EVENT,
    requestId: entry.id,
    host: entry.host,
    access: entry.access,
    decision,
   })
  }
 }

 function settle(entry, decision, error = null) {
  if (!pending.has(entry.id)) {
   return
  }
  pending.delete(entry.id)
  pendingByKey.delete(`${entry.host}|${entry.access}`)
  clearTimeout(entry.timer)
  if (decision === 'deny' && denialCooldownMs > 0) {
   denials.set(`${entry.host}|${entry.access}`, now() + denialCooldownMs)
  }
  for (const waiter of entry.waiters) {
   if (error) {
    waiter.reject(error)
   }
   else {
    waiter.resolve({ host: entry.host, access: entry.access, granted: true })
   }
  }
  emitResolved(entry, decision)
 }

 function settleSatisfiedPrompts(host) {
  for (const entry of Array.from(pending.values())) {
   if (entry.host === host && isAllowed(host, entry.access)) {
    settle(entry, 'allow')
   }
  }
 }

 function denyError(host, access, reason) {
  const message = reason === 'denied'
   ? `Network access to ${host} (${access}) was denied`
   : reason === 'timeout'
    ? `Timed out waiting for permission to access ${host} (${access})`
    : `Network access to ${host} (${access}) is not allowed. Approve ${describeAccess(access)} ${host} in the Civil Command browser prompt, or run: ./cc network allow ${host}${access === NETWORK_ACCESS_WRITE ? ' --write' : ''}`
  return new NetworkPermissionError(message, { host, access, reason })
 }

 function allow(rawHost, grant = {}) {
  const host = normalizeNetworkHost(rawHost)
  if (!host) {
   return { ok: false, error: 'A valid host name is required' }
  }
  const write = grant.write === true
  const read = grant.read !== false || write
  const limitChanges = resolveLimitChanges(host, grant)
  if (!limitChanges.ok) {
   return limitChanges
  }
  if (!store.setNetworkGrant(host, {
   read,
   write,
   maxRequestBytes: limitChanges.maxRequestBytes,
   maxResponseBytes: limitChanges.maxResponseBytes,
  })) {
   return { ok: false, error: 'Could not store network grant' }
  }
  denials.delete(`${host}|${NETWORK_ACCESS_READ}`)
  denials.delete(`${host}|${NETWORK_ACCESS_WRITE}`)
  settleSatisfiedPrompts(host)
  return { ok: true, host, read: true, write, ...effectiveLimits(host) }
 }

 function setLimits(rawHost, limits = {}) {
  const host = normalizeNetworkHost(rawHost) || String(rawHost || '').trim().toLowerCase()
  const grant = host ? store.getNetworkGrant(host) : null
  if (!grant) {
   return { ok: false, error: `${host || 'host'} has no network grant; allow it first with ./cc network allow <host>` }
  }
  const changes = resolveLimitChanges(host, limits)
  if (!changes.ok) {
   return changes
  }
  store.setNetworkGrant(host, { read: true, write: grant.write === true, ...changes })
  return { ok: true, host, ...effectiveLimits(host) }
 }

 function list() {
  return store.listNetworkGrants().map(grant => ({
   host: grant.host,
   read: grant.read,
   write: grant.write,
   grantedAt: grant.grantedAt,
   ...effectiveLimits(grant.host),
   customLimits: {
    maxRequestBytes: grant.maxRequestBytes ?? null,
    maxResponseBytes: grant.maxResponseBytes ?? null,
   },
  }))
 }

 function revoke(rawHost) {
  const host = normalizeNetworkHost(rawHost) || String(rawHost || '').trim().toLowerCase()
  if (!host) {
   return { ok: false, error: 'A valid host name is required' }
  }
  return { ok: true, host, removed: Boolean(store.removeNetworkGrant(host)) }
 }

 function decide(requestId, decision) {
  const entry = pending.get(String(requestId || ''))
  if (!entry) {
   return { ok: false, error: 'Unknown or already resolved permission request' }
  }
  if (decision === 'allow') {
   const res = allow(entry.host, { read: true, write: entry.access === NETWORK_ACCESS_WRITE })
   if (!res.ok) {
    return res
   }
   settle(entry, 'allow')
   return { ok: true, host: entry.host, access: entry.access, decision: 'allow' }
  }
  if (decision === 'deny') {
   settle(entry, 'deny', denyError(entry.host, entry.access, 'denied'))
   return { ok: true, host: entry.host, access: entry.access, decision: 'deny' }
  }
  return { ok: false, error: 'decision must be "allow" or "deny"' }
 }

 function listPending() {
  return Array.from(pending.values()).map(entry => ({
   requestId: entry.id,
   host: entry.host,
   access: entry.access,
   method: entry.method,
   url: entry.url,
   source: entry.source,
   createdAt: entry.createdAt,
   limitsText: limitsText(effectiveLimits(entry.host)),
  }))
 }

 async function authorize(request = {}) {
  const rawUrl = typeof request === 'string' ? request : request.url
  const method = typeof request === 'object' && request ? request.method : 'GET'
  const source = typeof request === 'object' && request && typeof request.source === 'string' ? request.source : ''
  const host = normalizeNetworkHost(String(rawUrl ?? ''))
  if (!host) {
   throw new NetworkPermissionError('Network access requires a valid http(s) URL', { host: '', reason: 'invalid-url' })
  }
  const access = classifyNetworkAccess(method)
  const requestBytes = typeof request === 'object' && request && Number.isFinite(request.requestBytes) ? request.requestBytes : null
  if (isAllowed(host, access)) {
   return finalizeGrant(host, access, requestBytes)
  }
  const key = `${host}|${access}`
  const coolUntil = denials.get(key)
  if (coolUntil !== undefined) {
   if (coolUntil > now()) {
    throw denyError(host, access, 'denied')
   }
   denials.delete(key)
  }
  let entry = pendingByKey.get(key)
  if (!entry) {
   if (!canPrompt()) {
    throw denyError(host, access, 'not-allowed')
   }
   entry = {
    id: `np-${crypto.randomBytes(12).toString('hex')}`,
    host,
    access,
    method: String(method || 'GET').toUpperCase(),
    url: displayRequestUrl(rawUrl),
    source,
    createdAt: new Date(now()).toISOString(),
    waiters: [],
    timer: null,
   }
   pending.set(entry.id, entry)
   pendingByKey.set(key, entry)
   entry.timer = setTimeout(() => {
    settle(entry, 'timeout', denyError(host, access, 'timeout'))
   }, promptTimeoutMs)
   if (entry.timer && typeof entry.timer.unref === 'function') {
    entry.timer.unref()
   }
   const promptLimits = effectiveLimits(host)
   eventHub.emit({
    type: NETWORK_PERMISSION_REQUIRED_EVENT,
    requestId: entry.id,
    host,
    access,
    method: entry.method,
    url: entry.url,
    source,
    limits: promptLimits,
    limitsText: limitsText(promptLimits),
   })
  }
  const target = entry
  await new Promise((resolve, reject) => {
   target.waiters.push({ resolve, reject })
  })
  return finalizeGrant(host, access, requestBytes)
 }

 return {
  authorize,
  allow,
  revoke,
  decide,
  isAllowed,
  setLimits,
  effectiveLimits,
  list,
  listPending,
  canPrompt,
 }
}
