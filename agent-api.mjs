import {
 CELL_FLAGS,
 buildTablesScope,
 canSetCellFlag,
 coerceDataValue,
 defaultDataValue,
 defaultValueForType,
 describeValue,
 isReadOnlyRemoteTable,
 isRemoteTable,
 listScopeEntries,
 normalizeCellFlag,
 normalizeLaneFeatures,
 normalizeLaneMinimizeSide,
 normalizeLanePath,
 normalizeLaneWidth,
 normalizePrimitiveType,
 normalizeRowFlags,
 normalizeTableImportMode,
 normalizeTableRemoteSpec,
 parseCellValue,
 parseColumnType,
 parseLaneFeatures,
 resolveImportValue,
 setRowCellFlag,
 syncTableRowsInMemory,
 validateFieldScriptLine,
 validateFieldScriptLines,
} from './field.mjs'
import { attenuateKv, formatDataDirLabel, httpKV, isSessionDirsDisabled, normalizeDataDir } from './data.mjs'
import { verifyApiSessionToken } from './data-proxy.mjs'
import { createAgentEventHub, defaultAgentEventHub } from './event-hub.mjs'
import { hasJsonContentType, isAllowedLocalOrigin } from './http-security.mjs'
import {
 DEFAULT_PACKAGE_ID,
 addLaneTable,
 addTableRow,
 checkExportTargetsAccess,
 checkLaneAccess,
 compactLaneChunks,
 clearTableRows,
 collectLaneSyncBundle,
 computeLaneScriptHash,
 deleteLaneSecret,
 deleteLaneTable,
 deleteTableRow,
 formatAgentContext,
 generateLineId,
 getDefaultServerSecretStore,
 getLaneDeployStatus,
 getLanePackageId,
 inspectSessionForAgent,
 listPackageSessions,
 loadDeployServers,
 loadDeployments,
 loadLaneDeployment,
 loadLaneScript,
 loadLaneTables,
 loadSessionCatalog,
 loadTableUpdates,
 normalizeExportTargetsAndValue,
 openPackageInSession,
 recordTableDeploymentUpdate,
 registerLaneInPackage,
 resolveLaneSecrets,
 resolveRegistryKv,
 resolveSessionKv,
 saveDeployedLaneScript,
 saveLaneDeployment,
 saveLaneScript,
 saveScriptLinesAndIndex,
 saveSessionVersion,
 saveTableRow,
 saveTableRowFlags,
 saveTableSchema,
 saveTableSchemaAndRows,
 setLaneSecret,
 setTargetLaneLine,
} from './storage.mjs'
import { executeLaneResync } from './deploy-api.mjs'
import {
 createResponseHelper,
 detectLaneHandlers,
} from './lane-http.mjs'
import {
 createSafeExternalFetch,
 runLinesInWorker,
 simulateLaneRequestInWorker,
} from './sandbox.mjs'
import {
 captureStoryEnvInputs,
 createStoryRunRecorder,
 recordLaneStoryFromRun,
 trackStoryExportLineCall,
 trackStoryExportTableCall,
 trackStoryImportCall,
} from './story.mjs'

const MAX_JSON_BODY_BYTES = 4 * 1024 * 1024
const CELL_FLAG_CHOICES = [...CELL_FLAGS, 'none']
const CELL_FLAG_EXPECTED_TEXT = `${CELL_FLAGS.map(flag => `"${flag}"`).join(', ')}, or "none"`

export const DEFAULT_AGENT_DATA_URL = 'http://localhost:8080/api/data?mode=disk'

export { createAgentEventHub, defaultAgentEventHub }

export function resolveAgentRootKv(rootKvOrOptions = null) {
 if (rootKvOrOptions && typeof rootKvOrOptions.get === 'function' && typeof rootKvOrOptions.set === 'function') {
  return rootKvOrOptions
 }
 const opts = rootKvOrOptions && typeof rootKvOrOptions === 'object' ? rootKvOrOptions : {}
 const baseUrl = opts.baseUrl || DEFAULT_AGENT_DATA_URL
 return httpKV({
  baseUrl,
  basePath: opts.basePath || null,
  switchable: true,
  headers: opts.headers || null,
  sessionToken: opts.sessionToken,
  proxyCapabilities: opts.proxyCapabilities !== false,
 })
}

export function formatTableWithNamedRows(table) {
 if (!table || typeof table !== 'object') {
  return null
 }
 const columns = Array.isArray(table.columns) ? table.columns : []
 const rows = Array.isArray(table.rows) ? table.rows : []
 const namedRows = rows.map(row => {
  const values = row && row.values && typeof row.values === 'object' ? row.values : {}
  const rawFlags = row && row.flags && typeof row.flags === 'object' ? row.flags : null
  const record = { _rowId: row && row.id ? String(row.id) : '' }
  const namedFlags = {}
  for (const col of columns) {
   if (!col || !col.id) {
    continue
   }
   const key = col.name && String(col.name).trim() ? String(col.name).trim() : String(col.id)
   record[key] = Object.hasOwn(values, col.id) ? values[col.id] : defaultDataValue(col, col.multiple)
   if (rawFlags && Object.hasOwn(rawFlags, col.id)) {
    const normFlag = normalizeCellFlag(rawFlags[col.id])
    if (normFlag) {
     namedFlags[key] = normFlag
    }
   }
  }
  if (Object.keys(namedFlags).length > 0) {
   record._flags = namedFlags
  }
  return record
 })
 const out = {
  id: String(table.id || ''),
  name: String(table.name || ''),
  columns,
  rowCount: rows.length,
  rows,
  namedRows,
 }
 if (isRemoteTable(table)) {
  out.remote = normalizeTableRemoteSpec(table.remote, { includeRuntimeStatus: true })
 }
 return out
}

function resolveCatalogLaneId(catalog, rawQuery) {
 const query = rawQuery !== undefined && rawQuery !== null ? String(rawQuery).trim() : ''
 if (!query) {
  return ''
 }
 const list = Array.isArray(catalog) ? catalog : []
 const exactId = list.find(item => item && item.id === query)
 if (exactId) {
  return exactId.id
 }
 const lower = query.toLowerCase()
 const exactTitle = list.find(item => item && String(item.title || '').trim().toLowerCase() === lower)
 if (exactTitle) {
  return exactTitle.id
 }
 const prefixMatch = list.find(item =>
  item && (
   String(item.id || '').toLowerCase().startsWith(lower) ||
   String(item.title || '').trim().toLowerCase().includes(lower)
  )
 )
 return prefixMatch ? prefixMatch.id : query
}

export async function agentListSessions(rootKv, options = {}) {
 const kv = resolveAgentRootKv(rootKv)
 const registryKv = resolveRegistryKv(kv)
 const sessionDirsDisabled = isSessionDirsDisabled(kv)
 const res = await listPackageSessions(registryKv, options.packageId || DEFAULT_PACKAGE_ID)
 const sessions = Array.isArray(res && res.sessions) ? res.sessions : []
 return {
  ok: true,
  packageId: res.packageId || DEFAULT_PACKAGE_ID,
  sessionDirsDisabled,
  count: sessions.length,
  activeSession: sessions[0] || null,
  sessions,
 }
}

export async function agentResolveSessionAndLane(rootKv, options = {}) {
 const kv = resolveAgentRootKv(rootKv)
 const opts = options && typeof options === 'object' ? options : {}
 const baseInfo = await inspectSessionForAgent(kv, {
  sessionId: opts.sessionId,
  dataDir: opts.dataDir,
 })
 const sessionKv = resolveSessionKv(kv, baseInfo.dataDir)
 const catalog = Array.isArray(baseInfo.catalog) ? baseInfo.catalog : []

 const rawQuery = opts.laneId !== undefined && opts.laneId !== null
  ? String(opts.laneId).trim()
  : (opts.lane !== undefined && opts.lane !== null ? String(opts.lane).trim() : '')

 const resolvedLaneId = resolveCatalogLaneId(catalog, rawQuery)

 return {
  rootKv: kv,
  registryKv: resolveRegistryKv(kv),
  sessionKv,
  sessions: baseInfo.sessions,
  activeSession: baseInfo.activeSession,
  dataDir: baseInfo.dataDir,
  openPackages: baseInfo.openPackages,
  openPackageIds: baseInfo.openPackageIds,
  catalog,
  laneId: resolvedLaneId,
 }
}

export async function agentGetSession(rootKv, options = {}) {
 const resolved = await agentResolveSessionAndLane(rootKv, options)
 const sessionDirsDisabled = isSessionDirsDisabled(resolved.rootKv)
 const active = resolved.activeSession
 const openLaneIds = active && Array.isArray(active.laneIds) ? active.laneIds : []
 const catalogById = new Map(resolved.catalog.map(item => [item.id, item]))
 const openLanes = openLaneIds.map(id => catalogById.get(id) || { id, title: id, packageId: DEFAULT_PACKAGE_ID })
 const contextText = formatAgentContext({
  sessionId: active ? active.id : '',
  sessionName: active ? active.name : '',
  dataDir: resolved.dataDir,
  dataDirConfirmed: active ? active.dataDirConfirmed : Boolean(resolved.dataDir),
  sessionDirsDisabled,
  openPackages: resolved.openPackages,
  openPackageIds: resolved.openPackageIds,
  activePackageId: active ? active.activePackageId : '',
  openLanes,
  pathname: active ? active.pathname : '/',
 })
 return {
  ok: true,
  activeSession: active,
  dataDir: resolved.dataDir,
  dataDirLabel: formatDataDirLabel(resolved.dataDir, active ? active.dataDirConfirmed : Boolean(resolved.dataDir)),
  sessionDirsDisabled,
  openPackages: resolved.openPackages,
  openPackageIds: resolved.openPackageIds,
  openLanes,
  catalog: resolved.catalog,
  sessions: resolved.sessions,
  agentContext: contextText,
 }
}

export async function agentGetLane(rootKv, options = {}) {
 const resolved = await agentResolveSessionAndLane(rootKv, options)
 if (!resolved.laneId) {
  return {
   ok: false,
   error: 'laneId or lane title is required',
   activeSession: resolved.activeSession,
   dataDir: resolved.dataDir,
   catalog: resolved.catalog,
  }
 }
 const inspected = await inspectSessionForAgent(resolved.rootKv, {
  sessionId: resolved.activeSession ? resolved.activeSession.id : options.sessionId,
  dataDir: resolved.dataDir,
  laneId: resolved.laneId,
 })
 const lane = inspected.lane
 if (!lane) {
  return {
   ok: false,
   error: `Lane "${resolved.laneId}" could not be loaded`,
  }
 }
 const deployStatus = await getLaneDeployStatus(resolved.registryKv, resolved.sessionKv, resolved.laneId)
 const parsedFeatures = parseLaneFeatures(lane.features)
 const rawTables = Array.isArray(lane.tables) ? lane.tables : []
 const formattedTables = await Promise.all(
  rawTables.map(async tbl => {
   const formatted = formatTableWithNamedRows(tbl)
   if (!formatted) {
    return null
   }
   const updates = await loadTableUpdates(resolved.sessionKv, resolved.sessionKv.namespace(lane.id), lane.id, tbl.id)
   return {
    ...formatted,
    updates,
   }
  })
 )
 const cleanFormattedTables = formattedTables.filter(Boolean)
 const active = resolved.activeSession
 const sessionDirsDisabled = isSessionDirsDisabled(resolved.rootKv)
 const contextText = formatAgentContext({
  sessionId: active ? active.id : '',
  sessionName: active ? active.name : '',
  dataDir: resolved.dataDir,
  dataDirConfirmed: active ? active.dataDirConfirmed : Boolean(resolved.dataDir),
  sessionDirsDisabled,
  openPackages: resolved.openPackages,
  openPackageIds: resolved.openPackageIds,
  activePackageId: active ? active.activePackageId : '',
  laneId: lane.id,
  laneTitle: lane.title,
  lanePackageId: lane.packageId,
  lanePath: lane.path,
  pathname: active ? active.pathname : '/',
 })
 return {
  ok: true,
  activeSession: active,
  dataDir: resolved.dataDir,
  lane: {
   ...lane,
   featuresParsed: parsedFeatures,
   tables: cleanFormattedTables,
  },
  deployStatus,
  agentContext: contextText,
 }
}

const EVAL_EXCLUDED_SCOPE_KEYS = new Set([
 'Array',
 'Date',
 'JSON',
 'Math',
 'Number',
 'argv',
 'console',
 'data',
 'deployLane',
 'document',
 'exportLaneLine',
 'fetch',
 'importLane',
 'respond',
 'resyncLane',
 'setLaneLine',
 'syncLaneTable',
 'syncTable',
 'tableChange',
 'window',
])

// Headless lane evaluation never opens its own network path: external fetch goes through the Civil Command
// network proxy (the HTTP server's network policy in-process, or POST /api/vault/fetch for ./cc and MCP stdio).
export function createLaneProxyFetch(rootKv, networkPolicy = null) {
 if (networkPolicy && typeof networkPolicy.authorize === 'function') {
  return createSafeExternalFetch({ authorize: networkPolicy.authorize })
 }
 const proxyFetch = rootKv && typeof rootKv.externalFetch === 'function' ? rootKv.externalFetch : null
 if (proxyFetch) {
  return (url, init) => proxyFetch(url, init)
 }
 return async () => {
  const err = new Error('External fetch is disabled: no Civil Command network proxy is available for this evaluation')
  err.code = 'network-proxy-required'
  throw err
 }
}

export async function agentEvalLane(rootKv, options = {}) {
 const resolved = await agentResolveSessionAndLane(rootKv, options)
 if (!resolved.laneId) {
  return { ok: false, error: 'laneId or lane title is required' }
 }
 const sessionKv = resolved.sessionKv
 const openPackageIds = resolved.openPackageIds
 const applyExports = Boolean(options.applyExports)
 const eventHub = options.eventHub || defaultAgentEventHub
 const logs = []

 const mockConsole = {
  log(...args) { logs.push({ level: 'log', message: args.map(a => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ') }) },
  info(...args) { logs.push({ level: 'info', message: args.map(a => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ') }) },
  warn(...args) { logs.push({ level: 'warn', message: args.map(a => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ') }) },
  error(...args) { logs.push({ level: 'error', message: args.map(a => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ') }) },
 }

 const evalCache = new Map()
 const lockedPackagesById = new Map()
 const pendingExports = []
 const changedExportLaneIds = new Set()
 const safeFetch = typeof options.fetch === 'function'
  ? options.fetch
  : createLaneProxyFetch(rootKv, options.networkPolicy)

 async function evaluateLaneById(targetId, stack = new Set(), isRoot = false) {
  const cleanId = String(targetId || '').trim()
  if (!cleanId) {
   return { ok: false, state: null, error: 'No target lane selected' }
  }
  if (stack.has(cleanId)) {
   return { ok: false, state: null, error: 'Circular lane import detected' }
  }
  if (!isRoot && Array.isArray(openPackageIds)) {
   const access = await checkLaneAccess(sessionKv, openPackageIds, cleanId)
   if (!access.allowed) {
    return { ok: false, state: null, error: 'Access denied: lane belongs to a locked package' }
   }
  }
  if (!isRoot && evalCache.has(cleanId)) {
   return evalCache.get(cleanId)
  }

  const nextStack = new Set(stack)
  nextStack.add(cleanId)

  const laneData = sessionKv.namespace(cleanId)
  const [title, inputsRaw, scriptLoaded, tables] = await Promise.all([
   laneData.get('title'),
   laneData.get('inputs'),
   loadLaneScript(sessionKv, laneData, cleanId, null),
   loadLaneTables(sessionKv, laneData, cleanId, { openPackageIds }),
  ])

  let inputs = []
  if (typeof inputsRaw === 'string' && inputsRaw.trim().startsWith('[')) {
   try {
    const parsed = JSON.parse(inputsRaw)
    if (Array.isArray(parsed)) {
     inputs = parsed
    }
   }
   catch {
    inputs = []
   }
  }

  const inputOverrides = isRoot && options.inputs && typeof options.inputs === 'object' ? options.inputs : null
  const scriptRecords = Array.isArray(scriptLoaded && scriptLoaded.records) ? scriptLoaded.records : []
  const lines = isRoot && Array.isArray(options.lines)
   ? options.lines.map(String)
   : scriptRecords.map(r => (r && r.text !== undefined && r.text !== null ? String(r.text) : ''))
  const lineContext = { index: null, lineNumber: null, lineId: '' }
  const trigger = options.trigger
   ? String(options.trigger)
   : (options.tableChange ? 'table-change' : 'agent')
  const storyRecorder = isRoot && options.recordStory !== false
   ? createStoryRunRecorder({ laneId: cleanId, trigger })
   : null
  const env = {
   console: mockConsole,
   data: attenuateKv(laneData),
   Math,
   Number,
   JSON,
   Date,
   Array,
   fetch: safeFetch,
   respond: createResponseHelper(),
   syncTable: async (tblQuery, records, keyCol) => {
    const res = syncTableRowsInMemory(tables, tblQuery, records, keyCol)
    if (res.ok && res.table) {
     Object.assign(env, buildTablesScope(tables))
     await saveTableSchemaAndRows(sessionKv, laneData, cleanId, res.table)
     eventHub.emit({
      type: 'lane-updated',
      sessionId: resolved.activeSession ? resolved.activeSession.id : null,
      dataDir: resolved.dataDir,
      laneId: cleanId,
      action: 'sync-table',
      tableId: res.table.id,
     })
     if (isRemoteTable(res.table)) {
      eventHub.emit({
       type: 'lane-updated',
       sessionId: resolved.activeSession ? resolved.activeSession.id : null,
       dataDir: resolved.dataDir,
       laneId: res.table.remote.laneId,
       action: 'sync-table',
       tableId: res.table.remote.tableId,
      })
     }
    }
    return res
   },
   syncLaneTable: async (targetLaneId, tblQuery, records, keyCol) => {
    const cleanTarget = String(targetLaneId || '').trim()
    const cleanTbl = String(tblQuery || '').trim()
    if (!cleanTarget) {
     const errRes = { ok: false, changed: false, count: 0, error: 'Target lane ID is required' }
     if (storyRecorder) {
      trackStoryExportTableCall({
       recorder: storyRecorder,
       lineContext,
       targetLaneId: cleanTarget,
       laneTitle: cleanTarget,
       tableName: cleanTbl,
       records,
       result: errRes,
      })
     }
     return errRes
    }
    if (!cleanTbl) {
     const errRes = { ok: false, changed: false, count: 0, error: 'Target table name or ID is required' }
     if (storyRecorder) {
      trackStoryExportTableCall({
       recorder: storyRecorder,
       lineContext,
       targetLaneId: cleanTarget,
       laneTitle: cleanTarget,
       tableName: cleanTbl,
       records,
       result: errRes,
      })
     }
     return errRes
    }
    if (Array.isArray(openPackageIds)) {
     const access = await checkLaneAccess(sessionKv, openPackageIds, cleanTarget)
     if (!access.allowed) {
      const errRes = { ok: false, changed: false, laneId: cleanTarget, count: 0, error: 'Access denied: lane belongs to a locked package' }
      if (storyRecorder) {
       trackStoryExportTableCall({
        recorder: storyRecorder,
        lineContext,
        targetLaneId: cleanTarget,
        laneTitle: cleanTarget,
        tableName: cleanTbl,
        records,
        result: errRes,
       })
      }
      return errRes
     }
    }
    const targetData = sessionKv.namespace(cleanTarget)
    const targetTables = await loadLaneTables(sessionKv, targetData, cleanTarget, { openPackageIds })
    const res = syncTableRowsInMemory(targetTables, cleanTbl, records, keyCol)
    if (res.ok && res.table) {
     await saveTableSchemaAndRows(sessionKv, targetData, cleanTarget, res.table)
     evalCache.delete(cleanTarget)
     eventHub.emit({
      type: 'lane-updated',
      sessionId: resolved.activeSession ? resolved.activeSession.id : null,
      dataDir: resolved.dataDir,
      laneId: cleanTarget,
      action: 'sync-lane-table',
      tableId: res.table.id,
     })
     if (isRemoteTable(res.table)) {
      evalCache.delete(res.table.remote.laneId)
      eventHub.emit({
       type: 'lane-updated',
       sessionId: resolved.activeSession ? resolved.activeSession.id : null,
       dataDir: resolved.dataDir,
       laneId: res.table.remote.laneId,
       action: 'sync-lane-table',
       tableId: res.table.remote.tableId,
      })
     }
    }
    const outRes = { ...res, laneId: cleanTarget }
    if (storyRecorder) {
     const targetTitleRaw = await targetData.get('title')
     const laneTitle = targetTitleRaw ? String(targetTitleRaw).trim() : cleanTarget
     trackStoryExportTableCall({
      recorder: storyRecorder,
      lineContext,
      targetLaneId: cleanTarget,
      laneTitle,
      tableName: cleanTbl,
      records,
      result: outRes,
     })
    }
    return outRes
   },
   deployLane: async (targetLaneId, deployOpts = null) => {
    const cleanTarget = String(targetLaneId || '').trim()
    if (!cleanTarget) {
     return { ok: false, status: 'error', error: 'Target lane ID is required' }
    }
    if (Array.isArray(openPackageIds)) {
     const access = await checkLaneAccess(sessionKv, openPackageIds, cleanTarget)
     if (!access.allowed) {
      return { ok: false, status: 'error', laneId: cleanTarget, error: 'Access denied: lane belongs to a locked package' }
     }
    }
    const optsObj = deployOpts && typeof deployOpts === 'object' ? deployOpts : {}
    const tableChange = isRoot && options.tableChange && typeof options.tableChange === 'object' ? options.tableChange : null
    const tableQuery = optsObj.tableId || optsObj.table || optsObj.tableName || (tableChange ? (tableChange.tableId || tableChange.tableName) : '')
    const srcTable = tableQuery ? findTableByIdOrName(tables, tableQuery) : (tables[0] || null)
    if (tableChange && (optsObj.table || optsObj.tableId || optsObj.tableName) && srcTable) {
     const matchesChangedTable = tableChange.tableId === srcTable.id ||
      (tableChange.tableName && String(tableChange.tableName).toLowerCase() === String(srcTable.name || '').toLowerCase())
     if (!matchesChangedTable && optsObj.changed === false && !optsObj.force) {
      return { ok: true, skipped: true, status: 'up-to-date', laneId: cleanTarget }
     }
    }
    const [dep, servers, targetTitle] = await Promise.all([
     loadLaneDeployment(resolved.registryKv, cleanTarget),
     loadDeployServers(resolved.registryKv),
     sessionKv.namespace(cleanTarget).get('title'),
    ])
    const srv = dep && dep.serverId ? (servers.find(s => s && s.id === dep.serverId) || null) : null
    const resolvedTitle = (targetTitle && String(targetTitle).trim()) || (dep && dep.title) || cleanTarget
    const bundle = await collectLaneSyncBundle(sessionKv, cleanTarget, {
     includeImports: Boolean(dep && dep.includeImports),
     openPackageIds,
    })
    const resyncRes = await executeLaneResync({
     laneId: cleanTarget,
     deployment: dep,
     server: srv,
     bundle,
    })
    const nowIso = (resyncRes && resyncRes.deployedAt) || new Date().toISOString()
    if (resyncRes.ok) {
     const snapRecs = bundle.lanes[0] && Array.isArray(bundle.lanes[0].records) ? bundle.lanes[0].records : []
     await saveDeployedLaneScript(resolved.registryKv, cleanTarget, snapRecs, nowIso)
     if (dep) {
      await saveLaneDeployment(resolved.registryKv, {
       ...dep,
       lastSyncedAt: nowIso,
       lastDeployedAt: nowIso,
       lastSyncLaneIds: bundle.lanes.map(l => l.id),
       publicUrl: resyncRes.publicUrl || dep.publicUrl || '',
      })
     }
    }
    const recCount = optsObj.recordCount !== undefined && optsObj.recordCount !== null
     ? Number(optsObj.recordCount)
     : null
    const countLabel = Number.isFinite(recCount)
     ? `${recCount} public ${recCount === 1 ? 'item' : 'items'}`
     : 'records'
    const srvLabel = srv && srv.name ? ` to ${srv.name}` : ''
    const summaryText = optsObj.summary
     ? String(optsObj.summary)
     : (resyncRes.ok
      ? `Synced ${countLabel} & deployed${srvLabel}`
      : `Deploy failed: ${resyncRes.error || 'Unknown error'}`)
    const triggerLabel = (tableChange && tableChange.action)
     ? String(tableChange.action)
     : (optsObj.trigger ? String(optsObj.trigger) : 'Record change')
    const updateEntry = {
     id: generateLineId(null).replace(/^ln-/, 'upd-'),
     tableId: srcTable ? srcTable.id : '',
     tableName: srcTable ? srcTable.name : String(tableQuery || ''),
     targetLaneId: cleanTarget,
     targetLaneTitle: resolvedTitle,
     status: resyncRes.ok ? 'deployed' : 'error',
     ok: Boolean(resyncRes.ok),
     slug: (dep && dep.slug) || resyncRes.slug || '',
     serverName: (srv && srv.name) || '',
     publicUrl: resyncRes.publicUrl || (dep && dep.publicUrl) || '',
     recordCount: Number.isFinite(recCount) ? recCount : null,
     trigger: triggerLabel,
     summary: summaryText,
     triggeredAt: nowIso,
     deployedAt: nowIso,
     error: resyncRes.ok ? null : (resyncRes.error || 'Deploy failed'),
    }
    if (srcTable && srcTable.id) {
     await recordTableDeploymentUpdate(sessionKv, laneData, cleanId, srcTable.id, updateEntry)
     eventHub.emit({
      type: 'lane-updated',
      sessionId: resolved.activeSession ? resolved.activeSession.id : null,
      dataDir: resolved.dataDir,
      laneId: cleanId,
      action: 'table-deployment-update',
      tableId: srcTable.id,
     })
    }
    eventHub.emit({
     type: 'lane-updated',
     sessionId: resolved.activeSession ? resolved.activeSession.id : null,
     dataDir: resolved.dataDir,
     laneId: cleanTarget,
     action: 'deploy-lane',
    })
    return updateEntry
   },
   importLane: async (nestedId, ...nestedPath) => {
    const invokeImport = async () => {
     const nestedRes = await evaluateLaneById(nestedId, nextStack, false)
     return resolveImportValue(nestedRes, nestedPath)
    }
    if (!storyRecorder) {
     return invokeImport()
    }
    const cleanNestedId = String(nestedId || '').trim()
    const nestedTitleRaw = cleanNestedId ? await sessionKv.namespace(cleanNestedId).get('title') : ''
    const laneTitle = nestedTitleRaw ? String(nestedTitleRaw).trim() : cleanNestedId
    return trackStoryImportCall({
     recorder: storyRecorder,
     lineContext,
     lines,
     targetId: nestedId,
     path: nestedPath,
     laneTitle,
     invokeImport,
    })
   },
   exportLaneLine: async (firstArg, secondArg, thirdArg) => {
    const { targets: targetList, text } = normalizeExportTargetsAndValue(firstArg, secondArg, thirdArg)
    const accessCheck = Array.isArray(openPackageIds)
     ? await checkExportTargetsAccess(sessionKv, openPackageIds, targetList, cleanId)
     : { allowed: true, requiresPackageUnlock: false, lockedPackages: [], deniedByLaneId: {} }

    if (!applyExports) {
     const results = targetList.map(t => {
      const denied = Object.hasOwn(accessCheck.deniedByLaneId, t.laneId)
       ? accessCheck.deniedByLaneId[t.laneId]
       : null
      return {
       ok: true,
       readonly: true,
       laneId: t.laneId,
       lineId: t.lineId,
       text,
       ...(denied ? {
        lockedPackage: true,
        packageId: denied.packageId,
        packageName: denied.packageName,
        hasPassphrase: denied.hasPassphrase,
       } : {}),
      }
     })
     const expRes = {
      ok: true,
      readonly: true,
      requiresPackageUnlock: Boolean(accessCheck.requiresPackageUnlock),
      lockedPackages: accessCheck.lockedPackages,
      content: text,
      changedCount: 0,
      targets: results,
     }
     if (storyRecorder) {
      trackStoryExportLineCall({
       recorder: storyRecorder,
       lineContext,
       lines,
       result: expRes,
      })
     }
     return expRes
    }

    if (accessCheck.requiresPackageUnlock) {
     const pkgSummary = accessCheck.lockedPackages
      .map(p => (p.packageName && p.packageName !== p.packageId ? `"${p.packageName}" (${p.packageId})` : `"${p.packageId}"`))
      .join(', ')
     const blockError = `Access denied: target package(s) must be opened/unlocked for writing before applying exports (${pkgSummary})`
     const results = targetList.map(t => {
      const denied = Object.hasOwn(accessCheck.deniedByLaneId, t.laneId)
       ? accessCheck.deniedByLaneId[t.laneId]
       : null
      if (denied) {
       return {
        ok: false,
        changed: false,
        staged: true,
        accessDenied: true,
        requiresPackageUnlock: true,
        packageId: denied.packageId,
        packageName: denied.packageName,
        hasPassphrase: denied.hasPassphrase,
        laneId: t.laneId,
        lineId: t.lineId,
        text,
        error: `Access denied: lane belongs to unopened/locked package "${denied.packageName || denied.packageId}"`,
       }
      }
      return {
       ok: false,
       changed: false,
       staged: true,
       blockedByLockedPackage: true,
       requiresPackageUnlock: true,
       laneId: t.laneId,
       lineId: t.lineId,
       text,
       error: blockError,
      }
     })
     for (const pkg of accessCheck.lockedPackages) {
      if (!lockedPackagesById.has(pkg.packageId)) {
       lockedPackagesById.set(pkg.packageId, {
        packageId: pkg.packageId,
        packageName: pkg.packageName,
        hasPassphrase: Boolean(pkg.hasPassphrase),
        laneIds: [...pkg.laneIds],
        targets: pkg.targets.map(t => ({ laneId: t.laneId, lineId: t.lineId })),
       })
      }
      else {
       const existing = lockedPackagesById.get(pkg.packageId)
       for (const lid of pkg.laneIds) {
        if (!existing.laneIds.includes(lid)) {
         existing.laneIds.push(lid)
        }
       }
       for (const tgt of pkg.targets) {
        if (!existing.targets.some(e => e.laneId === tgt.laneId && e.lineId === tgt.lineId)) {
         existing.targets.push({ laneId: tgt.laneId, lineId: tgt.lineId })
        }
       }
      }
     }
     pendingExports.push({
      sourceLaneId: cleanId,
      sourceLaneTitle: title ? String(title) : cleanId,
      lineId: lineContext.lineId || '',
      lineNumber: lineContext.lineNumber || null,
      content: text,
      targets: targetList.map(t => ({ laneId: t.laneId, lineId: t.lineId })),
      lockedPackages: accessCheck.lockedPackages,
     })
     const expRes = {
      ok: false,
      readonly: false,
      staged: true,
      accessDenied: true,
      requiresPackageUnlock: true,
      lockedPackages: accessCheck.lockedPackages,
      content: text,
      changedCount: 0,
      targets: results,
      error: blockError,
     }
     if (storyRecorder) {
      trackStoryExportLineCall({
       recorder: storyRecorder,
       lineContext,
       lines,
       result: expRes,
      })
     }
     return expRes
    }

    const results = []
    let changedCount = 0
    const setBySpec = lineContext.lineId ? { laneId: cleanId, lineId: lineContext.lineId } : { laneId: cleanId, lineId: '' }
    for (const pair of targetList) {
     const tLaneId = pair.laneId
     const tLineId = pair.lineId
     if (!tLaneId || !tLineId) {
      results.push({
       ok: false,
       changed: false,
       laneId: tLaneId,
       lineId: tLineId,
       error: 'Target lane and line ID are required',
      })
      continue
     }
     if (tLaneId === cleanId) {
      results.push({
       ok: false,
       changed: false,
       laneId: tLaneId,
       lineId: tLineId,
       error: 'Cannot export to the same lane',
      })
      continue
     }
     const writeRes = await setTargetLaneLine(sessionKv, tLaneId, tLineId, text, null, setBySpec)
     if (writeRes.changed) {
      changedCount += 1
      changedExportLaneIds.add(String(tLaneId))
      eventHub.emit({
       type: 'lane-updated',
       sessionId: resolved.activeSession ? resolved.activeSession.id : null,
       dataDir: resolved.dataDir,
       laneId: String(tLaneId),
       action: 'export-line',
      })
     }
     results.push(writeRes)
    }
    const expRes = {
     ok: results.every(r => r && r.ok !== false),
     readonly: false,
     requiresPackageUnlock: false,
     lockedPackages: [],
     content: text,
     changedCount,
     targets: results,
    }
    if (storyRecorder) {
     trackStoryExportLineCall({
      recorder: storyRecorder,
      lineContext,
      lines,
      result: expRes,
     })
    }
    return expRes
   },
  }
  env.setLaneLine = env.exportLaneLine
  env.resyncLane = env.deployLane
  env.tableChange = isRoot && options.tableChange ? options.tableChange : null

  const resolvedSecrets = await resolveLaneSecrets(sessionKv, laneData, cleanId, inputs)
  const secretNames = [...resolvedSecrets.secretNames]
  const secretSetNames = new Set(resolvedSecrets.secretSetNames)
  const secretValues = [...resolvedSecrets.secretValues]

  for (const entry of inputs) {
   if (!entry || typeof entry !== 'object') {
    continue
   }
   const name = String(entry.name || '').trim()
   if (!name) {
    continue
   }
   const type = normalizePrimitiveType(entry.type)
   if (type === 'secret') {
    if (inputOverrides && Object.hasOwn(inputOverrides, name)) {
     const overrideVal = inputOverrides[name] === null || inputOverrides[name] === undefined ? '' : String(inputOverrides[name])
     env[name] = overrideVal
     if (overrideVal.length > 0) {
      secretSetNames.add(name)
      secretValues.push(overrideVal)
     }
    }
    else {
     env[name] = Object.hasOwn(resolvedSecrets.values, name) ? resolvedSecrets.values[name] : ''
    }
    continue
   }
   env[name] = inputOverrides && Object.hasOwn(inputOverrides, name)
    ? inputOverrides[name]
    : defaultValueForType(type)
  }
  if (inputOverrides) {
   for (const [k, v] of Object.entries(inputOverrides)) {
    if (k && !Object.hasOwn(env, k)) {
     env[k] = v
    }
   }
  }

  const simInputsEnv = {}
  const simUndefinedKeys = []
  for (const [k, v] of Object.entries(env)) {
   if (EVAL_EXCLUDED_SCOPE_KEYS.has(k) || k.startsWith('__secret') || typeof v === 'function') {
    continue
   }
   if (v === undefined) {
    simUndefinedKeys.push(k)
   }
   else {
    simInputsEnv[k] = v
   }
  }

  Object.assign(env, buildTablesScope(tables))

  const secretSetNamesArr = [...secretSetNames]
  if (secretNames.length > 0) {
   env.__secretNames = secretNames
   env.__secretSetNames = secretSetNamesArr
   env.__secretValues = secretValues
  }
  const capturedInputs = storyRecorder ? captureStoryEnvInputs(inputs, env) : null

  const outcome = await runLinesInWorker(lines, {
   filename: cleanId,
   initialState: env,
   secretNames,
   secretSetNames: secretSetNamesArr,
   secretValues,
   lineContext,
   lineRecords: scriptRecords,
   timeoutMs: options.timeoutMs,
   limits: options.limits,
   fetch: safeFetch,
  })

  if (storyRecorder) {
   await recordLaneStoryFromRun(
    sessionKv,
    laneData,
    cleanId,
    storyRecorder,
    capturedInputs,
    outcome,
    scriptRecords,
    { trigger }
   )
   eventHub.emit({
    type: 'lane-story-added',
    sessionId: resolved.activeSession ? resolved.activeSession.id : null,
    dataDir: resolved.dataDir,
    laneId: cleanId,
   })
  }

  const res = {
   ok: true,
   laneId: cleanId,
   title: title === null || title === undefined ? '' : String(title),
   records: scriptRecords,
   lines,
   inputs,
   simInputsEnv,
   simUndefinedKeys,
   secretMeta: {
    secretNames,
    secretSetNames: secretSetNamesArr,
    secretValues,
   },
   importLaneFn: env.importLane,
   tables,
   outcome,
   state: outcome.state,
   error: null,
  }
  if (!isRoot) {
   evalCache.set(cleanId, res)
  }
  return res
 }

 const evaluated = await evaluateLaneById(resolved.laneId, new Set(), true)
 if (!evaluated.ok) {
  return evaluated
 }

 const { outcome } = evaluated
 const lineResults = outcome.results.map((r, idx) => ({
  index: r.index,
  lineNumber: r.lineNumber,
  lineId: evaluated.records[idx] ? evaluated.records[idx].id : null,
  source: r.source,
  preview: r.preview,
  error: r.error ? (r.error.message || String(r.error)) : null,
  isEmpty: r.isEmpty,
  isComment: r.isComment,
 }))

 const scopeEntries = listScopeEntries(outcome.state, { isRoot: true })
  .filter(entry => !EVAL_EXCLUDED_SCOPE_KEYS.has(entry.key))
  .map(entry => {
   let jsonValue = undefined
   try {
    jsonValue = JSON.parse(JSON.stringify(entry.value))
   }
   catch {
    jsonValue = undefined
   }
   return {
    key: entry.key,
    type: entry.type,
    summary: entry.summary,
    detail: entry.detail,
    value: jsonValue,
   }
  })

 const handlers = detectLaneHandlers(outcome.state)
 let httpSimulation = null
 if (options.httpRequest && typeof options.httpRequest === 'object') {
  const simReq = options.httpRequest
  httpSimulation = await simulateLaneRequestInWorker({
   lines: evaluated.lines,
   inputs: evaluated.inputs,
   inputsEnv: evaluated.simInputsEnv,
   undefinedInputKeys: evaluated.simUndefinedKeys,
   secretMeta: evaluated.secretMeta,
   tables: evaluated.tables,
   laneId: evaluated.laneId,
   title: evaluated.title,
   laneData: sessionKv.namespace(evaluated.laneId),
   importLaneFn: evaluated.importLaneFn,
   fetch: safeFetch,
   timeoutMs: options.timeoutMs,
   limits: options.limits,
   req: {
    method: simReq.method || 'GET',
    url: simReq.url || simReq.path || '/',
    path: simReq.path || simReq.url || '/',
    headers: simReq.headers || {},
    body: simReq.body,
    rawBody: simReq.rawBody,
   },
  })
 }

 const baseEvalPayload = {
  activeSession: resolved.activeSession,
  dataDir: resolved.dataDir,
  laneId: evaluated.laneId,
  title: evaluated.title,
  lineCount: lineResults.length,
  errorCount: lineResults.filter(l => l.error).length,
  lines: lineResults,
  scope: scopeEntries,
  sentPacketsCount: Array.isArray(outcome.sent) ? outcome.sent.length : 0,
  sentPackets: (Array.isArray(outcome.sent) ? outcome.sent : []).map(pkt => ({
   index: pkt.index,
   lineNumber: pkt.lineNumber,
   args: pkt.args,
   bindingKeys: Object.keys(pkt.bindings || {}),
  })),
  handlers,
  httpSimulation,
  logs,
 }

 if (applyExports && pendingExports.length > 0) {
  const lockedPackages = Array.from(lockedPackagesById.values())
  const pkgSummary = lockedPackages
   .map(p => (p.packageName && p.packageName !== p.packageId ? `"${p.packageName}" (${p.packageId})` : `"${p.packageId}"`))
   .join(', ')
  const blockError = `Access denied: target package(s) must be opened/unlocked for writing before applying exports (${pkgSummary})`
  eventHub.emit({
   type: 'export-unlock-required',
   sessionId: resolved.activeSession ? resolved.activeSession.id : null,
   dataDir: resolved.dataDir,
   laneId: evaluated.laneId,
   laneTitle: evaluated.title,
   lockedPackages,
   pendingExports,
  })
  return {
   ok: false,
   accessDenied: true,
   requiresPackageUnlock: true,
   lockedPackages,
   pendingExports,
   changedExportLaneIds: Array.from(changedExportLaneIds),
   error: blockError,
   ...baseEvalPayload,
  }
 }

 return {
  ok: true,
  ...(applyExports ? { changedExportLaneIds: Array.from(changedExportLaneIds) } : {}),
  ...baseEvalPayload,
 }
}

export async function unlockPackagesForExport(rootKv, options = {}) {
 const kv = resolveAgentRootKv(rootKv)
 const sessionId = options && options.sessionId ? String(options.sessionId).trim() : ''
 const lockedPackages = Array.isArray(options && options.lockedPackages) ? options.lockedPackages : []
 const maxPassphraseAttempts = Number.isInteger(options && options.maxPassphraseAttempts) && options.maxPassphraseAttempts > 0
  ? options.maxPassphraseAttempts
  : 3
 const promptConfirmOpen = typeof (options && options.promptConfirmOpen) === 'function' ? options.promptConfirmOpen : null
 const promptPassphrase = typeof (options && options.promptPassphrase) === 'function' ? options.promptPassphrase : null
 const onPackageOpened = typeof (options && options.onPackageOpened) === 'function' ? options.onPackageOpened : null
 if (!sessionId) {
  return { ok: false, error: 'sessionId is required to open packages', openedPackageIds: [] }
 }
 const openedPackageIds = []
 for (let i = 0; i < lockedPackages.length; i++) {
  const pkg = lockedPackages[i]
  if (!pkg || !pkg.packageId) {
   continue
  }
  const pkgInfo = {
   packageId: String(pkg.packageId).trim(),
   packageName: pkg.packageName ? String(pkg.packageName) : String(pkg.packageId).trim(),
   hasPassphrase: Boolean(pkg.hasPassphrase),
   laneIds: Array.isArray(pkg.laneIds) ? pkg.laneIds : [],
   targets: Array.isArray(pkg.targets) ? pkg.targets : [],
   stepIndex: i + 1,
   stepTotal: lockedPackages.length,
  }
  if (!pkgInfo.hasPassphrase) {
   const confirmed = promptConfirmOpen ? await promptConfirmOpen(pkgInfo) : false
   if (!confirmed) {
    return { ok: false, cancelled: true, openedPackageIds }
   }
   const openRes = await openPackageInSession(kv, sessionId, {
    packageId: pkgInfo.packageId,
    passphrase: '',
    setActive: false,
   })
   if (!openRes || !openRes.ok) {
    return {
     ok: false,
     error: (openRes && openRes.error) || `Failed to open package "${pkgInfo.packageId}"`,
     openedPackageIds,
    }
   }
   openedPackageIds.push(pkgInfo.packageId)
   if (onPackageOpened) {
    await onPackageOpened(pkgInfo, openRes)
   }
   continue
  }
  let unlocked = false
  let lastError = ''
  for (let attempt = 1; attempt <= maxPassphraseAttempts; attempt++) {
   const passphrase = promptPassphrase ? await promptPassphrase(pkgInfo, attempt, lastError) : null
   if (passphrase === null || passphrase === undefined || passphrase === '') {
    return { ok: false, cancelled: true, openedPackageIds }
   }
   const openRes = await openPackageInSession(kv, sessionId, {
    packageId: pkgInfo.packageId,
    passphrase: String(passphrase),
    setActive: false,
   })
   if (openRes && openRes.ok) {
    openedPackageIds.push(pkgInfo.packageId)
    if (onPackageOpened) {
     await onPackageOpened(pkgInfo, openRes)
    }
    unlocked = true
    break
   }
   lastError = (openRes && openRes.error) || 'Incorrect passphrase'
   if (!openRes || !openRes.needsPassphrase) {
    return { ok: false, error: lastError, openedPackageIds }
   }
  }
  if (!unlocked) {
   return {
    ok: false,
    error: lastError || `Failed to unlock package "${pkgInfo.packageId}" after ${maxPassphraseAttempts} attempts`,
    openedPackageIds,
   }
  }
 }
 return { ok: true, openedPackageIds }
}

export async function agentCreateLane(rootKv, options = {}) {
 const resolved = await agentResolveSessionAndLane(rootKv, options)
 const sessionKv = resolved.sessionKv
 const active = resolved.activeSession
 const eventHub = options.eventHub || defaultAgentEventHub
 const laneId = options.id && String(options.id).trim()
  ? String(options.id).trim()
  : (globalThis.crypto && typeof globalThis.crypto.randomUUID === 'function'
   ? globalThis.crypto.randomUUID()
   : `lane-${Date.now()}`)
 const title = options.title && String(options.title).trim()
  ? String(options.title).trim()
  : 'Untitled Lane'
 const packageId = options.packageId && String(options.packageId).trim()
  ? String(options.packageId).trim()
  : (active && active.activePackageId ? active.activePackageId : DEFAULT_PACKAGE_ID)

 const initialLines = Array.isArray(options.lines) ? options.lines.map(String) : ['']
 const validation = validateFieldScriptLines(initialLines, { filename: laneId })
 if (!validation.ok) {
  return {
   ok: false,
   syntaxError: true,
   error: `Cannot create lane "${title}" with unparseable FieldScript: ${validation.error}`,
   errors: validation.errors,
  }
 }

 const laneData = sessionKv.namespace(laneId)
 await laneData.set('title', title)
 if (options.width !== undefined && options.width !== null) {
  const normW = normalizeLaneWidth(options.width)
  await laneData.set('width', normW === null ? '' : String(normW))
 }
 if (options.path !== undefined && options.path !== null) {
  const normP = normalizeLanePath(options.path)
  await laneData.set('path', normP || '')
 }
 if (options.features && typeof options.features === 'object') {
  await laneData.set('features', JSON.stringify(normalizeLaneFeatures(options.features)))
 }
 const records = await saveLaneScript(sessionKv, laneData, laneId, initialLines, null)
 await registerLaneInPackage(sessionKv, laneId, title, packageId)

 if (options.openInSession !== false && active && active.id) {
  const nextLaneIds = Array.isArray(active.laneIds) ? [...active.laneIds] : []
  if (!nextLaneIds.includes(laneId)) {
   nextLaneIds.push(laneId)
   const basePathname = typeof active.pathname === 'string' && active.pathname.trim() && active.pathname.trim() !== '/'
    ? active.pathname.trim().replace(/\/+$/, '')
    : ''
   const nextPathname = basePathname ? `${basePathname}/${laneId}` : undefined
   await saveSessionVersion(resolved.rootKv, null, active.id, {
    laneIds: nextLaneIds,
    pathname: nextPathname,
    openPackageIds: resolved.openPackageIds,
    activePackageId: active.activePackageId || packageId,
    incrementVersion: false,
   })
  }
 }

 eventHub.emit({
  type: 'lane-created',
  sessionId: active ? active.id : null,
  dataDir: resolved.dataDir,
  laneId,
  title,
  packageId,
 })

 return {
  ok: true,
  laneId,
  title,
  packageId,
  records,
 }
}

async function agentCompactLaneChunks(rootKv, options) {
 const query = typeof options.laneId === 'string' ? options.laneId.trim() : ''
 const all = options.all === true
 if (all === Boolean(query)) {
  return { ok: false, error: 'Specify either laneId or all: true' }
 }

 const resolved = await agentResolveSessionAndLane(rootKv, { ...options, laneId: query })
 const { sessionKv, openPackageIds } = resolved
 const laneIds = all ? [...new Set(resolved.catalog.map(lane => lane.id))] : [resolved.laneId]
 for (const laneId of laneIds) {
  const { allowed } = await checkLaneAccess(sessionKv, openPackageIds, laneId)
  if (!allowed) {
   return { ok: false, accessDenied: true, error: 'Access denied: lane belongs to a locked or unopened package' }
  }
 }

 const results = []
 for (const laneId of laneIds) {
  const out = await compactLaneChunks(sessionKv, laneId)
  results.push(out)
  if (options.notify === true && out.compactedKeys > 0) {
   options.eventHub.emit({
    type: 'lane-updated',
    sessionId: resolved.activeSession?.id || null,
    dataDir: resolved.dataDir,
    laneId,
    action: 'compact-chunks',
   })
  }
 }
 return all ? { ok: true, lanes: results } : results[0]
}

export async function agentConfigureLane(rootKv, options = {}) {
 const resolved = await agentResolveSessionAndLane(rootKv, options)
 if (!resolved.laneId) {
  return { ok: false, error: 'laneId or lane title is required' }
 }
 const laneId = resolved.laneId
 const sessionKv = resolved.sessionKv
 const laneData = sessionKv.namespace(laneId)
 const eventHub = options.eventHub || defaultAgentEventHub

 if (options.title !== undefined && options.title !== null) {
  const nextTitle = String(options.title).trim() || laneId
  await laneData.set('title', nextTitle)
  const pkgId = await getLanePackageId(sessionKv, laneId)
  await registerLaneInPackage(sessionKv, laneId, nextTitle, pkgId)
 }
 if (options.width !== undefined) {
  const normW = normalizeLaneWidth(options.width)
  await laneData.set('width', normW === null ? '' : String(normW))
 }
 if (options.path !== undefined) {
  const normP = normalizeLanePath(options.path)
  await laneData.set('path', normP || '')
 }
 if (options.minimized !== undefined) {
  const side = normalizeLaneMinimizeSide(options.minimized)
  await laneData.set('minimized', side || '')
 }
 if (options.features && typeof options.features === 'object') {
  const curRaw = await laneData.get('features')
  const curFeatures = parseLaneFeatures(curRaw)
  const merged = normalizeLaneFeatures({ ...curFeatures, ...options.features })
  await laneData.set('features', JSON.stringify(merged))
 }

 eventHub.emit({
  type: 'lane-updated',
  sessionId: resolved.activeSession ? resolved.activeSession.id : null,
  dataDir: resolved.dataDir,
  laneId,
  action: 'configure',
 })

 return agentGetLane(resolved.rootKv, {
  sessionId: resolved.activeSession ? resolved.activeSession.id : options.sessionId,
  dataDir: resolved.dataDir,
  laneId,
 })
}

export async function agentMutateLaneScript(rootKv, options = {}) {
 const resolved = await agentResolveSessionAndLane(rootKv, options)
 if (!resolved.laneId) {
  return { ok: false, error: 'laneId or lane title is required' }
 }
 const laneId = resolved.laneId
 const sessionKv = resolved.sessionKv
 const laneData = sessionKv.namespace(laneId)
 const eventHub = options.eventHub || defaultAgentEventHub
 const action = String(options.action || 'set-line').trim().toLowerCase()

 const loaded = await loadLaneScript(sessionKv, laneData, laneId, null)
 const records = Array.isArray(loaded && loaded.records) ? [...loaded.records] : []
 const now = new Date().toISOString()

 if (action === 'set-line' || action === 'update-line') {
  let targetLineId = options.lineId ? String(options.lineId).trim() : ''
  if (!targetLineId && options.lineNumber !== undefined && options.lineNumber !== null) {
   const num = Number(options.lineNumber)
   if (Number.isInteger(num) && num >= 1 && num <= records.length) {
    targetLineId = records[num - 1].id
   }
  }
  if (!targetLineId) {
   return { ok: false, error: `Valid lineId or lineNumber (1..${records.length}) is required` }
  }
  const res = await setTargetLaneLine(sessionKv, laneId, targetLineId, options.text ?? '', null)
  if (res.ok) {
   eventHub.emit({
    type: 'lane-updated',
    sessionId: resolved.activeSession ? resolved.activeSession.id : null,
    dataDir: resolved.dataDir,
    laneId,
    action: 'set-line',
    lineId: targetLineId,
   })
  }
  return res
 }

 if (action === 'append-line' || action === 'insert-line') {
  let insertIdx = records.length
  if (action === 'insert-line' && options.lineNumber !== undefined && options.lineNumber !== null) {
   const num = Number(options.lineNumber)
   if (Number.isInteger(num) && num >= 1) {
    insertIdx = Math.min(num - 1, records.length)
   }
  }
  const textStr = options.text === null || options.text === undefined ? '' : String(options.text)
  const check = validateFieldScriptLine(textStr, { filename: laneId, lineIndex: insertIdx })
  if (!check.ok) {
   return {
    ok: false,
    syntaxError: true,
    syntaxErrorDetail: check.error,
    error: `Cannot save unparseable FieldScript in lane "${laneId}" line ${insertIdx + 1}: ${check.error}`,
    laneId,
    lineNumber: insertIdx + 1,
   }
  }
  const newRec = {
   id: options.lineId && String(options.lineId).trim() ? String(options.lineId).trim() : generateLineId(null),
   text: textStr,
   updatedAt: now,
  }
  records.splice(insertIdx, 0, newRec)
  const allIds = records.map(r => r.id)
  await saveScriptLinesAndIndex(sessionKv, laneData, laneId, [newRec], allIds, [], now)
  eventHub.emit({
   type: 'lane-updated',
   sessionId: resolved.activeSession ? resolved.activeSession.id : null,
   dataDir: resolved.dataDir,
   laneId,
   action,
   lineId: newRec.id,
  })
  return {
   ok: true,
   laneId,
   lineId: newRec.id,
   lineNumber: insertIdx + 1,
   text: newRec.text,
   records,
  }
 }

 if (action === 'delete-line' || action === 'remove-line') {
  let targetIdx = -1
  if (options.lineId) {
   const cleanLineId = String(options.lineId).trim()
   targetIdx = records.findIndex(r => r && r.id === cleanLineId)
  }
  else if (options.lineNumber !== undefined && options.lineNumber !== null) {
   const num = Number(options.lineNumber)
   if (Number.isInteger(num) && num >= 1 && num <= records.length) {
    targetIdx = num - 1
   }
  }
  if (targetIdx === -1) {
   return { ok: false, error: 'Target line not found for deletion' }
  }
  const [removed] = records.splice(targetIdx, 1)
  const dirty = []
  if (records.length === 0) {
   const blank = { id: generateLineId(null), text: '', updatedAt: now }
   records.push(blank)
   dirty.push(blank)
  }
  const allIds = records.map(r => r.id)
  await saveScriptLinesAndIndex(sessionKv, laneData, laneId, dirty, allIds, [removed.id], now)
  eventHub.emit({
   type: 'lane-updated',
   sessionId: resolved.activeSession ? resolved.activeSession.id : null,
   dataDir: resolved.dataDir,
   laneId,
   action: 'delete-line',
   lineId: removed.id,
  })
  return {
   ok: true,
   laneId,
   removedLineId: removed.id,
   removedLineNumber: targetIdx + 1,
   records,
  }
 }

 if (action === 'replace-script' || action === 'set-script') {
  const rawLines = Array.isArray(options.lines)
   ? options.lines
   : (typeof options.script === 'string' ? options.script.split('\n') : [])
  const nextRecords = rawLines.map((item, idx) => {
   if (item && typeof item === 'object') {
    return {
     id: item.id || (records[idx] ? records[idx].id : generateLineId(null)),
     text: item.text === null || item.text === undefined ? '' : String(item.text),
     updatedAt: now,
    }
   }
   const existing = records[idx]
   const text = item === null || item === undefined ? '' : String(item)
   const unchanged = existing && existing.text === text
   return {
    id: existing ? existing.id : generateLineId(null),
    text,
    updatedAt: unchanged ? existing.updatedAt : now,
   }
  })
  if (nextRecords.length === 0) {
   nextRecords.push({
    id: records[0] ? records[0].id : generateLineId(null),
    text: '',
    updatedAt: now,
   })
  }
  const validation = validateFieldScriptLines(nextRecords, { filename: laneId })
  if (!validation.ok) {
   return {
    ok: false,
    syntaxError: true,
    error: `Cannot save unparseable FieldScript in lane "${laneId}": ${validation.error}`,
    errors: validation.errors,
    laneId,
   }
  }
  const saved = await saveLaneScript(sessionKv, laneData, laneId, nextRecords, null, now)
  eventHub.emit({
   type: 'lane-updated',
   sessionId: resolved.activeSession ? resolved.activeSession.id : null,
   dataDir: resolved.dataDir,
   laneId,
   action: 'replace-script',
  })
  return {
   ok: true,
   laneId,
   records: saved,
  }
 }

 return { ok: false, error: `Unknown script action: "${action}"` }
}

function findTableByIdOrName(tables, query) {
 const clean = String(query || '').trim()
 if (!clean) {
  return null
 }
 const exactId = tables.find(t => t && t.id === clean)
 if (exactId) {
  return exactId
 }
 const lower = clean.toLowerCase()
 return tables.find(t => t && String(t.name || '').trim().toLowerCase() === lower) || null
}

function findColumnByIdOrName(columns, query) {
 const clean = String(query || '').trim()
 if (!clean) {
  return null
 }
 const exactId = columns.find(c => c && c.id === clean)
 if (exactId) {
  return exactId
 }
 const lower = clean.toLowerCase()
 return columns.find(c => c && String(c.name || '').trim().toLowerCase() === lower) || null
}

function summarizeTriggeredEval(triggeredEval) {
 if (!triggeredEval) {
  return null
 }
 return {
  ok: triggeredEval.ok,
  errorCount: triggeredEval.errorCount,
  requiresPackageUnlock: Boolean(triggeredEval.requiresPackageUnlock),
  lockedPackages: Array.isArray(triggeredEval.lockedPackages) ? triggeredEval.lockedPackages : [],
  pendingExports: Array.isArray(triggeredEval.pendingExports) ? triggeredEval.pendingExports : [],
  error: triggeredEval.error || null,
 }
}

function coerceAgentCellValue(rawVal, col, allTables) {
 const parsedType = parseColumnType(col)
 if (typeof rawVal === 'string' && (parsedType.type === 'fixed' || parsedType.type === 'integer' || parsedType.type === 'decimal' || parsedType.type === 'boolean')) {
  const parsed = parseCellValue(rawVal, parsedType, allTables)
  if (parsed.ok) {
   return parsed.value
  }
 }
 return coerceDataValue(rawVal, parsedType, parsedType.multiple, null, allTables)
}

export async function agentMutateLaneTable(rootKv, options = {}) {
 const resolved = await agentResolveSessionAndLane(rootKv, options)
 if (!resolved.laneId) {
  return { ok: false, error: 'laneId or lane title is required' }
 }
 const laneId = resolved.laneId
 const sessionKv = resolved.sessionKv
 const laneData = sessionKv.namespace(laneId)
 const eventHub = options.eventHub || defaultAgentEventHub
 const action = String(options.action || 'upsert-row').trim().toLowerCase()
 const tables = await loadLaneTables(sessionKv, laneData, laneId, { openPackageIds: resolved.openPackageIds })

 if (action === 'import-table') {
  const rawSourceLane = options.sourceLaneId ?? options.sourceLane ?? options.ownerLaneId ?? options.ownerLane ?? ''
  const sourceLaneId = resolveCatalogLaneId(resolved.catalog, rawSourceLane)
  if (!sourceLaneId) {
   return { ok: false, error: 'sourceLaneId or sourceLane title is required' }
  }
  if (sourceLaneId === laneId) {
   return { ok: false, error: 'Cannot import a table from the same lane' }
  }
  if (Array.isArray(resolved.openPackageIds)) {
   const access = await checkLaneAccess(sessionKv, resolved.openPackageIds, sourceLaneId)
   if (!access.allowed) {
    return { ok: false, accessDenied: true, error: 'Access denied: source lane belongs to a locked package' }
   }
  }
  const sourceData = sessionKv.namespace(sourceLaneId)
  const sourceTables = await loadLaneTables(sessionKv, sourceData, sourceLaneId, { openPackageIds: resolved.openPackageIds })
  const sourceTableQuery = options.sourceTableId || options.sourceTable || options.remoteTable || options.tableId || options.tableName || options.table
  const sourceTable = findTableByIdOrName(sourceTables, sourceTableQuery)
  if (!sourceTable) {
   return { ok: false, error: `Table "${sourceTableQuery || ''}" not found in lane "${sourceLaneId}"` }
  }
  if (isRemoteTable(sourceTable)) {
   return { ok: false, error: 'Cannot import a table that is already imported from another lane; import from the owner lane directly' }
  }
  const mode = normalizeTableImportMode(options.mode)
  const allowSetCellFlag = typeof options.allowSetCellFlag === 'boolean' ? options.allowSetCellFlag : undefined
  const explicitLocalName = options.localName ?? options.alias ?? options.tableName ?? options.name
  const trimmedLocal = explicitLocalName !== undefined && explicitLocalName !== null ? String(explicitLocalName).trim() : ''
  const localName = trimmedLocal || sourceTable.name
  const customName = Boolean(trimmedLocal && trimmedLocal !== sourceTable.name)
  const tableId = options.tableId && String(options.tableId).trim()
   ? String(options.tableId).trim()
   : `tbl-${globalThis.crypto && globalThis.crypto.randomUUID ? globalThis.crypto.randomUUID() : Date.now()}`
  const newTable = {
   id: tableId,
   name: localName,
   columns: Array.isArray(sourceTable.columns) ? sourceTable.columns : [],
   rows: Array.isArray(sourceTable.rows) ? sourceTable.rows : [],
   remote: {
    laneId: sourceLaneId,
    tableId: sourceTable.id,
    tableName: sourceTable.name,
    mode,
    ...(typeof allowSetCellFlag === 'boolean' ? { allowSetCellFlag } : {}),
    ...(customName ? { customName: true } : {}),
    missing: false,
    accessDenied: false,
   },
  }
  tables.push(newTable)
  await addLaneTable(sessionKv, laneData, laneId, newTable, tables.map(t => t.id))
  eventHub.emit({
   type: 'lane-updated',
   sessionId: resolved.activeSession ? resolved.activeSession.id : null,
   dataDir: resolved.dataDir,
   laneId,
   action: 'import-table',
   tableId,
  })
  return { ok: true, laneId, table: formatTableWithNamedRows(newTable) }
 }

 if (action === 'create-table' || action === 'add-table') {
  const tableName = String(options.tableName || options.table || 'table_1').trim()
  const tableId = options.tableId && String(options.tableId).trim()
   ? String(options.tableId).trim()
   : `tbl-${globalThis.crypto && globalThis.crypto.randomUUID ? globalThis.crypto.randomUUID() : Date.now()}`
  const rawCols = Array.isArray(options.columns) ? options.columns : []
  const columns = rawCols.map((c, idx) => {
   const colId = c && c.id ? String(c.id) : `col-${Date.now()}-${idx + 1}`
   const parsed = parseColumnType(c || { type: 'text' })
   const col = {
    id: colId,
    name: c && c.name ? String(c.name).trim() : `col_${idx + 1}`,
    type: parsed.type,
    multiple: parsed.multiple,
   }
   if (parsed.type === 'fixed') {
    col.decimals = parsed.decimals
   }
   else if (parsed.type === 'row') {
    col.refTableId = parsed.refTableId
    col.refColumnId = parsed.refColumnId
    col.refDisplayColumnId = parsed.refDisplayColumnId
    if (parsed.refDisplayTemplate) col.refDisplayTemplate = parsed.refDisplayTemplate
    if (parsed.refFilterColumnId) col.refFilterColumnId = parsed.refFilterColumnId
    if (parsed.filterByColumnId) col.filterByColumnId = parsed.filterByColumnId
   }
   if (Array.isArray(parsed.constraints) && parsed.constraints.length > 0) {
    col.constraint = parsed.constraints[0]
    col.constraints = parsed.constraints
   }
   if (c && c.required === true) {
    col.required = true
   }
   return col
  })
  const newTable = { id: tableId, name: tableName, columns, rows: [] }
  tables.push(newTable)
  await addLaneTable(sessionKv, laneData, laneId, newTable, tables.map(t => t.id))
  eventHub.emit({
   type: 'lane-updated',
   sessionId: resolved.activeSession ? resolved.activeSession.id : null,
   dataDir: resolved.dataDir,
   laneId,
   action: 'create-table',
   tableId,
  })
  return { ok: true, laneId, table: formatTableWithNamedRows(newTable) }
 }

 const tableQuery = options.tableId || options.tableName || options.table
 const table = findTableByIdOrName(tables, tableQuery)
 if (!table) {
  return { ok: false, error: `Table "${tableQuery || ''}" not found in lane "${laneId}"` }
 }

 if (action === 'delete-table') {
  const remaining = tables.filter(t => t.id !== table.id).map(t => t.id)
  await deleteLaneTable(sessionKv, laneData, laneId, table, remaining)
  eventHub.emit({
   type: 'lane-updated',
   sessionId: resolved.activeSession ? resolved.activeSession.id : null,
   dataDir: resolved.dataDir,
   laneId,
   action: 'delete-table',
   tableId: table.id,
  })
  return { ok: true, laneId, deletedTableId: table.id }
 }

 const isFlagAction = action === 'set-flag' || action === 'set-cell-flag'
 if (isReadOnlyRemoteTable(table) && !(isFlagAction && canSetCellFlag(table))) {
  return {
   ok: false,
   readOnly: true,
   laneId,
   tableId: table.id,
   error: isFlagAction
    ? `Table "${table.name || table.id}" does not allow setting cell flags`
    : `Table "${table.name || table.id}" is imported as read-only`,
  }
 }
 if (isFlagAction && !canSetCellFlag(table)) {
  return {
   ok: false,
   readOnly: true,
   laneId,
   tableId: table.id,
   error: `Table "${table.name || table.id}" does not allow setting cell flags`,
  }
 }

 const emitTableLaneUpdate = (eventAction, extra = {}) => {
  eventHub.emit({
   type: 'lane-updated',
   sessionId: resolved.activeSession ? resolved.activeSession.id : null,
   dataDir: resolved.dataDir,
   laneId,
   action: eventAction,
   tableId: table.id,
   ...extra,
  })
  if (isRemoteTable(table)) {
   eventHub.emit({
    type: 'lane-updated',
    sessionId: resolved.activeSession ? resolved.activeSession.id : null,
    dataDir: resolved.dataDir,
    laneId: table.remote.laneId,
    action: eventAction,
    tableId: table.remote.tableId,
    ...extra,
   })
  }
 }

 if (action === 'add-column') {
  const colSpec = options.column && typeof options.column === 'object' ? options.column : options
  const colId = colSpec.columnId || colSpec.id || `col-${globalThis.crypto && globalThis.crypto.randomUUID ? globalThis.crypto.randomUUID() : Date.now()}`
  const parsed = parseColumnType(colSpec)
  const newCol = {
   id: String(colId),
   name: String(colSpec.columnName || colSpec.name || `col_${table.columns.length + 1}`).trim(),
   type: parsed.type,
   multiple: parsed.multiple,
  }
  if (parsed.type === 'fixed') {
   newCol.decimals = parsed.decimals
  }
  else if (parsed.type === 'row') {
   newCol.refTableId = parsed.refTableId
   newCol.refColumnId = parsed.refColumnId
   newCol.refDisplayColumnId = parsed.refDisplayColumnId
   if (parsed.refDisplayTemplate) newCol.refDisplayTemplate = parsed.refDisplayTemplate
   if (parsed.refFilterColumnId) newCol.refFilterColumnId = parsed.refFilterColumnId
   if (parsed.filterByColumnId) newCol.filterByColumnId = parsed.filterByColumnId
  }
  if (Array.isArray(parsed.constraints) && parsed.constraints.length > 0) {
   newCol.constraint = parsed.constraints[0]
   newCol.constraints = parsed.constraints
  }
  if (colSpec.required === true) {
   newCol.required = true
  }
  table.columns.push(newCol)
  await saveTableSchema(sessionKv, laneData, laneId, table)
  emitTableLaneUpdate('add-column')
  return {
   ok: true,
   laneId,
   ...(isRemoteTable(table) ? { ownerLaneId: table.remote.laneId } : {}),
   table: formatTableWithNamedRows(table),
   column: newCol,
  }
 }

 if (action === 'add-row' || action === 'upsert-row' || action === 'update-row' || action === 'set-flag' || action === 'set-cell-flag') {
  const isFlagOnlyAction = action === 'set-flag' || action === 'set-cell-flag'
  const rawValues = options.values && typeof options.values === 'object' ? options.values : {}
  const rawFlagsInput = options.flags && typeof options.flags === 'object' && !Array.isArray(options.flags) ? options.flags : null
  const targetRowId = options.rowId ? String(options.rowId).trim() : ''
  let existingRow = targetRowId ? table.rows.find(r => r && r.id === targetRowId) : null

  if (!existingRow && (action === 'update-row' || isFlagOnlyAction)) {
   return { ok: false, error: `Row "${targetRowId}" not found in table "${table.name}"` }
  }

  const isExplicitFlagInputValid = raw => {
   if (raw === null || raw === undefined || raw === false) {
    return true
   }
   if (typeof raw !== 'string') {
    return false
   }
   const clean = raw.trim().toLowerCase()
   return clean === '' || clean === 'none' || clean === 'unset' || clean === 'normal' || CELL_FLAGS.includes(clean)
  }

  const isNew = !existingRow
  const rowId = existingRow
   ? existingRow.id
   : (targetRowId || `row-${globalThis.crypto && globalThis.crypto.randomUUID ? globalThis.crypto.randomUUID() : Date.now()}`)

  const nextValues = existingRow ? { ...existingRow.values } : {}
  if (isNew) {
   for (const col of table.columns) {
    nextValues[col.id] = defaultDataValue(col, col.multiple)
   }
  }
  if (!isFlagOnlyAction) {
   for (const [key, val] of Object.entries(rawValues)) {
    const col = findColumnByIdOrName(table.columns, key)
    if (!col) {
     continue
    }
    nextValues[col.id] = coerceAgentCellValue(val, col, tables)
   }
  }

  const rowTarget = existingRow ? existingRow : { id: rowId, values: nextValues }
  if (!isFlagOnlyAction) {
   rowTarget.values = nextValues
  }
  if (existingRow) {
   const preservedFlags = normalizeRowFlags(existingRow.flags, table.columns)
   if (Object.keys(preservedFlags).length > 0) {
    existingRow.flags = preservedFlags
   }
   else {
    delete existingRow.flags
   }
  }

  if (isFlagOnlyAction) {
   const colQuery = options.column ?? options.columnId ?? options.columnName ?? options.col
   const hasSingleFlag = colQuery !== undefined && colQuery !== null && String(colQuery).trim() !== ''
   if (!hasSingleFlag && !rawFlagsInput) {
    return { ok: false, error: 'column (or flags object) is required for set-flag' }
   }
   if (hasSingleFlag) {
    const col = findColumnByIdOrName(table.columns, colQuery)
    if (!col) {
     return { ok: false, error: `Column "${colQuery}" not found in table "${table.name}"` }
    }
    const rawFlagVal = Object.hasOwn(options, 'flag') ? options.flag : options.value
    if (!isExplicitFlagInputValid(rawFlagVal)) {
     return { ok: false, error: `flag must be ${CELL_FLAG_EXPECTED_TEXT}` }
    }
    setRowCellFlag(rowTarget, col.id, rawFlagVal)
   }
  }

  if (rawFlagsInput) {
   for (const [key, rawFlagVal] of Object.entries(rawFlagsInput)) {
    const col = findColumnByIdOrName(table.columns, key)
    if (!col) {
     continue
    }
    if (!isExplicitFlagInputValid(rawFlagVal)) {
     return { ok: false, error: `Invalid cell flag "${rawFlagVal}" for column "${key}"; expected ${CELL_FLAG_EXPECTED_TEXT}` }
    }
    setRowCellFlag(rowTarget, col.id, rawFlagVal)
   }
  }

  const rowRecord = rowTarget
  if (isNew) {
   table.rows.push(rowRecord)
   await addTableRow(sessionKv, laneData, laneId, table, rowRecord, table.rows.map(r => r.id))
  }
  else if (isFlagOnlyAction) {
   await saveTableRowFlags(sessionKv, laneData, laneId, table, existingRow)
  }
  else {
   await saveTableRow(sessionKv, laneData, laneId, table, existingRow)
  }

  let triggeredEval = null
  const scriptLoaded = await loadLaneScript(sessionKv, laneData, laneId, null)
  const hasTriggerScript = Array.isArray(scriptLoaded && scriptLoaded.records) &&
   scriptLoaded.records.some(r => r && typeof r.text === 'string' && /\b(?:syncLaneTable|deployLane|resyncLane|exportLaneLine|setLaneLine)\b/.test(r.text))
  if (hasTriggerScript && options.runScriptOnTableChange !== false) {
   triggeredEval = await agentEvalLane(resolved.rootKv, {
    sessionId: resolved.activeSession ? resolved.activeSession.id : options.sessionId,
    dataDir: resolved.dataDir,
    laneId,
    applyExports: true,
    eventHub,
    networkPolicy: options.networkPolicy,
    tableChange: {
     tableId: table.id,
     tableName: table.name,
     rowId,
     action: isNew ? 'add-row' : (isFlagOnlyAction ? 'set-flag' : 'update-row'),
    },
   })
  }

  emitTableLaneUpdate(isNew ? 'add-row' : (isFlagOnlyAction ? 'set-flag' : 'update-row'), { rowId })
  const updates = await loadTableUpdates(sessionKv, laneData, laneId, table.id)
  return {
   ok: true,
   laneId,
   ...(isRemoteTable(table) ? { ownerLaneId: table.remote.laneId } : {}),
   tableId: table.id,
   tableName: table.name,
   isNew,
   row: rowRecord,
   table: { ...formatTableWithNamedRows(table), updates },
   triggeredEval: summarizeTriggeredEval(triggeredEval),
  }
 }

 if (action === 'delete-row') {
  const rowId = String(options.rowId || '').trim()
  const idx = table.rows.findIndex(r => r && r.id === rowId)
  if (idx === -1) {
   return { ok: false, error: `Row "${rowId}" not found in table "${table.name}"` }
  }
  table.rows.splice(idx, 1)
  await deleteTableRow(sessionKv, laneData, laneId, table, rowId, table.rows.map(r => r.id))
  let triggeredEval = null
  const scriptLoaded = await loadLaneScript(sessionKv, laneData, laneId, null)
  const hasTriggerScript = Array.isArray(scriptLoaded && scriptLoaded.records) &&
   scriptLoaded.records.some(r => r && typeof r.text === 'string' && /\b(?:syncLaneTable|deployLane|resyncLane|exportLaneLine|setLaneLine)\b/.test(r.text))
  if (hasTriggerScript && options.runScriptOnTableChange !== false) {
   triggeredEval = await agentEvalLane(resolved.rootKv, {
    sessionId: resolved.activeSession ? resolved.activeSession.id : options.sessionId,
    dataDir: resolved.dataDir,
    laneId,
    applyExports: true,
    eventHub,
    networkPolicy: options.networkPolicy,
    tableChange: {
     tableId: table.id,
     tableName: table.name,
     rowId,
     action: 'delete-row',
    },
   })
  }
  emitTableLaneUpdate('delete-row', { rowId })
  return {
   ok: true,
   laneId,
   ...(isRemoteTable(table) ? { ownerLaneId: table.remote.laneId } : {}),
   tableId: table.id,
   deletedRowId: rowId,
   triggeredEval: summarizeTriggeredEval(triggeredEval),
  }
 }

 if (action === 'clear-rows') {
  const removedIds = table.rows.map(r => r.id)
  table.rows = []
  await clearTableRows(sessionKv, laneData, laneId, table, removedIds)
  let triggeredEval = null
  const scriptLoaded = await loadLaneScript(sessionKv, laneData, laneId, null)
  const hasTriggerScript = Array.isArray(scriptLoaded && scriptLoaded.records) &&
   scriptLoaded.records.some(r => r && typeof r.text === 'string' && /\b(?:syncLaneTable|deployLane|resyncLane|exportLaneLine|setLaneLine)\b/.test(r.text))
  if (hasTriggerScript && options.runScriptOnTableChange !== false) {
   triggeredEval = await agentEvalLane(resolved.rootKv, {
    sessionId: resolved.activeSession ? resolved.activeSession.id : options.sessionId,
    dataDir: resolved.dataDir,
    laneId,
    applyExports: true,
    eventHub,
    networkPolicy: options.networkPolicy,
    tableChange: {
     tableId: table.id,
     tableName: table.name,
     rowId: '',
     action: 'clear-rows',
    },
   })
  }
  emitTableLaneUpdate('clear-rows')
  return {
   ok: true,
   laneId,
   ...(isRemoteTable(table) ? { ownerLaneId: table.remote.laneId } : {}),
   tableId: table.id,
   clearedCount: removedIds.length,
   triggeredEval: summarizeTriggeredEval(triggeredEval),
  }
 }

 return { ok: false, error: `Unknown table action: "${action}"` }
}

export async function agentMutateLaneInput(rootKv, options = {}) {
 const resolved = await agentResolveSessionAndLane(rootKv, options)
 if (!resolved.laneId) {
  return { ok: false, error: 'laneId or lane title is required' }
 }
 const laneId = resolved.laneId
 const sessionKv = resolved.sessionKv
 const laneData = sessionKv.namespace(laneId)
 const eventHub = options.eventHub || defaultAgentEventHub
 const action = String(options.action || 'set-input').trim().toLowerCase()
 const cleanName = String(options.name || '').trim()
 if (!cleanName) {
  return { ok: false, error: 'Input variable name is required' }
 }

 const rawInputs = await laneData.get('inputs')
 let inputs = []
 if (typeof rawInputs === 'string' && rawInputs.trim().startsWith('[')) {
  try {
   const parsed = JSON.parse(rawInputs)
   if (Array.isArray(parsed)) {
    inputs = parsed.filter(item => item && typeof item === 'object')
   }
  }
  catch {
   inputs = []
  }
 }

 const existingIdx = inputs.findIndex(item => String(item.name || '').trim() === cleanName)
 const existing = existingIdx >= 0 ? inputs[existingIdx] : null

 if (action === 'delete-input' || action === 'remove-input') {
  if (existingIdx === -1) {
   return { ok: false, error: `Input "${cleanName}" not found in lane "${laneId}"` }
  }
  const [removed] = inputs.splice(existingIdx, 1)
  if (removed && removed.type === 'secret' && removed.secretId) {
   await deleteLaneSecret(sessionKv, laneData, laneId, removed.secretId)
  }
  await laneData.set('inputs', JSON.stringify(inputs))
  eventHub.emit({
   type: 'lane-updated',
   sessionId: resolved.activeSession ? resolved.activeSession.id : null,
   dataDir: resolved.dataDir,
   laneId,
   action: 'delete-input',
   inputName: cleanName,
  })
  return { ok: true, laneId, deletedName: cleanName, inputs }
 }

 if (action === 'set-input' || action === 'add-input' || action === 'set-secret') {
  const cleanType = action === 'set-secret'
   ? 'secret'
   : normalizePrimitiveType(options.type || (existing ? existing.type : 'string'))

  if (existing && existing.type === 'secret' && existing.secretSet === true) {
   if (cleanType !== 'secret') {
    return {
     ok: false,
     alreadySet: true,
     error: 'Cannot change type of an already-set secret input (set once, cannot reveal). Delete the input first.',
    }
   }
   if (options.value !== undefined && options.value !== null && String(options.value).length > 0) {
    return {
     ok: false,
     alreadySet: true,
     error: 'Secret input is already set (set once, cannot reveal or overwrite). Remove the input first to replace it.',
    }
   }
  }

  let nextEntry = { name: cleanName, type: cleanType }
  if (cleanType === 'secret') {
   const hasValue = options.value !== undefined && options.value !== null && String(options.value).length > 0
   if (hasValue) {
    const secRes = await setLaneSecret(
     sessionKv,
     laneData,
     laneId,
     cleanName,
     String(options.value),
     existing && existing.secretId ? existing.secretId : ''
    )
    if (!secRes.ok) {
     return secRes
    }
    nextEntry = {
     name: cleanName,
     type: 'secret',
     secretId: secRes.secretId,
     secretSet: true,
    }
   }
   else if (existing && existing.type === 'secret' && existing.secretSet === true) {
    nextEntry = {
     name: cleanName,
     type: 'secret',
     secretId: existing.secretId || '',
     secretSet: true,
    }
   }
  }

  if (existingIdx >= 0) {
   inputs[existingIdx] = nextEntry
  }
  else {
   inputs.push(nextEntry)
  }
  await laneData.set('inputs', JSON.stringify(inputs))
  eventHub.emit({
   type: 'lane-updated',
   sessionId: resolved.activeSession ? resolved.activeSession.id : null,
   dataDir: resolved.dataDir,
   laneId,
   action: 'set-input',
   inputName: cleanName,
  })
  return {
   ok: true,
   laneId,
   input: nextEntry,
   inputs,
  }
 }

 return { ok: false, error: `Unknown input action: "${action}"` }
}

export async function agentListDeployments(rootKv, options = {}) {
 const resolved = await agentResolveSessionAndLane(rootKv, options)
 const registryKv = resolved.registryKv
 const sessionKv = resolved.sessionKv
 const ping = Boolean(options.ping)

 const [servers, deployments] = await Promise.all([
  loadDeployServers(registryKv),
  loadDeployments(registryKv),
 ])

 const serverById = new Map((Array.isArray(servers) ? servers : []).map(s => [s.id, s]))
 const enriched = await Promise.all(
  (Array.isArray(deployments) ? deployments : []).map(async dep => {
   const status = await getLaneDeployStatus(registryKv, sessionKv, dep.laneId)
   const server = serverById.get(dep.serverId) || null
   let liveHealth = null
   if (ping && dep.publicUrl) {
    const healthUrl = `${String(dep.publicUrl).replace(/\/+$/, '')}/_cc/health`
    try {
     const res = await fetch(healthUrl)
     const text = await res.text()
     let body = text
     try {
      body = JSON.parse(text)
     }
     catch {}
     liveHealth = {
      ok: res.ok,
      status: res.status,
      url: healthUrl,
      body,
     }
    }
    catch (err) {
     liveHealth = {
      ok: false,
      status: 0,
      url: healthUrl,
      error: err && err.message ? err.message : String(err),
     }
    }
   }
   const expectedScriptHash = computeLaneScriptHash(status.currentRecords)
   const healthBody = liveHealth && liveHealth.body && typeof liveHealth.body === 'object' ? liveHealth.body : null
   const liveScriptHash = healthBody && typeof healthBody.scriptHash === 'string' ? healthBody.scriptHash : null
   const liveRevision = healthBody && typeof healthBody.revision === 'string' ? healthBody.revision : null
   const liveCodeMatches = liveScriptHash ? (liveScriptHash === expectedScriptHash) : null
   return {
    ...dep,
    serverName: server ? server.name : '',
    serverHost: server ? server.host : '',
    deployStatus: status.status,
    hasChanges: status.hasChanges,
    changedLinesCount: status.diff && Array.isArray(status.diff.changedLines) ? status.diff.changedLines.length : 0,
    diff: status.diff,
    expectedScriptHash,
    liveScriptHash,
    liveRevision,
    liveCodeMatches,
    liveHealth,
   }
  })
 )

 return {
  ok: true,
  activeSession: resolved.activeSession,
  dataDir: resolved.dataDir,
  servers: Array.isArray(servers) ? servers : [],
  deployments: enriched,
 }
}

// ---------- MCP JSON-RPC 2.0 Tool Definitions & Dispatcher ----------

export const MCP_SERVER_INFO = {
 name: 'civil-command',
 version: '1.0.0',
}

export const MCP_TOOLS = [
 {
  name: 'cc_list_sessions',
  description: 'List all Civil Command sessions from the defaultRoot registry with their permanent dataDir, version, and lane/package counts.',
  inputSchema: {
   type: 'object',
   properties: {},
  },
 },
 {
  name: 'cc_get_session',
  description: 'Get full details for a Civil Command session (by ID, name, or omitting sessionId for the most recent session), including open packages, open lanes, and catalog.',
  inputSchema: {
   type: 'object',
   properties: {
    sessionId: { type: 'string', description: 'Optional session ID or session name (defaults to most recently updated session)' },
    dataDir: { type: 'string', description: 'Optional explicit dataDir basePath override' },
   },
  },
 },
 {
  name: 'cc_get_lane',
  description: 'Inspect a Civil Command lane by ID or title within a session. Returns title, path, package, inputs, script records/lines, structured tables with namedRows, and deployment diff status.',
  inputSchema: {
   type: 'object',
   properties: {
    laneId: { type: 'string', description: 'Lane ID or lane title (e.g. "Inbox", "Ledger", or UUID)' },
    sessionId: { type: 'string', description: 'Optional session ID or name' },
    dataDir: { type: 'string', description: 'Optional explicit dataDir basePath override' },
   },
   required: ['laneId'],
  },
 },
 {
  name: 'cc_eval_lane',
  description: 'Evaluate a lane headlessly using FieldScript runLines (resolving Data tables, inputs, and cross-lane importLane calls). Returns per-line previews/errors, final scope entries, sent UI packet count, detected HTTP handlers, and optional HTTP request simulation.',
  inputSchema: {
   type: 'object',
   properties: {
    laneId: { type: 'string', description: 'Lane ID or lane title' },
    sessionId: { type: 'string', description: 'Optional session ID or name' },
    dataDir: { type: 'string', description: 'Optional explicit dataDir override' },
    inputs: { type: 'object', description: 'Optional input variable overrides' },
    applyExports: { type: 'boolean', description: 'If true, actually execute !exportLaneLine writes to target lanes (default false)' },
    httpRequest: {
     type: 'object',
     description: 'Optional HTTP request to simulate against the lane (e.g. { method: "GET", url: "/balance" })',
     properties: {
      method: { type: 'string' },
      url: { type: 'string' },
      headers: { type: 'object' },
      body: {},
     },
    },
   },
   required: ['laneId'],
  },
 },
 {
  name: 'cc_create_lane',
  description: 'Create a new lane in the session, optionally seeding script lines and opening it in the session route.',
  inputSchema: {
   type: 'object',
   properties: {
    title: { type: 'string', description: 'Lane title' },
    lines: { type: 'array', items: { type: 'string' }, description: 'Initial FieldScript lines' },
    packageId: { type: 'string', description: 'Target package ID (defaults to session active package)' },
    sessionId: { type: 'string', description: 'Optional session ID or name' },
    openInSession: { type: 'boolean', description: 'Whether to append the lane to the session open lanes (default true)' },
   },
   required: ['title'],
  },
 },
 {
  name: 'cc_update_script',
  description: 'Modify a lane script: set-line (by lineNumber or lineId), append-line, insert-line, delete-line, or replace-script (preserving existing lineIds). Broadcasts a live reload event to open browsers.',
  inputSchema: {
   type: 'object',
   properties: {
    laneId: { type: 'string', description: 'Lane ID or title' },
    sessionId: { type: 'string', description: 'Optional session ID or name' },
    action: {
     type: 'string',
     enum: ['set-line', 'append-line', 'insert-line', 'delete-line', 'replace-script'],
     description: 'Script mutation action',
    },
    lineNumber: { type: 'number', description: '1-based line number (for set-line, insert-line, delete-line)' },
    lineId: { type: 'string', description: 'Line ID (e.g. ln-...) for set-line or delete-line' },
    text: { type: 'string', description: 'FieldScript line text (for set-line, append-line, insert-line)' },
    lines: { type: 'array', items: { type: 'string' }, description: 'Full array of FieldScript lines (for replace-script)' },
   },
   required: ['laneId', 'action'],
  },
 },
 {
  name: 'cc_mutate_table',
  description: 'Create/import/delete tables or add/update/delete rows and columns in a lane Data table by column name or ID (automatically scaling fixed decimals). Broadcasts a live reload event to open browsers.',
  inputSchema: {
   type: 'object',
   properties: {
    laneId: { type: 'string', description: 'Lane ID or title' },
    sessionId: { type: 'string', description: 'Optional session ID or name' },
    action: {
     type: 'string',
     enum: ['create-table', 'import-table', 'delete-table', 'add-column', 'add-row', 'upsert-row', 'update-row', 'set-flag', 'delete-row', 'clear-rows'],
    },
    table: { type: 'string', description: 'Table name or table ID' },
    sourceLane: { type: 'string', description: 'Owner lane ID or title when action is import-table' },
    sourceTable: { type: 'string', description: 'Owner table name or ID when action is import-table' },
    mode: { type: 'string', enum: ['read-only', 'read-write'], description: 'Remote table access mode when action is import-table' },
    localName: { type: 'string', description: 'Optional local table name override when action is import-table' },
    rowId: { type: 'string', description: 'Row ID (for update-row, upsert-row, set-flag, delete-row)' },
    values: { type: 'object', description: 'Row values keyed by column name or column ID' },
    flags: { type: 'object', description: `Per-cell flags keyed by column name or column ID (${CELL_FLAG_CHOICES.join(' | ')})` },
    column: { type: 'string', description: 'Column name or ID when action is set-flag' },
    flag: { type: 'string', enum: CELL_FLAG_CHOICES, description: 'Cell flag value when action is set-flag' },
    columns: { type: 'array', description: 'Columns array when creating a table' },
    column: { type: 'object', description: 'Column definition when action is add-column' },
   },
   required: ['laneId', 'action'],
  },
 },
 {
  name: 'cc_list_deployments',
  description: 'List all configured SSH servers and lane deployments with script diff status (up-to-date vs needs-deploy) and optional live /_cc/health check.',
  inputSchema: {
   type: 'object',
   properties: {
    sessionId: { type: 'string', description: 'Optional session ID or name' },
    ping: { type: 'boolean', description: 'If true, fetch /_cc/health on each deployment publicUrl' },
   },
  },
 },
]

export async function callMcpTool(rootKv, name, args = {}, options = {}) {
 const cleanArgs = args && typeof args === 'object' ? args : {}
 const mergedOpts = { ...cleanArgs, ...options }
 switch (name) {
  case 'cc_list_sessions':
   return agentListSessions(rootKv, mergedOpts)
  case 'cc_get_session':
   return agentGetSession(rootKv, mergedOpts)
  case 'cc_get_lane':
   return agentGetLane(rootKv, mergedOpts)
  case 'cc_eval_lane':
   return agentEvalLane(rootKv, mergedOpts)
  case 'cc_create_lane':
   return agentCreateLane(rootKv, mergedOpts)
  case 'cc_update_script':
   return agentMutateLaneScript(rootKv, mergedOpts)
  case 'cc_mutate_table':
   return agentMutateLaneTable(rootKv, mergedOpts)
  case 'cc_list_deployments':
   return agentListDeployments(rootKv, mergedOpts)
  default:
   throw new Error(`Unknown MCP tool: ${name}`)
 }
}

export async function handleMcpJsonRpc(rootKv, message, options = {}) {
 if (!message || typeof message !== 'object') {
  return {
   jsonrpc: '2.0',
   id: null,
   error: { code: -32600, message: 'Invalid Request' },
  }
 }
 const { id, method, params } = message
 if (!method || typeof method !== 'string') {
  return {
   jsonrpc: '2.0',
   id: id ?? null,
   error: { code: -32600, message: 'Missing method' },
  }
 }

 // Notifications (no id) produce null response
 if (id === undefined) {
  return null
 }

 try {
  if (method === 'initialize') {
   return {
    jsonrpc: '2.0',
    id,
    result: {
     protocolVersion: (params && params.protocolVersion) || '2024-11-05',
     capabilities: {
      tools: {},
      resources: {},
     },
     serverInfo: MCP_SERVER_INFO,
    },
   }
  }

  if (method === 'ping') {
   return { jsonrpc: '2.0', id, result: {} }
  }

  if (method === 'tools/list') {
   return {
    jsonrpc: '2.0',
    id,
    result: { tools: MCP_TOOLS },
   }
  }

  if (method === 'tools/call') {
   const toolName = params && params.name ? String(params.name) : ''
   const toolArgs = (params && params.arguments) || {}
   try {
    const result = await callMcpTool(rootKv, toolName, toolArgs, options)
    return {
     jsonrpc: '2.0',
     id,
     result: {
      content: [
       {
        type: 'text',
        text: JSON.stringify(result, null, 2),
       },
      ],
      structuredContent: result,
      isError: result && result.ok === false,
     },
    }
   }
   catch (toolErr) {
    const errPayload = {
     ok: false,
     error: toolErr && toolErr.message ? toolErr.message : String(toolErr),
     ...(toolErr && toolErr.status === 403 ? { accessDenied: true } : {}),
    }
    return {
     jsonrpc: '2.0',
     id,
     result: {
      content: [
       {
        type: 'text',
        text: JSON.stringify(errPayload, null, 2),
       },
      ],
      structuredContent: errPayload,
      isError: true,
     },
    }
   }
  }

  if (method === 'resources/list') {
   const sessList = await agentListSessions(rootKv)
   const resources = [
    {
     uri: 'civil://sessions',
     name: 'Civil Command Sessions',
     mimeType: 'application/json',
     description: 'All registered Civil Command sessions and their permanent data directories',
    },
    ...sessList.sessions.map(s => ({
     uri: `civil://sessions/${encodeURIComponent(s.id)}`,
     name: `Session: ${s.name} (${s.id})`,
     mimeType: 'application/json',
     description: sessList.sessionDirsDisabled
      ? `${s.laneCount} lane(s)`
      : `Data directory: ${s.dataDir || 'Default'} · ${s.laneCount} lane(s)`,
    })),
   ]
   return {
    jsonrpc: '2.0',
    id,
    result: { resources },
   }
  }

  if (method === 'resources/read') {
   const uri = params && params.uri ? String(params.uri) : ''
   if (uri === 'civil://sessions') {
    const data = await agentListSessions(rootKv)
    return {
     jsonrpc: '2.0',
     id,
     result: {
      contents: [{ uri, mimeType: 'application/json', text: JSON.stringify(data, null, 2) }],
     },
    }
   }
   if (uri.startsWith('civil://sessions/')) {
    const sessionId = decodeURIComponent(uri.slice('civil://sessions/'.length))
    const data = await agentGetSession(rootKv, { sessionId })
    return {
     jsonrpc: '2.0',
     id,
     result: {
      contents: [{ uri, mimeType: 'application/json', text: JSON.stringify(data, null, 2) }],
     },
    }
   }
   return {
    jsonrpc: '2.0',
    id,
    error: { code: -32602, message: `Unknown resource URI: ${uri}` },
   }
  }

  return {
   jsonrpc: '2.0',
   id,
   error: { code: -32601, message: `Method not found: ${method}` },
  }
 }
 catch (err) {
  return {
   jsonrpc: '2.0',
   id,
   error: { code: -32603, message: err && err.message ? err.message : 'Internal error' },
  }
 }
}

// ---------- HTTP Handler for /api/agent/* and /api/mcp ----------

function sanitizeNotifyTargets(raw) {
 if (!Array.isArray(raw)) {
  return []
 }
 const out = []
 for (const item of raw) {
  if (!item || typeof item !== 'object') {
   continue
  }
  const laneId = item.laneId === null || item.laneId === undefined ? '' : String(item.laneId).trim()
  const lineId = item.lineId === null || item.lineId === undefined ? '' : String(item.lineId).trim()
  if (laneId || lineId) {
   out.push({ laneId, lineId })
  }
 }
 return out
}

function sanitizeNotifyLockedPackages(raw) {
 if (!Array.isArray(raw)) {
  return []
 }
 const out = []
 for (const item of raw) {
  if (!item || typeof item !== 'object') {
   continue
  }
  const packageId = item.packageId === null || item.packageId === undefined ? '' : String(item.packageId).trim()
  if (!packageId) {
   continue
  }
  const packageName = item.packageName !== undefined && item.packageName !== null
   ? String(item.packageName).trim() || packageId
   : packageId
  out.push({
   packageId,
   packageName,
   hasPassphrase: Boolean(item.hasPassphrase),
   laneIds: Array.isArray(item.laneIds) ? item.laneIds.map(id => String(id || '').trim()).filter(Boolean) : [],
   targets: sanitizeNotifyTargets(item.targets),
  })
 }
 return out
}

function sanitizeNotifyPendingExports(raw) {
 if (!Array.isArray(raw)) {
  return []
 }
 const out = []
 for (const item of raw) {
  if (!item || typeof item !== 'object') {
   continue
  }
  out.push({
   sourceLaneId: item.sourceLaneId ? String(item.sourceLaneId).trim() : '',
   sourceLaneTitle: item.sourceLaneTitle ? String(item.sourceLaneTitle).trim() : '',
   lineId: item.lineId ? String(item.lineId).trim() : '',
   lineNumber: Number.isInteger(item.lineNumber) ? item.lineNumber : null,
   content: item.content === null || item.content === undefined ? '' : String(item.content),
   targets: sanitizeNotifyTargets(item.targets),
   lockedPackages: sanitizeNotifyLockedPackages(item.lockedPackages),
  })
 }
 return out
}

function sendJson(res, status, payload, extraHeaders = null) {
 const body = JSON.stringify(payload)
 res.writeHead(status, {
  'Content-Type': 'application/json; charset=utf-8',
  'Cache-Control': 'no-store',
  ...(extraHeaders || {}),
 })
 res.end(body)
}

function readJsonBody(req) {
 return new Promise((resolve, reject) => {
  const chunks = []
  let total = 0
  let settled = false
  req.on('data', chunk => {
   if (settled) {
    return
   }
   const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
   total += buf.length
   if (total > MAX_JSON_BODY_BYTES) {
    settled = true
    const err = new Error('Request body too large')
    err.status = 413
    reject(err)
    return
   }
   chunks.push(buf)
  })
  req.on('end', () => {
   if (settled) {
    return
   }
   settled = true
   const text = Buffer.concat(chunks).toString('utf8').trim()
   if (!text) {
    resolve({})
    return
   }
   try {
    resolve(JSON.parse(text))
   }
   catch {
    const err = new Error('Invalid JSON body')
    err.status = 400
    reject(err)
   }
  })
  req.on('error', err => {
   if (!settled) {
    settled = true
    reject(err)
   }
  })
 })
}

export async function handleAgentApiRequest(req, res, opts = {}) {
 if (!isAllowedLocalOrigin(req, opts)) {
  return sendJson(res, 403, { ok: false, error: 'Cross-origin agent API access denied' })
 }

 const url = new URL(req.url || '/', 'http://localhost')
 const pathname = url.pathname
 const method = String(req.method || 'GET').toUpperCase()
 let authRes = null
 if (opts.requireAuth !== false) {
  const allowQueryToken = pathname === '/api/agent/events' && method === 'GET'
  authRes = verifyApiSessionToken(req, {
   secretStore: opts.secretStore || getDefaultServerSecretStore(),
   allowQueryToken,
   allowLaneScoped: false,
  })
  if (!authRes.ok) {
   return sendJson(res, authRes.status, { ok: false, error: authRes.error }, authRes.headers)
  }
 }

 const rootKv = typeof opts.createAuthorizedRootKv === 'function' && authRes && authRes.token
  ? opts.createAuthorizedRootKv(authRes.token)
  : resolveAgentRootKv(opts.rootKv || {
   baseUrl: opts.baseUrl || DEFAULT_AGENT_DATA_URL,
   sessionToken: authRes ? authRes.token : '',
  })
 const eventHub = opts.eventHub || defaultAgentEventHub
 const networkPolicy = opts.networkPolicy || null

 // Server-Sent Events stream for real-time browser reload on agent mutations
 if (pathname === '/api/agent/events') {
  if (method !== 'GET') {
   return sendJson(res, 405, { ok: false, error: 'Method not allowed' })
  }
  res.writeHead(200, {
   'Content-Type': 'text/event-stream; charset=utf-8',
   'Cache-Control': 'no-cache, no-transform',
   Connection: 'keep-alive',
  })
  res.write(`data: ${JSON.stringify({ type: 'connected', timestamp: new Date().toISOString() })}\n\n`)
  const unsubscribe = eventHub.subscribe(event => {
   res.write(`data: ${JSON.stringify(event)}\n\n`)
  })
  req.on('close', () => {
   unsubscribe()
  })
  return
 }

 // Streamable HTTP MCP JSON-RPC endpoint
 if (pathname === '/api/mcp') {
  if (method === 'GET') {
   return sendJson(res, 200, {
    ok: true,
    server: MCP_SERVER_INFO,
    tools: MCP_TOOLS,
   })
  }
  if (method !== 'POST') {
   return sendJson(res, 405, { ok: false, error: 'Method not allowed' })
  }
  if (!hasJsonContentType(req)) {
   return sendJson(res, 415, { ok: false, error: 'Content-Type must be application/json' })
  }
  try {
   const body = await readJsonBody(req)
   if (Array.isArray(body)) {
    const responses = (await Promise.all(body.map(msg => handleMcpJsonRpc(rootKv, msg, { eventHub, networkPolicy })))).filter(Boolean)
    return sendJson(res, 200, responses)
   }
   const rpcRes = await handleMcpJsonRpc(rootKv, body, { eventHub, networkPolicy })
   if (rpcRes === null) {
    res.writeHead(202)
    res.end()
    return
   }
   return sendJson(res, 200, rpcRes)
  }
  catch (err) {
   return sendJson(res, err.status || 400, {
    jsonrpc: '2.0',
    id: null,
    error: { code: -32700, message: err.message || 'Parse error' },
   })
  }
 }

 try {
  if (pathname === '/api/agent/sessions') {
   if (method !== 'GET') {
    return sendJson(res, 405, { ok: false, error: 'Method not allowed' })
   }
   const packageId = url.searchParams.get('packageId') || DEFAULT_PACKAGE_ID
   const out = await agentListSessions(rootKv, { packageId })
   return sendJson(res, 200, out)
  }

  if (pathname === '/api/agent/session') {
   if (method !== 'GET') {
    return sendJson(res, 405, { ok: false, error: 'Method not allowed' })
   }
   const sessionId = url.searchParams.get('sessionId') || url.searchParams.get('session') || ''
   const dataDir = url.searchParams.get('dataDir') || undefined
   const out = await agentGetSession(rootKv, { sessionId, dataDir })
   return sendJson(res, 200, out)
  }

  if (pathname === '/api/agent/lane') {
   if (method === 'GET') {
    const sessionId = url.searchParams.get('sessionId') || url.searchParams.get('session') || ''
    const dataDir = url.searchParams.get('dataDir') || undefined
    const laneId = url.searchParams.get('laneId') || url.searchParams.get('lane') || ''
    const out = await agentGetLane(rootKv, { sessionId, dataDir, laneId })
    return sendJson(res, out.ok ? 200 : (out.accessDenied ? 403 : 404), out)
   }
   if (method === 'POST') {
    if (!hasJsonContentType(req)) {
     return sendJson(res, 415, { ok: false, error: 'Content-Type must be application/json' })
    }
    const body = await readJsonBody(req)
    const out = await agentCreateLane(rootKv, { ...body, eventHub })
    return sendJson(res, out.ok ? 200 : (out.accessDenied ? 403 : 400), out)
   }
   return sendJson(res, 405, { ok: false, error: 'Method not allowed' })
  }

  if (pathname === '/api/agent/lane/configure') {
   if (method !== 'POST') {
    return sendJson(res, 405, { ok: false, error: 'Method not allowed' })
   }
   if (!hasJsonContentType(req)) {
    return sendJson(res, 415, { ok: false, error: 'Content-Type must be application/json' })
   }
   const body = await readJsonBody(req)
   const out = await agentConfigureLane(rootKv, { ...body, eventHub })
   return sendJson(res, out.ok ? 200 : (out.accessDenied ? 403 : 400), out)
  }

  if (pathname === '/api/agent/lane/compact') {
   if (method !== 'POST') {
    return sendJson(res, 405, { ok: false, error: 'Method not allowed' })
   }
   if (!hasJsonContentType(req)) {
    return sendJson(res, 415, { ok: false, error: 'Content-Type must be application/json' })
   }
   const body = await readJsonBody(req)
   const out = await agentCompactLaneChunks(rootKv, { ...body, eventHub })
   return sendJson(res, out.ok ? 200 : (out.accessDenied ? 403 : 400), out)
  }

  if (pathname === '/api/agent/lane/eval') {
   if (method !== 'POST') {
    return sendJson(res, 405, { ok: false, error: 'Method not allowed' })
   }
   if (!hasJsonContentType(req)) {
    return sendJson(res, 415, { ok: false, error: 'Content-Type must be application/json' })
   }
   const body = await readJsonBody(req)
   const out = await agentEvalLane(rootKv, { ...body, eventHub, networkPolicy })
   return sendJson(res, out.ok ? 200 : (out.accessDenied ? 403 : 400), out)
  }

  if (pathname === '/api/agent/lane/script') {
   if (method !== 'POST') {
    return sendJson(res, 405, { ok: false, error: 'Method not allowed' })
   }
   if (!hasJsonContentType(req)) {
    return sendJson(res, 415, { ok: false, error: 'Content-Type must be application/json' })
   }
   const body = await readJsonBody(req)
   const out = await agentMutateLaneScript(rootKv, { ...body, eventHub, networkPolicy })
   return sendJson(res, out.ok ? 200 : (out.accessDenied ? 403 : 400), out)
  }

  if (pathname === '/api/agent/lane/table') {
   if (method !== 'POST') {
    return sendJson(res, 405, { ok: false, error: 'Method not allowed' })
   }
   if (!hasJsonContentType(req)) {
    return sendJson(res, 415, { ok: false, error: 'Content-Type must be application/json' })
   }
   const body = await readJsonBody(req)
   const out = await agentMutateLaneTable(rootKv, { ...body, eventHub, networkPolicy })
   return sendJson(res, out.ok ? 200 : (out.accessDenied ? 403 : 400), out)
  }

  if (pathname === '/api/agent/lane/input') {
   if (method !== 'POST') {
    return sendJson(res, 405, { ok: false, error: 'Method not allowed' })
   }
   if (!hasJsonContentType(req)) {
    return sendJson(res, 415, { ok: false, error: 'Content-Type must be application/json' })
   }
   const body = await readJsonBody(req)
   const out = await agentMutateLaneInput(rootKv, { ...body, eventHub, networkPolicy })
   return sendJson(res, out.ok ? 200 : (out.accessDenied ? 403 : 400), out)
  }

  if (pathname === '/api/agent/deployments') {
   if (method !== 'GET') {
    return sendJson(res, 405, { ok: false, error: 'Method not allowed' })
   }
   const sessionId = url.searchParams.get('sessionId') || url.searchParams.get('session') || ''
   const dataDir = url.searchParams.get('dataDir') || undefined
   const ping = url.searchParams.get('ping') === 'true' || url.searchParams.get('ping') === '1'
   const out = await agentListDeployments(rootKv, { sessionId, dataDir, ping })
   return sendJson(res, 200, out)
  }

  if (pathname === '/api/agent/notify') {
   if (method !== 'POST') {
    return sendJson(res, 405, { ok: false, error: 'Method not allowed' })
   }
   if (!hasJsonContentType(req)) {
    return sendJson(res, 415, { ok: false, error: 'Content-Type must be application/json' })
   }
   const body = await readJsonBody(req)
   const payload = {
    type: body.type || 'lane-updated',
    sessionId: body.sessionId || null,
    dataDir: body.dataDir || null,
    laneId: body.laneId || null,
    action: body.action || 'external',
   }
   if (typeof body.laneTitle === 'string' && body.laneTitle.trim()) {
    payload.laneTitle = body.laneTitle.trim()
   }
   if (typeof body.packageId === 'string' && body.packageId.trim()) {
    payload.packageId = body.packageId.trim()
   }
   if (Array.isArray(body.lockedPackages)) {
    payload.lockedPackages = sanitizeNotifyLockedPackages(body.lockedPackages)
   }
   if (Array.isArray(body.pendingExports)) {
    payload.pendingExports = sanitizeNotifyPendingExports(body.pendingExports)
   }
   const emitted = eventHub.emit(payload)
   return sendJson(res, 200, { ok: true, event: emitted })
  }

  return sendJson(res, 404, { ok: false, error: `Unknown agent endpoint: ${pathname}` })
 }
 catch (err) {
  return sendJson(res, err.status || 500, {
   ok: false,
   error: err && err.message ? err.message : 'Agent API error',
  })
 }
}
