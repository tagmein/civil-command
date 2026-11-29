-- file lane-app.fs
-- Output-only runtime for persistent standalone lane apps (/.app/<laneId>?session=<sessionId>).
-- It evaluates Source in a dedicated background worker and renders only sandboxed send() output;
-- no workspace, session, lane header, notebook, or fake-browser chrome is mounted.
; to lane-control ; load /src/lane-control.fs
; to lane-output ; load /src/lane-output.fs
; to scope ; object

; to scope.parse-stored (
 -- Parses persisted input declarations into an array of plain { name type } records
 ; to { stored } $argv
 ; to out {}
 [ match
  { [ propertyIs null stored ] : $out }
  { [ propertyIs undefined stored ] : $out }
  { [ !stored.startsWith '[' ] (
   ; try (
    ; to parsed !window.JSON.parse $stored
    [ match
     { [ !window.Array.isArray $parsed ] (
      ; each $parsed (
       ; to { item } $argv
       [ match
        { $item (
         ; to raw-name [ match
          { [ propertyIs null item.name ] : '' }
          { [ propertyIs undefined item.name ] : '' }
          { true : ; add '' $item.name }
         ]
         ; to clean-type [ match
          { $normalizePrimitiveType : !normalizePrimitiveType $item.type }
          { true : string }
         ]
         ; to is-secret-set [ match
          { [ propertyIs secret clean-type ] : [ match
           { [ propertyIs true item.secretSet ] : true }
           { $item.secretId : [ propertyIsGreaterThan 0 item.secretId.length ] }
           { true : false }
          ] }
          { true : false }
         ]
         ; to entry [ match
          { $is-secret-set (
           ; to sec-id [ match
            { $item.secretId : ; add '' $item.secretId }
            { true : '' }
           ]
           ; object { name $raw-name } { type $clean-type } { secretId $sec-id } { secretSet true }
          ) }
          { true : ; object { name $raw-name } { type $clean-type } }
         ]
         !out.push $entry
        ) }
       ]
      )
      $out
     ) }
     { true : $out }
    ]
   ) : $out
  ) }
  { true : $out }
 ]
)

; to scope.seed-inputs (
 -- Seeds assumed primitive inputs and decrypted secrets into a lane execution environment
 ; to { env lane } $argv
 ; to stored !lane.data.get inputs
 ; to inputs !scope.parse-stored $stored
 ; to secret-names {}
 ; to secret-set-names {}
 ; to secret-values {}
 ; each $inputs (
  ; to { entry } $argv
  ; to raw-name [ match
   { [ propertyIs null entry.name ] : '' }
   { [ propertyIs undefined entry.name ] : '' }
   { true : ; add '' $entry.name }
  ]
  ; to trimmed !raw-name.trim
  ; condition { propertyIsGreaterThan 0 trimmed.length } (
   ; to type [ match
    { $normalizePrimitiveType : !normalizePrimitiveType $entry.type }
    { true : string }
   ]
   ; to is-secret [ propertyIs secret type ]
   ; to is-secret-set [ match
    { [ propertyIs true entry.secretSet ] : true }
    { $entry.secretId : [ propertyIsGreaterThan 0 entry.secretId.length ] }
    { true : false }
   ]
   [ match
    { [ propertyIs true is-secret ] (
     ; condition { propertyIs true is-secret-set } : !secret-names.push $trimmed
     ; to val [ match
      { [ and { propertyIs true is-secret-set } { $resolveLaneSecret } ] : !resolveLaneSecret $data $lane.data $lane.id $entry }
      { true : '' }
     ]
     ; set $val env $trimmed
     ; condition { propertyIs true is-secret-set } : !secret-set-names.push $trimmed
     ; condition { propertyIsGreaterThan 0 val.length } : !secret-values.push $val
    ) }
    { true (
     ; to val [ match { $defaultValueForType : !defaultValueForType $type } { true : null } ]
     ; set $val env $trimmed
    ) }
   ]
  )
 )
 ; condition { propertyIsGreaterThan 0 secret-names.length } (
  ; set $secret-names env.__secretNames
  ; set $secret-set-names env.__secretSetNames
  ; set $secret-values env.__secretValues
 )
 $env
)

; to scope.import-lane (
 -- Resolves a cross-lane import without mounting the target lane
 ; to { target-id ...path } $argv
 [ match
  { [ propertyIs '' target-id ] : undefined }
  { [ propertyIs undefined target-id ] : undefined }
  { [ propertyIs null target-id ] : undefined }
  { [ and { $scope.lane-control } { $scope.lane-control.get-lane-final-state } ] (
   ; to res !scope.lane-control.get-lane-final-state $target-id $scope.lane.id
   !resolveImportValue $res $path
  ) }
  { true (
   ; to no-ctrl ; object { ok false } { state null } { error 'Lane control is not available' }
   !resolveImportValue $no-ctrl $path
  ) }
 ]
)

; to scope.export-lane-line (
 -- Applies a cross-lane Source export from the standalone lane
 ; to { first-arg second-arg third-arg } $argv
 [ match
  { [ and { $scope.lane-control } { $scope.lane-control.export-lane-line } ] : !scope.lane-control.export-lane-line $scope.lane.id $first-arg $second-arg $third-arg null '' }
  { true : ; object { ok false } { targets {} } { laneStatuses {} } { changedCount 0 } { needsDeployCount 0 } { error 'Lane control is not available' } }
 ]
)

; to scope.sync-lane-table (
 -- Applies a cross-lane table sync from the standalone lane
 ; to { target-id tbl-query records key-col } $argv
 [ match
  { [ and { $scope.lane-control } { $scope.lane-control.sync-lane-table } ] : !scope.lane-control.sync-lane-table $scope.lane.id $target-id $tbl-query $records $key-col }
  { true : ; object { ok false } { changed false } { count 0 } { error 'Lane control is not available' } }
 ]
)

; to scope.deploy-lane (
 -- Applies a cross-lane deploy trigger from the standalone lane
 ; to { target-id deploy-opts } $argv
 [ match
  { [ and { $scope.lane-control } { $scope.lane-control.deploy-lane } ] : !scope.lane-control.deploy-lane $scope.lane.id $target-id $deploy-opts null }
  { true : ; object { ok false } { status error } { error 'Lane control is not available' } }
 ]
)

; to scope.build-env (
 -- Builds a worker-safe execution environment from the app lane's script and tables
 ; to { lane lane-control tables notebook } $argv
 ; set $lane scope.lane
 ; set $lane-control scope.lane-control
 ; set $tables scope.tables
 ; set $notebook scope.notebook
 ; to env [ object
  { console $console }
  { data [ match { $attenuateKv : !attenuateKv $lane.data } { true : $lane.data } ] }
  { Math $window.Math }
  { Number $window.Number }
  { JSON $window.JSON }
  { Date $window.Date }
  { Array $window.Array }
  { fetch ( ; to { u o } $argv , !data.externalFetch $u $o ) }
  { importLane $scope.import-lane }
  { exportLaneLine $scope.export-lane-line }
  { setLaneLine $scope.export-lane-line }
  { syncLaneTable $scope.sync-lane-table }
  { deployLane $scope.deploy-lane }
  { resyncLane $scope.deploy-lane }
  { tableChange null }
  { respond [ match { $createResponseHelper : !createResponseHelper } { true : null } ] }
 ]
 !scope.seed-inputs $env $lane
 ; to tables-scope !buildTablesScope $tables
 ; assign $env $tables-scope
 ; to env.syncTable (
  -- Applies a syncTable call to the app lane's in-memory tables and execution scope
  ; to { tbl-query next-records key-col } $argv
  ; to res [ match
   { $syncTableRowsInMemory : !syncTableRowsInMemory $scope.tables $tbl-query $next-records $key-col }
   { true : ; object { ok false } { count 0 } { added 0 } { updated 0 } }
  ]
  ; condition { propertyIs true res.ok } (
   ; to next-scoped !buildTablesScope $scope.tables
   ; assign $env $next-scoped
   !saveLaneTables $data $scope.lane.data $scope.lane.id $scope.tables
  )
  $res
 )
 $env
)

; to scope.set-line (
 -- Validates, persists, and re-runs a Source line edited from inside the sandboxed output
 ; to { target next-text insert-if-missing } $argv
 ; to check !validateFieldScriptLine $next-text
 [ match
  { [ propertyIs false check.ok ] : ; object { ok false } { error check.error } }
  { true (
   ; to target-str ; add '' $target
   ; to found -1
   ; each $scope.records (
    ; to { rec idx } $argv
    ; to rec-id [ match
     { [ propertyIs null rec.id ] : '' }
     { [ propertyIs undefined rec.id ] : '' }
     { true : ; add '' $rec.id }
    ]
    ; condition { propertyIs $target-str rec-id } : ; set $idx found
    ; to line-key ; add '' [ ; add $idx 1 ]
    ; condition { propertyIs $target-str line-key } : ; set $idx found
   )
   [ match
    { [ propertyIsLessThan 0 found ] (
     [ match
      { [ propertyIs true insert-if-missing ] (
       ; to rec [ object { id [ match { $generateLineId : !generateLineId $window } { true : ; add '' [ ; add 'ln-' $window.Date.now ] } ] } { text $next-text } { updatedAt [ !window.Date.now ] } ]
       !scope.records.push $rec
       ; set $scope.records scope.notebook.line-records
       !saveLaneScript $data $scope.lane.data $scope.lane.id $scope.records $window null
       !scope.run
       ; object { ok true } { id rec.id }
      ) }
      { true : ; object { ok false } { error 'Line not found' } }
     ]
    ) }
    { true (
     ; to rec [ get scope.records found ]
     ; set $next-text rec.text
     ; set [ !window.Date.now ] rec.updatedAt
     ; set $scope.records scope.notebook.line-records
     !saveLaneScript $data $scope.lane.data $scope.lane.id $scope.records $window null
     !scope.run
     ; object { ok true } { id rec.id }
    ) }
   ]
  ) }
 ]
)

; to scope.run (
 -- Evaluates the lane Source in a dedicated worker and renders the resulting send() packets
 ; to seq ; add scope.run-seq 1
 ; set $seq scope.run-seq
 [ match { $scope.view.set-loading : !scope.view.set-loading true } ]
 ; to finish [ match { $scope.idle-tracker : !scope.idle-tracker.begin } { true : null } ]
 ; to run-res ; object { val null }
 ; try (
  ; to loaded !loadLaneScript $data $scope.lane.data $scope.lane.id $window
  ; set $loaded.records scope.records
  ; set $scope.records scope.notebook.line-records
  ; to lines {}
  ; each $scope.records (
   ; to { rec } $argv
   ; to text [ match
    { [ propertyIs null rec.text ] : '' }
    { [ propertyIs undefined rec.text ] : '' }
    { true : $rec.text }
   ]
   !lines.push $text
  )
  ; to line-ctx ; object { index null } { lineNumber null } { lineId '' }
  ; to env !scope.build-env $scope.lane $scope.lane-control $scope.tables $scope.notebook
  ; to run-opts [ object
   { filename $scope.lane.id }
   { initialState $env }
   { lineContext $line-ctx }
   { lineRecords $scope.records }
  ]
  ; to outcome [ match
   { $scope.source-runner : !scope.source-runner.run $lines $run-opts }
   { $runLines : !runLines $lines $run-opts }
   { true : ; object { results {} } { sent {} } { state $env } }
  ]
  ; set $outcome run-res.val
  ; condition { propertyIs $seq scope.run-seq } (
   ; set $outcome.sent scope.sent
   ; set $outcome.state scope.state
   ; set $outcome.results scope.results
   [ match { $scope.view.render : !scope.view.render $outcome.sent } ]
   [ match { $scope.view.set-loading : !scope.view.set-loading false } ]
   [ match { $finish : !$finish } ]
  )
 ) : (
  ; to { err } $argv
  [ match { $console.error : !console.error 'Failed to run standalone lane:' $err } ]
  [ match { $scope.view.set-loading : !scope.view.set-loading false } ]
  [ match { $finish : !$finish } ]
  null
 )
 $run-res.val
)

; to scope.handle-event (
 -- Keeps the standalone output current when its lane or unlocked packages change
 ; to { ev } $argv
 [ match
  { $ev (
   ; to ev-type [ match { $ev.type : $ev.type } { true : '' } ]
   ; condition { [ propertyIs 'lane-updated' ev-type ] } (
    ; to target-id [ match { $ev.laneId : $ev.laneId } { true : '' } ]
    ; condition { propertyIs $scope.lane.id target-id } : !scope.run
   )
   ; condition { [ propertyIs 'package-opened' ev-type ] } (
    ; to refreshed [ match
     { [ and { $scope.session-id } { $switchTabSession } ] : !switchTabSession $data $window $scope.session-id }
     { $initSessionState : !initSessionState $data $window }
     { true : null }
    ]
    [ match
     { $refreshed (
      !lane-control.apply-session-state $refreshed
      !lane-control.load-catalog
      !scope.run
     ) }
    ]
   )
  ) }
 ]
)

; to scope.dispose (
 -- Stops background evaluation and tears down the sandboxed output host
 ; to unsub $scope.unsubscribe-events
 [ match { $unsub : !$unsub } ]
 ; set null scope.unsubscribe-events
 [ match { $scope.source-runner.dispose : !scope.source-runner.dispose } ]
 ; set null scope.source-runner
 [ match { $scope.view.dispose : !scope.view.dispose } ]
 null
)

; to scope.mount (
 -- Boots a persistent standalone lane app with only sandboxed send() output filling the viewport
 ; to { route } $argv
 ; set true scope.app-mode
 ; set $route scope.app-route
 ; set $route.laneId scope.lane-id
 ; to sid [ match { $route.sessionId : $route.sessionId } { true : '' } ]
 ; set $sid scope.session-id
 ; to root-el [ match { $document.documentElement : $document.documentElement } { true : null } ]
 [ match
  { $root-el (
   [ match
    { $root-el.classList : !$root-el.classList.add cc-app-mode }
    { true : ; set 'cc-app-mode' root-el.className }
   ]
  ) }
 ]
 ; set true lane-control.app-mode
 ; set $route lane-control.app-route
 ; set $route.laneId lane-control.app-lane-id
 ; set $sid lane-control.app-session-id
 ; to sess [ match
  { [ and { propertyIsGreaterThan 0 sid.length } { $switchTabSession } ] : !switchTabSession $data $window $sid }
  { $initSessionState : !initSessionState $data $window }
  { true : null }
 ]
 [ match
  { $sess (
   !lane-control.apply-session-state $sess
   !lane-control.load-catalog
   ; set $sess scope.session
  ) }
 ]
 ; to id $route.laneId
 ; to access !checkLaneAccess $data $lane-control.open-package-ids $id
 [ match
  { [ propertyIs false access.allowed ] (
   ; to error-el !document.createElement div
   ; assign $error-el { className cc-app-error } { textContent [ ; add 'This lane is not available in the active packages (' ; add $id ').' ] }
   !document.body.appendChild $error-el
   ; object { ok false } { error 'lane-access-denied' }
  ) }
  { true (
   ; to lane-data !data.namespace $id
   ; to meta !lane-control.load-lane-metadata $lane-data
   ; to { stored-title stored-width stored-minimized stored-path-raw stored-features-raw } $meta
   ; to title [ match
    { [ and { $stored-title } { propertyIsGreaterThan 0 stored-title.length } ] : $stored-title }
    { true : ; add 'Lane ' $id }
   ]
   ; to features [ match
    { $parseLaneFeatures : !parseLaneFeatures $stored-features-raw }
    { true : ; object { httpServer false } { runEvery30Minutes false } }
   ]
   ; to raw-path [ match { $stored-path-raw : $stored-path-raw } { true : '' } ]
   ; to lane [ object
    { id $id }
    { title $title }
    { data $lane-data }
    { package-id $access.packageId }
    { features $features }
    { path !normalizeLanePath $raw-path }
    { width $stored-width }
    { is-minimized false }
   ]
   !lane-control.register $id $title $access.packageId
   ; set $lane scope.lane
   ; set $lane-control scope.lane-control
   ; set $title document.title
   ; to load-opts [ match
    { $lane-control.open-package-ids : [ object { openPackageIds $lane-control.open-package-ids } ] }
    { true : ; object }
   ]
   ; to tables !loadLaneTables $data $lane-data $id $load-opts
   [ match { $loadLaneTableDetails : !loadLaneTableDetails $data $lane-data $id $tables } ]
   ; set $tables scope.tables
   ; to loaded !loadLaneScript $data $lane-data $id $window
   ; set $loaded.records scope.records
   ; to data-view [ object { tables $tables } ]
   ; to data-view.render-grid ( null )
   ; to data-view.update-table-tabs-text ( null )
   ; to data-view.save-schema-and-rows ( null )
   ; to notebook [ object
    { lane $lane }
    { state ; object }
    { line-records $scope.records }
    { data-view $data-view }
   ]
   ; set $scope.set-line notebook.set-line-quiet
   ; to notebook.run-on-table-change ( null )
   ; to notebook.set-tab ( ; object { ok true } )
   ; set [ !buildTablesScope $tables ] notebook.state
   ; set $notebook scope.notebook
   ; to app-el !document.createElement div
   ; set cc-app-output app-el.className
   !document.body.appendChild $app-el
   ; set 0 scope.run-seq
   ; set [ match { $createIdleTracker : !createIdleTracker } { true : null } ] scope.idle-tracker
   [ match
    { $scope.idle-tracker (
     ; set $scope.idle-tracker.whenIdle scope.when-idle
     ; set $scope.idle-tracker.isRunning scope.is-running
     ; set $scope.idle-tracker.hasRun scope.has-run
    ) }
   ]
   ; to output-view !lane-output.mount $lane $app-el $notebook $lane-control true
   ; set $output-view scope.view
   !output-view.set-loading true
   ; set [ match
    { $createSourceWorkerRunner : !createSourceWorkerRunner [ object
     { laneId $id }
     { hostOrigin [ match { $window.location.origin : $window.location.origin } { true : '' } ] }
    ] }
    { true : null }
   ] scope.source-runner
   ; set [ match { $subscribeAgentEvents : !subscribeAgentEvents $scope.handle-event $window } { true : null } ] scope.unsubscribe-events
   [ match { $window.addEventListener : !window.addEventListener beforeunload $scope.dispose } ]
   !scope.run
   ; to app-result [ object
    { ok true }
    { view $output-view }
    { lane $lane }
    { lane-control $lane-control }
    { lane-id $id }
    { session-id $sid }
    { run $scope.run }
    { when-idle [ match { $scope.idle-tracker : $scope.idle-tracker.whenIdle } { true : null } ] }
    { is-running [ match { $scope.idle-tracker : $scope.idle-tracker.isRunning } { true : null } ] }
    { has-run [ match { $scope.idle-tracker : $scope.idle-tracker.hasRun } { true : null } ] }
    { dispose $scope.dispose }
    { scope $scope }
   ]
   $app-result
  ) }
 ]
)
$scope
