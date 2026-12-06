#!/usr/bin/env python3
"""
V4A Patch Format Parser

Parses the V4A patch format used by codex, cline, and other coding agents.

V4A Format:
    *** Begin Patch
    *** Update File: path/to/file.py
    @@ optional context hint @@
     context line (space prefix)
    -removed line (minus prefix)
    +added line (plus prefix)
    *** Add File: path/to/new.py
    +new file content
    +line 2
    *** Delete File: path/to/old.py
    *** Move File: old/path.py -> new/path.py
    *** End Patch

Usage:
    from tools.patch_parser import parse_v4a_patch, apply_v4a_operations
    
    operations, error = parse_v4a_patch(patch_content)
    if error:
        print(f"Parse error: {error}")
    else:
        result = apply_v4a_operations(operations, file_ops)
"""

import difflib
import inspect
import ntpath
import os
import posixpath
import re
import sys
from dataclasses import dataclass, field
from typing import List, Optional, Tuple, Any
from enum import Enum


class OperationType(Enum):
    ADD = "add"
    UPDATE = "update"
    DELETE = "delete"
    MOVE = "move"


@dataclass
class HunkLine:
    """A single line in a patch hunk."""
    prefix: str  # ' ', '-', or '+'
    content: str


@dataclass
class Hunk:
    """A group of changes within a file."""
    context_hint: Optional[str] = None
    lines: List[HunkLine] = field(default_factory=list)


@dataclass
class PatchOperation:
    """A single operation in a V4A patch."""
    operation: OperationType
    file_path: str
    new_path: Optional[str] = None  # For move operations
    hunks: List[Hunk] = field(default_factory=list)
    content: Optional[str] = None  # For add file operations


def parse_v4a_patch(patch_content: str) -> Tuple[List[PatchOperation], Optional[str]]:
    """
    Parse a V4A format patch.
    
    Args:
        patch_content: The patch text in V4A format
    
    Returns:
        Tuple of (operations, error_message)
        - If successful: (list_of_operations, None)
        - If failed: ([], error_description)
    """
    # Split into lines, tolerating a CRLF patch body: strip the trailing
    # ``\r`` from each line. Without this, a CRLF-encoded patch keeps ``\r``
    # inside every HunkLine.content and injects stray carriage returns into an
    # LF target file (and the anchored ``...\s*$`` Begin/End markers would fail
    # to match because of the trailing ``\r``).
    lines = [ln[:-1] if ln.endswith('\r') else ln for ln in patch_content.split('\n')]
    operations: List[PatchOperation] = []

    # Find patch boundaries. Markers must occupy the whole line at column 0:
    # content lines like "+*** End Patch" or " *** End Patch" (e.g. docs
    # about the patch format) must not truncate the patch or reset the
    # start boundary.
    start_idx = None
    end_idx = None
    begin_marker = re.compile(r'^\*\*\*\s*Begin\s+Patch\s*$')
    end_marker = re.compile(r'^\*\*\*\s*End\s+Patch\s*$')
    for i, line in enumerate(lines):
        if begin_marker.match(line):
            start_idx = i
        elif end_marker.match(line):
            end_idx = i
            break
    
    if start_idx is None:
        # Try to parse without explicit begin marker
        start_idx = -1
    
    if end_idx is None:
        end_idx = len(lines)
    
    # Parse operations between boundaries
    i = start_idx + 1
    current_op: Optional[PatchOperation] = None
    current_hunk: Optional[Hunk] = None
    
    while i < end_idx:
        line = lines[i]
        
        # Check for file operation markers
        update_match = re.match(r'\*\*\*\s*Update\s+File:\s*(.+)', line)
        add_match = re.match(r'\*\*\*\s*Add\s+File:\s*(.+)', line)
        delete_match = re.match(r'\*\*\*\s*Delete\s+File:\s*(.+)', line)
        move_match = re.match(r'\*\*\*\s*Move\s+File:\s*(.+?)\s*->\s*(.+)', line)
        
        if update_match:
            # Save previous operation
            if current_op:
                if current_hunk and current_hunk.lines:
                    current_op.hunks.append(current_hunk)
                operations.append(current_op)
            
            current_op = PatchOperation(
                operation=OperationType.UPDATE,
                file_path=update_match.group(1).strip()
            )
            current_hunk = None
            
        elif add_match:
            if current_op:
                if current_hunk and current_hunk.lines:
                    current_op.hunks.append(current_hunk)
                operations.append(current_op)
            
            current_op = PatchOperation(
                operation=OperationType.ADD,
                file_path=add_match.group(1).strip()
            )
            current_hunk = Hunk()
            
        elif delete_match:
            if current_op:
                if current_hunk and current_hunk.lines:
                    current_op.hunks.append(current_hunk)
                operations.append(current_op)
            
            current_op = PatchOperation(
                operation=OperationType.DELETE,
                file_path=delete_match.group(1).strip()
            )
            operations.append(current_op)
            current_op = None
            current_hunk = None
            
        elif move_match:
            if current_op:
                if current_hunk and current_hunk.lines:
                    current_op.hunks.append(current_hunk)
                operations.append(current_op)
            
            current_op = PatchOperation(
                operation=OperationType.MOVE,
                file_path=move_match.group(1).strip(),
                new_path=move_match.group(2).strip()
            )
            operations.append(current_op)
            current_op = None
            current_hunk = None
            
        elif line.startswith('@@'):
            # Context hint / hunk marker
            if current_op:
                if current_hunk and current_hunk.lines:
                    current_op.hunks.append(current_hunk)
                
                # Extract context hint
                hint_match = re.match(r'@@\s*(.+?)\s*@@', line)
                hint = hint_match.group(1) if hint_match else None
                current_hunk = Hunk(context_hint=hint)
                
        elif current_op and line:
            # Parse hunk line
            if current_hunk is None:
                current_hunk = Hunk()
            
            if line.startswith('+'):
                current_hunk.lines.append(HunkLine('+', line[1:]))
            elif line.startswith('-'):
                current_hunk.lines.append(HunkLine('-', line[1:]))
            elif line.startswith(' '):
                current_hunk.lines.append(HunkLine(' ', line[1:]))
            elif line.startswith('\\'):
                # "\ No newline at end of file" marker - skip
                pass
            else:
                # Treat as context line (implicit space prefix)
                current_hunk.lines.append(HunkLine(' ', line))
        
        i += 1
    
    # Don't forget the last operation
    if current_op:
        if current_hunk and current_hunk.lines:
            current_op.hunks.append(current_hunk)
        operations.append(current_op)

    # Validate the parsed result
    if not operations:
        # Empty patch is not an error — callers get [] and can decide
        return operations, None

    parse_errors: List[str] = []
    for op in operations:
        if not op.file_path:
            parse_errors.append("Operation with empty file path")
        if op.operation == OperationType.UPDATE and not op.hunks:
            parse_errors.append(f"UPDATE {op.file_path!r}: no hunks found")
        if op.operation == OperationType.MOVE and not op.new_path:
            parse_errors.append(f"MOVE {op.file_path!r}: missing destination path (expected 'src -> dst')")

    if parse_errors:
        return [], "Parse error: " + "; ".join(parse_errors)

    return operations, None


def _count_occurrences(text: str, pattern: str) -> int:
    """Count non-overlapping occurrences of *pattern* in *text*."""
    count = 0
    start = 0
    while True:
        pos = text.find(pattern, start)
        if pos == -1:
            break
        count += 1
        start = pos + 1
    return count


def _file_ops_uses_container_paths(file_ops: Any) -> bool:
    """Return True when *file_ops* operates inside a container/remote namespace."""
    explicit = getattr(file_ops, "container_paths", None)
    if isinstance(explicit, bool):
        return explicit
    env = getattr(file_ops, "env", None)
    if env is None:
        return False
    try:
        from tools.environments.local import LocalEnvironment
        return not isinstance(env, LocalEnvironment)
    except ImportError:
        return False


def _resolve_file_ops_cwd(file_ops: Any) -> Optional[str]:
    """Extract a valid string cwd from *file_ops* (or its ``env``) if present."""
    if file_ops is None:
        return None
    env = getattr(file_ops, "env", None)
    for candidate in (
        getattr(env, "cwd", None) if env is not None else None,
        getattr(file_ops, "cwd", None),
    ):
        if isinstance(candidate, (str, os.PathLike)):
            text = os.fspath(candidate)
            if isinstance(text, str) and text.strip():
                return text
    return None


def _patch_path_key(
    path: str,
    *,
    file_ops: Any = None,
    container_paths: bool = False,
) -> str:
    """Canonical in-memory lookup key for V4A overlay & cache dictionaries."""
    from tools.file_state import _is_posix_container_path, _norm_path_key

    cwd = _resolve_file_ops_cwd(file_ops)
    candidate = path
    if cwd:
        if container_paths:
            if not posixpath.isabs(path):
                candidate = posixpath.normpath(posixpath.join(cwd, path))
        else:
            if sys.platform == "win32":
                try:
                    from tools.environments.local import _msys_to_windows_path
                    cwd = _msys_to_windows_path(cwd)
                except Exception:
                    pass
            is_drive_relative = (
                len(path) >= 2
                and path[1] == ":"
                and path[0].isalpha()
                and (len(path) == 2 or path[2] not in ("/", "\\"))
            )
            is_abs = ntpath.isabs(path) if sys.platform == "win32" else os.path.isabs(path)
            if (
                not is_abs
                and not is_drive_relative
                and not _is_posix_container_path(path)
            ):
                candidate = os.path.normpath(os.path.join(cwd, path))
    return _norm_path_key(candidate, container_paths=container_paths)


def _extract_add_content(op: PatchOperation) -> str:
    """Extract target file text for an ADD operation from hunks or ``op.content``."""
    if op.content is not None and not op.hunks:
        return op.content
    content_lines = []
    for hunk in op.hunks:
        for line in hunk.lines:
            if line.prefix == '+':
                content_lines.append(line.content)
    if not content_lines and op.content is not None:
        return op.content
    return '\n'.join(content_lines)


def _find_and_replace_with_context_hint(
    text: str,
    search_pattern: str,
    replacement: str,
    context_hint: Optional[str],
    fuzzy_find_and_replace: Any,
) -> Tuple[str, int, Any, Optional[str]]:
    """Run ``fuzzy_find_and_replace`` globally, falling back to a ``context_hint`` window."""
    new_text, count, strategy, match_error = fuzzy_find_and_replace(
        text, search_pattern, replacement, replace_all=False
    )
    if count == 0 and context_hint:
        hint_pos = text.find(context_hint)
        if hint_pos != -1:
            window_start = max(0, hint_pos - 500)
            window_end = min(len(text), hint_pos + 2000)
            window = text[window_start:window_end]
            win_new, win_count, win_strategy, win_error = fuzzy_find_and_replace(
                window, search_pattern, replacement, replace_all=False
            )
            if win_count > 0:
                return (
                    text[:window_start] + win_new + text[window_end:],
                    win_count,
                    win_strategy,
                    None,
                )
            return new_text, win_count, win_strategy, win_error or match_error
    return new_text, count, strategy, match_error


def _validate_operations_with_cache(
    operations: List[PatchOperation],
    file_ops: Any,
    *,
    container_paths: Optional[bool] = None,
) -> Tuple[List[str], dict]:
    """Validate all operations without writing any files, caching initial reads.

    Returns ``(errors, initial_reads)`` where ``initial_reads`` maps each
    normalized path key to its initial on-disk content so the apply phase can
    avoid a redundant ``read_file_raw`` call on unmutated files.
    """
    # Deferred import: breaks the patch_parser ↔ fuzzy_match circular dependency
    from tools.fuzzy_match import fuzzy_find_and_replace

    if container_paths is None:
        container_paths = _file_ops_uses_container_paths(file_ops)

    errors: List[str] = []
    real_change_count = 0

    def _key(path: str) -> str:
        return _patch_path_key(
            path, file_ops=file_ops, container_paths=bool(container_paths)
        )

    # Virtual filesystem overlay so inter-op state (notably a MOVE/ADD creating
    # the destination a later UPDATE targets) validates correctly. Maps a
    # normalized path key to its pending content; ``removed_paths`` tracks
    # deleted/moved-away keys. UPDATE, DELETE, and MOVE reads consult this
    # overlay before hitting disk.
    pending_content: dict = {}   # key -> content produced by an earlier op
    removed_paths: set = set()   # keys a MOVE/DELETE has taken away
    initial_reads: dict = {}     # key -> initial on-disk content from first read

    def _read(path: str):
        """Read a path honoring the pending-move/add overlay."""
        k = _key(path)
        if k in removed_paths and k not in pending_content:
            return None, "file not found"
        if k in pending_content:
            return pending_content[k], None
        r = file_ops.read_file_raw(path)
        if r.error:
            return None, r.error
        initial_reads.setdefault(k, r.content)
        return r.content, None

    for op in operations:
        if op.operation != OperationType.UPDATE:
            real_change_count += 1
        if op.operation == OperationType.UPDATE:
            content, read_err = _read(op.file_path)
            if read_err:
                errors.append(f"{op.file_path}: {read_err}")
                continue

            simulated = content
            for hunk_index, hunk in enumerate(op.hunks, start=1):
                search_lines = [l.content for l in hunk.lines if l.prefix in {' ', '-'}]
                removed_lines = [l.content for l in hunk.lines if l.prefix == '-']
                added_lines = [l.content for l in hunk.lines if l.prefix == '+']
                if not removed_lines and not added_lines:
                    # Models occasionally emit inert anchor hunks between real
                    # changes. Ignore them without poisoning the atomic patch.
                    continue
                real_change_count += 1
                replace_lines = [l.content for l in hunk.lines if l.prefix in {' ', '+'}]
                if search_lines and search_lines == replace_lines:
                    # Redundant no-op hunk (identical search and replace text):
                    # _apply_update skips these, so validation must too.
                    continue
                if not search_lines:
                    # Addition-only hunk: validate context hint uniqueness
                    if hunk.context_hint:
                        occurrences = _count_occurrences(simulated, hunk.context_hint)
                        if occurrences == 0:
                            errors.append(
                                f"{op.file_path}: addition-only hunk context hint "
                                f"'{hunk.context_hint}' not found"
                            )
                        elif occurrences > 1:
                            errors.append(
                                f"{op.file_path}: addition-only hunk context hint "
                                f"'{hunk.context_hint}' is ambiguous "
                                f"({occurrences} occurrences)"
                            )
                    continue

                search_pattern = '\n'.join(search_lines)
                replacement = '\n'.join(replace_lines)

                new_simulated, count, _strategy, match_error = _find_and_replace_with_context_hint(
                    simulated,
                    search_pattern,
                    replacement,
                    hunk.context_hint,
                    fuzzy_find_and_replace,
                )
                if count == 0:
                    # Already-applied hunk: validate as a no-op when the
                    # replacement text is already present (and the search
                    # text gone) — the edit landed earlier. Keeps multi-hunk
                    # patches from failing wholesale because one hunk was
                    # already applied in a prior call. The apply phase
                    # performs the same skip.
                    from tools.fuzzy_match import is_already_applied
                    if is_already_applied(simulated or "", search_pattern, replacement):
                        continue
                    label = f"'{hunk.context_hint}'" if hunk.context_hint else "(no hint)"
                    msg = (
                        f"{op.file_path}: hunk {hunk_index} {label} not found"
                        + (f" — {match_error}" if match_error else "")
                    )
                    try:
                        from tools.fuzzy_match import format_no_match_hint
                        msg += format_no_match_hint(match_error, count, search_pattern, simulated)
                    except Exception:
                        pass
                    errors.append(msg)
                else:
                    # Advance simulation so subsequent hunks validate correctly.
                    # Reuse the result from the call above — no second fuzzy run.
                    simulated = new_simulated
            # Record the post-update content so a later op (e.g. a MOVE of this
            # file) sees the edited version in the overlay.
            pending_content[_key(op.file_path)] = simulated

        elif op.operation == OperationType.DELETE:
            _content, read_err = _read(op.file_path)
            if read_err:
                errors.append(f"{op.file_path}: file not found for deletion")
            else:
                del_key = _key(op.file_path)
                removed_paths.add(del_key)
                pending_content.pop(del_key, None)

        elif op.operation == OperationType.MOVE:
            if not op.new_path:
                errors.append(f"{op.file_path}: MOVE operation missing destination path")
                continue
            src_content, src_err = _read(op.file_path)
            if src_err:
                errors.append(f"{op.file_path}: source file not found for move")
            dst_content, dst_err = _read(op.new_path)
            if not dst_err:
                errors.append(
                    f"{op.new_path}: destination already exists — move would overwrite"
                )
            # Reflect the move in the overlay so a subsequent UPDATE of the
            # destination validates against the moved content, and the source
            # reads as gone. Only when the move itself validated cleanly.
            if not src_err and dst_err:
                src_key = _key(op.file_path)
                dst_key = _key(op.new_path)
                pending_content[dst_key] = src_content if src_content is not None else ""
                pending_content.pop(src_key, None)
                removed_paths.add(src_key)
                removed_paths.discard(dst_key)

        elif op.operation == OperationType.ADD:
            # Populate the virtual filesystem overlay so subsequent UPDATE/MOVE
            # ops in the same patch batch validate against the newly added file.
            add_key = _key(op.file_path)
            pending_content[add_key] = _extract_add_content(op)
            removed_paths.discard(add_key)

    if not errors and real_change_count == 0:
        errors.append("Patch contains no changes (only context lines were provided)")

    return errors, initial_reads


def _validate_operations(
    operations: List[PatchOperation],
    file_ops: Any,
    *,
    container_paths: Optional[bool] = None,
) -> List[str]:
    """Validate all operations without writing any files."""
    errors, _initial_reads = _validate_operations_with_cache(
        operations, file_ops, container_paths=container_paths
    )
    return errors


def apply_v4a_operations(
    operations: List[PatchOperation],
    file_ops: Any,
    *,
    container_paths: Optional[bool] = None,
) -> 'PatchResult':
    """Apply V4A patch operations using a file operations interface.

    Uses a two-phase validate-then-apply approach:
    - Phase 1: validate all operations against current file contents without
      writing anything. If any validation error is found, return immediately
      with no filesystem changes.
    - Phase 2: apply all operations. A failure here (e.g. a race between
      validation and apply) is reported with a note to run ``git diff``.

    Args:
        operations: List of PatchOperation from parse_v4a_patch
        file_ops: Object with read_file_raw, write_file methods

    Returns:
        PatchResult with results of all operations
    """
    # Import here to avoid circular imports
    from tools.file_operations import PatchResult

    if container_paths is None:
        container_paths = _file_ops_uses_container_paths(file_ops)

    def _key(path: str) -> str:
        return _patch_path_key(
            path, file_ops=file_ops, container_paths=bool(container_paths)
        )

    # ---- Phase 1: validate ----
    validation_errors, initial_reads = _validate_operations_with_cache(
        operations, file_ops, container_paths=container_paths
    )
    if validation_errors:
        return PatchResult(
            success=False,
            error="Patch validation failed (no files were modified):\n"
                  + "\n".join(f"  • {e}" for e in validation_errors),
        )

    # ---- Phase 2: apply ----
    files_modified = []
    files_created = []
    files_deleted = []
    all_diffs = []
    # Per-file LSP diagnostics blocks captured from underlying write_file
    # calls.  V4A bypasses the WriteResult / PatchResult plumbing that
    # write_file and patch_replace use, so without explicit propagation
    # the LSP tier's output gets silently dropped — see
    # ``PatchResult.lsp_diagnostics`` aggregation below.
    lsp_blocks: List[str] = []
    errors = []
    lint_results = {}
    mutated_paths: set = set()

    for op in operations:
        try:
            op_key = _key(op.file_path)
            if op.operation == OperationType.ADD:
                result = _apply_add(op, file_ops)
                if result[0]:
                    mutated_paths.add(op_key)
                    files_created.append(op.file_path)
                    all_diffs.append(result[1])
                    if result[2]:
                        lsp_blocks.append(result[2])
                    if result[3]:
                        lint_results[op.file_path] = result[3]
                else:
                    errors.append(f"Failed to add {op.file_path}: {result[1]}")

            elif op.operation == OperationType.DELETE:
                cached = None if op_key in mutated_paths else initial_reads.get(op_key)
                result = _apply_delete(op, file_ops, initial_content=cached)
                if result[0]:
                    mutated_paths.add(op_key)
                    files_deleted.append(op.file_path)
                    all_diffs.append(result[1])
                else:
                    errors.append(f"Failed to delete {op.file_path}: {result[1]}")

            elif op.operation == OperationType.MOVE:
                result = _apply_move(op, file_ops)
                if result[0]:
                    mutated_paths.add(op_key)
                    if op.new_path:
                        mutated_paths.add(_key(op.new_path))
                    files_modified.append(f"{op.file_path} -> {op.new_path}")
                    all_diffs.append(result[1])
                else:
                    errors.append(f"Failed to move {op.file_path}: {result[1]}")

            elif op.operation == OperationType.UPDATE:
                cached = None if op_key in mutated_paths else initial_reads.get(op_key)
                result = _apply_update(op, file_ops, initial_content=cached)
                if result[0]:
                    mutated_paths.add(op_key)
                    files_modified.append(op.file_path)
                    all_diffs.append(result[1])
                    if result[2]:
                        lsp_blocks.append(result[2])
                    if result[3]:
                        lint_results[op.file_path] = result[3]
                else:
                    errors.append(f"Failed to update {op.file_path}: {result[1]}")

        except Exception as e:
            errors.append(f"Error processing {op.file_path}: {str(e)}")

    # Lint results were collected from write_file's internal _check_lint_delta
    # via the four-tuple return of _apply_add / _apply_update — zero extra
    # subprocess calls vs. the old approach of re-reading each file with a
    # bare _check_lint(f) that lacked post_content context.

    combined_diff = '\n'.join(all_diffs)

    # Combine per-file LSP diagnostics blocks.  Each block already has
    # the ``<diagnostics file="...">`` header from
    # ``LSPService.report_for_file`` so concatenation is safe — the
    # agent (and any downstream parsers) can still attribute each
    # diagnostic to its file.
    combined_lsp = "\n\n".join(lsp_blocks) if lsp_blocks else None

    if errors:
        return PatchResult(
            success=False,
            diff=combined_diff,
            files_modified=files_modified,
            files_created=files_created,
            files_deleted=files_deleted,
            lint=lint_results if lint_results else None,
            lsp_diagnostics=combined_lsp,
            error="Apply phase failed (state may be inconsistent — run `git diff` to assess):\n"
                  + "\n".join(f"  • {e}" for e in errors),
        )

    return PatchResult(
        success=True,
        diff=combined_diff,
        files_modified=files_modified,
        files_created=files_created,
        files_deleted=files_deleted,
        lint=lint_results if lint_results else None,
        lsp_diagnostics=combined_lsp,
    )


def _write_file_accepts_pre_content(file_ops: Any) -> bool:
    """True when ``file_ops.write_file`` accepts a ``pre_content`` kwarg.

    Decided from the signature (not by catching TypeError around the call)
    so a TypeError raised *inside* a capable ``write_file`` propagates
    instead of triggering a second, duplicate write.  Unintrospectable
    callables (some C-implemented ones) conservatively get the basic
    two-argument form.
    """
    try:
        params = inspect.signature(file_ops.write_file).parameters
    except (TypeError, ValueError):
        return False
    return "pre_content" in params or any(
        p.kind is inspect.Parameter.VAR_KEYWORD for p in params.values()
    )


def _apply_add(op: PatchOperation, file_ops: Any) -> Tuple[bool, str, Optional[str], Optional[dict]]:
    """Apply an add file operation.

    Returns ``(success, diff_or_error, lsp_diagnostics, lint_result)``.
    The third element carries the formatted ``<diagnostics>`` block from
    :class:`WriteResult.lsp_diagnostics` so V4A patches can surface
    semantic diagnostics from the LSP layer.  The fourth element carries
    the ``WriteResult.lint`` dict (syntax check result) so V4A patches
    can propagate lint to ``PatchResult.lint`` without a redundant
    ``_check_lint`` re-read — write_file already ran the check internally.
    """
    content = _extract_add_content(op)
    content_lines = content.splitlines() if content else []
    
    # _apply_add creates a new file, no pre_content to pass
    result = file_ops.write_file(op.file_path, content)
    if result.error:
        return False, result.error, None, None

    diff = f"--- /dev/null\n+++ b/{op.file_path}\n"
    diff += '\n'.join(f"+{line}" for line in content_lines)

    return True, diff, getattr(result, "lsp_diagnostics", None), getattr(result, "lint", None)


def _apply_delete(
    op: PatchOperation,
    file_ops: Any,
    initial_content: Optional[str] = None,
) -> Tuple[bool, str]:
    """Apply a delete file operation."""
    # Reuse validated content when available; otherwise read before deleting so
    # direct callers still get a real unified diff.
    if initial_content is not None:
        old_content = initial_content
    else:
        read_result = file_ops.read_file_raw(op.file_path)
        if read_result.error:
            return False, f"Cannot delete {op.file_path}: file not found"
        old_content = read_result.content

    result = file_ops.delete_file(op.file_path)
    if result.error:
        return False, result.error

    removed_lines = old_content.splitlines(keepends=True)
    diff = ''.join(difflib.unified_diff(
        removed_lines, [],
        fromfile=f"a/{op.file_path}",
        tofile="/dev/null",
    ))
    return True, diff or f"# Deleted: {op.file_path}"


def _apply_move(op: PatchOperation, file_ops: Any) -> Tuple[bool, str]:
    """Apply a move file operation."""
    result = file_ops.move_file(op.file_path, op.new_path)
    if result.error:
        return False, result.error

    diff = f"# Moved: {op.file_path} -> {op.new_path}"
    return True, diff


def _apply_update(
    op: PatchOperation,
    file_ops: Any,
    initial_content: Optional[str] = None,
) -> Tuple[bool, str, Optional[str], Optional[dict]]:
    """Apply an update file operation.

    Returns ``(success, diff_or_error, lsp_diagnostics, lint_result)`` — see
    :func:`_apply_add` for the rationale on the third and fourth elements.
    """
    # Deferred import: breaks the patch_parser ↔ fuzzy_match circular dependency
    from tools.fuzzy_match import fuzzy_find_and_replace

    if initial_content is not None:
        current_content = initial_content
    else:
        # Read current content — raw so no line-number prefixes or per-line truncation
        read_result = file_ops.read_file_raw(op.file_path)

        if read_result.error:
            return False, f"Cannot read file: {read_result.error}", None, None

        current_content = read_result.content

    # Apply each hunk
    new_content = current_content

    for hunk in op.hunks:
        # Build search pattern from context and removed lines
        search_lines = []
        replace_lines = []

        for line in hunk.lines:
            if line.prefix == ' ':
                search_lines.append(line.content)
                replace_lines.append(line.content)
            elif line.prefix == '-':
                search_lines.append(line.content)
            elif line.prefix == '+':
                replace_lines.append(line.content)

        if search_lines and search_lines == replace_lines:
            continue
        if search_lines:
            search_pattern = '\n'.join(search_lines)
            replacement = '\n'.join(replace_lines)

            new_content, count, _strategy, error = _find_and_replace_with_context_hint(
                new_content,
                search_pattern,
                replacement,
                hunk.context_hint,
                fuzzy_find_and_replace,
            )

            if error and count == 0:
                # Already-applied hunk: skip it, mirroring the
                # validation-phase check (validation may also have
                # passed via this path, so apply MUST skip too or the
                # two phases disagree and the whole patch fails here).
                from tools.fuzzy_match import is_already_applied
                if is_already_applied(new_content, search_pattern, replacement):
                    continue
                err_msg = f"Could not apply hunk: {error}"
                try:
                    from tools.fuzzy_match import format_no_match_hint
                    err_msg += format_no_match_hint(error, 0, search_pattern, new_content)
                except Exception:
                    pass
                return False, err_msg, None, None
        else:
            # Addition-only hunk (no context or removed lines).
            # Insert at the location indicated by the context hint, or at end of file.
            insert_text = '\n'.join(replace_lines)
            if hunk.context_hint:
                occurrences = _count_occurrences(new_content, hunk.context_hint)
                if occurrences == 0:
                    # Hint not found — append at end as a safe fallback
                    new_content = new_content.rstrip('\n') + '\n' + insert_text + '\n'
                elif occurrences > 1:
                    return False, (
                        f"Addition-only hunk: context hint '{hunk.context_hint}' is ambiguous "
                        f"({occurrences} occurrences) — provide a more unique hint"
                    ), None, None
                else:
                    hint_pos = new_content.find(hunk.context_hint)
                    # Insert after the line containing the context hint
                    eol = new_content.find('\n', hint_pos)
                    if eol != -1:
                        new_content = new_content[:eol + 1] + insert_text + '\n' + new_content[eol + 1:]
                    else:
                        new_content = new_content + '\n' + insert_text
            else:
                new_content = new_content.rstrip('\n') + '\n' + insert_text + '\n'
    
    # Write new content — pass current_content (already read above) to avoid
    # a redundant cat subprocess inside write_file.  Fall back to the
    # two-argument form when the file_ops implementation doesn't accept
    # ``pre_content`` (duck-typed callers that only implement the basic
    # ``write_file(path, content)`` contract).  Feature-detect via the
    # signature instead of catching TypeError around the call: a TypeError
    # raised *inside* a pre_content-capable write_file must propagate, not
    # trigger a second (double) write.
    if _write_file_accepts_pre_content(file_ops):
        write_result = file_ops.write_file(op.file_path, new_content,
                                           pre_content=current_content)
    else:
        write_result = file_ops.write_file(op.file_path, new_content)
    if write_result.error:
        return False, write_result.error, None, None
    
    # Generate diff
    diff_lines = difflib.unified_diff(
        current_content.splitlines(keepends=True),
        new_content.splitlines(keepends=True),
        fromfile=f"a/{op.file_path}",
        tofile=f"b/{op.file_path}"
    )
    diff = ''.join(diff_lines)
    
    return True, diff, getattr(write_result, "lsp_diagnostics", None), getattr(write_result, "lint", None)
