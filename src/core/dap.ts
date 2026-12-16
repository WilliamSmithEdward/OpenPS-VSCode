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
  let end = s.length;
  while (end > 0 && s.charCodeAt(end - 1) === 47) end--;
  return end === s.length ? s : s.slice(0, end);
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
    `$__sock = $__client.Client`,
    `$__stream = $__client.GetStream()`,
    `$__utf8 = [System.Text.UTF8Encoding]::new($false)`,
    `$__writer = [System.IO.StreamWriter]::new($__stream, $__utf8)`,
    `$__writer.AutoFlush = $true`,
    `$__rxBuf = [byte[]]::new(8192)`,
    `$__rxPending = [System.Collections.Generic.List[byte]]::new()`,
    `$__rxQueue = [System.Collections.Generic.Queue[string]]::new()`,
    `$__rxEof = $false`,
    `$__terminated = $false`,
    `$__syncLock = [object]::new()`,
    `$__refTable = @{}`,
    `$__nextRef = 100`,
    `$__pendingBpMsgs = @{}`,
    `function Send-OpenPsEvent($obj) {`,
    `    [System.Threading.Monitor]::Enter($__syncLock)`,
    `    try { $__writer.WriteLine(($obj | ConvertTo-Json -Compress -Depth 5)) } catch {} finally { [System.Threading.Monitor]::Exit($__syncLock) }`,
    `}`,
    `function Pump-OpenPsSocket([bool]$wait) {`,
    `    if ($script:__rxEof) { return }`,
    `    try {`,
    `        if ($wait -and $__rxQueue.Count -eq 0) {`,
    `            [void]$__sock.Poll(50000, [System.Net.Sockets.SelectMode]::SelectRead)`,
    `        }`,
    `        $drainedBytes = 0`,
    `        $drainedLines = 0`,
    `        while (-not $script:__rxEof -and $drainedBytes -lt 65536 -and $drainedLines -lt 64 -and $__sock.Poll(0, [System.Net.Sockets.SelectMode]::SelectRead)) {`,
    `            $avail = $__sock.Available`,
    `            if ($avail -le 0) { $script:__rxEof = $true; break }`,
    `            $want = [Math]::Min($__rxBuf.Length, [Math]::Min($avail, 65536 - $drainedBytes))`,
    `            $readCount = $__stream.Read($__rxBuf, 0, $want)`,
    `            if ($readCount -le 0) { $script:__rxEof = $true; break }`,
    `            $drainedBytes += $readCount`,
    `            for ($bi = 0; $bi -lt $readCount; $bi++) {`,
    `                $b = $__rxBuf[$bi]`,
    `                if ($b -eq 10) {`,
    `                    $cnt = $__rxPending.Count`,
    `                    if ($cnt -gt 0 -and $__rxPending[$cnt - 1] -eq 13) { $cnt-- }`,
    `                    $line = if ($cnt -gt 0) { $__utf8.GetString($__rxPending.ToArray(), 0, $cnt) } else { '' }`,
    `                    $__rxPending.Clear()`,
    `                    if ($__rxQueue.Count -ge 4096) { $script:__rxEof = $true; break }`,
    `                    $__rxQueue.Enqueue($line)`,
    `                    $drainedLines++`,
    `                } else {`,
    `                    if ($__rxPending.Count -lt 4194304) { $__rxPending.Add($b) }`,
    `                    else { $__rxPending.Clear(); $script:__rxEof = $true; break }`,
    `                }`,
    `            }`,
    `        }`,
    `    } catch { $script:__rxEof = $true }`,
    `}`,
    `function Read-OpenPsLine {`,
    `    while ($true) {`,
    `        if ($__rxQueue.Count -gt 0) { return $__rxQueue.Dequeue() }`,
    `        if ($script:__rxEof) { return $null }`,
    `        Pump-OpenPsSocket $true`,
    `    }`,
    `}`,
    `function Escape-OpenPsSingle([string]$s) {`,
    `    return [System.Text.RegularExpressions.Regex]::Replace($s, "['\u2018\u2019\u201a\u201b]", '$0$0')`,
    `}`,
    `function Get-OpenPsCount($v) {`,
    `    try { $raw = if ($v -is [psobject]) { $v.BaseObject } else { $v }; return [int][System.Collections.ICollection].GetProperty('Count').GetValue($raw, $null) } catch { return 0 }`,
    `}`,
    `function Get-OpenPsKeys($v) {`,
    `    try { $raw = if ($v -is [psobject]) { $v.BaseObject } else { $v }; return [System.Collections.IDictionary].GetProperty('Keys').GetValue($raw, $null) } catch { return @() }`,
    `}`,
    `function Test-OpenPsExpandable($v) {`,
    `    if ($null -eq $v) { return $false }`,
    `    try {`,
    `        if ($v -is [System.Collections.IDictionary]) { return (Get-OpenPsCount $v) -gt 0 }`,
    `        if ($v -is [System.Collections.IList]) { return (Get-OpenPsCount $v) -gt 0 }`,
    `        $t = $v.GetType()`,
    `        if ($v -is [string] -or $t.IsPrimitive -or $t.IsEnum -or $v -is [datetime] -or $v -is [timespan] -or $v -is [guid] -or $v -is [decimal]) { return $false }`,
    `        return $true`,
    `    } catch { return $false }`,
    `}`,
    `function Format-OpenPsVal($v) {`,
    `    if ($null -eq $v) { return '$null' }`,
    `    try {`,
    `        if ($v -is [string]) {`,
    `            if ($v.Length -gt 200) { return $v.Substring(0, 200) + '...' }`,
    `            return $v`,
    `        }`,
    `        if ($v -is [System.Collections.IDictionary]) { return '[' + $v.GetType().Name + '] (Count=' + (Get-OpenPsCount $v) + ')' }`,
    `        if ($v -is [System.Collections.ICollection]) { return '[' + $v.GetType().Name + '] (Count=' + (Get-OpenPsCount $v) + ')' }`,
    `        if ($v -is [System.Collections.IEnumerable]) { return '[' + $v.GetType().Name + ']' }`,
    `        $s = $v.ToString()`,
    `        if ($null -eq $s) { return '$null' }`,
    `        if ($s.Length -gt 200) { return $s.Substring(0, 200) + '...' }`,
    `        return $s`,
    `    } catch {`,
    `        try { return $v.GetType().Name } catch { return '<unavailable>' }`,
    `    }`,
    `}`,
    `function Register-OpenPsRef($v) {`,
    `    if ($__refTable.Count -ge 4096) { return 0 }`,
    `    if (-not (Test-OpenPsExpandable $v)) { return 0 }`,
    `    $id = $script:__nextRef++`,
    `    $__refTable[$id] = $v`,
    `    return $id`,
    `}`,
    `Send-OpenPsEvent @{ event = 'hello'; token = ${escapedToken} }`,
    `$__rs = [System.Management.Automation.Runspaces.RunspaceFactory]::CreateRunspace()`,
    `$__rs.Open()`,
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
    `            $cond = if ($null -ne $bp.condition) { ([string]$bp.condition).Trim() } else { '' }`,
    `            if ($cond) { [void](Invoke-OpenPsDbgCmd $dbg "Set-PSBreakpoint -Script '$fEsc' -Line $ln -Action { if ($cond) { break } } | Out-Null") }`,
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
    `        try {`,
    `            $base = $r.BaseObject`,
    `            if ($null -eq $base -or -not $base.Name) { continue }`,
    `            $v = $base.Value`,
    `            $ty = if ($null -eq $v) { 'null' } else { try { $v.GetType().Name } catch { 'object' } }`,
    `            $refId = Register-OpenPsRef $v`,
    `            $item = @{ name = '$' + $base.Name; value = (Format-OpenPsVal $v); type = $ty; ref = $refId; hasChildren = ($refId -gt 0) }`,
    `            if ($__autoSkip.Contains([string]$base.Name)) { if ($auto.Count -lt 40) { $auto.Add($item) } }`,
    `            else { if ($user.Count -lt 200) { $user.Add($item) } }`,
    `        } catch {}`,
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
    `        foreach ($k in (Get-OpenPsKeys $t)) {`,
    `            if ($i++ -ge 100) { break }`,
    `            try {`,
    `                $v = $t[$k]`,
    `                $ty = if ($null -eq $v) { 'null' } else { try { $v.GetType().Name } catch { 'object' } }`,
    `                $cRef = Register-OpenPsRef $v`,
    `                $list.Add(@{ name = '[' + [string]$k + ']'; value = (Format-OpenPsVal $v); type = $ty; ref = $cRef; hasChildren = ($cRef -gt 0) })`,
    `            } catch {}`,
    `        }`,
    `    } elseif ($t -is [System.Collections.IList]) {`,
    `        $lim = [Math]::Min(100, (Get-OpenPsCount $t))`,
    `        for ($i = 0; $i -lt $lim; $i++) {`,
    `            try {`,
    `                $v = $t[$i]`,
    `                $ty = if ($null -eq $v) { 'null' } else { try { $v.GetType().Name } catch { 'object' } }`,
    `                $cRef = Register-OpenPsRef $v`,
    `                $list.Add(@{ name = '[' + $i + ']'; value = (Format-OpenPsVal $v); type = $ty; ref = $cRef; hasChildren = ($cRef -gt 0) })`,
    `            } catch {}`,
    `        }`,
    `    } else {`,
    `        $i = 0`,
    `        foreach ($p in $t.PSObject.Properties) {`,
    `            if ($i++ -ge 100) { break }`,
    `            try {`,
    `                try { $v = $p.Value } catch { $v = '<unavailable>' }`,
    `                $ty = if ($null -eq $v) { 'null' } else { try { $v.GetType().Name } catch { 'object' } }`,
    `                $cRef = Register-OpenPsRef $v`,
    `                $list.Add(@{ name = [string]$p.Name; value = (Format-OpenPsVal $v); type = $ty; ref = $cRef; hasChildren = ($cRef -gt 0) })`,
    `            } catch {}`,
    `        }`,
    `    }`,
    `    return ,$list.ToArray()`,
    `}`,
    `$__outCol = [System.Management.Automation.PSDataCollection[System.Management.Automation.PSObject]]::new()`,
    `$__ps = [System.Management.Automation.PowerShell]::Create()`,
    `$__ps.Runspace = $__rs`,
    `function Emit-OpenPsStreamBatch([string]$category, [object[]]$items, [string]$prefix) {`,
    `    if ($null -eq $items -or $items.Count -eq 0) { return }`,
    `    $sb = [System.Text.StringBuilder]::new()`,
    `    $truncated = $false`,
    `    foreach ($it in $items) {`,
    `        $line = try { $s = if ($null -eq $it) { '' } elseif ($it -isnot [string] -and $it -is [System.Collections.IEnumerable]) { Format-OpenPsVal $it } else { [string]$it }; if ($prefix) { $prefix + $s } else { $s } } catch { '<output>' }`,
    `        if ($sb.Length -gt 0) { [void]$sb.Append("\`n") }`,
    `        $rem = 65536 - $sb.Length`,
    `        if ($rem -le 0) { $truncated = $true; break }`,
    `        if ($line.Length -gt $rem) { [void]$sb.Append($line.Substring(0, $rem)); $truncated = $true; break }`,
    `        [void]$sb.Append($line)`,
    `    }`,
    `    if ($truncated) { [void]$sb.Append("\`n... [output truncated]") }`,
    `    if ($sb.Length -gt 0) { Send-OpenPsEvent @{ event = 'output'; category = $category; text = $sb.ToString() } }`,
    `}`,
    `function Flush-OpenPsStreams {`,
    `    Emit-OpenPsStreamBatch 'stdout' @($__outCol.ReadAll()) ''`,
    `    Emit-OpenPsStreamBatch 'stderr' @($__ps.Streams.Error.ReadAll()) ''`,
    `    Emit-OpenPsStreamBatch 'console' @($__ps.Streams.Warning.ReadAll()) 'WARNING: '`,
    `    Emit-OpenPsStreamBatch 'console' @($__ps.Streams.Verbose.ReadAll()) 'VERBOSE: '`,
    `    Emit-OpenPsStreamBatch 'stdout' @($__ps.Streams.Information.ReadAll()) ''`,
    `    Emit-OpenPsStreamBatch 'console' @($__ps.Streams.Debug.ReadAll()) 'DEBUG: '`,
    `}`,
    `$__stopHandler = {`,
    `    param($sender, $e)`,
    `    [System.Threading.Monitor]::Enter($__syncLock)`,
    `    try {`,
    `        if ($script:__terminated -or $script:__rxEof) { $e.ResumeAction = [System.Management.Automation.DebuggerResumeAction]::Stop; return }`,
    `        Flush-OpenPsStreams`,
    `        if ($__pendingBpMsgs.Count -gt 0) {`,
    `            foreach ($pm in @($__pendingBpMsgs.Values)) { try { Apply-OpenPsBreakpointsInDbg $sender $pm } catch {} }`,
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
    `            $raw = Read-OpenPsLine`,
    `            if ($null -eq $raw) { $e.ResumeAction = [System.Management.Automation.DebuggerResumeAction]::Stop; break }`,
    `            try { $msg = $raw | ConvertFrom-Json } catch { continue }`,
    `            if ($msg.cmd -eq 'eval') {`,
    `                try {`,
    `                    $res = Invoke-OpenPsDbgCmd $sender ([string]$msg.expr)`,
    `                    $evalRef = if ($res.Count -eq 1 -and $null -ne $res[0]) { Register-OpenPsRef $res[0] } else { 0 }`,
    `                    $txt = if ($res.Count -eq 0 -or ($res.Count -eq 1 -and $null -eq $res[0])) { '$null' } elseif ($res.Count -eq 1 -and $res[0] -isnot [string] -and $res[0] -is [System.Collections.ICollection] -and (Get-OpenPsCount $res[0]) -gt 200) { Format-OpenPsVal $res[0] } elseif ($res.Count -eq 1 -and $res[0] -isnot [string] -and $res[0] -is [System.Collections.IEnumerable] -and $res[0] -isnot [System.Collections.ICollection]) { Format-OpenPsVal $res[0] } elseif ($res.Count -gt 200) { (($res | Select-Object -First 200 | Out-String).Trim() + "\`n... (" + $res.Count + " items)") } else { ($res | Out-String).Trim() }`,
    `                    if ($txt.Length -gt 65536) { $txt = $txt.Substring(0, 65536) + '...' }`,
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
    `                $script:__terminated = $true; $e.ResumeAction = [System.Management.Automation.DebuggerResumeAction]::Stop; break`,
    `            }`,
    `        }`,
    `    } finally {`,
    `        $__refTable.Clear()`,
    `        [System.Threading.Monitor]::Exit($__syncLock)`,
    `    }`,
    `}`,
    `$__rs.Debugger.add_DebuggerStop($__stopHandler)`,
    `try {`,
    `    $__rs.SessionStateProxy.Path.SetLocation([System.Management.Automation.WildcardPattern]::Escape((Get-Location).ProviderPath)) | Out-Null`,
    `    $__initBpsByFile = @{}`,
    `    foreach ($__b in @(${bpJsonLiteral} | ConvertFrom-Json)) {`,
    `        if ($null -ne $__b -and $__b.file) {`,
    `            $__fk = ([string]$__b.file).ToLowerInvariant()`,
    `            if (-not $__initBpsByFile.ContainsKey($__fk)) { $__initBpsByFile[$__fk] = [System.Collections.Generic.List[object]]::new() }`,
    `            $__initBpsByFile[$__fk].Add($__b)`,
    `        }`,
    `    }`,
    `    if (${waitForStart}) {`,
    `        while ($true) {`,
    `            $__rawInit = Read-OpenPsLine`,
    `            if ($null -eq $__rawInit) { return }`,
    `            try { $__im = $__rawInit | ConvertFrom-Json } catch { continue }`,
    `            if ($__im.cmd -eq 'setBreakpoints' -and $__im.file) {`,
    `                $__fk = ([string]$__im.file).ToLowerInvariant()`,
    `                $__fl = [System.Collections.Generic.List[object]]::new()`,
    `                foreach ($__bp in @($__im.breakpoints)) {`,
    `                    if ($null -eq $__bp -or $null -eq $__bp.line) { continue }`,
    `                    $__fl.Add(@{ file = [string]$__im.file; line = [int]$__bp.line; condition = [string]$__bp.condition })`,
    `                }`,
    `                $__initBpsByFile[$__fk] = $__fl`,
    `            } elseif ($__im.cmd -eq 'start') {`,
    `                break`,
    `            } elseif ($__im.cmd -eq 'terminate') {`,
    `                return`,
    `            }`,
    `        }`,
    `    }`,
    `    foreach ($__fl in @($__initBpsByFile.Values)) {`,
    `        foreach ($__bp in $__fl) {`,
    `            if ($null -eq $__bp -or -not $__bp.file) { continue }`,
    `            $__fEsc = Escape-OpenPsSingle ([string]$__bp.file)`,
    `            $__ln = [Math]::Max(1, [int]$__bp.line)`,
    `            try {`,
    `                $__ps.Commands.Clear()`,
    `                $__cond = if ($null -ne $__bp.condition) { ([string]$__bp.condition).Trim() } else { '' }`,
    `                if ($__cond) { [void]$__ps.AddScript("Set-PSBreakpoint -Script '$__fEsc' -Line $__ln -Action { if ($__cond) { break } } | Out-Null") }`,
    `                else { [void]$__ps.AddScript("Set-PSBreakpoint -Script '$__fEsc' -Line $__ln | Out-Null") }`,
    `                [void]$__ps.Invoke()`,
    `            } catch {}`,
    `        }`,
    `    }`,
    `    $__ps.Commands.Clear()`,
    `    $__ps.Streams.ClearStreams()`,
    `    Send-OpenPsEvent @{ event = 'started'; script = ${escapedScript} }`,
    `    [void]$__ps.AddScript(${psSingleQuote(invokeExpr)})`,
    `    $__iar = $__ps.BeginInvoke($null, $__outCol)`,
    `    while (-not $__iar.IsCompleted) {`,
    `        [System.Threading.Thread]::Sleep(25)`,
    `        if ([System.Threading.Monitor]::TryEnter($__syncLock, 0)) {`,
    `            try {`,
    `                Flush-OpenPsStreams`,
    `                Pump-OpenPsSocket $false`,
    `                while ($__rxQueue.Count -gt 0) {`,
    `                    $__runRaw = $__rxQueue.Dequeue()`,
    `                    try { $__rm = $__runRaw | ConvertFrom-Json } catch { continue }`,
    `                    if ($__rm.cmd -eq 'terminate') { $script:__terminated = $true; [void]$__ps.BeginStop($null, $null); break }`,
    `                    elseif ($__rm.cmd -eq 'setBreakpoints' -and $__rm.file) { $__pendingBpMsgs[([string]$__rm.file).ToLowerInvariant()] = $__rm }`,
    `                }`,
    `                if ($script:__terminated -or $script:__rxEof) { [void]$__ps.BeginStop($null, $null); break }`,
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
    `    Send-OpenPsEvent @{ event = 'exited'; code = 1 }`,
    `} finally {`,
    `    try { $__ps.Dispose() } catch {}`,
    `    try { $__rs.Dispose() } catch {}`,
    `    try { $__writer.Dispose() } catch {}`,
    `    try { $__client.Dispose() } catch {}`,
    `}`,
  ].join('\n');
}
