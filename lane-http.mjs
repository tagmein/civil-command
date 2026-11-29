import {
 buildTablesScope,
 createTransport,
 defaultValueForType,
 deserializeTransportPacket,
 isTransportPacket,
 normalizePrimitiveType,
 runLines,
 serializeTransportPacket,
} from './field.mjs'

export const HTTP_HANDLER_METHODS = ['get', 'post', 'put', 'patch', 'delete', 'head', 'options', 'all']
export const HTTP_METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']
export const RESPONSE_TAG = '__ccHttpResponse'
export const VIEW_RESPONSE_TAG = '__ccHttpViewResponse'

function cleanResponseHeaders(headers) {
 const cleanHeaders = {}
 if (headers && typeof headers === 'object' && !Array.isArray(headers)) {
  for (const [k, v] of Object.entries(headers)) {
   if (k && v !== undefined && v !== null) {
    cleanHeaders[String(k)] = String(v)
   }
  }
 }
 return cleanHeaders
}

function normalizeHttpStatus(status, fallback = 200) {
 const numStatus = Number(status)
 return Number.isFinite(numStatus) && numStatus >= 100 && numStatus <= 599
  ? Math.trunc(numStatus)
  : fallback
}

const VIEW_OPTION_KEYS = new Set(['status', 'title', 'headers', 'includeStartup', 'packets'])

function isViewOptionPair(entry) {
 return (
  Array.isArray(entry) &&
  entry.length === 2 &&
  typeof entry[0] === 'string' &&
  VIEW_OPTION_KEYS.has(entry[0])
 )
}

export function createViewResponseHelper() {
 return function respondView(...args) {
  let opts = {}
  const first = args[0]
  const second = args[1]
  if (args.length > 0 && args.every(isViewOptionPair)) {
   for (const [k, v] of args) {
    opts[k] = v
   }
  }
  else if (typeof first === 'string') {
   opts = second && typeof second === 'object' && !Array.isArray(second)
    ? { ...second, title: first }
    : { title: first }
  }
  else if (typeof first === 'number') {
   opts = second && typeof second === 'object' && !Array.isArray(second)
    ? { ...second, status: first }
    : { status: first }
  }
  else if (Array.isArray(first)) {
   opts = second && typeof second === 'object' && !Array.isArray(second)
    ? { ...second, packets: first }
    : { packets: first }
  }
  else if (first && typeof first === 'object') {
   opts = { ...first }
  }

  return {
   [VIEW_RESPONSE_TAG]: true,
   status: normalizeHttpStatus(opts.status, 200),
   title: typeof opts.title === 'string' ? opts.title : '',
   headers: cleanResponseHeaders(opts.headers),
   includeStartup: opts.includeStartup === undefined ? null : Boolean(opts.includeStartup),
   packets: Array.isArray(opts.packets) ? opts.packets : null,
  }
 }
}

export function createResponseHelper() {
 const respondView = createViewResponseHelper()
 function respond(status = 200, body = null, headers = {}) {
  return {
   [RESPONSE_TAG]: true,
   status: normalizeHttpStatus(status, 200),
   body: body === undefined ? null : body,
   headers: cleanResponseHeaders(headers),
  }
 }
 respond.view = respondView
 return respond
}

export function isHttpResponseEnvelope(value) {
 return Boolean(
  value &&
  typeof value === 'object' &&
  Object.hasOwn(value, RESPONSE_TAG) &&
  value[RESPONSE_TAG] === true
 )
}

export function isHttpViewEnvelope(value) {
 return Boolean(
  value &&
  typeof value === 'object' &&
  Object.hasOwn(value, VIEW_RESPONSE_TAG) &&
  value[VIEW_RESPONSE_TAG] === true
 )
}

function safeDecodeSegment(segment) {
 try {
  return decodeURIComponent(segment)
 }
 catch {
  return segment
 }
}

function normalizeSlashPath(raw) {
 if (raw === null || raw === undefined) {
  return '/'
 }
 const str = String(raw).trim()
 if (!str) {
  return '/'
 }
 const withLeading = str.startsWith('/') ? str : `/${str}`
 const collapsed = withLeading.replace(/\/+/g, '/')
 if (collapsed.length > 1 && collapsed.endsWith('/')) {
  return collapsed.slice(0, -1)
 }
 return collapsed
}

function stripBasePathPrefix(pathname, basePath) {
 const normPath = normalizeSlashPath(pathname)
 const cleanBase = typeof basePath === 'string' ? basePath.trim() : ''
 if (!cleanBase || cleanBase === '/') {
  return normPath
 }
 const normBase = normalizeSlashPath(cleanBase)
 if (normPath === normBase) {
  return '/'
 }
 if (normPath.startsWith(`${normBase}/`)) {
  const rest = normPath.slice(normBase.length)
  return rest.startsWith('/') ? rest : `/${rest}`
 }
 return normPath
}

function parseQueryString(qs) {
 const out = {}
 if (!qs) {
  return out
 }
 const raw = qs.startsWith('?') ? qs.slice(1) : qs
 if (!raw) {
  return out
 }
 const params = new URLSearchParams(raw)
 for (const key of params.keys()) {
  const values = params.getAll(key)
  out[key] = values.length > 1 ? values : values[0]
 }
 return out
}

function normalizeHeaders(rawHeaders) {
 const out = {}
 if (!rawHeaders || typeof rawHeaders !== 'object' || Array.isArray(rawHeaders)) {
  return out
 }
 for (const [k, v] of Object.entries(rawHeaders)) {
  if (!k || v === undefined || v === null) {
   continue
  }
  out[String(k).toLowerCase()] = Array.isArray(v) ? v.join(', ') : String(v)
 }
 return out
}

function parseBodyPayload(rawBody, body, headers) {
 const contentType = String(headers['content-type'] || '').toLowerCase()
 if (body !== undefined && rawBody === undefined) {
  const text = typeof body === 'string' ? body : JSON.stringify(body)
  return { body, rawBody: text === undefined ? '' : text }
 }
 const rawText = rawBody === undefined || rawBody === null ? '' : String(rawBody)
 if (body !== undefined) {
  return { body, rawBody: rawText }
 }
 if (!rawText.length) {
  return { body: undefined, rawBody: '' }
 }
 if (contentType.includes('application/x-www-form-urlencoded')) {
  return { body: parseQueryString(rawText), rawBody: rawText }
 }
 const shouldTryJson =
  contentType.includes('application/json') ||
  contentType.includes('+json') ||
  !contentType
 if (shouldTryJson) {
  try {
   return { body: JSON.parse(rawText), rawBody: rawText }
  }
  catch {
   return { body: rawText, rawBody: rawText }
  }
 }
 return { body: rawText, rawBody: rawText }
}

function normalizeClientIpToken(raw) {
 if (raw === null || raw === undefined) {
  return ''
 }
 let token = String(raw).trim()
 if (!token) {
  return ''
 }
 if ((token.startsWith('"') && token.endsWith('"')) || (token.startsWith("'") && token.endsWith("'"))) {
  token = token.slice(1, -1).trim()
 }
 if (/^::ffff:/i.test(token)) {
  token = token.slice(7).trim()
 }
 if (token.startsWith('[') && token.includes(']')) {
  const closeIdx = token.indexOf(']')
  token = token.slice(1, closeIdx).trim()
 }
 else if (/^\d{1,3}(?:\.\d{1,3}){3}:\d+$/.test(token)) {
  token = token.split(':')[0]
 }
 if (token.toLowerCase() === 'unknown') {
  return ''
 }
 return token
}

export function resolveRequestIp(options = {}) {
 const rawHeaders = options && options.headers && typeof options.headers === 'object'
  ? options.headers
  : {}
 const headers = normalizeHeaders(rawHeaders)

 if (options && typeof options.ip === 'string' && options.ip.trim()) {
  const direct = normalizeClientIpToken(options.ip)
  if (direct) {
   return direct
  }
 }

 const cfIp = headers['cf-connecting-ip']
 if (cfIp) {
  const first = normalizeClientIpToken(String(cfIp).split(',')[0])
  if (first) {
   return first
  }
 }

 const xff = headers['x-forwarded-for']
 if (xff) {
  for (const part of String(xff).split(',')) {
   const candidate = normalizeClientIpToken(part)
   if (candidate) {
    return candidate
   }
  }
 }

 const realIp = headers['x-real-ip'] || headers['true-client-ip'] || headers['x-client-ip']
 if (realIp) {
  const first = normalizeClientIpToken(String(realIp).split(',')[0])
  if (first) {
   return first
  }
 }

 const forwarded = headers['forwarded']
 if (forwarded) {
  const match = /\bfor=([^;,\s]+)/i.exec(String(forwarded))
  if (match && match[1]) {
   const parsed = normalizeClientIpToken(match[1])
   if (parsed) {
    return parsed
   }
  }
 }

 if (options && typeof options.remoteAddress === 'string' && options.remoteAddress.trim()) {
  const remote = normalizeClientIpToken(options.remoteAddress)
  if (remote) {
   return remote
  }
 }

 return ''
}

export function buildRequestObject(options = {}) {
 const method = String(options.method || 'GET').trim().toUpperCase() || 'GET'
 const rawTarget = options.url !== undefined && options.url !== null
  ? String(options.url)
  : options.path !== undefined && options.path !== null
   ? String(options.path)
   : '/'
 let parsedPath = '/'
 let parsedQueryStr = ''
 try {
  const dummyOrigin = 'http://localhost'
  const u = new URL(rawTarget.startsWith('http://') || rawTarget.startsWith('https://')
   ? rawTarget
   : `${dummyOrigin}${rawTarget.startsWith('/') ? rawTarget : `/${rawTarget}`}`)
  parsedPath = u.pathname || '/'
  parsedQueryStr = u.search ? u.search.slice(1) : ''
 }
 catch {
  const qIdx = rawTarget.indexOf('?')
  parsedPath = qIdx === -1 ? rawTarget : rawTarget.slice(0, qIdx)
  parsedQueryStr = qIdx === -1 ? '' : rawTarget.slice(qIdx + 1)
 }

 const originalPath = normalizeSlashPath(parsedPath)
 const pathname = stripBasePathPrefix(originalPath, options.basePath)
 const segments = pathname === '/'
  ? []
  : pathname.split('/').filter(Boolean).map(safeDecodeSegment)
 const query = {
  ...parseQueryString(parsedQueryStr),
  ...(options.query && typeof options.query === 'object' && !Array.isArray(options.query)
   ? options.query
   : {}),
 }
 const headers = normalizeHeaders(options.headers)
 const ip = resolveRequestIp({
  headers,
  ip: options.ip,
  remoteAddress: options.remoteAddress,
 })
 const { body, rawBody } = parseBodyPayload(options.rawBody, options.body, headers)
 const params = options.params && typeof options.params === 'object' && !Array.isArray(options.params)
  ? { ...options.params }
  : {}

 const reqObj = {
  method,
  path: pathname,
  pathname,
  originalPath,
  basePath: options.basePath ? normalizeSlashPath(options.basePath) : '',
  segments,
  query,
  queryString: parsedQueryStr,
  headers,
  ip,
  body,
  rawBody,
  params,
 }
 Object.defineProperty(reqObj, 'respond', {
  value: createResponseHelper(),
  enumerable: false,
  writable: true,
  configurable: true,
 })
 Object.defineProperty(reqObj, 'respondView', {
  value: createViewResponseHelper(),
  enumerable: false,
  writable: true,
  configurable: true,
 })
 return reqObj
}

export function detectLaneHandlers(state) {
 const handlers = {}
 const methods = []
 if (state && typeof state === 'object') {
  for (const key of HTTP_HANDLER_METHODS) {
   if (Object.hasOwn(state, key) && typeof state[key] === 'function') {
    handlers[key] = state[key]
    methods.push(key.toUpperCase())
   }
  }
 }
 return {
  hasHandlers: methods.length > 0,
  methods,
  handlers,
 }
}

export function extractLastLaneValue(results) {
 const list = Array.isArray(results) ? results : []
 let found = false
 let lastValue = null
 for (const res of list) {
  if (!res) {
   continue
  }
  if (res.error) {
   return {
    ok: false,
    error: res.error,
    lineNumber: res.lineNumber ?? null,
    value: undefined,
   }
  }
  if (res.isEmpty || res.isComment) {
   continue
  }
  found = true
  lastValue = res.value
 }
 return {
  ok: true,
  error: null,
  lineNumber: null,
  value: found ? lastValue : null,
 }
}

function findHeaderIgnoreCase(headers, targetLower) {
 for (const [k, v] of Object.entries(headers)) {
  if (k.toLowerCase() === targetLower) {
   return { key: k, value: v }
  }
 }
 return null
}

function applyCorsHeaders(headers) {
 if (!findHeaderIgnoreCase(headers, 'access-control-allow-origin')) {
  headers['Access-Control-Allow-Origin'] = '*'
 }
 if (!findHeaderIgnoreCase(headers, 'access-control-allow-methods')) {
  headers['Access-Control-Allow-Methods'] = 'GET, POST, PUT, PATCH, DELETE, HEAD, OPTIONS'
 }
 if (!findHeaderIgnoreCase(headers, 'access-control-allow-headers')) {
  headers['Access-Control-Allow-Headers'] = 'Content-Type, Authorization, X-Requested-With'
 }
}

export function normalizeHttpResult(value, options = {}) {
 const cors = options.cors !== false
 const method = String(options.method || 'GET').toUpperCase()
 const isEnvelope = isHttpResponseEnvelope(value)
 const status = isEnvelope ? value.status : 200
 const bodyValue = isEnvelope
  ? (value.body === undefined ? null : value.body)
  : (value === undefined ? null : value)
 const headers = {}
 if (isEnvelope && value.headers && typeof value.headers === 'object') {
  for (const [k, v] of Object.entries(value.headers)) {
   if (k && v !== undefined && v !== null) {
    headers[k] = String(v)
   }
  }
 }
 if (cors) {
  applyCorsHeaders(headers)
 }

 const existingCt = findHeaderIgnoreCase(headers, 'content-type')
 const ctLower = existingCt ? String(existingCt.value).toLowerCase() : ''
 const explicitNonJson = Boolean(existingCt && !ctLower.includes('json'))

 let isJson = !explicitNonJson
 let bodyText = ''
 if (status === 204 || status === 304 || method === 'HEAD') {
  bodyText = ''
  if (!existingCt && status !== 204 && status !== 304) {
   headers['Content-Type'] = 'application/json; charset=utf-8'
  }
 }
 else if (explicitNonJson && typeof bodyValue === 'string') {
  bodyText = bodyValue
 }
 else {
  if (!existingCt) {
   headers['Content-Type'] = 'application/json; charset=utf-8'
  }
  isJson = true
  try {
   const serialized = JSON.stringify(bodyValue)
   bodyText = serialized === undefined ? 'null' : serialized
  }
  catch (err) {
   isJson = true
   headers['Content-Type'] = 'application/json; charset=utf-8'
   const msg = err && err.message ? err.message : 'Response value is not JSON serializable'
   return {
    status: 500,
    headers,
    bodyText: JSON.stringify({ error: msg }),
    bodyValue: { error: msg },
    isJson: true,
   }
  }
 }

 return {
  status,
  headers,
  bodyText,
  bodyValue,
  isJson,
 }
}

function buildAllowHeader(methods, cors) {
 const set = new Set()
 if (methods.includes('ALL')) {
  for (const m of HTTP_METHODS) {
   set.add(m)
  }
 }
 else {
  for (const m of methods) {
   set.add(m)
  }
  if (set.has('GET')) {
   set.add('HEAD')
  }
  if (cors) {
   set.add('OPTIONS')
  }
 }
 return Array.from(set).join(', ')
}

function normalizeViewPacketsList(packets) {
 const list = Array.isArray(packets) ? packets : []
 const out = []
 for (const pkt of list) {
  if (!pkt) {
   continue
  }
  if (typeof pkt === 'string') {
   out.push(deserializeTransportPacket(pkt))
  }
  else if (isTransportPacket(pkt)) {
   const wire = typeof pkt.wire === 'string' ? pkt.wire : serializeTransportPacket(pkt)
   out.push(deserializeTransportPacket(wire))
  }
 }
 return out
}

export async function executeLaneHttpRequest({
 req,
 laneState,
 runFreshLane,
 transport = null,
 startupPackets = null,
 renderViewHtml = null,
 title = '',
 cors = true,
} = {}) {
 const requestObj = req && typeof req === 'object' ? req : buildRequestObject({})
 const method = String(requestObj.method || 'GET').toUpperCase()
 const methodLower = method.toLowerCase()
 const info = detectLaneHandlers(laneState)
 const startupList = Array.isArray(startupPackets) ? startupPackets : []

 const materializeViewResponse = async (viewSpec, handlerPackets, mode, handlerName, detectedHandlers) => {
  const spec = viewSpec && typeof viewSpec === 'object' ? viewSpec : {}
  let chosenPackets
  if (Array.isArray(spec.packets)) {
   chosenPackets = spec.packets
  }
  else if (handlerPackets.length > 0) {
   chosenPackets = spec.includeStartup === true && startupList.length > 0
    ? [...startupList, ...handlerPackets]
    : handlerPackets
  }
  else if (spec.includeStartup !== false && startupList.length > 0) {
   chosenPackets = startupList
  }
  else if (spec.fallbackPacket) {
   chosenPackets = [spec.fallbackPacket]
  }
  else {
   chosenPackets = []
  }

  const cleanPackets = normalizeViewPacketsList(chosenPackets)
  const viewTitle = typeof spec.title === 'string' && spec.title.trim()
   ? spec.title.trim()
   : (typeof title === 'string' && title.trim() ? title.trim() : 'Civil Command')
  const viewHeaders = cleanResponseHeaders(spec.headers)
  if (!findHeaderIgnoreCase(viewHeaders, 'content-type')) {
   viewHeaders['Content-Type'] = 'text/html; charset=utf-8'
  }
  const viewStatus = normalizeHttpStatus(spec.status, 200)

  if (typeof renderViewHtml === 'function') {
   const html = await renderViewHtml({
    packets: cleanPackets,
    title: viewTitle,
    req: requestObj,
   })
   const res = normalizeHttpResult(
    { [RESPONSE_TAG]: true, status: viewStatus, body: html, headers: viewHeaders },
    { cors, method }
   )
   return {
    ...res,
    mode,
    handlerName,
    detectedHandlers,
    isView: true,
    viewPacketsCount: cleanPackets.length,
   }
  }

  const res = normalizeHttpResult(
   { [RESPONSE_TAG]: true, status: viewStatus, body: '', headers: viewHeaders },
   { cors, method }
  )
  return {
   ...res,
   mode,
   handlerName,
   detectedHandlers,
   isView: true,
   viewPacketsCount: cleanPackets.length,
   _viewRender: {
    status: viewStatus,
    title: viewTitle,
    headers: viewHeaders,
    packets: cleanPackets,
   },
  }
 }

 if (info.hasHandlers) {
  const direct = info.handlers[methodLower]
  const headFallback = methodLower === 'head' ? info.handlers.get : null
  const handler = direct || headFallback || info.handlers.all || null
  const handlerName = direct
   ? methodLower
   : headFallback
    ? 'get'
    : info.handlers.all
     ? 'all'
     : null

  if (!handler) {
   if (method === 'OPTIONS' && cors !== false) {
    const res = normalizeHttpResult(
     { [RESPONSE_TAG]: true, status: 204, body: null, headers: {} },
     { cors, method }
    )
    return {
     ...res,
     mode: 'cors-preflight',
     handlerName: null,
     detectedHandlers: info.methods,
    }
   }
   const allow = buildAllowHeader(info.methods, cors !== false)
   const res = normalizeHttpResult(
    {
     [RESPONSE_TAG]: true,
     status: 405,
     body: { error: `Method ${method} not allowed` },
     headers: { Allow: allow },
    },
    { cors, method }
   )
   return {
    ...res,
    mode: 'handler',
    handlerName: null,
    detectedHandlers: info.methods,
   }
  }

  try {
   const beforeCount = transport && typeof transport.packets === 'function'
    ? transport.packets().length
    : 0
   const result = await handler(requestObj)
   const allTransportPackets = transport && typeof transport.packets === 'function'
    ? transport.packets()
    : []
   const handlerPackets = allTransportPackets.slice(beforeCount)

   if (isHttpViewEnvelope(result)) {
    return materializeViewResponse(result, handlerPackets, 'handler', handlerName, info.methods)
   }
   if (isTransportPacket(result)) {
    return materializeViewResponse(
     { status: 200, headers: {}, includeStartup: false, fallbackPacket: result },
     handlerPackets,
     'handler',
     handlerName,
     info.methods
    )
   }
   if (result === undefined && handlerPackets.length > 0) {
    return materializeViewResponse(
     { status: 200, headers: {}, includeStartup: false },
     handlerPackets,
     'handler',
     handlerName,
     info.methods
    )
   }

   const res = normalizeHttpResult(result, { cors, method })
   return {
    ...res,
    mode: 'handler',
    handlerName,
    detectedHandlers: info.methods,
   }
  }
  catch (err) {
   const msg = err instanceof Error ? err.message : String(err)
   const res = normalizeHttpResult(
    {
     [RESPONSE_TAG]: true,
     status: 500,
     body: { error: msg },
     headers: {},
    },
    { cors, method }
   )
   return {
    ...res,
    mode: 'handler',
    handlerName,
    detectedHandlers: info.methods,
   }
  }
 }

 if (method === 'OPTIONS' && cors !== false) {
  const res = normalizeHttpResult(
   { [RESPONSE_TAG]: true, status: 204, body: null, headers: {} },
   { cors, method }
  )
  return {
   ...res,
   mode: 'cors-preflight',
   handlerName: null,
   detectedHandlers: [],
  }
 }

 if (method !== 'GET' && method !== 'HEAD') {
  const allow = cors !== false ? 'GET, HEAD, OPTIONS' : 'GET, HEAD'
  const res = normalizeHttpResult(
   {
    [RESPONSE_TAG]: true,
    status: 405,
    body: { error: `Method ${method} not allowed (lane evaluates a GET return value)` },
    headers: { Allow: allow },
   },
   { cors, method }
  )
  return {
   ...res,
   mode: 'expression',
   handlerName: null,
   detectedHandlers: [],
  }
 }

 try {
  const outcome = await runFreshLane(requestObj)
  const extracted = extractLastLaneValue(outcome && outcome.results ? outcome.results : [])
  if (!extracted.ok) {
   const errBody = { error: extracted.error }
   if (extracted.lineNumber !== null && extracted.lineNumber !== undefined) {
    errBody.lineNumber = extracted.lineNumber
   }
   const res = normalizeHttpResult(
    { [RESPONSE_TAG]: true, status: 500, body: errBody, headers: {} },
    { cors, method }
   )
   return {
    ...res,
    mode: 'expression',
    handlerName: null,
    detectedHandlers: [],
   }
  }
  const outcomeSent = outcome && Array.isArray(outcome.sent) ? outcome.sent : startupList
  if (isHttpViewEnvelope(extracted.value)) {
   return materializeViewResponse(extracted.value, outcomeSent, 'expression', null, [])
  }
  if (isTransportPacket(extracted.value)) {
   return materializeViewResponse(
    { status: 200, headers: {}, includeStartup: false, fallbackPacket: extracted.value },
    outcomeSent,
    'expression',
    null,
    []
   )
  }
  const res = normalizeHttpResult(extracted.value, { cors, method })
  return {
   ...res,
   mode: 'expression',
   handlerName: null,
   detectedHandlers: [],
  }
 }
 catch (err) {
  const msg = err instanceof Error ? err.message : String(err)
  const res = normalizeHttpResult(
   { [RESPONSE_TAG]: true, status: 500, body: { error: msg }, headers: {} },
   { cors, method }
  )
  return {
   ...res,
   mode: 'expression',
   handlerName: null,
   detectedHandlers: [],
  }
 }
}

function formatLogArgs(args) {
 return args.map(arg => {
  if (typeof arg === 'string') {
   return arg
  }
  try {
   const json = JSON.stringify(arg)
   return json === undefined ? String(arg) : json
  }
  catch {
   return String(arg)
  }
 }).join(' ')
}

function createCapturingConsole(logs, delegate = globalThis.console) {
 const record = (level, args) => {
  logs.push({ level, message: formatLogArgs(args) })
  if (delegate && typeof delegate[level] === 'function') {
   try {
    delegate[level](...args)
   }
   catch {
    // ignore console delegate failures
   }
  }
 }
 return {
  log: (...args) => record('log', args),
  info: (...args) => record('info', args),
  warn: (...args) => record('warn', args),
  error: (...args) => record('error', args),
 }
}

function attenuateSimLaneData(kv) {
 if (!kv || typeof kv !== 'object' || typeof kv.get !== 'function') {
  return null
 }
 const assertKey = (raw, label) => {
  const s = raw === null || raw === undefined ? '' : String(raw)
  if (!s || s.includes('#') || s.includes('\0')) {
   throw new Error(`Invalid ${label} in attenuated KV client`)
  }
  return s
 }
 const privateKv = kv
 const wrapper = Object.create(null)
 wrapper.get = k => privateKv.get(assertKey(k, 'KV key'))
 wrapper.set = (k, v) => {
  const cleanK = assertKey(k, 'KV key')
  if (typeof privateKv.set !== 'function') {
   throw new Error('Attenuated KV client is read-only')
  }
  return privateKv.set(cleanK, v === null || v === undefined ? '' : String(v))
 }
 wrapper.delete = k => {
  const cleanK = assertKey(k, 'KV key')
  if (typeof privateKv.delete === 'function') {
   return privateKv.delete(cleanK)
  }
  if (typeof privateKv.set === 'function') {
   return privateKv.set(cleanK, '')
  }
  return Promise.resolve()
 }
 wrapper.namespace = name => {
  const cleanName = assertKey(name, 'KV namespace')
  const child = typeof privateKv.namespace === 'function'
   ? privateKv.namespace(cleanName)
   : {
    get: k => privateKv.get(`${cleanName}.${assertKey(k, 'KV key')}`),
    set: (k, v) => privateKv.set(`${cleanName}.${assertKey(k, 'KV key')}`, v),
    delete: k => (typeof privateKv.delete === 'function'
     ? privateKv.delete(`${cleanName}.${assertKey(k, 'KV key')}`)
     : privateKv.set(`${cleanName}.${assertKey(k, 'KV key')}`, '')),
   }
  return attenuateSimLaneData(child)
 }
 return Object.freeze(wrapper)
}

export async function simulateLaneRequest({
 lines = [],
 inputs = [],
 tables = [],
 laneId = 'lane',
 title = '',
 laneData = null,
 importLaneFn = null,
 fetchFn = null,
 renderViewHtml = null,
 req = {},
 cachedState = null,
 cors = true,
 forceFresh = false,
} = {}) {
 const logs = []
 const startMs = Date.now()
 const capturedConsole = createCapturingConsole(logs)
 const requestObj = buildRequestObject(req)
 const cleanLines = Array.isArray(lines) ? lines : []
 const safeLaneData = attenuateSimLaneData(laneData)

 const buildInitialState = reqForRun => {
  const env = {
   console: capturedConsole,
   data: safeLaneData,
   Math,
   Number,
   JSON,
   Date,
   Array,
   fetch: typeof fetchFn === 'function'
    ? fetchFn
    : async () => {
     const err = new Error('External fetch is disabled: lane HTTP simulation has no Civil Command network proxy')
     err.code = 'network-proxy-required'
     throw err
    },
   importLane: typeof importLaneFn === 'function' ? importLaneFn : () => undefined,
   respond: createResponseHelper(),
   ...(reqForRun ? { req: reqForRun } : {}),
  }
  if (Array.isArray(inputs)) {
   for (const entry of inputs) {
    if (!entry || typeof entry.name !== 'string') {
     continue
    }
    const trimmed = entry.name.trim()
    if (!trimmed) {
     continue
    }
    env[trimmed] = defaultValueForType(normalizePrimitiveType(entry.type))
   }
  }
  if (Array.isArray(tables) && tables.length > 0) {
   Object.assign(env, buildTablesScope(tables))
  }
  return env
 }

 const simTransport = createTransport()
 let startupOutcome = null
 let laneState = cachedState && !forceFresh && detectLaneHandlers(cachedState).hasHandlers
  ? cachedState
  : null

 if (!laneState) {
  startupOutcome = await runLines(cleanLines, {
   filename: laneId || 'lane',
   initialState: buildInitialState(requestObj),
   transport: simTransport,
  })
  laneState = startupOutcome.state
 }

 const runFreshLane = async freshReq => {
  if (startupOutcome && freshReq === requestObj) {
   return startupOutcome
  }
  return runLines(cleanLines, {
   filename: laneId || 'lane',
   initialState: buildInitialState(freshReq),
   transport: createTransport(),
  })
 }

 const defaultRenderViewHtml = async ({ packets, title: viewTitle }) => {
  const sandboxMod = await import('./sandbox.mjs')
  const fieldModuleSource = await sandboxMod.loadInlineFieldModuleSource()
  return sandboxMod.buildStandaloneViewHtml({
   packets,
   title: viewTitle || title || 'Civil Command',
   fieldModuleSource,
   laneId,
  })
 }

 const httpResult = await executeLaneHttpRequest({
  req: requestObj,
  laneState,
  runFreshLane,
  transport: simTransport,
  startupPackets: startupOutcome && Array.isArray(startupOutcome.sent) ? startupOutcome.sent : [],
  renderViewHtml: typeof renderViewHtml === 'function' ? renderViewHtml : defaultRenderViewHtml,
  title,
  cors,
 })

 const durationMs = Math.max(0, Date.now() - startMs)
 return {
  ...httpResult,
  durationMs,
  logs,
 }
}
