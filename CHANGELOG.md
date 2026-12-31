# Changelog

All notable changes to OpenPS are documented in this file.

## 1.1.1

Enabled `onStartupFinished` activation so the bundled OpenPS MCP server and status bar runtime switcher are available immediately on VS Code launch.

- **MCP Server Discovery on Startup**: Added `onStartupFinished` to `activationEvents`, wired `onDidChangeMcpServerDefinitions` and live-endpoint refresh in `resolveMcpServerDefinition` (for restarts and cached definitions), and added the restricted `openps.mcp.enable` setting so **OpenPS PowerShell Tools** appears automatically in VS Code's Agent Customizations / MCP Servers list.
- **MCP Transport & Edit Hardening**: Added `415` enforcement on non-JSON `POST`, `413` `Content-Length` + stream limits with `Connection: close`, `429` concurrent-request caps, `MCP-Protocol-Version` header echo, `202` on client JSON-RPC responses, `realpath` symlink containment checks, and concurrent-edit version guards before `WorkspaceEdit` writes.
- **Status Bar on Startup**: The bottom-left PowerShell runtime switcher now appears immediately after VS Code finishes starting up without needing to open the sidebar first.

## 1.1.0

Added a zero-dependency bundled Streamable HTTP MCP server and 12 native VS Code Language Model tools for AI coding agents.

- **Bundled Streamable HTTP MCP Server (`mcpServerDefinitionProviders`)**: Added an in-process loopback MCP server (`src/mcpServer.ts`) speaking MCP `2025-06-18` / `2025-03-26` / `2024-11-05` over `127.0.0.1` on an ephemeral port with a per-session 256-bit Bearer token (`timingSafeEqual`), `Host`/`Origin` DNS-rebinding guards, `MCP-Session-Id` lifecycle validation, MCP tool annotations, `DELETE /mcp` session termination, and lazy startup.
- **12 Dual-Exposed PowerShell Tools (`languageModelTools` + MCP)**:
  - **Read-only pure-TypeScript analysis & navigation**: `openps_getDiagnostics` (including PowerShell 5.1 through 7.5 version checks and `.psd1` manifest checks on live unsaved buffers), `openps_listSymbols`, `openps_inspectSymbol`, `openps_findReferences`, `openps_getModuleInfo`, `openps_listPesterTests`, and `openps_listRuntimes`.
  - **Safe AST-backed `WorkspaceEdit` tools**: `openps_formatDocument`, `openps_expandAliases`, and `openps_renameSymbol` (each supporting `dryRun` and restricted to PowerShell files).
  - **Workspace-Trust-gated execution tools**: `openps_runPesterTests` (honoring `openps.pester.command`) and `openps_runScriptAnalyzer` (discovering `PSScriptAnalyzerSettings.psd1`), with bounded concurrency, timeouts, and clean subprocess disposal.
- **Security Boundaries**: Blocked UNC paths, required explicit modal user approval for any file path outside the open workspace, and refused script/tool execution in untrusted workspaces.

## 1.0.4

Excluded bundled built-in stubs from the Launchpad and status bar index counts.

- **Accurate Workspace Index Counts**: Updated `Workspace.workspaceCounts()` and the Launchpad **Index** row, status bar tooltip, and Language Status item to display only user/workspace files and symbols (`0 files, 0 symbols` when no folder or scripts are open), noting the 10 bundled built-in stub files separately in the tooltip and status detail.

## 1.0.3

Fixed stale and duplicate diagnostics during unsaved editor edits (such as Copilot Edits) and external disk writes.

- **Immediate `PSScriptAnalyzer` Diagnostic Invalidation**: Cleared stale `PSScriptAnalyzer` diagnostics and quick-fix corrections immediately when an open file receives unsaved edits or when a closed file is modified on disk, bumping the per-file sequence counter so in-flight pre-edit runs cannot resurrect old findings; re-triggered `PSScriptAnalyzer` on external disk modifications when `openps.scriptAnalyzer.run` is `onSave`.
- **Windows Path-Casing Consistency**: Reused the open `TextDocument` URI when publishing `PSScriptAnalyzer` findings and cleared entries case-insensitively on edit and close so Windows path-casing differences cannot create duplicate or stuck Problems entries.
- **Immediate Workspace-Scope Re-Evaluation**: Re-evaluated non-open workspace files immediately on `workspace.onDidChangeDoc` when `diagnostics.scope` is `workspace` (covering external disk writes and close-without-save rollbacks without waiting for the 1500 ms sweep), and guarded debounced publishes against closed documents.

## 1.0.2

Improved Windows PowerShell 7 discovery across WinGet, MSIX / Microsoft Store, portable, and custom MSI installations.

- **WinGet / MSIX / Store App Execution Aliases**: Fixed `pathAccessible()` on Windows to fall back to `lstat()` when `stat()` throws `EACCES`/`EPERM`/`EINVAL`/`UNKNOWN` on `IO_REPARSE_TAG_APPEXECLINK` reparse points under `%LOCALAPPDATA%\Microsoft\WindowsApps`, and added fallback detection for MSIX package-family aliases (`Microsoft.PowerShell_8wekyb3d8bbwe` and `Microsoft.PowerShellPreview_8wekyb3d8bbwe`) without duplicating working root aliases.
- **WinGet Portable, Custom MSI & Windows Registry Discovery**: Added candidate scanning for `%LOCALAPPDATA%\Microsoft\WinGet\Links`, `%LOCALAPPDATA%\Microsoft\WinGet\Packages\Microsoft.PowerShell*` (including 1-level nested archive folders), `ProgramW6432`, `%LOCALAPPDATA%\Programs\PowerShell`, global Scoop (`%ProgramData%\scoop`), and Windows Registry (`PowerShellCore\InstalledVersions` and `App Paths\pwsh*.exe`) with `REG_EXPAND_SZ` expansion.
- **Cold-Start Probe Resilience & Picker Refresh**: Raised the `pwsh --version` probe timeout from 3s to 8s to tolerate cold-start MSIX / antivirus scans, and refreshed auto-selected runtimes immediately when opening **Select PowerShell Runtime**.

## 1.0.1

Stability, performance, memory-safety, and security hardening across the core language engine, debugger, profiler, Pester runner, PSScriptAnalyzer integration, and VS Code providers.

- **Parser, Lexer & Core Engine Hardening**: Eliminated quadratic and exponential worst-case paths across member comments, leading attribute chains, generic method type arguments, glob matching, diagnostics suppression, and AST walking; fixed mixed CR/LF here-strings, braced variable `` `u{...} `` Unicode escapes, null-conditional `?[` bracket balancing, assembly-qualified generic type arguments, byte-multiplier overflow, and prototype-safe table lookups.
- **Formatting, Refactorings & Signature Help**: Fixed formatter memory bounds on large `switch` blocks and malformed `tabSize` settings; preserved UTF-8 BOM and UTF-16 encodings and added strict UTF-8 validation during bulk workspace formatting; prevented `Extract to local variable` from hoisting out of functions/classes/blocks and fixed `Convert to advanced function` with `@(...)`/`$(...)` defaults; added exact parameter label offsets in command-mode Signature Help for active-parameter highlighting.
- **Debugger & Profiler Reliability**: Hardened the inline DAP bootstrap with CLR reflection helpers (immune to hashtable `Count`/`Keys` key shadowing), bounded socket drains and receive queues, safe enumerable/large-collection formatting, trimmed breakpoint conditions, clean process-tree shutdown, named-block `stopOnEntry` detection, and sanitized environment overrides; excluded profiler bootstrap frames from call stacks and guarded 4,000-entry cap attribution and overlapping runs.
- **Workspace Indexing, Pester & PSScriptAnalyzer**: Unified declaration fingerprints and folder-rescan notifications; scoped relative exclude patterns strictly inside workspace folders and module directories so ancestor folders never suppress indexing or diagnostics; tightened bounded single-handle file reads, UNC path blocking, standalone `PSScriptAnalyzerSettings.psd1` discovery, Pester leaf exclusion and v4 `-TestName` debug filtering, Smart F8 block-comment stepping, concurrent file-move prompt handling, and Settings webview input validation.

## 1.0.0

Initial stable release of OpenPS, a fast, MIT-licensed, zero-dependency PowerShell 5.1 through 7.5 extension for Visual Studio Code.

- **Pure TypeScript PowerShell 5.1 to 7.5 Core Engine**: Hand-written dual-mode PowerShell lexer (expression and command mode, stop-parsing `--%`, Unicode dashes, expandable/verbatim/here-strings with nested `$(...)` interpolation, comment-based help, and `#Requires` directives), tolerant recursive-descent parser, `.psd1` manifest parser, case-insensitive workspace index with Bloom-filtered reference lookup, and pipeline `$_` / `$PSItem` + `[PSCustomObject]` + hashtable type inference.
- **IntelliSense & Navigation**: Parameter (`-Param`), `[ValidateSet(...)]`, cmdlet, alias, member, static `::`, variable, scope (`$script:`, `$global:`, `$env:`), type accelerator, postfix (`.foreach`, `.where`, `.null`, `.notnull`, `.not`, `.count`, `.str`, `.throw`, `.return`), and `<#` auto-generated comment-based help completions; Visual Studio-style Quick Info hovers with Microsoft Learn links; parameter-set Signature Help; Go to Definition / Declaration / Type Definition / Implementation; Type & Call Hierarchies; semantic tokens; inlay hints; Outline; fuzzy Workspace Symbols; CodeLens; AST Document Links; folding; Smart Select; TODO highlights; and cross-file Rename.
- **Diagnostics, Version Gating & Refactorings**: PowerShell 5.1 through 7.5 syntax compatibility checks (driven by `#Requires -Version`, `.psd1` `PowerShellVersion`, or `openps.powershell.targetVersion`), conservative built-in diagnostics (unapproved verbs with suggestions, cmdlet aliases, `$null` on right, unused variables, duplicate hashtable keys, empty `catch`, plaintext passwords, missing `[CmdletBinding()]`, array `+=` in loops, obsolete symbols) with `# openps-ignore` suppression, and 15+ quick fixes and refactorings including **Convert to Splatting**, **Expand All Aliases**, **Replace `+=` with `List[object]`**, and **Insert Comment-Based Help**.
- **Token-Verified Formatting & PSScriptAnalyzer**: Built-in OTBS, Allman, Stroustrup, and Keep formatter with optional hashtable `=` alignment and strict token-stream equivalence verification, plus optional `PSScriptAnalyzer` diagnostics and `Invoke-Formatter` integration in trusted workspaces.
- **Zero-Friction Script Execution & Multi-Version Switcher**: One-click editor-title Run / Run Selection (`F8`) / Debug / Console buttons, top-of-file `Run | Debug` CodeLens, interactive parameter prompting (`Run Script with Parameters...`), automatic PowerShell discovery across PowerShell 7+ (x64/x86/ARM64, MSI, Store, `dotnet tool`, Homebrew/Linux), PowerShell 7 Preview, and Windows PowerShell 5.1 (x64/x86), clickable status bar runtime switcher, per-script `#Requires` version mismatch detection, and reusable per-runtime interactive consoles.
- **Module & Script Explorer, Launchpad, Testing, Debugging & Profiling**: Dedicated Activity Bar explorer for `.psd1`/`.psm1`/`.ps1` files, exported symbols, dependencies, and scaffolding; Launchpad view; native-themed OpenPS Settings webview; Pester v5 Test Explorer (`Describe`/`Context`/`It` with gutter Run/Debug and NUnit XML results); zero-dependency inline step debugger with breakpoints and Inline Values; and built-in script profiler with `.speedscope.json` hot-line decorations.
- **Verified Across 50 Open-Source PowerShell Repositories**: 100% clean parse across all 11,369 valid PowerShell files (76.60 MB total, 0 crashes, 0 depth overflows, sub-1.5 ms p99 hover and completion) without executing external scripts.
