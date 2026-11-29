import {
 cloneScopeData,
 compileFieldScriptLines,
 createExecutionBudget,
 createTransport,
 defaultValueForType,
 field,
 formatValue,
 normalizePrimitiveType,
 redactSecretText,
 redactSecretValue,
 runCompiledLines,
 serializeTransportPacket,
} from './field.mjs'
import {
 buildRequestObject,
 createResponseHelper,
 executeLaneHttpRequest,
 normalizeHttpResult,
} from './lane-http.mjs'
import {
 SOURCE_WORKER_PROTOCOL,
 decodeWireValue,
 encodeWireState,
 encodeWireValue,
} from './sandbox.mjs'

const isNodeRuntime = Boolean(
 typeof process !== 'undefined' &&
 process &&
 process.versions &&
 process.versions.node
)

const WORKER_BUILTIN_STATE_KEYS = new Set([
 'Array',
 'Date',
 'JSON',
 'Math',
 'Number',
 'console',
 'data',
 'deployLane',
 'exportLaneLine',
 'fetch',
 'importLane',
 'respond',
 'resyncLane',
 'setLaneLine',
 'syncLaneTable',
 'syncTable',
 'tableChange',
])

const SCRUBBED_GLOBAL_NAMES = [
 'BroadcastChannel',
 'Buffer',
 'CacheStorage',
 'EventSource',
 'Navigator',
 'ServiceWorkerContainer',
 'SharedArrayBuffer',
 'SharedWorker',
 'WebAssembly',
 'WebSocket',
 'Worker',
 'XMLHttpRequest',
 '__dirname',
 '__filename',
 'caches',
 'close',
 'cookieStore',
 'document',
 'fetch',
 'frames',
 'global',
 'importScripts',
 'indexedDB',
 'localStorage',
 'location',
 'navigator',
 'opener',
 'origin',
 'parent',
 'postMessage',
 'process',
 'require',
 'self',
 'sessionStorage',
 'top',
 'window',
]

const SCRUBBED_PROTO_NAMES = [
 'caches',
 'close',
 'cookieStore',
 'fetch',
 'importScripts',
 'indexedDB',
 'location',
 'navigator',
 'onerror',
 'onmessage',
 'onmessageerror',
 'origin',
 'postMessage',
 'self',
]

function scrubWorkerGlobals() {
 let proto = Object.getPrototypeOf(globalThis)
 const eventTargetProto = typeof EventTarget === 'function' ? EventTarget.prototype : null
 while (proto && proto !== Object.prototype && proto !== eventTargetProto) {
  for (let i = 0; i < SCRUBBED_PROTO_NAMES.length; i++) {
   try {
    delete proto[SCRUBBED_PROTO_NAMES[i]]
   }
   catch {
    // Ignore non-configurable prototype properties
   }
  }
  proto = Object.getPrototypeOf(proto)
 }

 for (let i = 0; i < SCRUBBED_GLOBAL_NAMES.length; i++) {
  const key = SCRUBBED_GLOBAL_NAMES[i]
  try {
   delete globalThis[key]
  }
  catch {
   // Ignore non-configurable globals and fall through to defineProperty
  }
  if (key in globalThis) {
   try {
    Object.defineProperty(globalThis, key, {
     value: undefined,
     writable: false,
     configurable: false,
     enumerable: false,
    })
   }
   catch {
    try {
     globalThis[key] = undefined
    }
    catch {
     // Ignore frozen host bindings
    }
   }
  }
 }

 const intrinsicPrototypes = [
  Object.prototype,
  Function.prototype,
  Array.prototype,
  String.prototype,
  Number.prototype,
  Boolean.prototype,
  Date.prototype,
  RegExp.prototype,
  Map.prototype,
  Set.prototype,
  Promise.prototype,
  Error.prototype,
  typeof Uint8Array === 'function' ? Uint8Array.prototype : null,
  typeof Uint8Array === 'function' ? Object.getPrototypeOf(Uint8Array.prototype) : null,
 ]
 for (let i = 0; i < intrinsicPrototypes.length; i++) {
  const protoObj = intrinsicPrototypes[i]
  if (protoObj) {
   try {
    Object.preventExtensions(protoObj)
   }
   catch {
    // Ignore already non-extensible prototypes
   }
  }
 }
 for (const ns of [Math, JSON]) {
  if (ns) {
   try {
    Object.freeze(ns)
   }
   catch {
    // Ignore already frozen namespaces
   }
  }
 }
}

async function initWorkerTransport() {
 if (!isNodeRuntime && typeof globalThis.postMessage === 'function' && typeof globalThis.addEventListener === 'function') {
  const post = globalThis.postMessage.bind(globalThis)
  const handlers = new Set()
  globalThis.addEventListener('message', ev => {
   const payload = ev && typeof ev === 'object' && 'data' in ev ? ev.data : ev
   for (const fn of handlers) {
    fn(payload)
   }
  })
  scrubWorkerGlobals()
  return {
   post(msg) {
    post(msg)
   },
   onMessage(fn) {
    handlers.add(fn)
   },
  }
 }

 if (isNodeRuntime && typeof process.send === 'function') {
  const send = process.send.bind(process)
  const exit = process.exit.bind(process)
  const handlers = new Set()
  process.on('message', payload => {
   for (const fn of handlers) {
    fn(payload)
   }
  })
  process.on('disconnect', () => {
   exit(0)
  })
  scrubWorkerGlobals()
  return {
   post(msg) {
    try {
     if (send.length >= 2) {
      send(msg)
     }
     else {
      send(msg)
     }
    }
    catch {
     // Ignore IPC send after parent disconnect
    }
   },
   onMessage(fn) {
    handlers.add(fn)
   },
  }
 }

 const wtSpec = 'node:worker_threads'
 const { parentPort } = await import(wtSpec)
 if (!parentPort) {
  throw new Error('source-worker.mjs must run inside a Worker or IPC subprocess')
 }
 const post = parentPort.postMessage.bind(parentPort)
 const handlers = new Set()
 parentPort.on('message', payload => {
  for (const fn of handlers) {
   fn(payload)
  }
 })
 scrubWorkerGlobals()
 return {
  post(msg) {
   post(msg)
  },
  onMessage(fn) {
   handlers.add(fn)
  },
 }
}

const transport = await initWorkerTransport()
let nextRequestId = 0
const pendingRpc = new Map()

function callHostRpc(runId, method, params, lineContext) {
 return new Promise((resolve, reject) => {
  const requestId = ++nextRequestId
  pendingRpc.set(requestId, { runId, resolve, reject })
  transport.post({
   protocol: SOURCE_WORKER_PROTOCOL,
   type: 'rpc-request',
   runId,
   requestId,
   method,
   params,
   lineContext: lineContext
    ? {
     index: lineContext.index,
     lineNumber: lineContext.lineNumber,
     lineId: lineContext.lineId,
    }
    : { index: null, lineNumber: null, lineId: '' },
  })
 })
}

function assertWorkerKvSegment(raw, label) {
 const str = raw === null || raw === undefined ? '' : String(raw)
 if (!str || str.includes('#') || str.includes('\0')) {
  throw new Error(`Invalid ${label} in attenuated KV client`)
 }
 return str
}

function createWorkerDataProxy(runId, lineContext, prefix = '') {
 const joinPrefix = sub => {
  const cleanSub = String(sub ?? '').trim()
  if (!cleanSub) {
   return prefix
  }
  return prefix ? `${prefix}.${cleanSub}` : cleanSub
 }
 const proxy = Object.create(null)
 proxy.get = key => {
  const cleanKey = assertWorkerKvSegment(key, 'KV key')
  return callHostRpc(runId, 'data.get', { prefix, key: cleanKey }, lineContext)
 }
 proxy.set = (key, value) => {
  const cleanKey = assertWorkerKvSegment(key, 'KV key')
  return callHostRpc(runId, 'data.set', {
   prefix,
   key: cleanKey,
   value: value === null || value === undefined ? '' : String(value),
  }, lineContext)
 }
 proxy.delete = key => {
  const cleanKey = assertWorkerKvSegment(key, 'KV key')
  return callHostRpc(runId, 'data.delete', { prefix, key: cleanKey }, lineContext)
 }
 proxy.namespace = (...parts) => {
  const cleanParts = parts.map(p => assertWorkerKvSegment(p, 'KV namespace').trim()).filter(Boolean)
  if (cleanParts.length === 0) {
   throw new Error('Invalid KV namespace in attenuated KV client')
  }
  return createWorkerDataProxy(runId, lineContext, joinPrefix(cleanParts.join('.')))
 }
 return Object.freeze(proxy)
}

function createWorkerFetchProxy(runId, lineContext) {
 return async (url, init) => {
  const cleanHeaders = {}
  if (init && typeof init === 'object' && init.headers && typeof init.headers === 'object') {
   for (const [k, v] of Object.entries(init.headers)) {
    if (v !== undefined && v !== null) {
     cleanHeaders[String(k)] = String(v)
    }
   }
  }
  const cleanInit = init && typeof init === 'object'
   ? {
    ...(init.method !== undefined ? { method: String(init.method) } : {}),
    ...(Object.keys(cleanHeaders).length > 0 ? { headers: cleanHeaders } : {}),
    ...(init.body !== undefined && init.body !== null ? { body: String(init.body) } : {}),
   }
   : undefined
  const resp = await callHostRpc(runId, 'fetch', {
   url: String(url ?? ''),
   init: cleanInit,
  }, lineContext)
  if (!resp || typeof resp !== 'object') {
   return null
  }
  const bodyText = typeof resp.bodyText === 'string' ? resp.bodyText : ''
  const headersMap = resp.headers && typeof resp.headers === 'object' ? { ...resp.headers } : {}
  return {
   ok: Boolean(resp.ok),
   status: Number.isInteger(resp.status) ? resp.status : 200,
   statusText: typeof resp.statusText === 'string' ? resp.statusText : '',
   url: typeof resp.url === 'string' ? resp.url : String(url ?? ''),
   headers: {
    ...headersMap,
    get(name) {
     const key = String(name ?? '').toLowerCase()
     return Object.hasOwn(headersMap, key) ? headersMap[key] : null
    },
   },
   async text() {
    return bodyText
   },
   async json() {
    return JSON.parse(bodyText)
   },
  }
 }
}

function createWorkerConsoleProxy(runId, lineContext, secretValues = [], localLogs = null) {
 const emit = (level, rawArgs) => {
  const formatted = rawArgs.map(arg => {
   const text = typeof arg === 'string' ? arg : formatValue(arg)
   return secretValues.length > 0 ? redactSecretText(text, secretValues) : text
  })
  if (Array.isArray(localLogs)) {
   localLogs.push({ level, message: formatted.join(' '), ts: Date.now() })
  }
  callHostRpc(runId, 'console', { level, args: formatted }, lineContext).catch(() => {})
 }
 return Object.freeze({
  log: (...args) => emit('log', args),
  info: (...args) => emit('info', args),
  warn: (...args) => emit('warn', args),
  error: (...args) => emit('error', args),
 })
}

async function handleRunMessage(msg) {
 const {
  runId,
  filename = 'lane',
  lines = [],
  lineRecords = null,
  includePreviews = true,
  limits = null,
  inputsEnv = {},
  undefinedInputKeys = [],
  tablesScope = {},
  tableChange = null,
  secretMeta = {},
 } = msg

 const secretNames = Array.isArray(secretMeta.secretNames) ? secretMeta.secretNames : []
 const secretSetNames = Array.isArray(secretMeta.secretSetNames) ? secretMeta.secretSetNames : []
 const secretValues = Array.isArray(secretMeta.secretValues) ? secretMeta.secretValues : []
 const lineContext = { index: null, lineNumber: null, lineId: '' }
 const executionBudget = limits ? createExecutionBudget(limits) : undefined

 const exportFn = (firstArg, secondArg, thirdArg) =>
  callHostRpc(runId, 'exportLaneLine', { firstArg, secondArg, thirdArg }, lineContext)

 const deployFn = (targetId, deployOpts) =>
  callHostRpc(runId, 'deployLane', { targetId: String(targetId ?? ''), deployOpts }, lineContext)

 let helperWillScope = null

 const workerEnv = {
  console: createWorkerConsoleProxy(runId, lineContext, secretValues),
  data: createWorkerDataProxy(runId, lineContext),
  Math,
  Number,
  JSON,
  Date,
  Array,
  fetch: createWorkerFetchProxy(runId, lineContext),
  async syncTable(tblQuery, records, keyCol) {
   const resp = await callHostRpc(runId, 'syncTable', {
    tblQuery: String(tblQuery ?? ''),
    records: Array.isArray(records) ? records : [],
    keyCol: keyCol === undefined || keyCol === null ? undefined : String(keyCol),
   }, lineContext)
   if (resp && resp.tablesScope && typeof resp.tablesScope === 'object') {
    Object.assign(workerEnv, resp.tablesScope)
   }
   return resp && resp.result ? resp.result : { ok: false, count: 0, added: 0, updated: 0 }
  },
  async importLane(targetId, ...path) {
   const cleanTarget = targetId === undefined || targetId === null ? '' : String(targetId)
   if (!cleanTarget) {
    return undefined
   }
   const encoded = await callHostRpc(runId, 'importLane', {
    targetId: cleanTarget,
    path: path.map(p => String(p ?? '')),
   }, lineContext)
   if (!helperWillScope) {
    helperWillScope = field({ Math, Number, JSON, Date, Array }, { disallowLoad: true, limits, executionBudget })
   }
   return decodeWireValue(encoded, {
    compileWill: ast => helperWillScope.will(['@', ...ast]),
   })
  },
  exportLaneLine: exportFn,
  setLaneLine: exportFn,
  syncLaneTable(targetId, tblQuery, records, keyCol) {
   return callHostRpc(runId, 'syncLaneTable', {
    targetId: String(targetId ?? ''),
    tblQuery: String(tblQuery ?? ''),
    records: Array.isArray(records) ? records : [],
    keyCol: keyCol === undefined || keyCol === null ? undefined : String(keyCol),
   }, lineContext)
  },
  deployLane: deployFn,
  resyncLane: deployFn,
  tableChange: tableChange && typeof tableChange === 'object' ? tableChange : null,
  respond: createResponseHelper(),
 }

 if (Array.isArray(undefinedInputKeys)) {
  for (const key of undefinedInputKeys) {
   if (typeof key === 'string' && key && key !== '__proto__') {
    workerEnv[key] = undefined
   }
  }
 }
 if (inputsEnv && typeof inputsEnv === 'object') {
  for (const [k, v] of Object.entries(inputsEnv)) {
   if (k !== '__proto__') {
    workerEnv[k] = v
   }
  }
 }
 if (tablesScope && typeof tablesScope === 'object') {
  for (const [k, v] of Object.entries(tablesScope)) {
   if (k !== '__proto__') {
    workerEnv[k] = v
   }
  }
 }
 if (secretNames.length > 0) {
  workerEnv.__secretNames = secretNames
  workerEnv.__secretSetNames = secretSetNames
  workerEnv.__secretValues = secretValues
 }

 const compiled = compileFieldScriptLines(lines, { filename, limits })
 const outcome = await runCompiledLines(compiled, {
  initialState: workerEnv,
  lineContext,
  lineRecords,
  includePreviews,
  limits,
  executionBudget,
  disallowLoad: true,
  onLineStart: info => {
   transport.post({
    protocol: SOURCE_WORKER_PROTOCOL,
    type: 'line-start',
    runId,
    index: info.index,
    lineNumber: info.lineNumber,
    lineId: info.lineId,
   })
  },
  onLineComplete: res => {
   const safeVal = secretValues.length > 0 ? redactSecretValue(res.value, secretValues) : res.value
   transport.post({
    protocol: SOURCE_WORKER_PROTOCOL,
    type: 'line-complete',
    runId,
    index: res.index,
    result: {
     index: res.index,
     lineNumber: res.lineNumber,
     source: res.source,
     value: encodeWireValue(safeVal),
     preview: res.preview,
     error: res.error,
     isEmpty: res.isEmpty,
     isComment: res.isComment,
    },
   })
  },
 })

 const encodedResults = outcome.results.map(res => {
  const safeVal = secretValues.length > 0 ? redactSecretValue(res.value, secretValues) : res.value
  return {
   index: res.index,
   lineNumber: res.lineNumber,
   source: res.source,
   value: encodeWireValue(safeVal),
   preview: res.preview,
   error: res.error,
   isEmpty: res.isEmpty,
   isComment: res.isComment,
  }
 })
 const encodedState = encodeWireState(outcome.state, WORKER_BUILTIN_STATE_KEYS)
 const encodedSent = Array.isArray(outcome.sent)
  ? outcome.sent.map(pkt => ({
   wire: pkt && typeof pkt.wire === 'string' ? pkt.wire : serializeTransportPacket(pkt),
  }))
  : []

 transport.post({
  protocol: SOURCE_WORKER_PROTOCOL,
  type: 'run-complete',
  runId,
  results: encodedResults,
  state: encodedState,
  sent: encodedSent,
  budget: executionBudget
   ? {
    steps: executionBudget.steps,
    exhausted: Boolean(executionBudget.exhausted),
    exhaustedKind: executionBudget.exhaustedKind || null,
    error: executionBudget.exhaustedError ? executionBudget.exhaustedError.message : null,
   }
   : null,
 })
}

async function handleSimulateHttpMessage(msg) {
 const {
  runId,
  laneId = 'lane',
  title = '',
  lines = [],
  inputs = [],
  inputsEnv = null,
  undefinedInputKeys = [],
  tablesScope = {},
  secretMeta = {},
  limits = null,
  req = {},
  cors = true,
 } = msg

 const secretNames = Array.isArray(secretMeta && secretMeta.secretNames) ? secretMeta.secretNames : []
 const secretSetNames = Array.isArray(secretMeta && secretMeta.secretSetNames) ? secretMeta.secretSetNames : []
 const secretValues = Array.isArray(secretMeta && secretMeta.secretValues) ? secretMeta.secretValues : []
 const logs = []
 const startMs = Date.now()
 const requestObj = buildRequestObject(req)
 const lineContext = { index: null, lineNumber: null, lineId: '' }
 const executionBudget = limits ? createExecutionBudget(limits) : undefined
 let helperWillScope = null

 const buildSimState = reqForRun => {
  const env = {
   console: createWorkerConsoleProxy(runId, lineContext, secretValues, logs),
   data: createWorkerDataProxy(runId, lineContext),
   Math,
   Number,
   JSON,
   Date,
   Array,
   fetch: createWorkerFetchProxy(runId, lineContext),
   async importLane(targetId, ...path) {
    const cleanTarget = targetId === undefined || targetId === null ? '' : String(targetId)
    if (!cleanTarget) {
     return undefined
    }
    const encoded = await callHostRpc(runId, 'importLane', {
     targetId: cleanTarget,
     path: path.map(p => String(p ?? '')),
    }, lineContext)
    if (!helperWillScope) {
     helperWillScope = field({ Math, Number, JSON, Date, Array }, { disallowLoad: true, limits, executionBudget })
    }
    return decodeWireValue(encoded, {
     compileWill: ast => helperWillScope.will(['@', ...ast]),
    })
   },
   respond: createResponseHelper(),
   ...(reqForRun ? { req: reqForRun } : {}),
  }
  if (Array.isArray(inputs)) {
   for (const entry of inputs) {
    if (entry && typeof entry.name === 'string' && entry.name.trim()) {
     env[entry.name.trim()] = defaultValueForType(normalizePrimitiveType(entry.type))
    }
   }
  }
  if (Array.isArray(undefinedInputKeys)) {
   for (const key of undefinedInputKeys) {
    if (typeof key === 'string' && key && key !== '__proto__') {
     env[key] = undefined
    }
   }
  }
  if (inputsEnv && typeof inputsEnv === 'object') {
   for (const [k, v] of Object.entries(inputsEnv)) {
    if (k !== '__proto__') {
     env[k] = v
    }
   }
  }
  if (tablesScope && typeof tablesScope === 'object') {
   const clonedTables = cloneScopeData(tablesScope)
   if (clonedTables && typeof clonedTables === 'object') {
    for (const [k, v] of Object.entries(clonedTables)) {
     if (k !== '__proto__') {
      env[k] = v
     }
    }
   }
  }
  return env
 }

 const simTransport = createTransport()
 const compiled = compileFieldScriptLines(lines, { filename: laneId || 'lane', limits })
 const startupOutcome = await runCompiledLines(compiled, {
  initialState: buildSimState(requestObj),
  transport: simTransport,
  includePreviews: false,
  limits,
  executionBudget,
  disallowLoad: true,
 })

 const runFreshLane = async freshReq => {
  if (freshReq === requestObj) {
   return startupOutcome
  }
  return runCompiledLines(compiled, {
   initialState: buildSimState(freshReq),
   transport: createTransport(),
   includePreviews: false,
   limits,
   executionBudget,
   disallowLoad: true,
  })
 }

 let httpResult
 if (executionBudget && executionBudget.exhausted) {
  const respondHelper = createResponseHelper()
  const errMsg = executionBudget.exhaustedError && executionBudget.exhaustedError.message
   ? executionBudget.exhaustedError.message
   : 'Execution limit exceeded'
  httpResult = {
   ...normalizeHttpResult(respondHelper(500, { error: errMsg }), { cors, method: requestObj.method }),
   mode: 'error',
   handlerName: null,
   detectedHandlers: [],
  }
 }
 else {
  httpResult = await executeLaneHttpRequest({
   req: requestObj,
   laneState: startupOutcome.state,
   runFreshLane,
   transport: simTransport,
   startupPackets: Array.isArray(startupOutcome.sent) ? startupOutcome.sent : [],
   title: typeof title === 'string' ? title : '',
   cors,
  })
 }

 if (secretValues.length > 0 && httpResult && typeof httpResult === 'object') {
  if (typeof httpResult.bodyText === 'string') {
   httpResult.bodyText = redactSecretText(httpResult.bodyText, secretValues)
  }
  if (httpResult.bodyValue !== undefined) {
   httpResult.bodyValue = redactSecretValue(httpResult.bodyValue, secretValues)
  }
  if (httpResult._viewRender && typeof httpResult._viewRender === 'object') {
   if (typeof httpResult._viewRender.title === 'string') {
    httpResult._viewRender.title = redactSecretText(httpResult._viewRender.title, secretValues)
   }
   if (httpResult._viewRender.headers && typeof httpResult._viewRender.headers === 'object') {
    httpResult._viewRender.headers = redactSecretValue(httpResult._viewRender.headers, secretValues)
   }
   if (Array.isArray(httpResult._viewRender.packets)) {
    const seen = new WeakMap()
    httpResult._viewRender.packets = httpResult._viewRender.packets.map(pkt => {
     if (!pkt || typeof pkt !== 'object') {
      return pkt
     }
     const cleanPkt = { ...pkt }
     if (Array.isArray(cleanPkt.args)) {
      cleanPkt.args = redactSecretValue(cleanPkt.args, secretValues, seen)
     }
     if (cleanPkt.bindings && typeof cleanPkt.bindings === 'object') {
      cleanPkt.bindings = redactSecretValue(cleanPkt.bindings, secretValues, seen)
     }
     return cleanPkt
    })
   }
  }
 }

 const durationMs = Math.max(0, Date.now() - startMs)
 transport.post({
  protocol: SOURCE_WORKER_PROTOCOL,
  type: 'simulate-complete',
  runId,
  response: {
   ...httpResult,
   durationMs,
   logs,
   budget: executionBudget
    ? {
     steps: executionBudget.steps,
     exhausted: Boolean(executionBudget.exhausted),
     exhaustedKind: executionBudget.exhaustedKind || null,
    }
    : null,
  },
 })
}

transport.onMessage(raw => {
 if (!raw || typeof raw !== 'object' || raw.protocol !== SOURCE_WORKER_PROTOCOL) {
  return
 }
 if (raw.type === 'rpc-response') {
  const pending = pendingRpc.get(raw.requestId)
  if (!pending) {
   return
  }
  pendingRpc.delete(raw.requestId)
  if (raw.ok) {
   pending.resolve(raw.result)
  }
  else {
   pending.reject(new Error(raw.error || 'Host RPC error'))
  }
  return
 }
 if (raw.type === 'run') {
  handleRunMessage(raw).catch(err => {
   transport.post({
    protocol: SOURCE_WORKER_PROTOCOL,
    type: 'run-error',
    runId: raw.runId,
    error: err instanceof Error ? err.message : String(err),
   })
  })
  return
 }
 if (raw.type === 'simulate-http') {
  handleSimulateHttpMessage(raw).catch(err => {
   transport.post({
    protocol: SOURCE_WORKER_PROTOCOL,
    type: 'run-error',
    runId: raw.runId,
    error: err instanceof Error ? err.message : String(err),
   })
  })
 }
})

transport.post({
 protocol: SOURCE_WORKER_PROTOCOL,
 type: 'worker-ready',
})
