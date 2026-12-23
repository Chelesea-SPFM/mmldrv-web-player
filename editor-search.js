// Find & replace logic for the MML editor, modelled on the search /
// replace dialogs of the editor bundled with mmldrv2 (user-provided
// screenshots, 2026-12-23):
//   検索(S) / 置換(E) text fields, 上検索 (Shift+F3) / 下検索 (F3),
//   全置換, and the options 大文字/小文字を区別 (case sensitive),
//   単語の検索 (whole word), 正規表現 (regular expression).
// The genuine dialog also has あいまい検索 (fuzzy search); that one
// is intentionally NOT implemented in this round (see WORKLOG).
//
// Pure functions, no DOM (same pattern as editor-highlight.js), so
// the matching semantics are verifiable headlessly
// (tools/verify-search-replace.mjs). The UI wiring lives in app.js.
//
// opts = { caseSensitive = false, wholeWord = false, regex = false }
// A match is { start, end, text, groups } with [start, end) offsets
// into the searched text; groups is the capture-group array (regex
// mode only, null otherwise) used for $1-style replacement expansion.

export function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// Build the global RegExp for a query. Returns { regex } or
// { error } (invalid regular expression) or null (empty query).
export function buildSearchRegex(query, opts = {}) {
  if (!query) return null;
  let pattern;
  if (opts.regex) {
    pattern = opts.wholeWord ? `\\b(?:${query})\\b` : query;
  } else {
    pattern = escapeRegExp(query);
    if (opts.wholeWord) pattern = `\\b${pattern}\\b`;
  }
  try {
    return { regex: new RegExp(pattern, opts.caseSensitive ? 'g' : 'gi') };
  } catch (e) {
    return { error: e.message };
  }
}

// All matches of query in text, in document order. Zero-length
// matches (e.g. /x*/ on "ab") are reported like the native
// String.replace iteration: the scan advances one code unit after
// an empty match, so the loop always terminates.
export function findAllMatches(text, query, opts = {}) {
  const built = buildSearchRegex(query, opts);
  if (!built) return { matches: [], error: null };
  if (built.error) return { matches: [], error: built.error };
  const re = built.regex;
  const matches = [];
  let m;
  re.lastIndex = 0;
  while ((m = re.exec(text)) !== null) {
    matches.push({
      start: m.index,
      end: m.index + m[0].length,
      text: m[0],
      groups: opts.regex ? m.slice(1) : null,
    });
    if (m[0].length === 0) re.lastIndex++;
  }
  return { matches, error: null };
}

// Index of the match 下検索 (F3, forward) should select, given the
// textarea's current selection [selStart, selEnd). If the selection
// is exactly a match, the FOLLOWING match is picked; otherwise the
// first match starting at or after selStart. Wraps to the first
// match at the end of the text. Returns { index, wrapped } or
// { index: -1 } when there are no matches.
export function pickNextIndex(matches, selStart, selEnd) {
  if (!matches.length) return { index: -1, wrapped: false };
  for (let i = 0; i < matches.length; i++)
    if (matches[i].start === selStart && matches[i].end === selEnd)
      return { index: (i + 1) % matches.length, wrapped: i + 1 >= matches.length };
  for (let i = 0; i < matches.length; i++)
    if (matches[i].start >= selStart) return { index: i, wrapped: false };
  return { index: 0, wrapped: true };
}

// Index of the match 上検索 (Shift+F3, backward) should select: the
// PRECEDING match when the selection is exactly a match, otherwise
// the last match starting before selStart. Wraps to the last match.
// Returns { index, wrapped } or { index: -1 }.
export function pickPrevIndex(matches, selStart, selEnd) {
  if (!matches.length) return { index: -1, wrapped: false };
  for (let i = 0; i < matches.length; i++)
    if (matches[i].start === selStart && matches[i].end === selEnd)
      return { index: (i - 1 + matches.length) % matches.length, wrapped: i - 1 < 0 };
  for (let i = matches.length - 1; i >= 0; i--)
    if (matches[i].start < selStart) return { index: i, wrapped: false };
  return { index: matches.length - 1, wrapped: true };
}

// Expand a replacement string against one match. Plain mode: the
// replacement is literal ($ has no special meaning), matching the
// genuine dialog's non-regex behaviour. Regex mode: native-style
// expansion — $$ -> $, $& -> whole match, $` / $' -> text before /
// after the match, $n / $nn -> capture group (empty when the group
// did not participate; left literal when n exceeds the group count,
// as in the native algorithm).
export function expandReplacement(template, match, text) {
  if (!match.groups) return template;
  const groups = match.groups;
  return template.replace(/\$(\$|&|`|'|(\d{1,2}))/g, (whole, kind, num) => {
    if (kind === '$') return '$';
    if (kind === '&') return match.text;
    if (kind === '`') return text.slice(0, match.start);
    if (kind === "'") return text.slice(match.end);
    let n = parseInt(num, 10);
    if (n === 0) return whole;
    if (n > groups.length && num.length === 2) {
      // $nn with nn out of range: native falls back to $n + literal digit
      const n1 = parseInt(num[0], 10);
      if (n1 >= 1 && n1 <= groups.length) return (groups[n1 - 1] ?? '') + num[1];
      return whole;
    }
    if (n > groups.length) return whole;
    return groups[n - 1] ?? '';
  });
}

// Replace every match. Returns { text, count } (or { error } for an
// invalid regular expression). Plain mode splices the literal
// replacement over the findAllMatches list; regex mode delegates to
// the native replace so $-expansion and empty-match iteration are
// exactly the platform semantics, counting via the callback.
export function replaceAllText(text, query, replacement, opts = {}) {
  if (!query) return { text, count: 0, error: null };
  const built = buildSearchRegex(query, opts);
  if (!built) return { text, count: 0, error: null };
  if (built.error) return { text, count: 0, error: built.error };
  if (opts.regex) {
    let count = 0;
    const out = text.replace(built.regex, (...args) => {
      count++;
      // args: (match, ...captures, offset, string[, groups]) — the
      // trailing groups object only appears with named captures.
      const hasNamed = typeof args[args.length - 1] === 'object';
      const offsetIdx = hasNamed ? args.length - 3 : args.length - 2;
      const offset = args[offsetIdx];
      const m = { start: offset, end: offset + args[0].length, text: args[0], groups: args.slice(1, offsetIdx) };
      return expandReplacement(replacement, m, text);
    });
    return { text: out, count, error: null };
  }
  const { matches } = findAllMatches(text, query, opts);
  if (!matches.length) return { text, count: 0, error: null };
  let out = '', pos = 0;
  for (const m of matches) {
    out += text.slice(pos, m.start) + replacement;
    pos = m.end;
    if (m.end === m.start) { // empty match: the following char is kept verbatim
      if (pos < text.length) { out += text[pos]; pos++; }
    }
  }
  out += text.slice(pos);
  return { text: out, count: matches.length, error: null };
}
