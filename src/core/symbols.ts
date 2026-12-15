/**
 * Single-file PowerShell declaration, alias, dot-source, export, and metadata extractor.
 * Hosts official Approved PowerShell Verbs, Automatic Variables, Common Parameters,
 * Operator Documentation, and #Requires Directive metadata.
 */
import type {
  AttributeNode,
  CommandExpr,
  Expr,
  HashtableExpr,
  ParameterNode,
  ScriptDoc,
  Span,
  Stmt,
  UsingStmt,
} from './ast';
import { detachOpt, detachString, walk } from './ast';
import { parseHelpComment, type HelpDoc } from './helpdoc';
import { parseRequires, type RequiresInfo } from './manifest';

export interface ApprovedVerbInfo {
  verb: string;
  group: 'Common' | 'Communications' | 'Data' | 'Diagnostic' | 'Lifecycle' | 'Security' | 'Other';
  description: string;
}

/** Official Microsoft Approved PowerShell Verbs (100 verbs) with group metadata. */
export const APPROVED_VERB_LIST: readonly ApprovedVerbInfo[] = [
  // Common
  { verb: 'Add', group: 'Common', description: 'Adds a resource to a container, or attaches an item to another item.' },
  { verb: 'Clear', group: 'Common', description: 'Removes all the resources from a container but does not delete the container.' },
  { verb: 'Close', group: 'Common', description: 'Changes the state of a resource to make it inaccessible, unavailable, or unusable.' },
  { verb: 'Copy', group: 'Common', description: 'Copies a resource to another name or to another container.' },
  { verb: 'Enter', group: 'Common', description: 'Specifies an action that allows the user to move into a resource.' },
  { verb: 'Exit', group: 'Common', description: 'Sets the current environment or context to the most recently used context.' },
  { verb: 'Find', group: 'Common', description: 'Looks for an object in a container that is unknown, implied, optional, or specified.' },
  { verb: 'Format', group: 'Common', description: 'Arranges objects in a specified form or layout.' },
  { verb: 'Get', group: 'Common', description: 'Specifies an action that retrieves a resource.' },
  { verb: 'Hide', group: 'Common', description: 'Makes a resource undetectable.' },
  { verb: 'Join', group: 'Common', description: 'Combines resources into one resource.' },
  { verb: 'Lock', group: 'Common', description: 'Secures a resource.' },
  { verb: 'Move', group: 'Common', description: 'Moves a resource from one location to another.' },
  { verb: 'New', group: 'Common', description: 'Creates a resource.' },
  { verb: 'Open', group: 'Common', description: 'Changes the state of a resource to make it accessible, available, or usable.' },
  { verb: 'Optimize', group: 'Common', description: 'Increases the effectiveness of a resource.' },
  { verb: 'Pop', group: 'Common', description: 'Removes an item from the top of a stack.' },
  { verb: 'Push', group: 'Common', description: 'Adds an item to the top of a stack.' },
  { verb: 'Redo', group: 'Common', description: 'Resets a resource to the state that was undone.' },
  { verb: 'Remove', group: 'Common', description: 'Deletes a resource from a container.' },
  { verb: 'Rename', group: 'Common', description: 'Changes the name of a resource.' },
  { verb: 'Reset', group: 'Common', description: 'Sets a resource back to its original state.' },
  { verb: 'Resize', group: 'Common', description: 'Changes the size of a resource.' },
  { verb: 'Search', group: 'Common', description: 'Creates a reference to a resource in a container.' },
  { verb: 'Select', group: 'Common', description: 'Locates a resource in a container.' },
  { verb: 'Set', group: 'Common', description: 'Replaces data on an existing resource or creates a resource that contains some data.' },
  { verb: 'Show', group: 'Common', description: 'Makes a resource visible to the user.' },
  { verb: 'Skip', group: 'Common', description: 'Bypasses one or more resources or points in a sequence.' },
  { verb: 'Split', group: 'Common', description: 'Separates parts of a resource.' },
  { verb: 'Step', group: 'Common', description: 'Moves to the next point or resource in a sequence.' },
  { verb: 'Switch', group: 'Common', description: 'Specifies an action that alternates between two resources.' },
  { verb: 'Undo', group: 'Common', description: 'Sets a resource to its previous state.' },
  { verb: 'Unlock', group: 'Common', description: 'Releases a resource that was locked.' },
  { verb: 'Watch', group: 'Common', description: 'Continually inspects or monitors a resource for changes.' },
  // Communications
  { verb: 'Connect', group: 'Communications', description: 'Creates a link between a source and a destination.' },
  { verb: 'Disconnect', group: 'Communications', description: 'Breaks the link between a source and a destination.' },
  { verb: 'Read', group: 'Communications', description: 'Acquires information from a source.' },
  { verb: 'Receive', group: 'Communications', description: 'Accepts information sent from a source.' },
  { verb: 'Send', group: 'Communications', description: 'Conveys information to a destination.' },
  { verb: 'Write', group: 'Communications', description: 'Communicates or adds information to a target.' },
  // Data
  { verb: 'Backup', group: 'Data', description: 'Stores data by replicating it.' },
  { verb: 'Checkpoint', group: 'Data', description: 'Creates a snapshot of the current state of the data or of its configuration.' },
  { verb: 'Compare', group: 'Data', description: 'Evaluates the data from one resource against the data from another resource.' },
  { verb: 'Compress', group: 'Data', description: 'Compacts the data of a resource.' },
  { verb: 'Convert', group: 'Data', description: 'Changes the data from one representation to another when the cmdlet supports bidirectional conversion.' },
  { verb: 'ConvertFrom', group: 'Data', description: 'Converts one primary type of input to one or more supported output types.' },
  { verb: 'ConvertTo', group: 'Data', description: 'Converts from one or more types of input to a primary output type.' },
  { verb: 'Dismount', group: 'Data', description: 'Detaches a named entity from a location.' },
  { verb: 'Edit', group: 'Data', description: 'Modifies existing data by adding or changing its content.' },
  { verb: 'Expand', group: 'Data', description: 'Restores the data of a resource that has been compressed to its original state.' },
  { verb: 'Export', group: 'Data', description: 'Encapsulates the primary input into a persistent data store or interchange format.' },
  { verb: 'Group', group: 'Data', description: 'Arranges or associates one or more resources.' },
  { verb: 'Import', group: 'Data', description: 'Creates a resource using data that is stored in a persistent data store or interchange format.' },
  { verb: 'Initialize', group: 'Data', description: 'Prepares a resource for use, and sets it to a default state.' },
  { verb: 'Limit', group: 'Data', description: 'Applies constraints to the consumption of a resource.' },
  { verb: 'Merge', group: 'Data', description: 'Creates a single resource from multiple resources.' },
  { verb: 'Mount', group: 'Data', description: 'Attaches a named entity to a location.' },
  { verb: 'Out', group: 'Data', description: 'Sends data out of the environment.' },
  { verb: 'Publish', group: 'Data', description: 'Makes a resource available to others.' },
  { verb: 'Restore', group: 'Data', description: 'Sets a resource to a predefined state, such as a state set by Checkpoint.' },
  { verb: 'Save', group: 'Data', description: 'Preserves data to avoid loss.' },
  { verb: 'Sync', group: 'Data', description: 'Coerces two or more resources to the same state.' },
  { verb: 'Unpublish', group: 'Data', description: 'Makes a resource unavailable to others.' },
  { verb: 'Update', group: 'Data', description: 'Brings a resource up-to-date to maintain its state, accuracy, conformance, or compliance.' },
  // Diagnostic
  { verb: 'Debug', group: 'Diagnostic', description: 'Examines a resource to diagnose operational problems.' },
  { verb: 'Measure', group: 'Diagnostic', description: 'Identifies resources that are consumed by a specified operation, or retrieves statistics about a resource.' },
  { verb: 'Ping', group: 'Diagnostic', description: 'Uses the Ping mechanism to verify that a computer is available.' },
  { verb: 'Repair', group: 'Diagnostic', description: 'Restores a resource to a usable condition.' },
  { verb: 'Resolve', group: 'Diagnostic', description: 'Maps a shorthand representation of a resource to a more complete representation.' },
  { verb: 'Test', group: 'Diagnostic', description: 'Verifies the operation or consistency of a resource.' },
  { verb: 'Trace', group: 'Diagnostic', description: 'Tracks the activities of a resource.' },
  // Lifecycle
  { verb: 'Approve', group: 'Lifecycle', description: 'Confirms or agrees to the status of a resource or process.' },
  { verb: 'Assert', group: 'Lifecycle', description: 'Affirms the state of a resource.' },
  { verb: 'Build', group: 'Lifecycle', description: 'Creates an artifact (usually a binary or document) out of some set of input files.' },
  { verb: 'Complete', group: 'Lifecycle', description: 'Concludes an operation.' },
  { verb: 'Confirm', group: 'Lifecycle', description: 'Acknowledges, verifies, or validates the state of a resource or process.' },
  { verb: 'Deny', group: 'Lifecycle', description: 'Refuses, objects, blocks, or opposes the state of a resource or process.' },
  { verb: 'Deploy', group: 'Lifecycle', description: 'Sends an application, website, or solution to a remote target(s) in such a way that a consumer can access it.' },
  { verb: 'Disable', group: 'Lifecycle', description: 'Configures a resource to an unavailable or inactive state.' },
  { verb: 'Enable', group: 'Lifecycle', description: 'Configures a resource to an available or active state.' },
  { verb: 'Install', group: 'Lifecycle', description: 'Places a resource in the indicated location and optionally initializes it.' },
  { verb: 'Invoke', group: 'Lifecycle', description: 'Performs an action, such as running a command or a method.' },
  { verb: 'Register', group: 'Lifecycle', description: 'Creates an entry for a resource in a repository such as a database.' },
  { verb: 'Request', group: 'Lifecycle', description: 'Asks for a resource or asks for permissions.' },
  { verb: 'Restart', group: 'Lifecycle', description: 'Stops an operation and then starts it again.' },
  { verb: 'Resume', group: 'Lifecycle', description: 'Begins an operation again after it has been suspended.' },
  { verb: 'Start', group: 'Lifecycle', description: 'Initiates an operation.' },
  { verb: 'Stop', group: 'Lifecycle', description: 'Discontinues an activity.' },
  { verb: 'Submit', group: 'Lifecycle', description: 'Presents a resource for approval.' },
  { verb: 'Suspend', group: 'Lifecycle', description: 'Pauses an activity.' },
  { verb: 'Uninstall', group: 'Lifecycle', description: 'Removes a resource from an indicated location.' },
  { verb: 'Unregister', group: 'Lifecycle', description: 'Removes the entry for a resource from a repository.' },
  { verb: 'Wait', group: 'Lifecycle', description: 'Pauses an operation until a specified event occurs.' },
  // Security
  { verb: 'Block', group: 'Security', description: 'Prevents access to or usage of a resource.' },
  { verb: 'Grant', group: 'Security', description: 'Allows access to a resource.' },
  { verb: 'Protect', group: 'Security', description: 'Safeguards a resource from attack or loss.' },
  { verb: 'Revoke', group: 'Security', description: 'Specifies an action that does not allow access to a resource.' },
  { verb: 'Unblock', group: 'Security', description: 'Removes restrictions to a resource.' },
  { verb: 'Unprotect', group: 'Security', description: 'Removes safeguards from a resource that were added to prevent it from attack or loss.' },
  // Other
  { verb: 'Use', group: 'Other', description: 'Uses or includes a resource to do something.' },
];

export const APPROVED_VERBS = new Set(APPROVED_VERB_LIST.map((v) => v.verb.toLowerCase()));

/** Common synonym suggestions for unapproved verbs -> approved verb. */
export const VERB_SYNONYMS: Record<string, string> = Object.assign(Object.create(null) as Record<string, string>, {
  create: 'New',
  make: 'New',
  generate: 'New',
  delete: 'Remove',
  del: 'Remove',
  destroy: 'Remove',
  drop: 'Remove',
  erase: 'Remove',
  purge: 'Remove',
  fetch: 'Get',
  retrieve: 'Get',
  list: 'Get',
  query: 'Get',
  lookup: 'Find',
  locate: 'Find',
  run: 'Invoke',
  exec: 'Invoke',
  execute: 'Invoke',
  call: 'Invoke',
  launch: 'Start',
  begin: 'Start',
  kill: 'Stop',
  terminate: 'Stop',
  halt: 'Stop',
  end: 'Stop',
  check: 'Test',
  verify: 'Test',
  validate: 'Test',
  modify: 'Set',
  change: 'Set',
  alter: 'Set',
  assign: 'Set',
  put: 'Set',
  print: 'Write',
  log: 'Write',
  echo: 'Write',
  display: 'Show',
  load: 'Import',
  parse: 'ConvertFrom',
  serialize: 'ConvertTo',
  formatdata: 'Format',
  clone: 'Copy',
  duplicate: 'Copy',
  append: 'Add',
  insert: 'Add',
  attach: 'Add',
  fix: 'Repair',
  clean: 'Clear',
  wipe: 'Clear',
  reboot: 'Restart',
  reload: 'Restart',
  refresh: 'Update',
  download: 'Receive',
  upload: 'Send',
  post: 'Send',
  encrypt: 'Protect',
  decrypt: 'Unprotect',
});

export interface OperatorDoc {
  title: string;
  summary: string;
  minVersion?: string;
}

export const OPERATOR_DOCS: Readonly<Record<string, OperatorDoc>> = Object.assign(Object.create(null) as Record<string, OperatorDoc>, {
  '-eq': { title: 'Equal (case-insensitive)', summary: 'Compares two values for equality; on an array LHS, filters matching elements.' },
  '-ieq': { title: 'Equal (explicitly case-insensitive)', summary: 'Case-insensitive equality comparison.' },
  '-ceq': { title: 'Equal (case-sensitive)', summary: 'Case-sensitive equality comparison.' },
  '-ne': { title: 'Not Equal (case-insensitive)', summary: 'Tests inequality; on an array LHS, returns elements not equal to RHS.' },
  '-ine': { title: 'Not Equal (case-insensitive)', summary: 'Explicitly case-insensitive inequality comparison.' },
  '-cne': { title: 'Not Equal (case-sensitive)', summary: 'Case-sensitive inequality comparison.' },
  '-gt': { title: 'Greater Than', summary: 'Case-insensitive greater-than comparison.' },
  '-igt': { title: 'Greater Than (case-insensitive)', summary: 'Explicitly case-insensitive greater-than comparison.' },
  '-cgt': { title: 'Greater Than (case-sensitive)', summary: 'Case-sensitive greater-than comparison.' },
  '-ge': { title: 'Greater Than or Equal', summary: 'Case-insensitive greater-than-or-equal comparison.' },
  '-ige': { title: 'Greater Than or Equal (case-insensitive)', summary: 'Explicitly case-insensitive >= comparison.' },
  '-cge': { title: 'Greater Than or Equal (case-sensitive)', summary: 'Case-sensitive >= comparison.' },
  '-lt': { title: 'Less Than', summary: 'Case-insensitive less-than comparison.' },
  '-ilt': { title: 'Less Than (case-insensitive)', summary: 'Explicitly case-insensitive less-than comparison.' },
  '-clt': { title: 'Less Than (case-sensitive)', summary: 'Case-sensitive less-than comparison.' },
  '-le': { title: 'Less Than or Equal', summary: 'Case-insensitive less-than-or-equal comparison.' },
  '-ile': { title: 'Less Than or Equal (case-insensitive)', summary: 'Explicitly case-insensitive <= comparison.' },
  '-cle': { title: 'Less Than or Equal (case-sensitive)', summary: 'Case-sensitive <= comparison.' },
  '-like': { title: 'Wildcard Match (case-insensitive)', summary: 'Matches strings using wildcard characters (`*`, `?`, `[a-z]`).' },
  '-ilike': { title: 'Wildcard Match (case-insensitive)', summary: 'Explicitly case-insensitive wildcard match.' },
  '-clike': { title: 'Wildcard Match (case-sensitive)', summary: 'Case-sensitive wildcard match.' },
  '-notlike': { title: 'Wildcard Non-Match (case-insensitive)', summary: 'True when string does not match wildcard pattern.' },
  '-inotlike': { title: 'Wildcard Non-Match (case-insensitive)', summary: 'Explicitly case-insensitive wildcard non-match.' },
  '-cnotlike': { title: 'Wildcard Non-Match (case-sensitive)', summary: 'Case-sensitive wildcard non-match.' },
  '-match': { title: 'Regex Match (case-insensitive)', summary: 'Matches against a .NET regular expression and populates `$Matches`.' },
  '-imatch': { title: 'Regex Match (case-insensitive)', summary: 'Explicitly case-insensitive regex match; populates `$Matches`.' },
  '-cmatch': { title: 'Regex Match (case-sensitive)', summary: 'Case-sensitive regex match; populates `$Matches`.' },
  '-notmatch': { title: 'Regex Non-Match (case-insensitive)', summary: 'True when string does not match the regular expression.' },
  '-inotmatch': { title: 'Regex Non-Match (case-insensitive)', summary: 'Explicitly case-insensitive regex non-match.' },
  '-cnotmatch': { title: 'Regex Non-Match (case-sensitive)', summary: 'Case-sensitive regex non-match.' },
  '-replace': { title: 'Regex Replace (case-insensitive)', summary: 'Replaces regex matches (`$str -replace $pattern, $replacement`).' },
  '-ireplace': { title: 'Regex Replace (case-insensitive)', summary: 'Explicitly case-insensitive regex replacement.' },
  '-creplace': { title: 'Regex Replace (case-sensitive)', summary: 'Case-sensitive regex replacement.' },
  '-contains': { title: 'Collection Contains (case-insensitive)', summary: 'True when LHS collection contains RHS value (`$collection -contains $item`).' },
  '-icontains': { title: 'Collection Contains (case-insensitive)', summary: 'Explicitly case-insensitive collection membership test.' },
  '-ccontains': { title: 'Collection Contains (case-sensitive)', summary: 'Case-sensitive collection membership test.' },
  '-notcontains': { title: 'Collection Does Not Contain', summary: 'True when LHS collection does not contain RHS value.' },
  '-inotcontains': { title: 'Collection Does Not Contain (case-insensitive)', summary: 'Explicitly case-insensitive negative membership test.' },
  '-cnotcontains': { title: 'Collection Does Not Contain (case-sensitive)', summary: 'Case-sensitive negative membership test.' },
  '-in': { title: 'Element In Collection (case-insensitive)', summary: 'True when LHS value is an element of RHS collection (`$item -in $collection`).' },
  '-iin': { title: 'Element In Collection (case-insensitive)', summary: 'Explicitly case-insensitive membership test.' },
  '-cin': { title: 'Element In Collection (case-sensitive)', summary: 'Case-sensitive membership test.' },
  '-notin': { title: 'Element Not In Collection', summary: 'True when LHS value is not in RHS collection.' },
  '-inotin': { title: 'Element Not In Collection (case-insensitive)', summary: 'Explicitly case-insensitive negative membership test.' },
  '-cnotin': { title: 'Element Not In Collection (case-sensitive)', summary: 'Case-sensitive negative membership test.' },
  '-split': { title: 'Regex Split (case-insensitive)', summary: 'Splits a string into substrings using a regex delimiter (or whitespace when unary).' },
  '-isplit': { title: 'Regex Split (case-insensitive)', summary: 'Explicitly case-insensitive regex split.' },
  '-csplit': { title: 'Regex Split (case-sensitive)', summary: 'Case-sensitive regex split.' },
  '-join': { title: 'Join Strings', summary: 'Combines an array of strings with a delimiter (`$arr -join ", "`).' },
  '-is': { title: 'Type Test', summary: 'Returns `$true` if LHS is an instance of the RHS .NET type.' },
  '-isnot': { title: 'Negative Type Test', summary: 'Returns `$true` if LHS is not an instance of the RHS .NET type.' },
  '-as': { title: 'Safe Type Conversion', summary: 'Converts LHS to RHS type, returning `$null` on failure instead of throwing.' },
  '-and': { title: 'Logical AND', summary: 'Short-circuiting logical AND.' },
  '-or': { title: 'Logical OR', summary: 'Short-circuiting logical OR.' },
  '-xor': { title: 'Logical Exclusive OR', summary: 'True when exactly one operand is truthy.' },
  '-not': { title: 'Logical NOT', summary: 'Negates a boolean expression (same as `!`).' },
  '!': { title: 'Logical NOT', summary: 'Negates a boolean expression (alias for `-not`).' },
  '-band': { title: 'Bitwise AND', summary: 'Computes bitwise AND on integer operands.' },
  '-bor': { title: 'Bitwise OR', summary: 'Computes bitwise OR on integer operands.' },
  '-bxor': { title: 'Bitwise XOR', summary: 'Computes bitwise exclusive OR on integer operands.' },
  '-bnot': { title: 'Bitwise NOT', summary: 'Computes bitwise complement of an integer operand.' },
  '-shl': { title: 'Bitwise Shift Left', summary: 'Shifts bits left (`$n -shl $bits`).' },
  '-shr': { title: 'Bitwise Shift Right', summary: 'Shifts bits right (`$n -shr $bits`).' },
  '-f': { title: 'Composite Format', summary: 'Formats strings using .NET composite formatting (`"{0:N2}" -f $val`).' },
  '..': { title: 'Range Operator', summary: 'Generates a sequential array of integers or characters (`1..10`, `\'a\'..\'z\'`).' },
  '??': { title: 'Null-Coalescing Operator', summary: 'Returns LHS if non-null, otherwise evaluates and returns RHS.', minVersion: '7.0' },
  '??=': { title: 'Null-Coalescing Assignment', summary: 'Assigns RHS to LHS only if LHS is `$null`.', minVersion: '7.0' },
  '?.': { title: 'Null-Conditional Member Access', summary: 'Accesses a member only if the receiver is non-null (use `${var}?.Prop`).', minVersion: '7.1' },
  '?[': { title: 'Null-Conditional Indexer', summary: 'Indexes into the receiver only if it is non-null (use `${var}?[0]`).', minVersion: '7.1' },
  '&&': { title: 'Pipeline Chain AND', summary: 'Runs the right pipeline only if the left pipeline succeeded (`$?` is `$true`).', minVersion: '7.0' },
  '||': { title: 'Pipeline Chain OR', summary: 'Runs the right pipeline only if the left pipeline failed (`$?` is `$false`).', minVersion: '7.0' },
  '&': { title: 'Background Job Operator', summary: 'Runs the pipeline asynchronously in a background job and returns a `[Job]` object.', minVersion: '6.0' },
});

export interface RequiresDirectiveInfo {
  flag: string;
  detail: string;
  insertText: string;
  doc: string;
}

export const REQUIRES_DIRECTIVES: readonly RequiresDirectiveInfo[] = [
  { flag: '-Version', detail: 'Minimum PowerShell version', insertText: '-Version 7.4', doc: 'Prevents the script from running unless the PowerShell version is at least the specified `Major[.Minor]`.' },
  { flag: '-PSEdition', detail: 'Required edition (Core | Desktop)', insertText: '-PSEdition Core', doc: 'Requires either `Core` (PowerShell 6+) or `Desktop` (Windows PowerShell 5.1).' },
  { flag: '-Modules', detail: 'Required PowerShell modules', insertText: '-Modules ', doc: 'Specifies module names or `@{ ModuleName = "..."; ModuleVersion = "1.0" }` specs that must be installed.' },
  { flag: '-RunAsAdministrator', detail: 'Requires elevated session', insertText: '-RunAsAdministrator', doc: 'Prevents the script from running unless the PowerShell session is elevated (Administrator).' },
  { flag: '-Assembly', detail: 'Required .NET assembly', insertText: '-Assembly ', doc: 'Specifies a path or full name of a .NET assembly required by the script.' },
  { flag: '-PSSnapin', detail: 'Required PSSnapin (5.1)', insertText: '-PSSnapin ', doc: 'Specifies a Windows PowerShell snap-in required by the script (Windows PowerShell 5.1 only).' },
];

export interface AutoVarInfo {
  name: string;
  type: string;
  description: string;
}

export const AUTOMATIC_VARS: readonly AutoVarInfo[] = [
  { name: '_', type: 'object', description: 'Current object in the pipeline (alias for $PSItem).' },
  { name: 'PSItem', type: 'object', description: 'Current object in the pipeline (same as $_).' },
  { name: 'PSScriptRoot', type: 'string', description: 'Full directory path from which the current script is being run.' },
  { name: 'PSCommandPath', type: 'string', description: 'Full path and filename of the script that is being run.' },
  { name: 'PSVersionTable', type: 'hashtable', description: 'Read-only hashtable containing details about the running PowerShell version.' },
  { name: 'PSEdition', type: 'string', description: 'PowerShell edition: "Core" on PowerShell 6+ or "Desktop" on Windows PowerShell 5.1.' },
  { name: 'Error', type: 'array', description: 'Array list of the most recent error objects in the session.' },
  { name: 'LASTEXITCODE', type: 'int', description: 'Exit code of the last native program that was run.' },
  { name: '?', type: 'bool', description: 'Execution status of the last command ($true if succeeded, $false otherwise).' },
  { name: '^', type: 'string', description: 'First token in the last line received by the session.' },
  { name: '$', type: 'string', description: 'Last token in the last line received by the session.' },
  { name: 'PWD', type: 'pathinfo', description: 'PathInfo object representing the full path of the current working directory.' },
  { name: 'HOME', type: 'string', description: 'Full path of the user home directory.' },
  { name: 'PID', type: 'int', description: 'Process identifier (PID) of the current PowerShell host process.' },
  { name: 'Host', type: 'object', description: 'Reference to the current PowerShell host application.' },
  { name: 'PROFILE', type: 'string', description: 'Full path of the PowerShell profile for the current user and host.' },
  { name: 'Args', type: 'array', description: 'Array of undeclared parameter values passed to a function or script.' },
  { name: 'Input', type: 'object', description: 'Enumerator that iterates through all input passed to a function.' },
  { name: 'Matches', type: 'hashtable', description: 'Hashtable populated by the -match and -notmatch operators.' },
  { name: 'MyInvocation', type: 'object', description: 'Information about the current command, script, or function invocation.' },
  { name: 'PSCmdlet', type: 'object', description: 'Represents the cmdlet or advanced function currently running.' },
  { name: 'PSBoundParameters', type: 'hashtable', description: 'Dictionary of parameters explicitly passed to the current script or function.' },
  { name: 'ExecutionContext', type: 'object', description: 'EngineIntrinsics object representing the execution context of the PowerShell host.' },
  { name: 'IsWindows', type: 'bool', description: '$true if the current process is running on Windows (PowerShell 6+).' },
  { name: 'IsLinux', type: 'bool', description: '$true if the current process is running on Linux (PowerShell 6+).' },
  { name: 'IsMacOS', type: 'bool', description: '$true if the current process is running on macOS (PowerShell 6+).' },
  { name: 'IsCoreCLR', type: 'bool', description: '$true if running on .NET Core / .NET 5+ runtime.' },
  { name: 'this', type: 'object', description: 'Current instance inside a PowerShell class method, constructor, or ScriptProperty.' },
  { name: 'foreach', type: 'object', description: 'Enumerator of the current foreach loop.' },
  { name: 'switch', type: 'object', description: 'Enumerator of the current switch statement.' },
  { name: 'StackTrace', type: 'string', description: 'Stack trace for the most recent error.' },
  { name: 'ShellId', type: 'string', description: 'Identifier of the current shell.' },
  { name: 'NestedPromptLevel', type: 'int', description: 'Current nested prompt level.' },
  { name: 'Sender', type: 'object', description: 'Object that generated an event inside an Action block.' },
  { name: 'Event', type: 'object', description: 'PSEventArgs object representing the event being processed.' },
  { name: 'EventArgs', type: 'object', description: 'First event argument deriving from EventArgs for the event being processed.' },
  { name: 'EventSubscriber', type: 'object', description: 'PSEventSubscriber object for the event being processed.' },
  { name: 'SourceEventArgs', type: 'object', description: 'Original event arguments for the event being processed.' },
  { name: 'SourceIdentifier', type: 'string', description: 'Source identifier string for the event being processed.' },
  { name: 'PSStyle', type: 'object', description: 'ANSI escape sequence styling and output rendering configuration (PowerShell 7.2+).' },
  { name: 'PSDefaultParameterValues', type: 'hashtable', description: 'Specifies custom default parameter values for cmdlets and advanced functions.' },
  { name: 'PSNativeCommandUseErrorActionPreference', type: 'bool', description: 'When $true, non-zero native command exit codes respect $ErrorActionPreference (PowerShell 7.4+).' },
  { name: 'PSModuleAutoLoadingPreference', type: 'string', description: 'Controls automatic importing of modules (All, ModuleQualified, None).' },
  { name: 'ErrorView', type: 'string', description: 'Determines the display format of error messages (ConciseView, NormalView, CategoryView).' },
  { name: 'OutputEncoding', type: 'object', description: 'Character encoding used when sending text to native applications.' },
  { name: 'FormatEnumerationLimit', type: 'int', description: 'Maximum number of enumerated items included in formatted display (default 4).' },
  { name: 'MaximumHistoryCount', type: 'int', description: 'Maximum number of commands saved in command history.' },
  { name: 'OFS', type: 'string', description: 'Output Field Separator used when converting an array to a string (default space).' },
  { name: 'ErrorActionPreference', type: 'string', description: 'Determines how PowerShell responds to non-terminating errors.' },
  { name: 'VerbosePreference', type: 'string', description: 'Determines how PowerShell responds to Write-Verbose messages.' },
  { name: 'WarningPreference', type: 'string', description: 'Determines how PowerShell responds to Write-Warning messages.' },
  { name: 'DebugPreference', type: 'string', description: 'Determines how PowerShell responds to Write-Debug messages.' },
  { name: 'InformationPreference', type: 'string', description: 'Determines how PowerShell responds to Write-Information messages.' },
  { name: 'ProgressPreference', type: 'string', description: 'Determines how PowerShell responds to Write-Progress updates.' },
  { name: 'ConfirmPreference', type: 'string', description: 'Determines whether PowerShell prompts for confirmation before running cmdlets.' },
  { name: 'WhatIfPreference', type: 'bool', description: 'Determines whether WhatIf is automatically enabled for every command that supports it.' },
  { name: 'PSNativeCommandArgumentPassing', type: 'string', description: 'Controls how arguments are passed to native executables (Windows, Standard, Legacy; PowerShell 7.3+).' },
  { name: 'PSCulture', type: 'string', description: 'Name of the culture currently in use in the operating system.' },
  { name: 'PSUICulture', type: 'string', description: 'Name of the UI culture currently in use in the operating system.' },
  { name: 'PSSenderInfo', type: 'object', description: 'Information about the user who started a PSSession.' },
  { name: 'Transcript', type: 'string', description: 'Path to the current transcript file when Start-Transcript is active.' },
  { name: 'MaximumErrorCount', type: 'int', description: 'Maximum number of errors saved in the $Error array.' },
  { name: 'EnabledExperimentalFeatures', type: 'string[]', description: 'Names of experimental features enabled in this PowerShell session.' },
  { name: 'PSHOME', type: 'string', description: 'Full path of the installation directory for PowerShell.' },
  { name: 'PSEmailServer', type: 'string', description: 'Default email server used by Send-MailMessage.' },
  { name: 'PSSessionOption', type: 'object', description: 'Default options for user-managed sessions created by New-PSSession.' },
  { name: 'PSSessionConfigurationName', type: 'string', description: 'Default session configuration used for PSSessions.' },
  { name: 'PSSessionApplicationName', type: 'string', description: 'Default application name for remote commands using WS-Management.' },
  { name: 'MaximumVariableCount', type: 'int', description: 'Maximum number of variables allowed in the session (Windows PowerShell).' },
  { name: 'MaximumFunctionCount', type: 'int', description: 'Maximum number of functions allowed in the session (Windows PowerShell).' },
  { name: 'MaximumAliasCount', type: 'int', description: 'Maximum number of aliases allowed in the session (Windows PowerShell).' },
  { name: 'MaximumDriveCount', type: 'int', description: 'Maximum number of PowerShell drives allowed in the session (Windows PowerShell).' },
];

export const AUTOMATIC_VAR_MAP = new Map<string, AutoVarInfo>(
  AUTOMATIC_VARS.map((v) => [v.name.toLowerCase(), v]),
);

export const COMMON_PARAMETERS: readonly ParamInfo[] = [
  { name: 'Verbose', type: 'switch', isSwitch: true, mandatory: false, aliases: ['vb'] },
  { name: 'Debug', type: 'switch', isSwitch: true, mandatory: false, aliases: ['db'] },
  { name: 'ErrorAction', type: 'string', isSwitch: false, mandatory: false, aliases: ['ea'], validateSet: ['Break', 'Continue', 'Ignore', 'Inquire', 'SilentlyContinue', 'Stop', 'Suspend'] },
  { name: 'WarningAction', type: 'string', isSwitch: false, mandatory: false, aliases: ['wa'], validateSet: ['Break', 'Continue', 'Ignore', 'Inquire', 'SilentlyContinue', 'Stop', 'Suspend'] },
  { name: 'InformationAction', type: 'string', isSwitch: false, mandatory: false, aliases: ['infa', 'ia'], validateSet: ['Break', 'Continue', 'Ignore', 'Inquire', 'SilentlyContinue', 'Stop', 'Suspend'] },
  { name: 'ProgressAction', type: 'string', isSwitch: false, mandatory: false, aliases: ['proga'], validateSet: ['Break', 'Continue', 'Ignore', 'Inquire', 'SilentlyContinue', 'Stop', 'Suspend'] },
  { name: 'ErrorVariable', type: 'string', isSwitch: false, mandatory: false, aliases: ['ev'] },
  { name: 'WarningVariable', type: 'string', isSwitch: false, mandatory: false, aliases: ['wv'] },
  { name: 'InformationVariable', type: 'string', isSwitch: false, mandatory: false, aliases: ['iv'] },
  { name: 'OutVariable', type: 'string', isSwitch: false, mandatory: false, aliases: ['ov'] },
  { name: 'OutBuffer', type: 'int', isSwitch: false, mandatory: false, aliases: ['ob'] },
  { name: 'PipelineVariable', type: 'string', isSwitch: false, mandatory: false, aliases: ['pv'] },
];

export const SHOULD_PROCESS_PARAMETERS: readonly ParamInfo[] = [
  { name: 'WhatIf', type: 'switch', isSwitch: true, mandatory: false, aliases: ['wi'] },
  { name: 'Confirm', type: 'switch', isSwitch: true, mandatory: false, aliases: ['cf'] },
];

export type SymKind =
  | 'function'
  | 'filter'
  | 'class'
  | 'enum'
  | 'method'
  | 'property'
  | 'enumMember'
  | 'variable'
  | 'parameter';

export interface ParamInfo {
  name: string;
  nameStart?: number;
  nameEnd?: number;
  type?: string;
  defaultValue?: string;
  mandatory: boolean;
  position?: number;
  valueFromPipeline?: boolean;
  valueFromPipelineByPropertyName?: boolean;
  isSwitch: boolean;
  validateSet?: string[];
  aliases?: string[];
}

export interface ObjectPropInfo {
  name: string;
  type: string;
  uri: string;
  keySpan: Span;
}

export interface Sym {
  kind: SymKind;
  name: string;
  key: string;
  fqn: string;
  uri: string;
  start: number;
  end: number;
  nameStart: number;
  nameEnd: number;
  /** Precomputed 0-based line/column coordinates of `nameSpan` so workspace symbol search needs zero disk reads. */
  nameLine: number;
  nameCol: number;
  nameEndLine: number;
  nameEndCol: number;
  container?: string;
  scope?: string;
  params?: ParamInfo[];
  type?: string;
  returnType?: string;
  bases?: string[];
  isStatic?: boolean;
  isHidden?: boolean;
  isConstructor?: boolean;
  isTopLevel?: boolean;
  isCmdletBinding?: boolean;
  positionalBinding?: boolean;
  supportsShouldProcess?: boolean;
  isDeprecated?: boolean;
  isStub?: boolean;
  aliases?: string[];
  help?: HelpDoc;
  literalPreview?: string;
  objectProps?: Map<string, ObjectPropInfo>;
  moduleName?: string;
}

/** Exact .NET full type names (with `-N` arity suffix for generics) for bundled stub types in `DotNet.Types.ps1`. */
export const DOTNET_FQN_MAP: Readonly<Record<string, string>> = Object.assign(Object.create(null) as Record<string, string>, {
  string: 'System.String',
  char: 'System.Char',
  byte: 'System.Byte',
  int: 'System.Int32',
  long: 'System.Int64',
  double: 'System.Double',
  decimal: 'System.Decimal',
  bool: 'System.Boolean',
  object: 'System.Object',
  datetime: 'System.DateTime',
  datetimeoffset: 'System.DateTimeOffset',
  timespan: 'System.TimeSpan',
  guid: 'System.Guid',
  uri: 'System.Uri',
  version: 'System.Version',
  math: 'System.Math',
  environment: 'System.Environment',
  exception: 'System.Exception',
  console: 'System.Console',
  convert: 'System.Convert',
  stringcomparer: 'System.StringComparer',
  array: 'System.Array',
  regex: 'System.Text.RegularExpressions.Regex',
  match: 'System.Text.RegularExpressions.Match',
  stringbuilder: 'System.Text.StringBuilder',
  encoding: 'System.Text.Encoding',
  utf8encoding: 'System.Text.UTF8Encoding',
  jsonserializer: 'System.Text.Json.JsonSerializer',
  hashtable: 'System.Collections.Hashtable',
  ordered: 'System.Collections.Specialized.OrderedDictionary',
  arraylist: 'System.Collections.ArrayList',
  list: 'System.Collections.Generic.List-1',
  dictionary: 'System.Collections.Generic.Dictionary-2',
  concurrentdictionary: 'System.Collections.Concurrent.ConcurrentDictionary-2',
  hashset: 'System.Collections.Generic.HashSet-1',
  path: 'System.IO.Path',
  file: 'System.IO.File',
  directory: 'System.IO.Directory',
  fileinfo: 'System.IO.FileInfo',
  directoryinfo: 'System.IO.DirectoryInfo',
  filestream: 'System.IO.FileStream',
  memorystream: 'System.IO.MemoryStream',
  streamreader: 'System.IO.StreamReader',
  streamwriter: 'System.IO.StreamWriter',
  process: 'System.Diagnostics.Process',
  processstartinfo: 'System.Diagnostics.ProcessStartInfo',
  stopwatch: 'System.Diagnostics.Stopwatch',
  servicecontroller: 'System.ServiceProcess.ServiceController',
  httpclient: 'System.Net.Http.HttpClient',
  task: 'System.Threading.Tasks.Task',
  cultureinfo: 'System.Globalization.CultureInfo',
  xml: 'System.Xml.XmlDocument',
  securestring: 'System.Security.SecureString',
  pscredential: 'System.Management.Automation.PSCredential',
  scriptblock: 'System.Management.Automation.ScriptBlock',
  errorrecord: 'System.Management.Automation.ErrorRecord',
  invocationinfo: 'System.Management.Automation.InvocationInfo',
  wildcardpattern: 'System.Management.Automation.WildcardPattern',
  psobject: 'System.Management.Automation.PSObject',
  pscustomobject: 'System.Management.Automation.PSCustomObject',
  psmoduleinfo: 'System.Management.Automation.PSModuleInfo',
  commandinfo: 'System.Management.Automation.CommandInfo',
  pathinfo: 'System.Management.Automation.PathInfo',
  job: 'System.Management.Automation.Job',
  matchinfo: 'Microsoft.PowerShell.Commands.MatchInfo',
  webresponseobject: 'Microsoft.PowerShell.Commands.WebResponseObject',
  groupinfo: 'Microsoft.PowerShell.Commands.GroupInfo',
  genericmeasureinfo: 'Microsoft.PowerShell.Commands.GenericMeasureInfo',
});

export interface AliasDecl {
  alias: string;
  target: string;
  uri: string;
  start: number;
  end: number;
  isStub: boolean;
}

export interface DotSourceRef {
  target: string;
  raw: string;
  span: Span;
}

export interface FileInfo {
  uri: string;
  isStub: boolean;
  moduleName?: string;
  symbols: Sym[];
  aliases: AliasDecl[];
  usings: UsingStmt[];
  requires: RequiresInfo;
  dotSources: DotSourceRef[];
  exports: string[];
  byStart: Map<number, Sym>;
  varsByKey: Map<string, Sym>;
  membersByContainer: Map<string, Sym[]>;
  hasTypes: boolean;
}

function stringLiteral(expr: Expr | undefined): string | undefined {
  if (!expr) return undefined;
  if (expr.kind === 'LiteralExpr' && expr.litKind === 'string' && typeof expr.value === 'string') {
    return expr.value;
  }
  if (expr.kind === 'IdentExpr') {
    return expr.name;
  }
  return undefined;
}

function stripOuterMatchingBrackets(s: string): string {
  if (!s.startsWith('[') || !s.endsWith(']')) return s;
  let depth = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c === 91) depth++;
    else if (c === 93) {
      depth--;
      if (depth === 0 && i < s.length - 1) return s;
    }
  }
  return depth === 0 ? s.slice(1, -1).trim() : s;
}

function splitTopLevelCommas(s: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c === 91) depth++;
    else if (c === 93) depth = Math.max(0, depth - 1);
    else if (c === 44 && depth === 0) {
      parts.push(s.slice(start, i).trim());
      start = i + 1;
    }
  }
  const tail = s.slice(start).trim();
  if (tail) parts.push(tail);
  return parts;
}

function normalizeSimpleType(t: string): string {
  const lower = t.toLowerCase();
  switch (lower) {
    case 'system.string': return 'string';
    case 'system.char': return 'char';
    case 'system.byte': return 'byte';
    case 'system.sbyte': return 'sbyte';
    case 'system.int16': return 'int16';
    case 'system.uint16': return 'uint16';
    case 'system.int32': return 'int';
    case 'system.uint32': return 'uint32';
    case 'system.int64': return 'long';
    case 'system.uint64': return 'uint64';
    case 'system.single': return 'float';
    case 'system.double': return 'double';
    case 'system.decimal': return 'decimal';
    case 'system.boolean': return 'bool';
    case 'system.object': return 'object';
    case 'system.void': return 'void';
    case 'system.datetime': return 'datetime';
    case 'system.datetimeoffset': return 'datetimeoffset';
    case 'system.timespan': return 'timespan';
    case 'system.guid': return 'guid';
    case 'system.uri': return 'uri';
    case 'system.xml.xmldocument': return 'xml';
    case 'system.text.regularexpressions.regex': return 'regex';
    case 'system.stringcomparer': return 'stringcomparer';
    case 'system.text.utf8encoding': return 'utf8encoding';
    case 'system.text.json.jsonserializer': return 'jsonserializer';
    case 'system.collections.hashtable': return 'hashtable';
    case 'system.collections.specialized.ordereddictionary': return 'ordered';
    case 'system.array': return 'array';
    case 'system.management.automation.psobject': return 'psobject';
    case 'system.management.automation.pscustomobject': return 'pscustomobject';
    case 'system.management.automation.pscredential': return 'pscredential';
    case 'system.security.securestring': return 'securestring';
    case 'system.management.automation.scriptblock': return 'scriptblock';
    case 'system.management.automation.switchparameter': return 'switch';
    case 'system.version': return 'version';
    case 'system.math': return 'math';
    case 'system.environment': return 'environment';
    case 'system.io.path': return 'path';
    case 'system.io.file': return 'file';
    case 'system.io.directory': return 'directory';
    case 'system.io.fileinfo': return 'fileinfo';
    case 'system.io.directoryinfo': return 'directoryinfo';
    case 'system.io.filestream': return 'filestream';
    case 'system.io.memorystream': return 'memorystream';
    case 'system.io.streamreader': return 'streamreader';
    case 'system.io.streamwriter': return 'streamwriter';
    case 'system.diagnostics.process': return 'process';
    case 'system.diagnostics.processstartinfo': return 'processstartinfo';
    case 'system.serviceprocess.servicecontroller': return 'servicecontroller';
    case 'system.exception': return 'exception';
    case 'system.console': return 'console';
    case 'system.convert': return 'convert';
    case 'system.text.stringbuilder': return 'stringbuilder';
    case 'system.text.encoding': return 'encoding';
    case 'system.text.regularexpressions.match': return 'match';
    case 'system.diagnostics.stopwatch': return 'stopwatch';
    case 'system.collections.arraylist': return 'arraylist';
    case 'system.collections.concurrent.concurrentdictionary': return 'concurrentdictionary';
    case 'system.net.http.httpclient': return 'httpclient';
    case 'system.threading.tasks.task': return 'task';
    case 'system.globalization.cultureinfo': return 'cultureinfo';
    case 'system.management.automation.errorrecord': return 'errorrecord';
    case 'system.management.automation.invocationinfo': return 'invocationinfo';
    case 'system.management.automation.wildcardpattern': return 'wildcardpattern';
    case 'system.management.automation.pathinfo': return 'pathinfo';
    case 'system.management.automation.psmoduleinfo': return 'psmoduleinfo';
    case 'system.management.automation.commandinfo': return 'commandinfo';
    case 'system.management.automation.job': return 'job';
    case 'microsoft.powershell.commands.matchinfo': return 'matchinfo';
    case 'microsoft.powershell.commands.webresponseobject': return 'webresponseobject';
    case 'microsoft.powershell.commands.groupinfo': return 'groupinfo';
    case 'microsoft.powershell.commands.genericmeasureinfo': return 'genericmeasureinfo';
    default: return t;
  }
}

const MAX_TYPE_NORM_DEPTH = 16;

/** Linearly peels trailing array rank brackets (`[]`, `[,]`, `[][]`) from the end of `t` without backtracking regexes. */
export function splitTrailingArrayRanks(t: string): { base: string; ranks: string } {
  let end = t.length;
  while (end >= 2 && t.charCodeAt(end - 1) === 93) { // ']'
    let p = end - 2;
    while (p >= 0 && t.charCodeAt(p) === 44) p--; // ','
    if (p >= 0 && t.charCodeAt(p) === 91) { // '['
      end = p;
    } else {
      break;
    }
  }
  if (end === t.length) return { base: t, ranks: '' };
  return { base: t.slice(0, end), ranks: t.slice(end) };
}

/**
 * Normalizes a PowerShell / .NET type name while preserving array ranks (`string[]`,
 * `fileinfo[]`) and generic type arguments (`List[string]`, `Dictionary[string, int]`).
 */
export function normalizeTypeName(raw: string, depth = 0): string {
  if (depth > MAX_TYPE_NORM_DEPTH) return raw.trim();
  let t = stripOuterMatchingBrackets(raw.trim());
  if (!t) return '';

  // Peel trailing array rank brackets `[]`, `[,]` linearly
  const split = splitTrailingArrayRanks(t);
  const arraySuffix = split.ranks;
  t = split.base.trim();

  // Handle generic arguments `Base[Arg1, Arg2]`
  const openBracket = t.indexOf('[');
  if (openBracket > 0 && t.endsWith(']')) {
    const base = normalizeSimpleType(t.slice(0, openBracket).trim());
    const inner = t.slice(openBracket + 1, -1);
    const args = splitTopLevelCommas(inner).map((a) => normalizeTypeName(a, depth + 1));
    return `${base}[${args.join(', ')}]${arraySuffix}`;
  }

  return `${normalizeSimpleType(t)}${arraySuffix}`;
}

/** Strips FQN namespace prefix and optional `Attribute` suffix for attribute name matching. */
export function normalizeAttributeName(name: string): string {
  const dot = name.lastIndexOf('.');
  let short = (dot >= 0 ? name.slice(dot + 1) : name).toLowerCase();
  if (short.endsWith('attribute') && short.length > 9) {
    short = short.slice(0, -9);
  }
  return short;
}

function extractParamInfo(p: ParameterNode, src: string): ParamInfo {
  let mandatory = false;
  let position: number | undefined;
  let valueFromPipeline = false;
  let valueFromPipelineByPropertyName = false;
  const validateSet: string[] = [];
  const aliases: string[] = [];

  for (const attr of p.attributes) {
    const an = normalizeAttributeName(attr.name);
    if (an === 'parameter') {
      for (const arg of attr.args) {
        const k = arg.name?.toLowerCase();
        if (k === 'mandatory') {
          mandatory = !arg.value || !(arg.value.kind === 'LiteralExpr' && (arg.value.value === false || arg.value.value === 0));
        } else if (k === 'position' && arg.value?.kind === 'LiteralExpr' && typeof arg.value.value === 'number') {
          position = arg.value.value;
        } else if (k === 'valuefrompipeline') {
          valueFromPipeline = !arg.value || !(arg.value.kind === 'LiteralExpr' && (arg.value.value === false || arg.value.value === 0));
        } else if (k === 'valuefrompipelinebypropertyname') {
          valueFromPipelineByPropertyName = !arg.value || !(arg.value.kind === 'LiteralExpr' && (arg.value.value === false || arg.value.value === 0));
        }
      }
    } else if (an === 'validateset') {
      for (const arg of attr.args) {
        const s = stringLiteral(arg.value);
        if (s !== undefined) validateSet.push(s);
      }
    } else if (an === 'alias') {
      for (const arg of attr.args) {
        const s = stringLiteral(arg.value);
        if (s !== undefined) aliases.push(s);
      }
    }
  }

  const type = p.type ? normalizeTypeName(p.type.text) : undefined;
  const isSwitch = type?.toLowerCase() === 'switch';
  const defaultValue = p.defaultValue ? src.slice(p.defaultValue.start, p.defaultValue.end).trim() : undefined;

  return {
    name: p.name,
    nameStart: p.nameSpan.start,
    nameEnd: p.nameSpan.end,
    type,
    defaultValue: defaultValue && defaultValue.length <= 48 ? defaultValue : undefined,
    mandatory,
    position,
    valueFromPipeline: valueFromPipeline || undefined,
    valueFromPipelineByPropertyName: valueFromPipelineByPropertyName || undefined,
    isSwitch,
    validateSet: validateSet.length > 0 ? validateSet : undefined,
    aliases: aliases.length > 0 ? aliases : undefined,
  };
}

function extractFunctionAttrs(attrs: AttributeNode[]): {
  isCmdletBinding: boolean;
  positionalBinding?: boolean;
  supportsShouldProcess: boolean;
  outputType?: string;
  aliases: string[];
  isDeprecated: boolean;
} {
  let isCmdletBinding = false;
  let positionalBinding: boolean | undefined;
  let supportsShouldProcess = false;
  let outputType: string | undefined;
  const aliases: string[] = [];
  const seenAliases = new Set<string>();
  let isDeprecated = false;

  for (const attr of attrs) {
    const an = normalizeAttributeName(attr.name);
    if (an === 'cmdletbinding') {
      isCmdletBinding = true;
      for (const arg of attr.args) {
        const argKey = arg.name?.toLowerCase();
        if (argKey === 'supportsshouldprocess') {
          supportsShouldProcess = !arg.value || !(arg.value.kind === 'LiteralExpr' && (arg.value.value === false || arg.value.value === 0));
        } else if (argKey === 'positionalbinding') {
          positionalBinding = !arg.value || !(arg.value.kind === 'LiteralExpr' && (arg.value.value === false || arg.value.value === 0));
        }
      }
    } else if (an === 'outputtype' && attr.args.length > 0) {
      const typeArg = attr.args.find((a) => !a.name || a.name.toLowerCase() === 'type');
      const first = typeArg?.value;
      if (first?.kind === 'TypeNode') outputType = normalizeTypeName(first.text);
      else if (first?.kind === 'LiteralExpr' && typeof first.value === 'string') outputType = normalizeTypeName(first.value);
    } else if (an === 'alias') {
      for (const arg of attr.args) {
        const s = stringLiteral(arg.value);
        if (s) {
          const key = s.toLowerCase();
          if (!seenAliases.has(key)) {
            seenAliases.add(key);
            aliases.push(s);
          }
        }
      }
    } else if (an === 'obsolete') {
      isDeprecated = true;
    }
  }
  return { isCmdletBinding, positionalBinding, supportsShouldProcess, outputType, aliases, isDeprecated };
}

export function extractObjectProps(expr: Expr, uri = ''): Map<string, ObjectPropInfo> | undefined {
  let cur: Expr | undefined = expr;
  while (cur && (cur.kind === 'CastExpr' || cur.kind === 'ParenExpr' || cur.kind === 'AttributedExpr')) {
    if (cur.kind === 'ParenExpr') cur = cur.expr;
    else cur = cur.expr;
  }
  let ht: HashtableExpr | undefined;
  if (cur?.kind === 'HashtableExpr') {
    ht = cur;
  } else if (cur?.kind === 'CommandExpr' && cur.name.toLowerCase() === 'new-object') {
    const propArg = cur.args.find((a) => a.paramName?.toLowerCase() === 'property');
    let pv = propArg?.value;
    while (pv && (pv.kind === 'CastExpr' || pv.kind === 'ParenExpr')) {
      pv = pv.kind === 'ParenExpr' ? pv.expr : pv.expr;
    }
    if (pv?.kind === 'HashtableExpr') ht = pv;
  }
  if (!ht || ht.entries.length === 0) return undefined;
  const props = new Map<string, ObjectPropInfo>();
  const limit = Math.min(ht.entries.length, 100);
  for (let i = 0; i < limit; i++) {
    const e = ht.entries[i];
    if (!e.keyIsStatic) continue;
    let pType = 'object';
    if (e.value.kind === 'LiteralExpr') {
      if (e.value.litKind === 'string') pType = 'string';
      else if (e.value.litKind === 'number') pType = Number.isInteger(e.value.value) ? 'int' : 'double';
      else if (e.value.litKind === 'bool') pType = 'bool';
    } else if (e.value.kind === 'ArrayExpr') {
      pType = 'array';
    } else if (e.value.kind === 'HashtableExpr') {
      pType = 'hashtable';
    } else if (e.value.kind === 'CastExpr') {
      pType = normalizeTypeName(e.value.type.text);
    }
    props.set(e.key, { name: e.key, type: pType, uri, keySpan: e.keySpan });
  }
  return props.size > 0 ? props : undefined;
}

function previewLiteral(expr: Expr): string | undefined {
  if (expr.kind === 'LiteralExpr') {
    if (expr.raw.length > 0 && expr.raw.length <= 48) return expr.raw;
  }
  return undefined;
}

function inferModuleNameFromUri(uri: string, isStub: boolean): string | undefined {
  if (!isStub) return undefined;
  const m = /([^/\\]+)\.ps1$/i.exec(uri);
  return m ? m[1] : undefined;
}

function inferSimpleValueType(val: Expr): string | undefined {
  if (val.kind === 'CastExpr') return normalizeTypeName(val.type.text);
  if (val.kind === 'HashtableExpr') return 'hashtable';
  if (val.kind === 'ArrayExpr') return 'array';
  if (val.kind === 'LiteralExpr') {
    if (val.litKind === 'string') return 'string';
    if (val.litKind === 'number') return Number.isInteger(val.value) ? 'int' : 'double';
    if (val.litKind === 'bool') return 'bool';
  }
  return undefined;
}

function buildLineStarts(text: string): number[] {
  const starts = [0];
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) starts.push(i + 1);
  }
  return starts;
}

function posOfOffset(starts: readonly number[], offset: number): { line: number; col: number } {
  const clamped = Math.max(0, offset);
  let lo = 0;
  let hi = starts.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (starts[mid] <= clamped) lo = mid + 1;
    else hi = mid - 1;
  }
  const line = Math.max(0, hi);
  return { line, col: Math.max(0, clamped - starts[line]) };
}

export function extractSymbols(doc: ScriptDoc, isStub = false): FileInfo {
  const symbols: Sym[] = [];
  const aliases: AliasDecl[] = [];
  const dotSources: DotSourceRef[] = [];
  const exports: string[] = [];
  const byStart = new Map<number, Sym>();
  const varsByKey = new Map<string, Sym>();
  const membersByContainer = new Map<string, Sym[]>();
  const moduleName = detachOpt(inferModuleNameFromUri(doc.uri, isStub));
  const requires = parseRequires(doc.comments);
  const lineStarts = buildLineStarts(doc.text);
  let hasTypes = false;

  const detachParam = (p: ParamInfo): ParamInfo => ({
    ...p,
    name: detachString(p.name),
    type: detachOpt(p.type),
    defaultValue: detachOpt(p.defaultValue),
    aliases: p.aliases?.map(detachString),
    validateSet: p.validateSet?.map(detachString),
  });

  const detachObjectProps = (props?: Map<string, ObjectPropInfo>): Map<string, ObjectPropInfo> | undefined => {
    if (!props) return undefined;
    const out = new Map<string, ObjectPropInfo>();
    for (const [k, op] of props) {
      out.set(detachString(k), {
        ...op,
        name: detachString(op.name),
        type: detachString(op.type),
      });
    }
    return out;
  };

  const addSym = (raw: Omit<Sym, 'nameLine' | 'nameCol' | 'nameEndLine' | 'nameEndCol'>) => {
    if (!raw.name) return;
    const sPos = posOfOffset(lineStarts, raw.nameStart);
    const ePos = posOfOffset(lineStarts, raw.nameEnd);
    const sym: Sym = {
      ...raw,
      name: detachString(raw.name),
      key: detachString(raw.key),
      fqn: detachString(raw.fqn),
      container: detachOpt(raw.container),
      scope: detachOpt(raw.scope),
      type: detachOpt(raw.type),
      returnType: detachOpt(raw.returnType),
      literalPreview: detachOpt(raw.literalPreview),
      bases: raw.bases?.map(detachString),
      aliases: raw.aliases?.map(detachString),
      params: raw.params?.map(detachParam),
      objectProps: detachObjectProps(raw.objectProps),
      nameLine: sPos.line,
      nameCol: sPos.col,
      nameEndLine: ePos.line,
      nameEndCol: ePos.col,
    };
    symbols.push(sym);
    byStart.set(sym.nameStart, sym);
    if (sym.kind === 'class' || sym.kind === 'enum') {
      hasTypes = true;
    }
    if (sym.container) {
      const ck = sym.container.toLowerCase();
      const list = membersByContainer.get(ck);
      if (list) list.push(sym);
      else membersByContainer.set(ck, [sym]);
    }
    if (sym.kind === 'parameter' || (sym.kind === 'variable' && sym.scope !== 'global')) {
      if (!varsByKey.has(sym.key)) varsByKey.set(sym.key, sym);
    }
  };

  // Top-level script parameters
  if (doc.root.paramBlock) {
    for (const p of doc.root.paramBlock.params) {
      if (!p.name) continue;
      const info = extractParamInfo(p, doc.text);
      addSym({
        kind: 'parameter',
        name: p.name,
        key: p.name.toLowerCase(),
        fqn: `$${p.name}`,
        uri: doc.uri,
        start: p.start,
        end: p.end,
        nameStart: p.nameSpan.start,
        nameEnd: p.nameSpan.end,
        type: info.type,
        isStub,
        moduleName,
      });
    }
  }

  // Top-level & script/global-scoped variable assignments (keyed by scope so `$X` and `$global:X` don't conflate)
  const seenTopVars = new Set<string>([...varsByKey.keys()].map((k) => `script:${k}`));
  const recordVarAssign = (stmt: Stmt, allowUnscoped: boolean) => {
    if (stmt.kind !== 'AssignStmt') return;
    let cur: Expr = stmt.target;
    let explicitType: string | undefined;
    while (cur.kind === 'CastExpr' || cur.kind === 'AttributedExpr') {
      if (cur.kind === 'CastExpr') explicitType = normalizeTypeName(cur.type.text);
      cur = cur.expr;
    }
    if (cur.kind !== 'VarExpr' || !cur.name) return;
    const v = cur;
    const scopeLower = v.scope?.toLowerCase();
    const isScriptOrGlobal = scopeLower === 'script' || scopeLower === 'global';
    if (!isScriptOrGlobal && (!allowUnscoped || scopeLower !== undefined)) return;

    const vk = v.name.toLowerCase();
    const scopeKey = `${scopeLower === 'global' ? 'global' : 'script'}:${vk}`;
    if (seenTopVars.has(scopeKey) || vk === '_' || vk === 'psitem' || vk === 'null') return;
    seenTopVars.add(scopeKey);

    addSym({
      kind: 'variable',
      name: v.name,
      key: vk,
      fqn: isScriptOrGlobal ? `$${scopeLower}:${v.name}` : `$${v.name}`,
      scope: scopeLower,
      uri: doc.uri,
      start: stmt.start,
      end: stmt.end,
      nameStart: v.start,
      nameEnd: v.end,
      type: explicitType ?? inferSimpleValueType(stmt.value),
      literalPreview: previewLiteral(stmt.value),
      objectProps: extractObjectProps(stmt.value, doc.uri),
      isStub,
      moduleName,
    });
  };

  for (const stmt of doc.root.statements) {
    recordVarAssign(stmt, true);
  }
  for (const nb of doc.root.namedBlocks) {
    for (const stmt of nb.statements) {
      recordVarAssign(stmt, true);
    }
  }

  const topLevelFunctions = new Set<object>();
  for (const stmt of doc.root.statements) {
    if (stmt.kind === 'FunctionDecl') topLevelFunctions.add(stmt);
  }
  for (const nb of doc.root.namedBlocks) {
    for (const stmt of nb.statements) {
      if (stmt.kind === 'FunctionDecl') topLevelFunctions.add(stmt);
    }
  }

  walk(doc.root, (node) => {
    if (node.kind === 'AssignStmt') {
      recordVarAssign(node, false);
      return;
    }

    if (node.kind === 'FunctionDecl' && node.name) {
      const seenAttrNodes = new Set<AttributeNode>(node.body.attributes);
      const allAttrs: AttributeNode[] = [...node.body.attributes];
      for (const a of node.body.paramBlock?.attributes ?? []) {
        if (!seenAttrNodes.has(a)) {
          seenAttrNodes.add(a);
          allAttrs.push(a);
        }
      }
      const meta = extractFunctionAttrs(allAttrs);
      const rawParams = node.body.paramBlock ? node.body.paramBlock.params : node.headerParams;
      const params = rawParams.map((p) => extractParamInfo(p, doc.text));
      const hasParamAttr = rawParams.some((p) => p.attributes.some((a) => normalizeAttributeName(a.name) === 'parameter'));
      const help = node.helpComment ? parseHelpComment(node.helpComment.text) : undefined;
      const isDeprecated = meta.isDeprecated || Boolean(help?.deprecated);

      addSym({
        kind: node.declKind === 'filter' ? 'filter' : 'function',
        name: node.name,
        key: node.name.toLowerCase(),
        fqn: node.name,
        scope: node.scope?.toLowerCase(),
        uri: doc.uri,
        start: node.start,
        end: node.end,
        nameStart: node.nameSpan.start,
        nameEnd: node.nameSpan.end,
        params,
        returnType: meta.outputType,
        isTopLevel: topLevelFunctions.has(node),
        isCmdletBinding: meta.isCmdletBinding || hasParamAttr,
        positionalBinding: meta.positionalBinding,
        supportsShouldProcess: meta.supportsShouldProcess,
        isDeprecated,
        isStub,
        aliases: meta.aliases.length > 0 ? meta.aliases : undefined,
        help,
        moduleName,
      });

      for (const al of meta.aliases) {
        aliases.push({
          alias: detachString(al),
          target: detachString(node.name),
          uri: doc.uri,
          start: node.nameSpan.start,
          end: node.nameSpan.end,
          isStub,
        });
      }
      return;
    }

    if (node.kind === 'ClassDecl' && node.name) {
      const bases = node.bases.map((b) => normalizeTypeName(b.text));
      const isDeprecated = node.attributes.some((a) => normalizeAttributeName(a.name) === 'obsolete');
      addSym({
        kind: 'class',
        name: node.name,
        key: node.name.toLowerCase(),
        fqn: node.name,
        uri: doc.uri,
        start: node.start,
        end: node.end,
        nameStart: node.nameSpan.start,
        nameEnd: node.nameSpan.end,
        bases: bases.length > 0 ? bases : undefined,
        isDeprecated,
        isStub,
        moduleName,
      });

      for (const prop of node.properties) {
        if (!prop.name) continue;
        addSym({
          kind: 'property',
          name: prop.name,
          key: prop.name.toLowerCase(),
          fqn: `${node.name}.${prop.name}`,
          container: node.name,
          uri: doc.uri,
          start: prop.start,
          end: prop.end,
          nameStart: prop.nameSpan.start,
          nameEnd: prop.nameSpan.end,
          type: prop.type ? normalizeTypeName(prop.type.text) : undefined,
          isStatic: prop.isStatic,
          isHidden: prop.isHidden,
          isStub,
          moduleName,
        });
      }

      for (const m of node.methods) {
        const params = m.params.map((p) => extractParamInfo(p, doc.text));
        addSym({
          kind: 'method',
          name: m.name,
          key: m.name.toLowerCase(),
          fqn: `${node.name}.${m.name}`,
          container: node.name,
          uri: doc.uri,
          start: m.start,
          end: m.end,
          nameStart: m.nameSpan.start,
          nameEnd: m.nameSpan.end,
          params,
          returnType: m.returnType ? normalizeTypeName(m.returnType.text) : (m.isConstructor ? node.name : undefined),
          isStatic: m.isStatic,
          isHidden: m.isHidden,
          isConstructor: m.isConstructor,
          isStub,
          moduleName,
        });
      }
      return;
    }

    if (node.kind === 'EnumDecl' && node.name) {
      addSym({
        kind: 'enum',
        name: node.name,
        key: node.name.toLowerCase(),
        fqn: node.name,
        uri: doc.uri,
        start: node.start,
        end: node.end,
        nameStart: node.nameSpan.start,
        nameEnd: node.nameSpan.end,
        type: node.underlyingType ? normalizeTypeName(node.underlyingType.text) : undefined,
        isStub,
        moduleName,
      });
      for (const mem of node.members) {
        addSym({
          kind: 'enumMember',
          name: mem.name,
          key: mem.name.toLowerCase(),
          fqn: `${node.name}::${mem.name}`,
          container: node.name,
          uri: doc.uri,
          start: mem.start,
          end: mem.end,
          nameStart: mem.nameSpan.start,
          nameEnd: mem.nameSpan.end,
          type: node.name,
          isStatic: true,
          literalPreview: mem.value ? previewLiteral(mem.value) : undefined,
          isStub,
          moduleName,
        });
      }
      return;
    }

    if (node.kind === 'CommandExpr') {
      extractCommandMeta(node, doc.uri, isStub, aliases, dotSources, exports);
    }
  });

  const detachedUsings: UsingStmt[] = doc.root.usings.map((u) => ({
    kind: 'UsingStmt',
    start: u.start,
    end: u.end,
    usingKind: u.usingKind,
    target: detachString(u.target),
    targetSpan: { start: u.targetSpan.start, end: u.targetSpan.end },
  }));

  return {
    uri: doc.uri,
    isStub,
    moduleName,
    symbols,
    aliases,
    usings: detachedUsings,
    requires,
    dotSources,
    exports,
    byStart,
    varsByKey,
    membersByContainer,
    hasTypes,
  };
}

function extractCommandMeta(
  cmd: CommandExpr,
  uri: string,
  isStub: boolean,
  aliases: AliasDecl[],
  dotSources: DotSourceRef[],
  exports: string[],
): void {
  // Dot-sourcing: `. ./Helpers.ps1` or `. "$PSScriptRoot/Helpers.ps1"` or `. ${PSScriptRoot}\Helpers.ps1`
  if (cmd.invocationOp === '.' && cmd.name) {
    dotSources.push({
      target: detachString(cmd.name.replace(/^\$(?:\{PSScriptRoot\}|PSScriptRoot)[\\/]/i, './')),
      raw: detachString(cmd.name),
      span: { start: cmd.nameSpan.start, end: cmd.nameSpan.end },
    });
    return;
  }

  const lower = cmd.name.toLowerCase();

  // Set-Alias / New-Alias (handles mixed `-Name foo Get-Item` and switch-prefixed `-Force foo Get-Item`)
  if (lower === 'set-alias' || lower === 'new-alias' || lower === 'sal' || lower === 'nal') {
    let aliasName: string | undefined;
    let targetName: string | undefined;
    const positionals: string[] = [];
    for (const arg of cmd.args) {
      if (arg.isSplat || arg.isRedirection) continue;
      const pn = arg.paramName?.toLowerCase();
      const sv = stringLiteral(arg.value);
      if (pn === 'name' && sv) aliasName = sv;
      else if (pn === 'value' && sv) targetName = sv;
      else if (!pn && sv) positionals.push(sv);
      else if ((pn === 'force' || pn === 'passthru') && sv) positionals.push(sv);
    }
    let posIdx = 0;
    if (!aliasName && posIdx < positionals.length) aliasName = positionals[posIdx++];
    if (!targetName && posIdx < positionals.length) targetName = positionals[posIdx++];
    if (aliasName && targetName) {
      aliases.push({
        alias: detachString(aliasName),
        target: detachString(targetName),
        uri,
        start: cmd.start,
        end: cmd.end,
        isStub,
      });
    }
    return;
  }

  // Export-ModuleMember -Function Foo, Bar
  if (lower === 'export-modulemember') {
    for (const arg of cmd.args) {
      const pn = arg.paramName?.toLowerCase();
      if (!pn || pn === 'function' || pn === 'cmdlet' || pn === 'alias') {
        if (!arg.value) continue;
        if (arg.value.kind === 'ArrayExpr') {
          for (const el of arg.value.elements) {
            const sv = stringLiteral(el);
            if (sv) exports.push(detachString(sv));
          }
        } else {
          const sv = stringLiteral(arg.value);
          if (sv) exports.push(detachString(sv));
        }
      }
    }
  }
}
