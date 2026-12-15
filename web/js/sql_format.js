// Lightweight SQL pretty-printer for the query editor.
//
// It only inserts/removes whitespace: tokens, string literals, comments and
// punctuation are preserved in order. SELECT lists and WHERE/HAVING
// conditions get one item per line; nested SELECTs are indented recursively.
// This intentionally does not rewrite expressions, add aliases, uppercase
// identifiers, or otherwise change the SQL structure.

const WORD_CHAR = /[\p{L}\p{N}_$]/u;
const WORD_START = /[\p{L}_$]/u;

const KEYWORDS = new Set([
  'SELECT', 'FROM', 'WHERE', 'GROUP', 'BY', 'HAVING', 'ORDER', 'LIMIT', 'OFFSET',
  'UNION', 'ALL', 'DISTINCT', 'DISTINCTROW', 'INTERSECT', 'EXCEPT', 'JOIN', 'LEFT',
  'RIGHT', 'INNER', 'OUTER', 'CROSS', 'NATURAL', 'FULL', 'ON', 'USING', 'AS',
  'AND', 'OR', 'NOT', 'IN', 'IS', 'NULL', 'LIKE', 'BETWEEN', 'EXISTS', 'CASE',
  'WHEN', 'THEN', 'ELSE', 'END', 'TRUE', 'FALSE', 'WITH', 'RECURSIVE', 'INTO',
  'VALUES', 'SET', 'INSERT', 'UPDATE', 'DELETE', 'REPLACE', 'CREATE', 'ALTER',
  'DROP', 'TABLE', 'VIEW', 'INDEX', 'DATABASE', 'SCHEMA', 'EXPLAIN', 'DESCRIBE',
  'SHOW', 'LOCK', 'WINDOW', 'OVER', 'PARTITION', 'ASC', 'DESC', 'FOR', 'RETURNING',
  'STRAIGHT_JOIN', 'FORCE', 'USE', 'IGNORE', 'IF', 'CAST', 'CONVERT', 'COLLATE',
  'SQL_CALC_FOUND_ROWS', 'SQL_NO_CACHE', 'SQL_SMALL_RESULT', 'SQL_BIG_RESULT',
  'SQL_BUFFER_RESULT', 'HIGH_PRIORITY', 'LOW_PRIORITY', 'DELAYED',
]);

const SELECT_MODIFIERS = new Set([
  'DISTINCT', 'ALL', 'DISTINCTROW', 'SQL_CALC_FOUND_ROWS', 'SQL_NO_CACHE',
  'SQL_SMALL_RESULT', 'SQL_BIG_RESULT', 'SQL_BUFFER_RESULT', 'HIGH_PRIORITY',
  'STRAIGHT_JOIN', 'LOW_PRIORITY',
]);
const CLAUSE_WORDS = new Set([
  'FROM', 'WHERE', 'HAVING', 'LIMIT', 'OFFSET', 'WINDOW', 'FOR', 'LOCK', 'INTO',
  'PROCEDURE', 'QUALIFY', 'RETURNING',
]);
const JOIN_MODIFIERS = new Set([
  'LEFT', 'RIGHT', 'INNER', 'OUTER', 'CROSS', 'NATURAL', 'FULL',
]);

function readQuoted(sql, start, quote) {
  let i = start + 1;
  while (i < sql.length) {
    const ch = sql[i];
    if (ch === '\\') { i += 2; continue; }
    if (ch === quote) {
      if (sql[i + 1] === quote) { i += 2; continue; }
      return i + 1;
    }
    i++;
  }
  return i;
}

// Return a flat token list. Comments, quoted text and string-prefix literals
// (N'...', X'...', _utf8mb4'...') stay intact.
export function tokenizeSQL(sql) {
  const tokens = [];
  let i = 0;
  const n = sql.length;
  const push = (type, value, extra = {}) => tokens.push({ type, value, ...extra });

  while (i < n) {
    const ch = sql[i];
    if (/\s/.test(ch)) { i++; continue; }

    // -- line comment (MySQL requires whitespace/end after --)
    if (ch === '-' && sql[i + 1] === '-' && (i + 2 >= n || /\s/.test(sql[i + 2]))) {
      let j = i + 2;
      while (j < n && sql[j] !== '\n' && sql[j] !== '\r') j++;
      push('comment', sql.slice(i, j), { line: true });
      i = j;
      continue;
    }
    if (ch === '#') {
      let j = i + 1;
      while (j < n && sql[j] !== '\n' && sql[j] !== '\r') j++;
      push('comment', sql.slice(i, j), { line: true });
      i = j;
      continue;
    }
    if (ch === '/' && sql[i + 1] === '*') {
      let j = i + 2;
      while (j < n && !(sql[j] === '*' && sql[j + 1] === '/')) j++;
      j = Math.min(n, j + 2);
      push('comment', sql.slice(i, j));
      i = j;
      continue;
    }

    if (ch === "'" || ch === '"') {
      const end = readQuoted(sql, i, ch);
      push('string', sql.slice(i, end));
      i = end;
      continue;
    }
    if (ch === '`') {
      const end = readQuoted(sql, i, '`');
      push('word', sql.slice(i, end)); // quoted identifier
      i = end;
      continue;
    }

    const num = /^(?:0x[0-9a-fA-F]+|\d+(?:\.\d*)?(?:[eE][+-]?\d+)?)/.exec(sql.slice(i));
    if (num) {
      push('number', num[0]);
      i += num[0].length;
      continue;
    }
    if (ch === '.' && /\d/.test(sql[i + 1] || '')) {
      const frac = /^\.\d+(?:[eE][+-]?\d+)?/.exec(sql.slice(i));
      if (frac) { push('number', frac[0]); i += frac[0].length; continue; }
    }

    if (ch === '@') {
      let j = i + 1;
      if (sql[j] === '@') j++;
      while (j < n && (WORD_CHAR.test(sql[j]) || sql[j] === '.')) j++;
      if (j > i + 1) { push('word', sql.slice(i, j)); i = j; continue; }
    }
    if (ch === ':' && sql[i + 1] !== '=' && sql[i + 1] !== ':' && WORD_START.test(sql[i + 1] || '')) {
      let j = i + 1;
      while (j < n && WORD_CHAR.test(sql[j])) j++;
      push('word', sql.slice(i, j));
      i = j;
      continue;
    }

    if (WORD_START.test(ch)) {
      let j = i + 1;
      while (j < n && WORD_CHAR.test(sql[j])) j++;
      const word = sql.slice(i, j);
      // String introducers are one literal token so the prefix stays adjacent.
      if (sql[j] === "'" && /^(?:[nNxXbB]|_[A-Za-z0-9]+)$/.test(word)) {
        const end = readQuoted(sql, j, "'");
        push('string', sql.slice(i, end));
        i = end;
        continue;
      }
      push('word', word);
      i = j;
      continue;
    }

    const multi = ['<=>', '->>', '!~*', '->', '!=', '<>', '<=', '>=', ':=', '||', '&&', '::', '<<', '>>', '!~', '~*'];
    let op = null;
    for (const candidate of multi) {
      if (sql.startsWith(candidate, i)) { op = candidate; break; }
    }
    if (!op && '=<>!+-*/%&|^~?:'.includes(ch)) op = ch;
    if (op) {
      push('op', op);
      i += op.length;
      continue;
    }

    if ('(),;.'.includes(ch)) {
      push('punct', ch);
      i++;
      continue;
    }
    if ('[]{}'.includes(ch)) {
      push('punct', ch);
      i++;
      continue;
    }
    // Unknown single characters are kept as operator tokens.
    push('op', ch);
    i++;
  }
  return tokens;
}

function buildTree(tokens) {
  const root = [];
  const stack = [{ nodes: root, group: null }];
  for (const token of tokens) {
    const top = stack[stack.length - 1];
    if (token.type === 'punct' && token.value === '(') {
      const group = { type: 'group', children: [], closed: false };
      top.nodes.push(group);
      stack.push({ nodes: group.children, group });
    } else if (token.type === 'punct' && token.value === ')') {
      if (stack.length > 1) {
        const frame = stack.pop();
        frame.group.closed = true;
      } else {
        top.nodes.push(token);
      }
    } else {
      top.nodes.push(token);
    }
  }
  return root;
}

function isWord(node, word) {
  return node && node.type === 'word' && node.value.toUpperCase() === word;
}
function isWordNode(node) { return node && node.type === 'word'; }
function isPunct(node, value) { return node && node.type === 'punct' && node.value === value; }
function isComment(node) { return node && node.type === 'comment'; }
function hasQuerySelect(nodes) {
  return nodes.some((n) => n.type === 'group' ? hasQuerySelect(n.children) : isWord(n, 'SELECT'));
}

class Writer {
  constructor(indent = 0) {
    this.s = '';
    this.indent = indent;
    this.lineStart = true;
  }
  write(value) {
    if (!value) return;
    if (this.lineStart) { this.s += '  '.repeat(this.indent); this.lineStart = false; }
    this.s += value;
  }
  space() {
    if (!this.s || this.lineStart) return;
    const last = this.s[this.s.length - 1];
    if (last === ' ' || last === '\t' || last === '\n' || last === '(' || last === '.') return;
    this.s += ' ';
  }
  newline(indent = this.indent) {
    this.s = this.s.replace(/[ \t]+$/, '');
    if (!this.s.endsWith('\n')) this.s += '\n';
    this.indent = indent;
    this.lineStart = true;
  }
  toString() {
    return this.s.replace(/[ \t]+\n/g, '\n').replace(/[ \t]+$/, '').replace(/\n+$/, '');
  }
}

function needsSpace(prev, node) {
  if (!prev) return false;
  if (isPunct(node, ',') || isPunct(node, ';') || isPunct(node, '.')) return false;
  if (node.type === 'op') {
    if (node.value === '.') return false;
    if (prev.type === 'op' && prev.value === '.') return false;
    return true;
  }
  if (prev.type === 'punct') {
    if (prev.value === ',') return true;
    if (prev.value === '.' || prev.value === ';') return false;
    return true;
  }
  if (prev.type === 'op') {
    if (prev.value === '.') return false;
    return true;
  }
  if (node.type === 'group') {
    if (prev.type === 'word' && !KEYWORDS.has(prev.value.toUpperCase())) return false;
    return true;
  }
  if (prev.type === 'group') return true;
  if (node.type === 'comment') return true;
  if (prev.type === 'comment') return true;
  return true;
}

function renderInline(writer, nodes, indent) {
  let prev = null;
  for (const node of nodes) {
    if (isComment(node) && node.line) {
      if (prev && needsSpace(prev, node)) writer.space();
      writer.write(node.value);
      writer.newline(indent);
      prev = null;
      continue;
    }
    if (prev && needsSpace(prev, node)) writer.space();
    if (node.type === 'group') {
      writer.write('(');
      if (node.children.length) {
        if (isQueryGroup(node.children)) {
          writer.newline(indent + 1);
          writeQueryStatement(writer, node.children, indent + 1);
          writer.newline(indent);
        } else {
          renderInline(writer, node.children, indent);
        }
      }
      if (node.closed) writer.write(')');
    } else {
      writer.write(node.value);
    }
    prev = node;
  }
}

function isQueryGroup(nodes) {
  let first = null;
  for (const n of nodes) {
    if (isComment(n)) continue;
    first = n;
    break;
  }
  if (!first) return false;
  if (first.type === 'group') return isQueryGroup(first.children);
  if (!isWordNode(first)) return false;
  const u = first.value.toUpperCase();
  if (u === 'SELECT' || u === 'WITH' || u === 'EXPLAIN') return hasQuerySelect(nodes);
  return false;
}

function findTopLevelSelect(nodes) {
  for (let i = 0; i < nodes.length; i++) if (isWord(nodes[i], 'SELECT')) return i;
  return -1;
}

function findUnionSegments(nodes) {
  const segments = [];
  let start = 0;
  for (let i = 0; i < nodes.length; i++) {
    if (!isWord(nodes[i], 'UNION') && !isWord(nodes[i], 'INTERSECT') && !isWord(nodes[i], 'EXCEPT')) continue;
    let j = i + 1;
    // UNION [ALL | DISTINCT]
    while (j < nodes.length && (isWord(nodes[j], 'ALL') || isWord(nodes[j], 'DISTINCT'))) j++;
    segments.push({ nodes: nodes.slice(start, i), operator: nodes.slice(i, j) });
    start = j;
    i = j - 1;
  }
  if (!segments.length) return null;
  segments.push({ nodes: nodes.slice(start), operator: null });
  return segments;
}

function writeQueryStatement(writer, nodes, indent) {
  if (!nodes.length) return;
  const firstSelect = findTopLevelSelect(nodes);
  if (firstSelect > 0) {
    // WITH / EXPLAIN / INSERT ... SELECT: keep the prefix and pretty-print the
    // query part. Prefix groups containing SELECT are formatted recursively.
    renderInline(writer, nodes.slice(0, firstSelect), indent);
    writer.newline(indent);
    writeQueryStatement(writer, nodes.slice(firstSelect), indent);
    return;
  }
  if (firstSelect < 0) {
    renderInline(writer, nodes, indent);
    return;
  }
  const unions = findUnionSegments(nodes);
  if (unions) {
    for (let i = 0; i < unions.length; i++) {
      if (i > 0) {
        writer.newline(indent);
        renderInline(writer, unions[i - 1].operator, indent);
        writer.newline(indent);
      }
      writeQueryStatement(writer, unions[i].nodes, indent);
    }
    return;
  }
  formatSelect(writer, nodes, indent);
}

function selectClauseStarts(nodes) {
  const starts = [];
  for (let i = 1; i < nodes.length; i++) {
    if (!isWordNode(nodes[i])) continue;
    const u = nodes[i].value.toUpperCase();
    if ((u === 'GROUP' || u === 'ORDER') && isWord(nodes[i + 1], 'BY')) {
      starts.push({ index: i, length: 2, name: u + ' BY' });
      i++;
      continue;
    }
    if (CLAUSE_WORDS.has(u)) starts.push({ index: i, length: 1, name: u });
  }
  return starts;
}

function splitTopLevel(nodes, separator) {
  const parts = [];
  let current = [];
  for (const node of nodes) {
    if (isPunct(node, separator)) {
      parts.push(current);
      current = [];
    } else {
      current.push(node);
    }
  }
  parts.push(current);
  return parts;
}

function splitJoinSegments(nodes) {
  const starts = [0];
  let i = 0;
  while (i < nodes.length) {
    if (isWord(nodes[i], 'STRAIGHT_JOIN')) {
      if (i > 0) starts.push(i);
      i++;
      continue;
    }
    if (isWord(nodes[i], 'JOIN')) {
      if (i > 0) starts.push(i);
      i++;
      continue;
    }
    if (isWordNode(nodes[i]) && JOIN_MODIFIERS.has(nodes[i].value.toUpperCase())) {
      let j = i + 1;
      while (j < nodes.length) {
        if (isComment(nodes[j])) { j++; continue; }
        if (isWordNode(nodes[j]) && JOIN_MODIFIERS.has(nodes[j].value.toUpperCase())) { j++; continue; }
        break;
      }
      if (isWord(nodes[j], 'JOIN')) {
        if (i > 0) starts.push(i);
        i = j + 1;
        continue;
      }
    }
    i++;
  }
  const unique = [...new Set(starts)].sort((a, b) => a - b);
  const out = [];
  for (let k = 0; k < unique.length; k++) out.push(nodes.slice(unique[k], unique[k + 1] ?? nodes.length));
  return out;
}

function splitConditionSegments(nodes) {
  const segments = [];
  let current = [];
  let betweenDepth = 0;
  let caseDepth = 0;
  for (const node of nodes) {
    if (isWordNode(node)) {
      const u = node.value.toUpperCase();
      if (u === 'BETWEEN') { betweenDepth++; current.push(node); continue; }
      if (u === 'CASE') { caseDepth++; current.push(node); continue; }
      if (u === 'END' && caseDepth > 0) { caseDepth--; current.push(node); continue; }
      if (u === 'AND' && betweenDepth > 0) { betweenDepth--; current.push(node); continue; }
      if ((u === 'AND' || u === 'OR') && caseDepth === 0) {
        if (current.length) {
          segments.push(current);
          current = [node];
          continue;
        }
      }
    }
    current.push(node);
  }
  if (current.length) segments.push(current);
  return segments;
}

function writeLines(writer, segments, indent) {
  for (let i = 0; i < segments.length; i++) {
    if (i > 0) writer.newline(indent);
    renderInline(writer, segments[i], indent);
  }
}

// A selected fragment is inserted where the caret already is, so its first
// line must not gain an extra leading indent; continuation lines do.
function writeFragmentLines(writer, segments, indent) {
  for (let i = 0; i < segments.length; i++) {
    if (i > 0) writer.newline(indent);
    renderInline(writer, segments[i], i === 0 ? 0 : indent);
  }
}

function formatSelect(writer, nodes, indent) {
  const starts = selectClauseStarts(nodes);
  const selectEnd = starts.length ? starts[0].index : nodes.length;
  const selectTokens = nodes.slice(1, selectEnd);
  let modifierEnd = 0;
  while (modifierEnd < selectTokens.length && isWordNode(selectTokens[modifierEnd]) &&
         SELECT_MODIFIERS.has(selectTokens[modifierEnd].value.toUpperCase())) {
    modifierEnd++;
  }
  const modifiers = selectTokens.slice(0, modifierEnd);
  const fields = splitTopLevel(selectTokens.slice(modifierEnd), ',');

  writer.write(nodes[0].value);
  if (modifiers.length) {
    writer.space();
    renderInline(writer, modifiers, indent);
  }
  if (selectTokens.length > modifierEnd || fields.length > 1) {
    for (let i = 0; i < fields.length; i++) {
      if (fields[i].length) {
        writer.newline(indent + 1);
        renderInline(writer, fields[i], indent + 1);
      }
      if (i < fields.length - 1) {
        if (!fields[i].length) writer.newline(indent + 1);
        writer.write(',');
      }
    }
  }

  for (let c = 0; c < starts.length; c++) {
    const start = starts[c];
    const next = starts[c + 1];
    const keyword = nodes.slice(start.index, start.index + start.length);
    const content = nodes.slice(start.index + start.length, next ? next.index : nodes.length);
    writer.newline(indent);
    renderInline(writer, keyword, indent);
    if (!content.length) continue;
    if (start.name === 'FROM') {
      writer.newline(indent + 1);
      writeLines(writer, splitJoinSegments(content), indent + 1);
    } else if (start.name === 'WHERE' || start.name === 'HAVING') {
      writer.newline(indent + 1);
      writeLines(writer, splitConditionSegments(content), indent + 1);
    } else if (start.name === 'GROUP BY' || start.name === 'ORDER BY') {
      writer.newline(indent + 1);
      const parts = splitTopLevel(content, ',');
      for (let i = 0; i < parts.length; i++) {
        if (i > 0) writer.newline(indent + 1);
        renderInline(writer, parts[i], indent + 1);
        if (i < parts.length - 1) writer.write(',');
      }
    } else {
      writer.space();
      renderInline(writer, content, indent);
    }
  }
}

function formatFragment(writer, nodes) {
  // A selected fragment (no SELECT) still gets safe whitespace formatting.
  const first = nodes.find((n) => !isComment(n));
  if (isWord(first, 'WHERE') && nodes.length > 1) {
    renderInline(writer, [first], 0);
    writer.newline(1);
    writeLines(writer, splitConditionSegments(nodes.slice(1)), 1);
    return;
  }
  const hasLogical = nodes.some((n) => isWord(n, 'AND') || isWord(n, 'OR'));
  const hasComma = nodes.some((n) => isPunct(n, ','));
  if (hasLogical && !isWord(first, 'SELECT')) {
    writeFragmentLines(writer, splitConditionSegments(nodes), 1);
    return;
  }
  if (hasComma && !isWord(first, 'SELECT')) {
    const parts = splitTopLevel(nodes, ',');
    for (let i = 0; i < parts.length; i++) {
      if (i > 0) writer.newline(1);
      renderInline(writer, parts[i], i === 0 ? 0 : 1);
      if (i < parts.length - 1) writer.write(',');
    }
    return;
  }
  renderInline(writer, nodes, 0);
}

function formatStatement(writer, nodes, indent) {
  if (!nodes.length) return;
  if (findTopLevelSelect(nodes) >= 0) {
    writeQueryStatement(writer, nodes, indent);
  } else {
    formatFragment(writer, nodes);
  }
}

export function formatSQL(sql) {
  if (!sql || !sql.trim()) return sql;
  const tokens = tokenizeSQL(sql);
  // Optimizer hints are position-sensitive; leave such queries untouched.
  if (tokens.some((t) => t.type === 'comment' && t.value.startsWith('/*+'))) return sql;
  const tree = buildTree(tokens);

  const statements = [];
  let current = [];
  for (const node of tree) {
    if (isPunct(node, ';')) {
      statements.push({ nodes: current, semicolon: true });
      current = [];
    } else {
      current.push(node);
    }
  }
  if (current.length) statements.push({ nodes: current, semicolon: false });
  if (!statements.length) return sql;

  const writer = new Writer(0);
  for (let i = 0; i < statements.length; i++) {
    const st = statements[i];
    if (i > 0) writer.newline(0);
    if (st.nodes.length) formatStatement(writer, st.nodes, 0);
    if (st.semicolon) {
      if (st.nodes.length) writer.write(';');
      else writer.write(';');
    }
  }
  const out = writer.toString();
  return out || sql;
}
