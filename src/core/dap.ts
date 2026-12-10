/**
 * Pure DAP path mapping and zero-dependency PowerShell debugger bridge helpers.
 * Used strictly in trusted workspaces when the user explicitly starts debugging.
 */
import { escapePsSingle } from './runtime';

export interface PathMapping {
  localRoot: string;
  remoteRoot: string;
}

function normSlash(p: string): string {
  const s = p.replace(/\\/g, '/');
  if (s === '/') return '/';
  return s.replace(/\/+$/, '');
}

function joinMappedPath(targetRoot: string, suffix: string): string {
  if (!suffix) return targetRoot;
  if (targetRoot === '/') return suffix.startsWith('/') ? suffix : `/${suffix}`;
  return suffix.startsWith('/') ? `${targetRoot}${suffix}` : `${targetRoot}/${suffix}`;
}

export function toRemotePath(localPath: string, mappings?: readonly PathMapping[]): string {
  if (!mappings || mappings.length === 0) return localPath;
  const origNorm = normSlash(localPath);
  const norm = origNorm.toLowerCase();
  const sorted = [...mappings].sort((a, b) => normSlash(b.localRoot).length - normSlash(a.localRoot).length);
  for (const m of sorted) {
    const lr = normSlash(m.localRoot).toLowerCase();
    if (lr === '/') {
      if (norm.startsWith('/')) return joinMappedPath(normSlash(m.remoteRoot), origNorm.slice(1));
    } else if (norm === lr || norm.startsWith(`${lr}/`)) {
      return joinMappedPath(normSlash(m.remoteRoot), origNorm.slice(lr.length));
    }
  }
  return localPath;
}

export function toLocalPath(remotePath: string, mappings?: readonly PathMapping[]): string {
  if (!mappings || mappings.length === 0) return remotePath;
  const origNorm = normSlash(remotePath);
  const norm = origNorm.toLowerCase();
  const sorted = [...mappings].sort((a, b) => normSlash(b.remoteRoot).length - normSlash(a.remoteRoot).length);
  for (const m of sorted) {
    const rr = normSlash(m.remoteRoot).toLowerCase();
    if (rr === '/') {
      if (norm.startsWith('/')) return joinMappedPath(normSlash(m.localRoot), origNorm.slice(1));
    } else if (norm === rr || norm.startsWith(`${rr}/`)) {
      return joinMappedPath(normSlash(m.localRoot), origNorm.slice(rr.length));
    }
  }
  return remotePath;
}

export interface DebugBreakpointSpec {
  file: string;
  line: number;
  condition?: string;
}

export interface DebugBootstrapOptions {
  port: number;
  token: string;
  scriptPath: string;
  breakpoints: readonly DebugBreakpointSpec[];
  args?: readonly string[];
  stopOnEntry?: boolean;
  stopOnEntryLine?: number;
  /** When true, waits for initial `setBreakpoints` + `start` over TCP so command-line length never grows with breakpoint count. */
  deferBreakpoints?: boolean;
}

function psSingleQuote(s: string): string {
  return `'${escapePsSingle(s)}'`;
}

/**
 * Formats script arguments for command-mode invocation inside the debugged runspace,
 * preserving named parameters (`-Name`, `-Force`, `-Confirm:$false`) while strictly
 * single-quoting arbitrary values to prevent command injection.
 */
function formatDebugScriptArgs(args?: readonly string[]): string {
  if (!args || args.length === 0) return '';
  return args.map((a) => {
    if (/^-[A-Za-z][A-Za-z0-9_]*(?::(?:\$true|\$false))?$/i.test(a)) {
      return a;
    }
    return psSingleQuote(a);
  }).join(' ');
}

/**
 * Generates an inline PowerShell bootstrap snippet passed via `-EncodedCommand`
 * that authenticates to the local 127.0.0.1 DAP TCP bridge with a random per-session
 * token, runs the target script inside a dedicated `[runspace]` attached to its native
 * `DebuggerStop` event (supporting true StepOver, StepInto, StepOut, Continue,
 * real paused-frame locals/script variables, live mid-session breakpoints, and
 * paused-frame expression evaluation on PowerShell 5.1 through 7.5).
 */
export function buildDebugBootstrap(opts: DebugBootstrapOptions): string;
export function buildDebugBootstrap(port: number, scriptPath: string, breakpoints: readonly DebugBreakpointSpec[]): string;
export function buildDebugBootstrap(
  portOrOpts: number | DebugBootstrapOptions,
  scriptPathArg?: string,
  breakpointsArg?: readonly DebugBreakpointSpec[],
): string {
  const opts: DebugBootstrapOptions = typeof portOrOpts === 'number'
    ? { port: portOrOpts, token: '', scriptPath: scriptPathArg ?? '', breakpoints: breakpointsArg ?? [] }
    : portOrOpts;

  const escapedScript = psSingleQuote(opts.scriptPath);
  const escapedToken = psSingleQuote(opts.token);
  const argString = formatDebugScriptArgs(opts.args);
  const invokeExpr = argString ? `& ${escapedScript} ${argString}` : `& ${escapedScript}`;

  const bps: DebugBreakpointSpec[] = opts.deferBreakpoints ? [] : [...opts.breakpoints];
  const entryLine = Math.max(1, Math.floor(opts.stopOnEntryLine ?? 1));
  const normScript = normSlash(opts.scriptPath).toLowerCase();
  if (!opts.deferBreakpoints && opts.stopOnEntry && !bps.some((b) => normSlash(b.file).toLowerCase() === normScript && b.line === entryLine)) {
    bps.unshift({ file: opts.scriptPath, line: entryLine });
  }

  const bpJsonLiteral = psSingleQuote(JSON.stringify(bps.map((b) => ({
    file: b.file,
    line: Math.max(1, Math.floor(b.line)),
    condition: b.condition ?? '',
  }))));
  const waitForStart = opts.deferBreakpoints ? '$true' : '$false';

  return [
    `$ErrorActionPreference = 'Continue'`,
    `$ProgressPreference = 'SilentlyContinue'`,
    `$OutputEncoding = [System.Text.UTF8Encoding]::new($false)`,
    `try { [Console]::OutputEncoding = $OutputEncoding } catch {}`,
    `$__client = [System.Net.Sockets.TcpClient]::new('127.0.0.1', ${opts.port})`,
    `$__stream = $__client.GetStream()`,
    `$__utf8 = [System.Text.UTF8Encoding]::new($false)`,
    `$__writer = [System.IO.StreamWriter]::new($__stream, $__utf8)`,
    `$__writer.AutoFlush = $true`,
    `$__reader = [System.IO.StreamReader]::new($__stream, $__utf8)`,
    `$__syncLock = [object]::new()`,
    `$__refTable = @{}`,
    `$__nextRef = 100`,
    `$__pendingBpMsgs = [System.Collections.Generic.List[object]]::new()`,
    `function Send-OpenPsEvent($obj) {`,
    `    [System.Threading.Monitor]::Enter($__syncLock)`,
    `    try { $__writer.WriteLine(($obj | ConvertTo-Json -Compress -Depth 5)) } finally { [System.Threading.Monitor]::Exit($__syncLock) }`,
    `}`,
    `function Escape-OpenPsSingle([string]$s) {`,
    `    return [System.Text.RegularExpressions.Regex]::Replace($s, "['\u2018\u2019\u201a\u201b]", '$0$0')`,
    `}`,
    `function Test-OpenPsExpandable($v) {`,
    `    if ($null -eq $v) { return $false }`,
    `    if ($v -is [System.Collections.IDictionary]) { return $v.Count -gt 0 }`,
    `    if ($v -is [System.Collections.IList]) { return $v.Count -gt 0 }`,
    `    $t = $v.GetType()`,
    `    if ($v -is [string] -or $t.IsPrimitive -or $t.IsEnum -or $v -is [datetime] -or $v -is [timespan] -or $v -is [guid] -or $v -is [decimal]) { return $false }`,
    `    return $true`,
    `}`,
    `function Format-OpenPsVal($v) {`,
    `    if ($null -eq $v) { return '$null' }`,
    `    try {`,
    `        $s = [string]$v`,
    `        if ($s.Length -gt 200) { return $s.Substring(0, 200) + '...' }`,
    `        return $s`,
    `    } catch { return $v.GetType().Name }`,
    `}`,
    `function Register-OpenPsRef($v) {`,
    `    if (-not (Test-OpenPsExpandable $v)) { return 0 }`,
    `    $id = $script:__nextRef++`,
    `    $__refTable[$id] = $v`,
    `    return $id`,
    `}`,
    `Send-OpenPsEvent @{ event = 'hello'; token = ${escapedToken} }`,
    `$__rs = [System.Management.Automation.Runspaces.RunspaceFactory]::CreateRunspace()`,
    `$__rs.Open()`,
    `$__rs.SessionStateProxy.Path.SetLocation((Get-Location).ProviderPath) | Out-Null`,
    `$__rs.Debugger.SetDebugMode([System.Management.Automation.DebugModes]::LocalScript)`,
    `$__autoSkip = [System.Collections.Generic.HashSet[string]]::new([System.StringComparer]::OrdinalIgnoreCase)`,
    `foreach ($n in @('?','^','$','_','args','ConfirmPreference','ConsoleFileName','DebugPreference','EnabledExperimentalFeatures','Error','ErrorActionPreference','ErrorView','ExecutionContext','false','FormatEnumerationLimit','HOME','Host','InformationPreference','input','IsCoreCLR','IsLinux','IsMacOS','IsWindows','LASTEXITCODE','MaximumAliasCount','MaximumDriveCount','MaximumErrorCount','MaximumFunctionCount','MaximumHistoryCount','MaximumVariableCount','MyInvocation','NestedPromptLevel','null','OFS','OutputEncoding','PID','PROFILE','ProgressPreference','PSBoundParameters','PSCmdlet','PSCommandPath','PSCulture','PSDefaultParameterValues','PSEdition','PSEmailServer','PSHOME','PSItem','PSModuleAutoLoadingPreference','PSNativeCommandArgumentPassing','PSNativeCommandUseErrorActionPreference','PSScriptRoot','PSSenderInfo','PSStyle','PSUICulture','PSVersionTable','PWD','ShellId','StackTrace','true','VerbosePreference','WarningPreference','WhatIfPreference')) { [void]$__autoSkip.Add($n) }`,
    `function Invoke-OpenPsDbgCmd([object]$dbg, [string]$scriptText) {`,
    `    $out = [System.Management.Automation.PSDataCollection[System.Management.Automation.PSObject]]::new()`,
    `    $cmd = [System.Management.Automation.PSCommand]::new().AddScript($scriptText)`,
    `    [void]$dbg.ProcessCommand($cmd, $out)`,
    `    return ,$out`,
    `}`,
    `function Apply-OpenPsBreakpointsInDbg([object]$dbg, $bpMsg) {`,
    `    if ($null -eq $bpMsg -or -not $bpMsg.file) { return }`,
    `    $fEsc = Escape-OpenPsSingle ([string]$bpMsg.file)`,
    `    [void](Invoke-OpenPsDbgCmd $dbg "Get-PSBreakpoint -Script '$fEsc' -ErrorAction SilentlyContinue | Remove-PSBreakpoint -ErrorAction SilentlyContinue")`,
    `    foreach ($bp in @($bpMsg.breakpoints)) {`,
    `        if ($null -eq $bp -or $null -eq $bp.line) { continue }`,
    `        $ln = [Math]::Max(1, [int]$bp.line)`,
    `        try {`,
    `            if ($bp.condition) { [void](Invoke-OpenPsDbgCmd $dbg "Set-PSBreakpoint -Script '$fEsc' -Line $ln -Action { if ($($bp.condition)) { break } } | Out-Null") }`,
    `            else { [void](Invoke-OpenPsDbgCmd $dbg "Set-PSBreakpoint -Script '$fEsc' -Line $ln | Out-Null") }`,
    `        } catch {}`,
    `    }`,
    `}`,
    `function Get-OpenPsScopeVars([object]$dbg, [string]$scopeName) {`,
    `    $probe = if ($scopeName -eq 'Local') { '& { Get-Variable -Scope 1 -ErrorAction SilentlyContinue }' } else { '& { Get-Variable -Scope Script -ErrorAction SilentlyContinue }' }`,
    `    $rows = Invoke-OpenPsDbgCmd $dbg $probe`,
    `    $user = [System.Collections.Generic.List[object]]::new()`,
    `    $auto = [System.Collections.Generic.List[object]]::new()`,
    `    foreach ($r in $rows) {`,
    `        if ($null -eq $r) { continue }`,
    `        $base = $r.BaseObject`,
    `        if ($null -eq $base -or -not $base.Name) { continue }`,
    `        $v = $base.Value`,
    `        $ty = if ($null -eq $v) { 'null' } else { $v.GetType().Name }`,
    `        $refId = Register-OpenPsRef $v`,
    `        $item = @{ name = '$' + $base.Name; value = (Format-OpenPsVal $v); type = $ty; ref = $refId; hasChildren = ($refId -gt 0) }`,
    `        if ($__autoSkip.Contains([string]$base.Name)) { if ($auto.Count -lt 40) { $auto.Add($item) } }`,
    `        else { if ($user.Count -lt 200) { $user.Add($item) } }`,
    `    }`,
    `    foreach ($a in $auto) { $user.Add($a) }`,
    `    return ,$user.ToArray()`,
    `}`,
    `function Get-OpenPsChildrenByRef([int]$refId) {`,
    `    $list = [System.Collections.Generic.List[object]]::new()`,
    `    if (-not $__refTable.ContainsKey($refId)) { return ,$list.ToArray() }`,
    `    $t = $__refTable[$refId]`,
    `    if ($null -eq $t) { return ,$list.ToArray() }`,
    `    if ($t -is [System.Collections.IDictionary]) {`,
    `        $i = 0`,
    `        foreach ($k in $t.Keys) {`,
    `            if ($i++ -ge 100) { break }`,
    `            $v = $t[$k]`,
    `            $ty = if ($null -eq $v) { 'null' } else { $v.GetType().Name }`,
    `            $cRef = Register-OpenPsRef $v`,
    `            $list.Add(@{ name = '[' + [string]$k + ']'; value = (Format-OpenPsVal $v); type = $ty; ref = $cRef; hasChildren = ($cRef -gt 0) })`,
    `        }`,
    `    } elseif ($t -is [System.Collections.IList]) {`,
    `        $lim = [Math]::Min(100, $t.Count)`,
    `        for ($i = 0; $i -lt $lim; $i++) {`,
    `            $v = $t[$i]`,
    `            $ty = if ($null -eq $v) { 'null' } else { $v.GetType().Name }`,
    `            $cRef = Register-OpenPsRef $v`,
    `            $list.Add(@{ name = '[' + $i + ']'; value = (Format-OpenPsVal $v); type = $ty; ref = $cRef; hasChildren = ($cRef -gt 0) })`,
    `        }`,
    `    } else {`,
    `        $i = 0`,
    `        foreach ($p in $t.PSObject.Properties) {`,
    `            if ($i++ -ge 100) { break }`,
    `            try { $v = $p.Value } catch { $v = '<unavailable>' }`,
    `            $ty = if ($null -eq $v) { 'null' } else { $v.GetType().Name }`,
    `            $cRef = Register-OpenPsRef $v`,
    `            $list.Add(@{ name = [string]$p.Name; value = (Format-OpenPsVal $v); type = $ty; ref = $cRef; hasChildren = ($cRef -gt 0) })`,
    `        }`,
    `    }`,
    `    return ,$list.ToArray()`,
    `}`,
    `$__outCol = [System.Management.Automation.PSDataCollection[System.Management.Automation.PSObject]]::new()`,
    `$__streamCursors = @{ out = 0; err = 0; warn = 0; verb = 0; info = 0; dbg = 0 }`,
    `$__ps = [System.Management.Automation.PowerShell]::Create()`,
    `$__ps.Runspace = $__rs`,
    `function Flush-OpenPsStreams {`,
    `    while ($__streamCursors.out -lt $__outCol.Count) { $s = $__outCol[$__streamCursors.out++]; Send-OpenPsEvent @{ event = 'output'; category = 'stdout'; text = ([string]$s) } }`,
    `    while ($__streamCursors.err -lt $__ps.Streams.Error.Count) { $s = $__ps.Streams.Error[$__streamCursors.err++]; Send-OpenPsEvent @{ event = 'output'; category = 'stderr'; text = $s.ToString() } }`,
    `    while ($__streamCursors.warn -lt $__ps.Streams.Warning.Count) { $s = $__ps.Streams.Warning[$__streamCursors.warn++]; Send-OpenPsEvent @{ event = 'output'; category = 'console'; text = 'WARNING: ' + ([string]$s) } }`,
    `    while ($__streamCursors.verb -lt $__ps.Streams.Verbose.Count) { $s = $__ps.Streams.Verbose[$__streamCursors.verb++]; Send-OpenPsEvent @{ event = 'output'; category = 'console'; text = 'VERBOSE: ' + ([string]$s) } }`,
    `    while ($__streamCursors.info -lt $__ps.Streams.Information.Count) { $s = $__ps.Streams.Information[$__streamCursors.info++]; Send-OpenPsEvent @{ event = 'output'; category = 'stdout'; text = ([string]$s) } }`,
    `    while ($__streamCursors.dbg -lt $__ps.Streams.Debug.Count) { $s = $__ps.Streams.Debug[$__streamCursors.dbg++]; Send-OpenPsEvent @{ event = 'output'; category = 'console'; text = 'DEBUG: ' + ([string]$s) } }`,
    `}`,
    `$__stopHandler = {`,
    `    param($sender, $e)`,
    `    [System.Threading.Monitor]::Enter($__syncLock)`,
    `    try {`,
    `        Flush-OpenPsStreams`,
    `        if ($__pendingBpMsgs.Count -gt 0) {`,
    `            foreach ($pm in $__pendingBpMsgs) { try { Apply-OpenPsBreakpointsInDbg $sender $pm } catch {} }`,
    `            $__pendingBpMsgs.Clear()`,
    `        }`,
    `        $__refTable.Clear()`,
    `        $script:__nextRef = 100`,
    `        $stackList = [System.Collections.Generic.List[object]]::new()`,
    `        foreach ($fr in $sender.GetCallStack()) {`,
    `            $fnName = if ($fr.FunctionName) { [string]$fr.FunctionName } else { '(script)' }`,
    `            $stackList.Add(@{ name = $fnName; file = [string]$fr.ScriptName; line = [int]$fr.ScriptLineNumber })`,
    `        }`,
    `        $locals = Get-OpenPsScopeVars $sender 'Local'`,
    `        $scriptVars = Get-OpenPsScopeVars $sender 'Script'`,
    `        $reason = if ($e.Breakpoints.Count -gt 0) { 'breakpoint' } else { 'step' }`,
    `        Send-OpenPsEvent @{ event = 'stopped'; reason = $reason; stack = $stackList.ToArray(); locals = $locals; scriptVars = $scriptVars }`,
    `        while ($true) {`,
    `            $raw = $__reader.ReadLine()`,
    `            if ($null -eq $raw) { $e.ResumeAction = [System.Management.Automation.DebuggerResumeAction]::Stop; break }`,
    `            try { $msg = $raw | ConvertFrom-Json } catch { continue }`,
    `            if ($msg.cmd -eq 'eval') {`,
    `                try {`,
    `                    $res = Invoke-OpenPsDbgCmd $sender ([string]$msg.expr)`,
    `                    $evalRef = if ($res.Count -eq 1) { Register-OpenPsRef $res[0].BaseObject } else { 0 }`,
    `                    $txt = if ($res.Count -eq 0) { '$null' } else { ($res | Out-String).Trim() }`,
    `                    Send-OpenPsEvent @{ event = 'evalResult'; id = $msg.id; result = $txt; ref = $evalRef; ok = $true }`,
    `                } catch {`,
    `                    Send-OpenPsEvent @{ event = 'evalResult'; id = $msg.id; result = $_.Exception.Message; ref = 0; ok = $false }`,
    `                }`,
    `            } elseif ($msg.cmd -eq 'expand') {`,
    `                try {`,
    `                    $kids = Get-OpenPsChildrenByRef ([int]$msg.ref)`,
    `                    Send-OpenPsEvent @{ event = 'expandResult'; id = $msg.id; children = $kids }`,
    `                } catch {`,
    `                    Send-OpenPsEvent @{ event = 'expandResult'; id = $msg.id; children = @() }`,
    `                }`,
    `            } elseif ($msg.cmd -eq 'setBreakpoints') {`,
    `                try { Apply-OpenPsBreakpointsInDbg $sender $msg } catch {}`,
    `            } elseif ($msg.cmd -eq 'continue') {`,
    `                $e.ResumeAction = [System.Management.Automation.DebuggerResumeAction]::Continue; break`,
    `            } elseif ($msg.cmd -eq 'next') {`,
    `                $e.ResumeAction = [System.Management.Automation.DebuggerResumeAction]::StepOver; break`,
    `            } elseif ($msg.cmd -eq 'stepIn') {`,
    `                $e.ResumeAction = [System.Management.Automation.DebuggerResumeAction]::StepInto; break`,
    `            } elseif ($msg.cmd -eq 'stepOut') {`,
    `                $e.ResumeAction = [System.Management.Automation.DebuggerResumeAction]::StepOut; break`,
    `            } elseif ($msg.cmd -eq 'terminate') {`,
    `                $e.ResumeAction = [System.Management.Automation.DebuggerResumeAction]::Stop; break`,
    `            }`,
    `        }`,
    `        $__refTable.Clear()`,
    `    } finally {`,
    `        [System.Threading.Monitor]::Exit($__syncLock)`,
    `    }`,
    `}`,
    `$__rs.Debugger.add_DebuggerStop($__stopHandler)`,
    `try {`,
    `    $__initBps = [System.Collections.Generic.List[object]]::new()`,
    `    foreach ($__b in @(${bpJsonLiteral} | ConvertFrom-Json)) { if ($null -ne $__b -and $__b.file) { $__initBps.Add($__b) } }`,
    `    if (${waitForStart}) {`,
    `        while ($true) {`,
    `            $__rawInit = $__reader.ReadLine()`,
    `            if ($null -eq $__rawInit) { break }`,
    `            try { $__im = $__rawInit | ConvertFrom-Json } catch { continue }`,
    `            if ($__im.cmd -eq 'setBreakpoints' -and $__im.file) {`,
    `                foreach ($__bp in @($__im.breakpoints)) {`,
    `                    if ($null -eq $__bp -or $null -eq $__bp.line) { continue }`,
    `                    $__initBps.Add(@{ file = [string]$__im.file; line = [int]$__bp.line; condition = [string]$__bp.condition })`,
    `                }`,
    `            } elseif ($__im.cmd -eq 'start') {`,
    `                break`,
    `            } elseif ($__im.cmd -eq 'terminate') {`,
    `                return`,
    `            }`,
    `        }`,
    `    }`,
    `    foreach ($__bp in $__initBps) {`,
    `        if ($null -eq $__bp -or -not $__bp.file) { continue }`,
    `        $__fEsc = Escape-OpenPsSingle ([string]$__bp.file)`,
    `        $__ln = [Math]::Max(1, [int]$__bp.line)`,
    `        try {`,
    `            $__ps.Commands.Clear()`,
    `            if ($__bp.condition) { [void]$__ps.AddScript("Set-PSBreakpoint -Script '$__fEsc' -Line $__ln -Action { if ($($__bp.condition)) { break } } | Out-Null") }`,
    `            else { [void]$__ps.AddScript("Set-PSBreakpoint -Script '$__fEsc' -Line $__ln | Out-Null") }`,
    `            [void]$__ps.Invoke()`,
    `        } catch {}`,
    `    }`,
    `    $__ps.Commands.Clear()`,
    `    Send-OpenPsEvent @{ event = 'started'; script = ${escapedScript} }`,
    `    [void]$__ps.AddScript(${psSingleQuote(invokeExpr)})`,
    `    $__iar = $__ps.BeginInvoke($null, $__outCol)`,
    `    while (-not $__iar.IsCompleted) {`,
    `        [System.Threading.Thread]::Sleep(25)`,
    `        if ([System.Threading.Monitor]::TryEnter($__syncLock, 0)) {`,
    `            try {`,
    `                Flush-OpenPsStreams`,
    `                while ($__stream.DataAvailable) {`,
    `                    $__runRaw = $__reader.ReadLine()`,
    `                    if ($null -eq $__runRaw) { [void]$__ps.BeginStop($null, $null); break }`,
    `                    try { $__rm = $__runRaw | ConvertFrom-Json } catch { continue }`,
    `                    if ($__rm.cmd -eq 'terminate') { [void]$__ps.BeginStop($null, $null); break }`,
    `                    elseif ($__rm.cmd -eq 'setBreakpoints') { $__pendingBpMsgs.Add($__rm) }`,
    `                }`,
    `            } finally {`,
    `                [System.Threading.Monitor]::Exit($__syncLock)`,
    `            }`,
    `        }`,
    `    }`,
    `    try { [void]$__ps.EndInvoke($__iar) } catch {}`,
    `    Flush-OpenPsStreams`,
    `    Send-OpenPsEvent @{ event = 'exited'; code = $(if ($__ps.HadErrors) { 1 } else { 0 }) }`,
    `} catch {`,
    `    Send-OpenPsEvent @{ event = 'error'; message = $_.Exception.Message; line = $_.InvocationInfo.ScriptLineNumber }`,
    `} finally {`,
    `    try { $__ps.Dispose() } catch {}`,
    `    try { $__rs.Dispose() } catch {}`,
    `    try { $__reader.Dispose() } catch {}`,
    `    try { $__writer.Dispose() } catch {}`,
    `    try { $__client.Dispose() } catch {}`,
    `}`,
  ].join('\n');
}
