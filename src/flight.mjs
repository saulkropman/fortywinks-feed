// Decodes the Next.js "flight" data (self.__next_f.push) that Forty Winks pages carry.
// Returns { text, rows } where rows maps a row id (hex) to its raw payload string.
export function decodeFlight(html) {
  const parts = [];
  const re = /self\.__next_f\.push\(\[1,("(?:[^"\\]|\\.)*")\]\)/g;
  let m;
  while ((m = re.exec(html))) parts.push(JSON.parse(m[1]));
  const text = parts.join('');
  const buf = Buffer.from(text, 'utf8');
  const rows = new Map();
  let i = 0;
  while (i < buf.length) {
    // row header: <hex id>:
    let j = i;
    while (j < buf.length && buf[j] !== 0x3a /* : */ && buf[j] !== 0x0a) j++;
    if (j >= buf.length || buf[j] !== 0x3a) { // not a row start: skip line
      const nl = buf.indexOf(0x0a, i); i = nl < 0 ? buf.length : nl + 1; continue;
    }
    const id = buf.toString('utf8', i, j);
    if (buf[j + 1] === 0x54 /* T */) { // text row: T<hexlen>,<bytes>
      const comma = buf.indexOf(0x2c, j + 2);
      const len = parseInt(buf.toString('utf8', j + 2, comma), 16);
      rows.set(id, buf.toString('utf8', comma + 1, comma + 1 + len));
      i = comma + 1 + len;
    } else {
      const nl = buf.indexOf(0x0a, j + 1);
      const end = nl < 0 ? buf.length : nl;
      rows.set(id, buf.toString('utf8', j + 1, end));
      i = end + 1;
    }
  }
  return { text, rows };
}

// Pull a balanced JSON object/array starting at text[start] ('{' or '[').
export function grabJSON(s, start) {
  let d = 0, ins = false, esc = false;
  for (let j = start; j < s.length; j++) {
    const ch = s[j];
    if (ins) { if (esc) esc = false; else if (ch === '\\') esc = true; else if (ch === '"') ins = false; }
    else if (ch === '"') ins = true;
    else if (ch === '{' || ch === '[') d++;
    else if (ch === '}' || ch === ']') { if (--d === 0) return s.slice(start, j + 1); }
  }
  return null;
}

// Resolve a "$xx" / "$Lxx" reference to a row's value (text rows come back as strings).
export function resolveRef(rows, v) {
  if (typeof v !== 'string' || !/^\$L?[0-9a-f]+$/.test(v)) return v;
  const raw = rows.get(v.replace(/^\$L?/, ''));
  if (raw == null) return '';
  try { return JSON.parse(raw); } catch { return raw; }
}

// Flatten a React element tree (["$","tag",key,{children}]) into plain text with line breaks.
export function reactText(node, rows, depth = 0) {
  if (depth > 60 || node == null || node === false || node === '$undefined') return '';
  if (typeof node === 'string') {
    if (/^\$L?[0-9a-f]+$/.test(node)) return reactText(resolveRef(rows, node), rows, depth + 1);
    return node.startsWith('$') ? '' : node;
  }
  if (typeof node === 'number') return String(node);
  if (Array.isArray(node)) {
    if (node[0] === '$' && typeof node[1] === 'string') {
      const tag = node[1], props = node[3] || {};
      if (tag === 'svg' || tag === 'path' || tag === 'img') return '';
      let inner = reactText(props.children, rows, depth + 1);
      // Keep links: "Terms & conditions (https://...)"
      if (typeof props.href === 'string' && inner.trim() && !/^(mailto|tel):/.test(props.href)) {
        const url = props.href.startsWith('/') ? 'https://www.fortywinks.com.au' + props.href : props.href;
        inner = inner.trim() + ' (' + url + ')';
      }
      if (/^h[1-6]$/.test(tag)) return '\n## ' + inner.trim() + '\n';
      if (tag === 'p' || tag === 'div' || tag === 'li' || tag === 'hr') return '\n' + (tag === 'li' ? '- ' : '') + inner + '\n';
      return inner;
    }
    return node.map(n => reactText(n, rows, depth + 1)).join('');
  }
  return '';
}
