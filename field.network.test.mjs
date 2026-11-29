import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { createLaneProxyFetch } from './agent-api.mjs'
import { httpKV } from './data.mjs'
import { createAgentEventHub } from './event-hub.mjs'
import { createDataProxyHandler, createFileBackedServerSecretStore } from './data-proxy.mjs'
import {
 NETWORK_PERMISSION_REQUIRED_EVENT,
 NETWORK_PERMISSION_RESOLVED_EVENT,
 DEFAULT_NETWORK_MAX_REQUEST_BYTES,
 DEFAULT_NETWORK_MAX_RESPONSE_BYTES,
 MAX_NETWORK_REQUEST_BYTES,
 MAX_NETWORK_RESPONSE_BYTES,
 NetworkLimitError,
 NetworkPermissionError,
 classifyNetworkAccess,
 createNetworkPolicy,
 formatByteSize,
 normalizeNetworkHost,
 parseByteSize,
 resolveNetworkLimitDefaults,
} from './network-policy.mjs'
import {
 OUTPUT_RPC_METHODS,
 buildSandboxedOutputSrcdoc,
 createSafeExternalFetch,
 validateOutputFrameMessage,
 validateOutputRpcRequest,
} from './sandbox.mjs'
import { createServerSecretStore } from './storage.mjs'

const tick = () => new Promise(resolve => setImmediate(resolve))

test('network policy normalizes hosts, classifies read/write access, and fails closed without a browser to prompt', async () => {
 assert.equal(normalizeNetworkHost('https://TagMe.in/seek?channel=x'), 'tagme.in')
 assert.equal(normalizeNetworkHost('tagme.in.'), 'tagme.in')
 assert.equal(normalizeNetworkHost('http://example.test:8081/a'), 'example.test:8081')
 assert.equal(normalizeNetworkHost('https://example.test:443/a'), 'example.test')
 assert.equal(normalizeNetworkHost('https://user:pw@example.test/'), '')
 assert.equal(normalizeNetworkHost('ftp://example.test/'), '')
 assert.equal(normalizeNetworkHost(''), '')
 assert.equal(normalizeNetworkHost('exa mple.test'), '')

 for (const method of ['GET', 'get', 'HEAD', 'OPTIONS', undefined, '']) {
  assert.equal(classifyNetworkAccess(method), 'read', String(method))
 }
 for (const method of ['POST', 'PUT', 'PATCH', 'DELETE', 'purge']) {
  assert.equal(classifyNetworkAccess(method), 'write', method)
 }

 const policy = createNetworkPolicy({ store: null, eventHub: null })
 await assert.rejects(
  () => policy.authorize({ url: 'https://tagme.in/seek', method: 'GET' }),
  err => err instanceof NetworkPermissionError &&
   err.code === 'network-permission-required' &&
   err.host === 'tagme.in' &&
   err.access === 'read' &&
   /\.\/cc network allow tagme\.in/.test(err.message)
 )
 await assert.rejects(
  () => policy.authorize({ url: 'not a url', method: 'GET' }),
  err => err.code === 'network-permission-required' && err.reason === 'invalid-url'
 )

 // read grant does not allow writes; write grant implies read; grants are per host
 assert.equal(policy.allow('tagme.in').ok, true)
 assert.equal((await policy.authorize({ url: 'https://tagme.in/seek', method: 'GET' })).granted, true)
 await assert.rejects(
  () => policy.authorize({ url: 'https://tagme.in/send', method: 'POST' }),
  err => err.access === 'write' && /--write/.test(err.message)
 )
 await assert.rejects(() => policy.authorize({ url: 'https://other.example.test/', method: 'GET' }), /not allowed/)
 assert.equal(policy.allow('tagme.in', { write: true }).ok, true)
 assert.equal((await policy.authorize({ url: 'https://tagme.in/send', method: 'POST' })).granted, true)
 assert.deepEqual(policy.list().map(g => [g.host, g.read, g.write]), [['tagme.in', true, true]])

 assert.equal(policy.revoke('https://tagme.in/anything').removed, true)
 await assert.rejects(() => policy.authorize({ url: 'https://tagme.in/seek' }), /not allowed/)
 assert.equal(policy.allow('').ok, false)
 assert.equal(policy.allow('ftp://bad').ok, false)
})

test('network grants persist in the server-only secret store file (0600) and survive restart', async () => {
 const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cc-network-store-'))
 const file = path.join(tmpDir, 'vault-secrets.json')
 try {
  const storeA = createFileBackedServerSecretStore({ filePath: file, useEnv: false })
  const policyA = createNetworkPolicy({ store: storeA, eventHub: null })
  policyA.allow('tagme.in', { write: true })
  policyA.allow('api.example.test')

  const stat = await fs.stat(file)
  assert.equal(stat.mode & 0o777, 0o600)
  const raw = JSON.parse(await fs.readFile(file, 'utf8'))
  assert.equal(raw.networkGrants['tagme.in'].write, true)
  assert.equal(raw.networkGrants['api.example.test'].write, false)

  const storeB = createFileBackedServerSecretStore({ filePath: file, useEnv: false })
  const policyB = createNetworkPolicy({ store: storeB, eventHub: null })
  assert.deepEqual(policyB.list().map(g => [g.host, g.read, g.write]), [
   ['api.example.test', true, false],
   ['tagme.in', true, true],
  ])
  assert.equal((await policyB.authorize({ url: 'https://tagme.in/send', method: 'POST' })).granted, true)
  policyB.revoke('tagme.in')
  const storeC = createFileBackedServerSecretStore({ filePath: file, useEnv: false })
  assert.deepEqual(createNetworkPolicy({ store: storeC, eventHub: null }).list().map(g => g.host), ['api.example.test'])
 }
 finally {
  await fs.rm(tmpDir, { recursive: true, force: true })
 }
})

test('network permission prompts: one deduplicated prompt per domain/access, allow/deny/timeout, resolved events, denial cooldown', async () => {
 const hub = createAgentEventHub()
 const events = []
 hub.subscribe(ev => events.push(ev))
 const store = createServerSecretStore({ useEnv: false })
 const policy = createNetworkPolicy({ store, eventHub: hub, promptTimeoutMs: 5000, denialCooldownMs: 60000 })

 // Concurrent requests to one domain share a single prompt
 const a = policy.authorize({ url: 'https://tagme.in/seek?channel=secret-token', method: 'GET', source: 'view' })
 const b = policy.authorize({ url: 'https://tagme.in/news', method: 'GET' })
 await tick()
 const prompts = events.filter(ev => ev.type === NETWORK_PERMISSION_REQUIRED_EVENT)
 assert.equal(prompts.length, 1)
 assert.equal(prompts[0].host, 'tagme.in')
 assert.equal(prompts[0].access, 'read')
 assert.equal(prompts[0].method, 'GET')
 assert.equal(prompts[0].url, 'https://tagme.in/seek', 'prompt URL must not leak the query string')
 assert.equal(prompts[0].source, 'view')
 assert.equal(policy.listPending().length, 1)

 assert.equal(policy.decide('np-unknown', 'allow').ok, false)
 assert.equal(policy.decide(prompts[0].requestId, 'maybe').ok, false)
 const allowed = policy.decide(prompts[0].requestId, 'allow')
 assert.deepEqual([allowed.ok, allowed.host, allowed.access], [true, 'tagme.in', 'read'])
 assert.equal((await a).granted, true)
 assert.equal((await b).granted, true)
 assert.equal(policy.listPending().length, 0)
 assert.equal(events.filter(ev => ev.type === NETWORK_PERMISSION_RESOLVED_EVENT && ev.requestId === prompts[0].requestId).length, 1)
 assert.equal(policy.decide(prompts[0].requestId, 'allow').ok, false, 'a request can only be decided once')

 // A write needs its own prompt even though reads are allowed; allowing it grants read+write
 const w = policy.authorize({ url: 'https://tagme.in/send', method: 'POST' })
 await tick()
 const writePrompt = events.filter(ev => ev.type === NETWORK_PERMISSION_REQUIRED_EVENT).at(-1)
 assert.equal(writePrompt.access, 'write')
 policy.decide(writePrompt.requestId, 'allow')
 await w
 assert.deepEqual(policy.list().map(g => [g.host, g.read, g.write]), [['tagme.in', true, true]])

 // Deny rejects every waiter and starts a cooldown (no prompt loop)
 const d1 = policy.authorize({ url: 'https://evil.example.test/x', method: 'GET' })
 const d2 = policy.authorize({ url: 'https://evil.example.test/y', method: 'GET' })
 await tick()
 const denyPrompt = events.filter(ev => ev.type === NETWORK_PERMISSION_REQUIRED_EVENT).at(-1)
 policy.decide(denyPrompt.requestId, 'deny')
 for (const p of [d1, d2]) {
  await assert.rejects(() => p, err => err.code === 'network-permission-required' && err.reason === 'denied')
 }
 const promptCount = events.filter(ev => ev.type === NETWORK_PERMISSION_REQUIRED_EVENT).length
 await assert.rejects(() => policy.authorize({ url: 'https://evil.example.test/z' }), err => err.reason === 'denied')
 assert.equal(events.filter(ev => ev.type === NETWORK_PERMISSION_REQUIRED_EVENT).length, promptCount, 'cooldown must not re-prompt')
 // An explicit allow (e.g. ./cc network allow) clears the cooldown
 policy.allow('evil.example.test')
 assert.equal((await policy.authorize({ url: 'https://evil.example.test/z' })).granted, true)

 // Timeout rejects and closes the prompt
 const slowPolicy = createNetworkPolicy({ store: createServerSecretStore({ useEnv: false }), eventHub: hub, promptTimeoutMs: 20 })
 await assert.rejects(
  () => slowPolicy.authorize({ url: 'https://slow.example.test/' }),
  err => err.reason === 'timeout'
 )
 assert.equal(slowPolicy.listPending().length, 0)

 // allow() from outside the prompt (CLI) releases pending waiters
 const cliPolicy = createNetworkPolicy({ store: createServerSecretStore({ useEnv: false }), eventHub: hub, promptTimeoutMs: 5000 })
 const pendingCli = cliPolicy.authorize({ url: 'https://cli.example.test/' })
 await tick()
 assert.equal(cliPolicy.listPending().length, 1)
 cliPolicy.allow('cli.example.test')
 assert.equal((await pendingCli).granted, true)
 assert.equal(cliPolicy.listPending().length, 0)

 // No subscribed browser: no prompt, immediate structured failure
 const emptyHub = createAgentEventHub()
 const noBrowser = createNetworkPolicy({ store: createServerSecretStore({ useEnv: false }), eventHub: emptyHub, promptTimeoutMs: 5000 })
 assert.equal(noBrowser.canPrompt(), false)
 await assert.rejects(() => noBrowser.authorize({ url: 'https://tagme.in/' }), err => err.reason === 'not-allowed')
})

test('createSafeExternalFetch authorizes every redirect hop before connecting, so a redirect to a new domain needs permission', async () => {
 const connected = []
 const authorized = []
 const safeFetch = createSafeExternalFetch({
  authorize: async ({ url, method, hop }) => {
   authorized.push({ host: new URL(url).host, method, hop })
   if (new URL(url).host === 'other.example.test') {
    throw new NetworkPermissionError('other.example.test not allowed', { host: 'other.example.test', access: 'read' })
   }
  },
  dnsLookup: async host => [{ address: host === 'public.example.test' ? '93.184.216.34' : '93.184.216.35', family: 4 }],
  httpsRequest(reqOpts, onRes) {
   connected.push(reqOpts.hostname)
   queueMicrotask(() => {
    if (reqOpts.path === '/redirect') {
     onRes({ statusCode: 302, statusMessage: 'Found', headers: { location: 'https://other.example.test/landing' }, resume() {}, on() {} })
     return
    }
    const handlers = {}
    onRes({
     statusCode: 200,
     statusMessage: 'OK',
     headers: { 'content-type': 'text/plain' },
     on(evt, fn) { handlers[evt] = fn },
    })
    queueMicrotask(() => {
     handlers.data?.(Buffer.from('hello'))
     handlers.end?.()
    })
   })
   return { setTimeout() {}, on() {}, write() {}, end() {}, destroy() {} }
  },
 })

 const ok = await safeFetch('https://public.example.test/plain')
 assert.equal(await ok.text(), 'hello')
 assert.deepEqual(authorized, [{ host: 'public.example.test', method: 'GET', hop: 0 }])

 await assert.rejects(
  () => safeFetch('https://public.example.test/redirect', { method: 'POST', body: 'x' }),
  err => err.code === 'network-permission-required' && err.host === 'other.example.test'
 )
 assert.deepEqual(connected, ['public.example.test', 'public.example.test'], 'the redirect target must never be connected to')
 assert.deepEqual(authorized.slice(1).map(a => [a.host, a.hop]), [['public.example.test', 0], ['other.example.test', 1]])
})

test('View fetch RPC: OUTPUT_RPC_METHODS exposes fetch with the same validation as Source fetch, and the iframe relays it instead of using the network', async () => {
 assert.ok(OUTPUT_RPC_METHODS.includes('fetch'))
 const base = { protocol: 'cc-lane-output-v1', type: 'rpc-request', frameId: 'frame-1', requestId: 1, method: 'fetch' }

 const good = validateOutputRpcRequest({
  ...base,
  args: ['https://tagme.in/seek?channel=a', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"a":1}' }],
 })
 assert.equal(good.ok, true)
 assert.equal(good.args[0], 'https://tagme.in/seek?channel=a')
 assert.deepEqual(good.args[1], { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"a":1}' })
 assert.equal(validateOutputRpcRequest({ ...base, args: ['https://tagme.in/'] }).ok, true)

 for (const badArgs of [
  [],
  ['/api/data'],
  ['http://localhost:8080/api/agent/sessions'],
  ['http://127.0.0.1:3333/'],
  ['http://169.254.169.254/latest/meta-data/'],
  ['ftp://example.test/'],
  ['https://user:pw@example.test/'],
  ['https://tagme.in/', { body: { not: 'a string' } }],
  ['https://tagme.in/', { headers: { x: { nested: true } } }],
  ['https://tagme.in/', { method: 'P'.repeat(40) }],
  ['https://tagme.in/', {}, 'extra'],
 ]) {
  assert.equal(validateOutputRpcRequest({ ...base, args: badArgs }).ok, false, JSON.stringify(badArgs))
 }
 const hostBlocked = validateOutputFrameMessage(
  { ...base, args: ['https://civil.example.test/anything'] },
  'frame-1',
  { hostOrigin: 'https://civil.example.test' }
 )
 assert.equal(hostBlocked.ok, false, 'the View cannot fetch the Civil Command host origin')

 const srcdoc = buildSandboxedOutputSrcdoc({ frameId: 'frame-1', fieldModuleSource: '/* field */' })
 assert.match(srcdoc, /connect-src 'none'/)
 assert.match(srcdoc, /extraEnv\.fetch = async \(url, init\)/)
 assert.match(srcdoc, /callRpc\('fetch'/)
 assert.equal(/globalThis\.fetch|window\.fetch|XMLHttpRequest/.test(srcdoc), false, 'frame bootstrap must not use a network API directly')
})

test('headless lane evaluation and data clients only fetch through the proxy: createLaneProxyFetch, non-proxy-backed clients, lane-http simulation', async () => {
 // In-process HTTP server path: enforced by the network policy
 const policy = createNetworkPolicy({ store: createServerSecretStore({ useEnv: false }), eventHub: null })
 const policyFetch = createLaneProxyFetch({}, policy)
 await assert.rejects(() => policyFetch('https://tagme.in/seek'), err => err.code === 'network-permission-required')
 await assert.rejects(() => policyFetch('http://127.0.0.1:8080/api/data'), /Blocked SSRF|loopback|private|internal Civil Command/i)

 // ./cc and stdio MCP path: delegates to the root client's proxy-backed externalFetch
 const calls = []
 const delegated = createLaneProxyFetch({ externalFetch: async (url, init) => { calls.push([url, init]); return { ok: true } } })
 assert.deepEqual(await delegated('https://tagme.in/seek', { method: 'GET' }), { ok: true })
 assert.deepEqual(calls, [['https://tagme.in/seek', { method: 'GET' }]])

 // Nothing available: fail closed rather than opening a direct network path
 await assert.rejects(() => createLaneProxyFetch({})('https://tagme.in/'), err => err.code === 'network-proxy-required')
 await assert.rejects(() => createLaneProxyFetch(null)('https://tagme.in/'), err => err.code === 'network-proxy-required')

 // A data client that is not backed by the Civil Command proxy has no direct fetch fallback
 const plain = httpKV({ baseUrl: 'http://127.0.0.1:9/api/data?mode=disk', proxyCapabilities: false })
 await assert.rejects(() => plain.externalFetch('https://tagme.in/'), err => err.code === 'network-proxy-required')
})

test('/api/vault/network + /api/vault/fetch enforce the allowlist over HTTP, reject lane tokens for management, and drive prompts end to end', async () => {
 const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cc-network-proxy-'))
 const secretStore = createFileBackedServerSecretStore({ filePath: path.join(tmpDir, 'vault-secrets.json'), useEnv: false })
 const hub = createAgentEventHub()
 const externalCalls = []
 const proxy = createDataProxyHandler({
  backendBaseUrl: 'http://127.0.0.1:9/?mode=disk',
  secretStore,
  setAsDefaultStore: false,
  eventHub: hub,
  networkPromptTimeoutMs: 5000,
  externalFetch: async (url, init) => {
   externalCalls.push({ url, method: init.method })
   return {
    ok: true,
    status: 200,
    statusText: 'OK',
    url,
    headers: new Headers({ 'content-type': 'application/json' }),
    async text() { return '{"success":true}' },
   }
  },
 })
 const server = http.createServer((req, res) => {
  const pathname = (req.url || '/').split('?')[0]
  if (pathname.startsWith('/api/vault/')) {
   return proxy.handleVaultApiRequest(req, res)
  }
  res.writeHead(404)
  res.end()
 })
 await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
 const origin = `http://127.0.0.1:${server.address().port}`

 const call = async (route, { method = 'POST', body, token = '' } = {}) => {
  const res = await fetch(`${origin}/api/vault/${route}`, {
   method,
   headers: {
    ...(method !== 'GET' ? { 'Content-Type': 'application/json' } : {}),
    ...(token ? { 'X-Civil-Session-Token': token } : {}),
   },
   body: method !== 'GET' ? JSON.stringify(body ?? {}) : undefined,
  })
  return { status: res.status, body: await res.json() }
 }

 try {
  const session = await call('session', { body: {} })
  assert.equal(session.status, 200)
  const adminToken = session.body.token
  const { createCapabilityToken } = await import('./storage.mjs')
  const laneToken = createCapabilityToken({ sessionId: null, basePath: null, packages: ['default'], lanes: ['lane-1'], allowUnlocked: true }, secretStore)

  // Management requires a valid non-lane-scoped capability token
  assert.equal((await call('network', { method: 'GET' })).status, 401)
  assert.equal((await call('network', { method: 'GET', token: laneToken })).status, 403)
  assert.equal((await call('network/allow', { token: laneToken, body: { host: 'tagme.in' } })).status, 403)
  assert.equal((await call('network/decision', { token: laneToken, body: { requestId: 'x', decision: 'allow' } })).status, 403)
  assert.deepEqual((await call('network', { method: 'GET', token: adminToken })).body.grants, [])

  // Fail closed without a subscribed browser: structured 403, upstream never called
  const fetchBody = (url, method = 'GET', extra = {}) => ({ url, method, ...extra })
  const denied = await call('fetch', { token: adminToken, body: fetchBody('https://tagme.in/seek?channel=') })
  assert.equal(denied.status, 403)
  assert.deepEqual([denied.body.code, denied.body.host, denied.body.access], ['network-permission-required', 'tagme.in', 'read'])
  assert.equal(externalCalls.length, 0)

  // CLI-style allow for reading; the lane token may still use the proxy once the domain is allowed
  assert.deepEqual((await call('network/allow', { token: adminToken, body: { host: 'https://tagme.in/whatever' } })).body.grants.map(g => [g.host, g.read, g.write]), [['tagme.in', true, false]])
  const read = await call('fetch', { token: laneToken, body: fetchBody('https://tagme.in/seek?channel=') })
  assert.equal(read.status, 200)
  assert.equal(read.body.response.status, 200)
  assert.deepEqual(externalCalls, [{ url: 'https://tagme.in/seek?channel=', method: 'GET' }])

  // Writes are a separate permission
  const postDenied = await call('fetch', { token: adminToken, body: fetchBody('https://tagme.in/send', 'POST', { body: '{"channel":"c","message":"hi there"}' }) })
  assert.equal(postDenied.status, 403)
  assert.equal(postDenied.body.access, 'write')
  assert.equal(externalCalls.length, 1)

  // Prompt flow: with a subscribed browser the request waits, the event is emitted, and a decision releases it
  const events = []
  hub.subscribe(ev => events.push(ev))
  const waiting = call('fetch', { token: adminToken, body: fetchBody('https://tagme.in/send', 'POST', { body: '{}' }) })
  for (let i = 0; i < 100 && events.every(ev => ev.type !== NETWORK_PERMISSION_REQUIRED_EVENT); i++) await tick()
  const promptEvent = events.find(ev => ev.type === NETWORK_PERMISSION_REQUIRED_EVENT)
  assert.ok(promptEvent, 'a network-permission-required event must reach subscribed browsers')
  assert.deepEqual([promptEvent.host, promptEvent.access, promptEvent.method], ['tagme.in', 'write', 'POST'])
  const pending = (await call('network', { method: 'GET', token: adminToken })).body.pending
  assert.deepEqual(pending.map(p => p.requestId), [promptEvent.requestId])
  assert.equal((await call('network/decision', { token: adminToken, body: { requestId: promptEvent.requestId, decision: 'allow' } })).status, 200)
  const released = await waiting
  assert.equal(released.status, 200)
  assert.deepEqual(externalCalls.at(-1), { url: 'https://tagme.in/send', method: 'POST' })
  assert.equal((await call('network/decision', { token: adminToken, body: { requestId: promptEvent.requestId, decision: 'allow' } })).status, 404)

  // Revoke closes the door again
  const revoked = await call('network/revoke', { token: adminToken, body: { host: 'tagme.in' } })
  assert.deepEqual([revoked.status, revoked.body.removed, revoked.body.grants], [200, true, []])
  const afterRevoke = call('fetch', { token: adminToken, body: fetchBody('https://tagme.in/seek') })
  for (let i = 0; i < 100 && events.filter(ev => ev.type === NETWORK_PERMISSION_REQUIRED_EVENT).length < 2; i++) await tick()
  const secondPrompt = events.filter(ev => ev.type === NETWORK_PERMISSION_REQUIRED_EVENT).at(-1)
  await call('network/decision', { token: adminToken, body: { requestId: secondPrompt.requestId, decision: 'deny' } })
  assert.equal((await afterRevoke).status, 403)
  assert.equal((await afterRevoke).body.code, 'network-permission-required')

  // SSRF/host guards still apply before any permission is considered
  assert.equal((await call('fetch', { token: adminToken, body: fetchBody('http://127.0.0.1:3333/api/data') })).status, 400)
 }
 finally {
  if (typeof server.closeAllConnections === 'function') server.closeAllConnections()
  await new Promise(resolve => server.close(resolve))
  await fs.rm(tmpDir, { recursive: true, force: true })
 }
})

test('size limits are part of the grant: parsing, modifiable defaults, per-host overrides, ceilings, persistence, and prompt text', async () => {
 assert.equal(parseByteSize(1024), 1024)
 assert.equal(parseByteSize('512kb'), 512 * 1024)
 assert.equal(parseByteSize('1.5 MiB'), 1.5 * 1024 * 1024)
 assert.equal(parseByteSize('2m'), 2 * 1024 * 1024)
 assert.equal(parseByteSize('300'), 300)
 for (const bad of ['', 'abc', '-5', '0', 0, -1, 'NaN', '5 parsecs', null, undefined, true]) {
  assert.equal(parseByteSize(bad), null, String(bad))
 }
 assert.equal(formatByteSize(1024 * 1024), '1 MiB')
 assert.equal(formatByteSize(5 * 1024 * 1024), '5 MiB')
 assert.equal(formatByteSize(512 * 1024), '512 KiB')
 assert.equal(formatByteSize(300), '300 B')

 // Reasonable built-in defaults, modifiable by env vars or options, always clamped to hard ceilings
 assert.deepEqual(resolveNetworkLimitDefaults({}, {}), {
  maxRequestBytes: DEFAULT_NETWORK_MAX_REQUEST_BYTES,
  maxResponseBytes: DEFAULT_NETWORK_MAX_RESPONSE_BYTES,
 })
 assert.equal(DEFAULT_NETWORK_MAX_REQUEST_BYTES, 1024 * 1024)
 assert.equal(DEFAULT_NETWORK_MAX_RESPONSE_BYTES, 5 * 1024 * 1024)
 assert.deepEqual(resolveNetworkLimitDefaults({}, { CC_NETWORK_MAX_REQUEST_BYTES: '64kb', CC_NETWORK_MAX_RESPONSE_BYTES: '1mb' }), {
  maxRequestBytes: 64 * 1024,
  maxResponseBytes: 1024 * 1024,
 })
 assert.equal(resolveNetworkLimitDefaults({ maxResponseBytes: '2mb' }, { CC_NETWORK_MAX_RESPONSE_BYTES: '1mb' }).maxResponseBytes, 2 * 1024 * 1024, 'options beat env')
 assert.equal(resolveNetworkLimitDefaults({ maxResponseBytes: '4gb' }, {}).maxResponseBytes, MAX_NETWORK_RESPONSE_BYTES)
 assert.equal(resolveNetworkLimitDefaults({ maxRequestBytes: '1gb' }, {}).maxRequestBytes, MAX_NETWORK_REQUEST_BYTES)
 assert.equal(resolveNetworkLimitDefaults({ maxRequestBytes: 'junk' }, { CC_NETWORK_MAX_REQUEST_BYTES: 'junk' }).maxRequestBytes, DEFAULT_NETWORK_MAX_REQUEST_BYTES)

 const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cc-network-limits-'))
 const file = path.join(tmpDir, 'vault-secrets.json')
 try {
  const hub = createAgentEventHub()
  const events = []
  hub.subscribe(ev => events.push(ev))
  const store = createFileBackedServerSecretStore({ filePath: file, useEnv: false })
  const policy = createNetworkPolicy({ store, eventHub: hub, promptTimeoutMs: 5000, limits: { maxRequestBytes: '100kb', maxResponseBytes: '2mb' } })

  // The prompt tells the user which limits they are granting
  const first = policy.authorize({ url: 'https://tagme.in/send', method: 'POST', requestBytes: 10 })
  await tick()
  const prompt = events.find(ev => ev.type === NETWORK_PERMISSION_REQUIRED_EVENT)
  assert.deepEqual(prompt.limits, { maxRequestBytes: 100 * 1024, maxResponseBytes: 2 * 1024 * 1024 })
  assert.equal(prompt.limitsText, '100 KiB per request, 2 MiB per response')
  assert.match(policy.listPending()[0].limitsText, /100 KiB per request/)
  policy.decide(prompt.requestId, 'allow')
  const granted = await first
  assert.deepEqual([granted.maxRequestBytes, granted.maxResponseBytes], [100 * 1024, 2 * 1024 * 1024])

  // Request size is enforced from the grant (defaults here), with an actionable error
  await assert.rejects(
   () => policy.authorize({ url: 'https://tagme.in/send', method: 'POST', requestBytes: 100 * 1024 + 1 }),
   err => err instanceof NetworkLimitError && err.code === 'network-limit-exceeded' && err.limit === 'request' &&
    err.max === 100 * 1024 && err.actual === 100 * 1024 + 1 && /\.\/cc network limits tagme\.in --max-request/.test(err.message)
  )
  assert.equal((await policy.authorize({ url: 'https://tagme.in/send', method: 'POST', requestBytes: 100 * 1024 })).granted, true)

  // Per-host overrides: allow() with limits, setLimits(), keep-on-reallow, reset to default
  assert.deepEqual(
   (({ ok, maxRequestBytes, maxResponseBytes }) => [ok, maxRequestBytes, maxResponseBytes])(policy.setLimits('tagme.in', { maxRequestBytes: '256kb', maxResponseBytes: 10 * 1024 * 1024 })),
   [true, 256 * 1024, 10 * 1024 * 1024]
  )
  const entry = () => policy.list().find(g => g.host === 'tagme.in')
  assert.deepEqual(entry().customLimits, { maxRequestBytes: 256 * 1024, maxResponseBytes: 10 * 1024 * 1024 })
  assert.equal(entry().write, true, 'setLimits must not change read/write access')
  assert.equal(policy.allow('tagme.in', { write: true }).maxRequestBytes, 256 * 1024, 're-allowing without limits keeps custom limits')
  assert.equal(policy.setLimits('tagme.in', { maxRequestBytes: 'default' }).maxRequestBytes, 100 * 1024)
  assert.deepEqual(entry().customLimits, { maxRequestBytes: null, maxResponseBytes: 10 * 1024 * 1024 })
  assert.equal(policy.setLimits('tagme.in', { maxResponseBytes: null }).maxResponseBytes, 2 * 1024 * 1024)
  assert.equal(policy.setLimits('tagme.in', {}).ok, true, 'no-op update keeps limits')
  assert.equal((await policy.authorize({ url: 'https://tagme.in/send', method: 'POST', requestBytes: 100 * 1024 })).granted, true)

  // Validation: ceilings, junk, unknown hosts
  for (const bad of [{ maxRequestBytes: 'lots' }, { maxRequestBytes: MAX_NETWORK_REQUEST_BYTES + 1 }, { maxResponseBytes: '33mb' }, { maxResponseBytes: -1 }]) {
   const res = policy.setLimits('tagme.in', bad)
   assert.equal(res.ok, false, JSON.stringify(bad))
   assert.match(res.error, /maxRe(quest|sponse)Bytes/)
  }
  assert.equal(policy.setLimits('never-allowed.example.test', { maxRequestBytes: 1024 }).ok, false)
  assert.equal(policy.allow('other.example.test', { maxRequestBytes: '999gb' }).ok, false)
  assert.equal(policy.list().some(g => g.host === 'other.example.test'), false, 'invalid limits must not create a grant')

  // Limits persist across restarts alongside the grant
  assert.equal(policy.allow('big.example.test', { maxRequestBytes: '2mb', maxResponseBytes: '20mb' }).ok, true)
  const raw = JSON.parse(await fs.readFile(file, 'utf8'))
  assert.equal(raw.networkGrants['big.example.test'].maxRequestBytes, 2 * 1024 * 1024)
  assert.equal(raw.networkGrants['tagme.in'].maxRequestBytes, null)
  const reloaded = createNetworkPolicy({ store: createFileBackedServerSecretStore({ filePath: file, useEnv: false }), eventHub: null, limits: { maxRequestBytes: '100kb', maxResponseBytes: '2mb' } })
  const big = reloaded.list().find(g => g.host === 'big.example.test')
  assert.deepEqual([big.maxRequestBytes, big.maxResponseBytes], [2 * 1024 * 1024, 20 * 1024 * 1024])
  // Changing the server defaults moves every host that has no custom limit
  const stricter = createNetworkPolicy({ store: createFileBackedServerSecretStore({ filePath: file, useEnv: false }), eventHub: null, limits: { maxRequestBytes: '10kb', maxResponseBytes: '50kb' } })
  assert.deepEqual(
   (({ maxRequestBytes, maxResponseBytes }) => [maxRequestBytes, maxResponseBytes])(stricter.list().find(g => g.host === 'tagme.in')),
   [10 * 1024, 50 * 1024]
  )
 }
 finally {
  await fs.rm(tmpDir, { recursive: true, force: true })
 }
})

test('createSafeExternalFetch passes request size to authorize and enforces the per-host response limit via Content-Length and streaming', async () => {
 const seen = []
 const respond = ({ contentLength, chunks }) => {
  let destroyed = false
  const safeFetch = createSafeExternalFetch({
   authorize: async ({ url, method, requestBytes }) => {
    seen.push({ host: new URL(url).host, method, requestBytes })
    return { granted: true, maxResponseBytes: 10 }
   },
   dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
   httpsRequest(reqOpts, onRes) {
    queueMicrotask(() => {
     const handlers = {}
     onRes({
      statusCode: 200,
      statusMessage: 'OK',
      headers: contentLength === undefined ? {} : { 'content-length': String(contentLength) },
      resume() {},
      on(evt, fn) { handlers[evt] = fn },
     })
     queueMicrotask(() => {
      for (const chunk of chunks) {
       if (destroyed) return
       handlers.data?.(Buffer.from(chunk))
      }
      handlers.end?.()
     })
    })
    return { setTimeout() {}, on() {}, write() {}, end() {}, destroy() { destroyed = true } }
   },
  })
  return safeFetch
 }

 // Within the limit
 const ok = await respond({ contentLength: 5, chunks: ['hello'] })('https://api.example.test/ok', { method: 'POST', body: 'héllo' })
 assert.equal(await ok.text(), 'hello')
 assert.deepEqual(seen.at(-1), { host: 'api.example.test', method: 'POST', requestBytes: Buffer.byteLength('héllo') })

 // Declared Content-Length over the limit is rejected before reading the body
 await assert.rejects(
  () => respond({ contentLength: 11, chunks: ['x'.repeat(11)] })('https://api.example.test/big'),
  err => err.code === 'network-limit-exceeded' && err.limit === 'response' && err.max === 10 && err.actual === 11 && err.host === 'api.example.test'
 )
 // No Content-Length: the stream is cut off at the limit
 await assert.rejects(
  () => respond({ chunks: ['12345', '67890', 'X'] })('https://api.example.test/stream'),
  err => err.code === 'network-limit-exceeded' && err.max === 10 && err.actual === 11
 )
 // Exactly at the limit is allowed
 assert.equal(await (await respond({ chunks: ['12345', '67890'] })('https://api.example.test/exact')).text(), '1234567890')
})

test('/api/vault/network enforces size limits over HTTP (413), edits limits via /allow and /limits, and keeps lane tokens out', async () => {
 const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cc-network-limits-proxy-'))
 const secretStore = createFileBackedServerSecretStore({ filePath: path.join(tmpDir, 'vault-secrets.json'), useEnv: false })
 const externalCalls = []
 let nextBody = 'ok'
 const proxy = createDataProxyHandler({
  backendBaseUrl: 'http://127.0.0.1:9/?mode=disk',
  secretStore,
  setAsDefaultStore: false,
  eventHub: createAgentEventHub(),
  networkLimits: { maxRequestBytes: '1kb', maxResponseBytes: '2kb' },
  externalFetch: async (url, init) => {
   externalCalls.push({ url, method: init.method, bodyBytes: init.body ? Buffer.byteLength(init.body) : 0 })
   return { ok: true, status: 200, statusText: 'OK', url, headers: new Headers(), async text() { return nextBody } }
  },
 })
 const server = http.createServer((req, res) => {
  if ((req.url || '').startsWith('/api/vault/')) return proxy.handleVaultApiRequest(req, res)
  res.writeHead(404)
  res.end()
 })
 await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
 const origin = `http://127.0.0.1:${server.address().port}`
 const call = async (route, { method = 'POST', body, token = '' } = {}) => {
  const res = await fetch(`${origin}/api/vault/${route}`, {
   method,
   headers: { ...(method !== 'GET' ? { 'Content-Type': 'application/json' } : {}), ...(token ? { 'X-Civil-Session-Token': token } : {}) },
   body: method !== 'GET' ? JSON.stringify(body ?? {}) : undefined,
  })
  return { status: res.status, body: await res.json() }
 }
 try {
  const adminToken = (await call('session', { body: {} })).body.token
  const { createCapabilityToken } = await import('./storage.mjs')
  const laneToken = createCapabilityToken({ sessionId: null, basePath: null, packages: ['default'], lanes: ['lane-1'], allowUnlocked: true }, secretStore)

  const allowed = await call('network/allow', { token: adminToken, body: { host: 'tagme.in', write: true } })
  assert.deepEqual(allowed.body.grants.map(g => [g.host, g.maxRequestBytes, g.maxResponseBytes]), [['tagme.in', 1024, 2048]], 'server defaults apply to new grants')

  const send = (bytes, method = 'POST') => call('fetch', { token: adminToken, body: { url: 'https://tagme.in/send', method, body: 'x'.repeat(bytes) } })
  assert.equal((await send(1024)).status, 200)
  const tooBig = await send(1025)
  assert.equal(tooBig.status, 413)
  assert.deepEqual(
   [tooBig.body.code, tooBig.body.host, tooBig.body.limit, tooBig.body.max, tooBig.body.actual],
   ['network-limit-exceeded', 'tagme.in', 'request', 1024, 1025]
  )
  assert.equal(externalCalls.length, 1, 'an over-limit request must never reach the network')

  // Response limit (defense in depth for non-streaming fetch implementations)
  nextBody = 'y'.repeat(2048)
  assert.equal((await call('fetch', { token: adminToken, body: { url: 'https://tagme.in/seek' } })).status, 200)
  nextBody = 'y'.repeat(2049)
  const bigResp = await call('fetch', { token: adminToken, body: { url: 'https://tagme.in/seek' } })
  assert.equal(bigResp.status, 413)
  assert.deepEqual([bigResp.body.code, bigResp.body.limit, bigResp.body.max, bigResp.body.actual], ['network-limit-exceeded', 'response', 2048, 2049])
  assert.match(bigResp.body.error, /response limit/)

  // Raise limits for one host via /limits; lane tokens cannot change them; bad values are 400s
  assert.equal((await call('network/limits', { token: laneToken, body: { host: 'tagme.in', maxResponseBytes: '1mb' } })).status, 403)
  const raised = await call('network/limits', { token: adminToken, body: { host: 'tagme.in', maxRequestBytes: '8kb', maxResponseBytes: '1mb' } })
  assert.equal(raised.status, 200)
  assert.deepEqual([raised.body.maxRequestBytes, raised.body.maxResponseBytes], [8 * 1024, 1024 * 1024])
  assert.equal((await send(4000)).status, 200)
  assert.equal((await call('fetch', { token: adminToken, body: { url: 'https://tagme.in/seek' } })).status, 200)
  assert.equal((await call('network/limits', { token: adminToken, body: { host: 'tagme.in', maxRequestBytes: '999mb' } })).status, 400)
  assert.equal((await call('network/limits', { token: adminToken, body: { host: 'nope.example.test', maxRequestBytes: '1kb' } })).status, 400)

  // allow with limits, listing shows effective and custom limits
  await call('network/allow', { token: adminToken, body: { host: 'small.example.test', write: true, maxRequestBytes: 10, maxResponseBytes: '4kb' } })
  const listed = (await call('network', { method: 'GET', token: adminToken })).body.grants
  const small = listed.find(g => g.host === 'small.example.test')
  assert.deepEqual([small.maxRequestBytes, small.maxResponseBytes, small.customLimits.maxRequestBytes], [10, 4096, 10])
  assert.equal((await call('fetch', { token: adminToken, body: { url: 'https://small.example.test/x', method: 'PUT', body: 'x'.repeat(11) } })).status, 413)
  // read-only grant: writes are denied for permission before size is even considered
  await call('network/allow', { token: adminToken, body: { host: 'ro.example.test', maxRequestBytes: 10 } })
  assert.equal((await call('fetch', { token: adminToken, body: { url: 'https://ro.example.test/x', method: 'PUT', body: 'x' } })).status, 403)
 }
 finally {
  if (typeof server.closeAllConnections === 'function') server.closeAllConnections()
  await new Promise(resolve => server.close(resolve))
  await fs.rm(tmpDir, { recursive: true, force: true })
 }
})
